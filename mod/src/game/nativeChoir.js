import { onLawn } from '../match/economy.js';
import { HOLOGRAM } from './hologramChoir.js';

const zombies = () => globalThis.System?.get?.('chunks:///_virtual/Zombies.ts')?.zombies;
const live = z => z?.node?.isValid && z.node.activeInHierarchy !== false && !z.dead && !z.hypnotized && z.isAlive();
const origin = (square, lane) => square.getSquareWorldPosition(lane, 0).x;

export function hologramSources(square, pool) {
  const sources = [];
  if (!(square?.SquareWidth > 0)) return sources;
  // A boss can occupy several rows, but it only has one body.
  for (const z of new Set(pool)) {
    if (!live(z) || z[HOLOGRAM]) continue;
    const lane = onLawn(z.lIndex, 0) ? z.lIndex : z.isBoss ? 2 : z.spawnLane?.lIndex;
    if (!onLawn(lane, 0)) continue;
    const x = (z.worldPositionX - origin(square, lane)) / square.SquareWidth;
    const type = z.Zombie_Type?.replace?.(/^RTID\(([^@]+)@[^)]+\)$/, '$1');
    const maxHp = (z.armors ?? []).reduce((hp, a) => hp + (a.toughness || 0), z.toughness);
    sources.push({ id: z.uuid, lane, x, type, maxHp });
  }
  return sources;
}

// Only this ordinary walker enters GE's target pools. Use a fresh instance so
// no per-instance overrides can reach another zombie through prefab recycling.
export async function prepareHologram(cc, square, hp) {
  const z = await zombies()?.getZombieCompByType('eighties', true);
  if (!z?.node) return;
  let closed = false, lane;
  function close() {
    if (closed) return;
    closed = true;
    if (z.node?.isValid) {
      z.node.active = false;
      z.node.destroy();
    }
  }
  return {
    get id() { return z.uuid; },
    close,
    mount(rowIndex, x) {
      lane = rowIndex;
      const row = square.getLane(lane);
      // onEnable already detects plants. Install *all* guards before parenting.
      z[HOLOGRAM] = true;
      Object.defineProperties(z, { toughness: { value: hp }, dps: { value: 0 } });
      z.isBrainEater = z.useShade = z.chewSoundWhenEat = z.DropsCoins = false;
      z.whenPlantDetected = z.whenGumDetected = z.whenTombDetected = z.whenZombieDetected =
        (_target, _damage, dt) => z.playEat(dt);
      z.canPlayAshNow = () => false;
      z.breakArm = () => {};
      z.playDie = z.chomp = z.onDamagedToHealth0 = () => { z.dead = true; z.health = 0; };
      const opacity = z.node.getComponent(cc.UIOpacity) ?? z.node.addComponent('cc.UIOpacity');
      opacity.opacity = 0;
      z.node.parent = row.zombieLayer;
      z.spawnLane = row;
      z.health = hp;
      z.worldPositionX = origin(square, lane) + x * square.SquareWidth;
      z.worldPositionY = row.floorY;
      z.correctDepth(1000);
      z.judgeInLnC();
      z.bodyRecHiddenCD = 0;
      z.setBodyRec();
      if (!live(z)) throw new Error('inactive hologram');
    },
    read() {
      if (closed || !live(z) || z.health <= 0) return null;
      if (onLawn(z.lIndex, 0)) lane = z.lIndex;
      const left = origin(square, lane);
      if (z.worldPositionX < left) {
        z.worldPositionX = left;
        z.setBodyRec();
      }
      return { lane, x: (z.worldPositionX - left) / square.SquareWidth, eating: !!z.isEating };
    },
  };
}

// Like the card preview, both peers use an inert model with its own armature.
// No boss, giant or music-specific attack callback is registered on this node.
export async function loadHologramModel(cc, square, type) {
  const z = await zombies()?.getZombieCompByType(type, true);
  if (!z?.node) return;
  z.disabled = z.displayed = true;
  z.enabled = z.useShade = false;
  const { node, body } = z;
  const Display = cc.dragonBones?.ArmatureDisplay ?? 'dragonBones.ArmatureDisplay';
  let db, displays, clips, clip, state, since;
  return {
    close() { if (node.isValid) node.destroy(); },
    update({ lane, x, eating }, age, color) {
      const row = square.getLane(lane);
      if (!node.isValid || !row?.zombieLayer) throw new Error('hologram layer unavailable');
      if (node.parent !== row.zombieLayer) {
        node.setLayerWithAllChildren(row.zombieLayer.layer);
        node.parent = row.zombieLayer;
      }
      if (!db) {
        db = body.db = body.node.getComponent(Display);
        if (z.butterFace?.node) z.butterFace.node.active = false;
        body.showArm(true);
        body.showHead(true);
        z.scale = z.objdataOwn?.SpawnedScale || 1;
        const names = db.armature()?.animation?.animationNames ?? [];
        const idle = names.find(n => n === body.IdleAnm) ?? names.find(n => /idle/i.test(n)) ?? names[0];
        const pick = (name, pattern) => names.find(n => n === name) ?? names.find(n => pattern.test(n)) ?? idle;
        clips = [pick(body.WalkAnm, /walk|move/i), pick(body.EatAnm, /eat|bite|smash|attack/i)];
        displays = node.getComponentsInChildren(Display);
      }
      const next = clips[Number(eating)];
      if (!next) throw new Error('missing hologram animation');
      if (clip !== next) {
        clip = next;
        since = age;
        state = db.playAnimation(clip, 0);
        if (state?.totalTime) state.timeScale = 0;
      }
      if (state?.totalTime) state.currentTime = Math.max(0, age - since) % state.totalTime;
      const tint = new cc.Color(...color, 165 + Math.round(26 * Math.sin(12 * age)));
      for (const display of displays) display.color = tint;
      const bob = clips[0] === clips[1] ? Math.sin(age * (eating ? 12 : 6)) * 2 : 0;
      node.setWorldPosition(origin(square, lane) + x * square.SquareWidth, row.floorY + bob, 0);
    },
  };
}
