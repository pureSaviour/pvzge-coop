const BLEND_SECONDS = .25;
const SUN_PREFABS = { 5: 'SunTiny', 25: 'SunSmall', 50: 'SunMid', 75: 'SunLarge' };
const round = n => Math.round(n * 1000) / 1000;

function sunLayer(Square, Sun) {
  const drops = globalThis.System?.get?.('chunks:///_virtual/Droppings.ts')?.droppings;
  if (!drops?.layer?.isValid || !Sun || !Square?.Square00 || !Square.SquareWidth || !Square.SquareHeight) return null;
  const origin = () => Square.getSquareWorldPosition(0, 0);
  return { drops, layer: drops.layer, origin, width: Square.SquareWidth, height: Square.SquareHeight };
}

// Inspect the render layer, since the native sun pool only registers suns once they enter the lawn.
export function watchSunDrops(cc, Square, Sun) {
  const board = sunLayer(Square, Sun);
  if (!board) return null;
  const { layer, origin, width, height } = board;
  const ids = new WeakMap();
  let sequence = 0;
  const event = cc.Node?.EventType?.CHILD_REMOVED ?? 'child-removed';
  const retire = node => ids.delete(node);
  layer.on(event, retire);
  return {
    snapshot() {
      if (!layer.isValid) return [];
      const start = origin();
      return layer.getComponentsInChildren(Sun).filter(s => s.node.activeInHierarchy && !s.collected).map(s => {
        if (!ids.has(s.node)) ids.set(s.node, ++sequence);
        const frame = [ids.get(s.node), round((s.worldPositionX - start.x) / width),
          round((start.y - s.worldPositionY) / height), round(s.height / height), s.value, s.mode];
        const scale = s.node.scale;
        if (Number.isFinite(scale?.x) && Number.isFinite(scale?.y)) frame.push([scale.x, scale.y]);
        return frame;
      });
    },
    close() { if (layer.isValid) layer.off(event, retire); },
  };
}

export function mirrorSunDrops(cc, Square, Sun) {
  const board = sunLayer(Square, Sun);
  const pools = globalThis.System?.get?.('chunks:///_virtual/NodePools.ts');
  if (!board || !pools?.instantiatePooly || !pools?.NodePools?.destroyPooly || !cc?.Director?.EVENT_AFTER_UPDATE) return null;
  const { drops, layer, origin, width, height } = board;
  const mirrors = new Map();
  const nodes = new Set();
  // Local plant animations still run. Their native sun drops are discarded before rendering and can't be collected.
  const guards = { characterUpdate() {}, collectable() { return false; } };
  const previous = Object.keys(guards).map(name => [name, Object.getOwnPropertyDescriptor(Sun.prototype, name)]);
  Object.assign(Sun.prototype, guards);

  function discard(drop) {
    if (!drop.node?.isValid) return;
    if (drops.controller?.sunPool) drops.deleteSun(drop);
    pools.NodePools.destroyPooly(drop.node);
  }

  function clearLocalDrops() {
    if (!layer.isValid) return;
    for (const drop of layer.getComponentsInChildren(Sun)) {
      if (!nodes.has(drop.node)) discard(drop);
    }
  }

  function position(drop, x, y, h) {
    const start = origin();
    drop.worldPosition = { x: start.x + x * width, y: start.y - y * height };
    drop.height = h * height;
  }

  cc.director.on(cc.Director.EVENT_AFTER_UPDATE, clearLocalDrops);
  return {
    sync(frames, at) {
      if (!layer.isValid) return;
      const present = new Set();
      for (const frame of frames) {
        if (!Array.isArray(frame)) continue;
        const [id, x, y, h, value, mode, scale] = frame;
        const target = [x, y, h];
        if (!Number.isInteger(id) || !target.every(Number.isFinite) || !Number.isFinite(value) || !SUN_PREFABS[value]) continue;
        present.add(id);
        let entry = mirrors.get(id);
        if (!entry) {
          const prefab = drops[SUN_PREFABS[value]];
          if (!prefab) continue;
          const node = pools.instantiatePooly(prefab);
          const drop = node.getComponent(Sun);
          if (!drop) { pools.NodePools.destroyPooly(node); continue; }
          nodes.add(node);
          node.parent = layer;
          drop.scale = 1;
          entry = { drop, current: target, from: target, to: target, blend: 1 };
          mirrors.set(id, entry);
          position(drop, ...target);
        }
        if (Array.isArray(scale) && scale.length === 2 && scale.every(Number.isFinite)) {
          const node = entry.drop.node;
          if (node.scale?.x !== scale[0] || node.scale?.y !== scale[1]) node.setScale(scale[0], scale[1], node.scale?.z ?? 1);
        }
        if (mode && entry.drop.mode !== mode) entry.drop.switchMode(mode);
        if (Number.isFinite(at)) {
          entry.sampleAt = at;
          entry.current = entry.from = entry.to = target;
          entry.blend = 1;
          position(drop, ...target);
        } else if (target.some((value, i) => value !== entry.to[i])) {
          entry.from = entry.current;
          entry.to = target;
          entry.blend = 0;
        }
      }
      for (const [id, entry] of mirrors) {
        if (present.has(id)) continue;
        nodes.delete(entry.drop.node);
        mirrors.delete(id);
        discard(entry.drop);
      }
    },
    interpolate(frames, at, time) {
      for (const [id, x, y, h] of frames || []) {
        const entry = mirrors.get(id);
        if (!entry?.drop.node.isValid || !(at > entry.sampleAt) || ![x, y, h].every(Number.isFinite)) continue;
        const ratio = Math.min(1, Math.max(0, (time - entry.sampleAt) / (at - entry.sampleAt)));
        const [fromX, fromY, fromH] = entry.current;
        position(entry.drop, fromX + (x - fromX) * ratio, fromY + (y - fromY) * ratio, fromH + (h - fromH) * ratio);
      }
    },
    tick(dt) {
      for (const entry of mirrors.values()) {
        if (entry.blend >= 1 || !entry.drop.node.isValid) continue;
        entry.blend = Math.min(1, entry.blend + dt / BLEND_SECONDS);
        entry.current = entry.from.map((from, i) => from + (entry.to[i] - from) * entry.blend);
        position(entry.drop, ...entry.current);
      }
    },
    close() {
      cc.director.off(cc.Director.EVENT_AFTER_UPDATE, clearLocalDrops);
      try {
        clearLocalDrops();
        for (const entry of mirrors.values()) discard(entry.drop);
      } finally {
        for (const [name, descriptor] of previous) {
          if (Sun.prototype[name] !== guards[name]) continue;
          if (descriptor) Object.defineProperty(Sun.prototype, name, descriptor);
          else delete Sun.prototype[name];
        }
        nodes.clear();
        mirrors.clear();
      }
    },
  };
}
