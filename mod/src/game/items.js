// Scene item effects and their replication. The economy resolves the chosen option and target before dispatch.
// sandstorm (Egypt): sweeps the chosen lane from the back line to column `param`, one column every
//         SANDSTORM_STEP_MS; up to 3 zombies it reaches are picked up and carried along column by column
//         within their lane, keeping their health. The visual starts with the sweep.
// necromancy (Egypt): 3 tombstones on random free cells right of column `param`, then every tombstone of
//         that type raises a random zombie (native "亡灵返乡"). Each step falls back to plain spawns.
// A result may carry `visual`, which the authority also sends to the replica (M.ITEM).
import { LANES } from '../match/economy.js';

export const SANDSTORM_MAX = 3;
export const SANDSTORM_STEP_MS = 150;
export const SANDSTORM_TAIL_SECONDS = 0.85;
export const MAX_FOG_COLUMNS = 5;
const BACK_LINE = 8;
const CANNON_SHOTS = 5;
const PLANT_HALF_COLUMNS = 4;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Potions sit on the plant layer but belong to the zombie side: they must not count as plants.
export const isPotion = codename => typeof codename === 'string' && codename.startsWith('zombiepotion_');

export function fogTiles(columns, lanes = LANES, cols = 9) {
  if (!Number.isInteger(columns) || columns < 1 || columns > MAX_FOG_COLUMNS) return null;
  const tiles = [];
  for (let lane = 0; lane < lanes; lane++) {
    for (let col = cols - columns; col < cols; col++) tiles.push([lane, col, null]);
  }
  return tiles;
}

export function fogColumnCount(tiles) {
  const columns = new Set();
  for (const tile of tiles) if (Array.isArray(tile) && Number.isInteger(tile[1])) columns.add(tile[1]);
  return columns.size;
}

const EFFECTS = new Map([
  ['potion', { use: (items, card, lane, col) => items.potion(card, lane, col) }],
  ['fog', {
    use: (items, card) => items.addFog(card.param),
    snapshot: engine => engine.fogSnapshot?.(),
    sync: (engine, tiles) => engine.syncFog?.(tiles),
  }],
  ['dino', {
    use: (items, card, lane) => items.dino(card, lane),
    visual: (engine, v) => engine.spawnDinosaur?.(v.type, v.lane),
  }],
  ['sandstorm', {
    use: (items, card, lane) => items.sandstorm(card, lane),
    visual: (engine, v, textures, elapsed) => engine.playSandstorm?.(v.lane, v.from, v.to, textures?.items?.sandstorm, v.seconds, elapsed),
  }],
  ['necromancy', { use: (items, card) => items.necromancy(card) }],
  ['bombardment', {
    use: (items, card) => items.bombardment(card.param),
    // Return any unrendered cells to the HUD so a partial native failure still shows all five.
    visual: (engine, v) => {
      const missing = cannonImpactCells(v.cells).filter(([lane, col]) => !engine.playCannonImpact?.(lane, col));
      return missing.length ? { ...v, cells: missing } : true;
    },
  }],
]);

export function cannonImpactCells(cells) {
  return Array.isArray(cells) ? cells.slice(0, CANNON_SHOTS).filter(cell =>
    Array.isArray(cell) && Number.isInteger(cell[0]) && cell[0] >= 0 && cell[0] < LANES
    && Number.isInteger(cell[1]) && cell[1] >= 0 && cell[1] < PLANT_HALF_COLUMNS) : [];
}

export function playItemVisual(engine, visual, textures, elapsed) {
  return EFFECTS.get(visual.handler)?.visual?.(engine, visual, textures, elapsed);
}

export function syncSceneItems(engine, scene) {
  for (const [handler, state] of Object.entries(scene || {})) EFFECTS.get(handler)?.sync?.(engine, state);
}

export class SceneItems {
  constructor({ ctx, engine, world = null, log = () => {}, random = Math.random, visual = () => {}, moved = () => {},
    now = () => 0, stepMs = SANDSTORM_STEP_MS }) {
    this.visual = visual;     // plays an effect here and on the replica (Authority.emitVisual)
    this.stepMs = stepMs;
    this.ctx = ctx;
    this.engine = engine;
    this.world = world;
    this.log = log;
    this.random = random;
    this.moved = moved;
    this.now = now;
    this.lifetime = new AbortController();
    this.storms = new Map();
    this.handlers = new Set(world?.items?.map(item => item.handler));
  }

  async use(card, lane, col) {
    return EFFECTS.get(card.handler)?.use(this, card, lane, col) ?? { ok: false, reason: 'unsupported' };
  }

  snapshot() {
    const scene = {};
    for (const handler of this.handlers) {
      const state = EFFECTS.get(handler)?.snapshot?.(this.engine);
      if (state !== undefined) scene[handler] = state;
    }
    for (const [frame, storm] of this.storms) {
      if (this.now() >= storm.at + storm.seconds + SANDSTORM_TAIL_SECONDS) this.storms.delete(frame);
    }
    if (this.storms.size) scene.storms = [...this.storms.values()];
    return scene;
  }

  close() {
    this.lifetime.abort();
    this.storms.clear();
  }

  addFog(columns) {
    if (!Number.isInteger(columns) || columns < 1 || columns > MAX_FOG_COLUMNS) return { ok: false, reason: 'bad-option' };
    const tiles = this.engine.fogSnapshot?.();
    if (!Array.isArray(tiles)) return { ok: false, reason: 'unsupported' };
    const next = fogColumnCount(tiles) + columns;
    if (next > MAX_FOG_COLUMNS) return { ok: false, reason: 'fog-limit' };
    return this.engine.setFogColumns?.(next) ? { ok: true } : { ok: false, reason: 'unsupported' };
  }

  async dino(card, lane) {
    return (await this.engine.spawnDinosaur(card.type, lane))
      ? { ok: true, visual: { handler: 'dino', type: card.type, lane } }
      : { ok: false, reason: 'unsupported' };
  }

  zombiesInLane(lane) {
    let list = [];
    try { list = this.ctx.entities.list({ kind: 'zombie', alive: true }); } catch {}
    return list.map(h => ({ h, s: h.snapshot() })).filter(z => z.s.laneIndex === lane);
  }

  async sandstorm(card, lane) {
    const target = Number.isFinite(card.param) ? card.param : 3;
    // the storm sweeps leftwards from the back line: the zombies it meets first are the rightmost ones
    const caught = this.zombiesInLane(lane)
      .filter(z => z.s.columnIndex > target)
      .sort((a, b) => (b.s.position?.x ?? b.s.columnIndex) - (a.s.position?.x ?? a.s.columnIndex))
      .slice(0, SANDSTORM_MAX);
    if (!caught.length) return { ok: false, reason: 'no-target' };
    const steps = BACK_LINE - target;
    const stepSeconds = this.stepMs / 1000;
    const start = this.now();
    const storm = this.visual({ handler: 'sandstorm', lane, from: BACK_LINE, to: target, seconds: steps * stepSeconds });
    if (storm) this.storms.set(storm.frame, storm);
    // the storm front walks left one column per step; a zombie it reaches rides along until column `target`
    const carried = new Set();
    const moved = new Set();
    const signal = this.lifetime.signal;
    for (let col = BACK_LINE; col >= target; col--) {
      if (signal.aborted) return { ok: false, reason: 'match-over' };
      const step = [];
      for (const z of caught) {
        let now;
        try { now = z.h.isAlive() ? z.h.snapshot() : null; } catch { now = null; }
        if (!now) { carried.delete(z); continue; }
        if (!carried.has(z) && now.columnIndex >= col) carried.add(z);
        if (carried.has(z) && now.columnIndex !== col) {
          try {
            const applied = this.engine.moveZombieInLane?.(now.id, lane, col) || z.h.moveToCell(lane, col);
            if (applied) { moved.add(z); step.push(z.h); }
          } catch (e) { this.log('sandstorm move failed: ' + e.message); }
        }
      }
      if (step.length) this.moved(step);
      if (col > target) {
        if (typeof this.ctx.clock?.sleep === 'function' && this.ctx.clock.isAvailable?.() !== false) {
          const wait = start + (BACK_LINE - col + 1) * stepSeconds - this.now();
          try { if (wait > 0) await this.ctx.clock.sleep(wait, { signal }); }
          catch (e) { if (!signal.aborted) throw e; }
        } else await sleep(this.stepMs);
      }
    }
    if (!moved.size) return { ok: false, reason: 'spawn-failed' };
    return { ok: true, moved: moved.size };
  }

  freeCells(minCol, tombs) {
    const cells = [];
    for (let lane = 0; lane < 5; lane++) {
      for (let col = minCol; col <= BACK_LINE; col++) {
        let busy = [];
        try { busy = this.ctx.entities.listInCell(lane, col, { kinds: ['plant', 'tomb'], alive: true }); } catch {}
        if (!busy.length && !tombs.some(t => t.laneIndex === lane && t.columnIndex === col)) cells.push({ lane, col });
      }
    }
    return cells;
  }

  pick(list, n) {
    const pool = [...list], out = [];
    while (pool.length && out.length < n) out.push(pool.splice(Math.floor(this.random() * pool.length), 1)[0]);
    return out;
  }

  bombardment(damage) {
    if (!Number.isFinite(damage) || damage <= 0 || !this.ctx.entities?.listInCell) {
      return { ok: false, reason: 'unsupported' };
    }
    const candidates = [];
    for (let lane = 0; lane < LANES; lane++) {
      for (let col = 0; col < PLANT_HALF_COLUMNS; col++) {
        if (this.engine.cannonTargetAvailable?.(lane, col) !== false) candidates.push([lane, col]);
      }
    }
    if (candidates.length < CANNON_SHOTS) return { ok: false, reason: 'no-target' };
    const cells = this.pick(candidates, CANNON_SHOTS);
    // Sample every struck cell before changing the board. One plant may occupy more than one cell.
    const targets = new Map();
    for (const [lane, col] of cells) {
      for (const plant of this.ctx.entities.listInCell(lane, col, { kind: 'plant', team: 'plant', alive: true })) {
        if (!isPotion(plant.codename)) targets.set(plant.id, plant);
      }
    }
    this.log(`pirate cannon: ${cells.map(cell => cell.join(',')).join(' ')}; ${targets.size} plants in range`);
    this.visual({ handler: 'bombardment', cells });
    for (const plant of targets.values()) {
      try {
        if (!plant.isAlive()) continue;
        const result = plant.damage(damage, { flash: true });
        if (result?.ok === false) this.log(`pirate cannon damage ${plant.id}: ${result.reason}`);
      } catch (e) { this.log('pirate cannon damage: ' + e.message); }
    }
    return { ok: true };
  }

  // Cheap zombies of the world (no gargantuars) for the raised dead.
  raisedPool() {
    const zs = (this.world?.zombies || []).filter(z => z.enabled && z.cost <= 125 && this.engine.supportsZombie?.(z.type) !== false);
    return zs.length ? zs.map(z => z.type) : ['tutorial'];
  }

  snapshots(kind) {
    return this.ctx.entities.list({ kind, alive: true }).map(handle => handle.snapshot());
  }

  tombsOfType(type) {
    return this.engine.listTombs?.(type) ?? this.snapshots('tomb').filter(t => t.codename === type);
  }

  async necromancy(card) {
    const type = card.type || 'gravestone_egypt';
    const minCol = (Number.isFinite(card.param) ? card.param : 3) + 1;
    const cells = this.pick(this.freeCells(minCol, this.tombsOfType(type)), 3);
    if (!cells.length) return { ok: false, reason: 'no-target' };
    await this.engine.spawnGravestones?.(cells, type);
    const tombAt = (t, c) => t.laneIndex === c.lane && t.columnIndex === c.col;
    const placed = this.tombsOfType(type);
    for (const c of cells.filter(c => !placed.some(t => tombAt(t, c)))) {
      try { await this.ctx.spawns.spawn({ kind: 'tomb', type, at: { laneIndex: c.lane, columnIndex: c.col } }); }
      catch (e) { this.log('tomb spawn failed: ' + e.message); }
    }
    const tombs = this.tombsOfType(type);
    if (!tombs.length) return { ok: false, reason: 'spawn-failed' };
    const pool = this.raisedPool();
    const types = tombs.map(() => pool[Math.floor(this.random() * pool.length)]);
    const before = new Set(this.snapshots('zombie').map(z => z.id));
    await this.engine.raiseDead?.(type, types);
    const raised = this.snapshots('zombie').filter(z => !before.has(z.id));
    let count = 0;
    for (const [i, t] of tombs.entries()) {
      const at = { laneIndex: t.laneIndex, columnIndex: t.columnIndex };
      if (raised.some(z => tombAt(z, { lane: at.laneIndex, col: at.columnIndex }))) {
        count++;
        continue;
      }
      try { if ((await this.ctx.spawns.spawn({ kind: 'zombie', type: types[i], at })).ok) count++; }
      catch (e) { this.log('raise dead spawn failed: ' + e.message); }
    }
    this.log(`raise dead: ${raised.length} native, ${count}/${tombs.length} tombs raised`);
    // A placed grave is already an effect even if a tile later refuses a zombie.
    return { ok: count > 0 || cells.some(c => tombs.some(t => tombAt(t, c))), tombs: tombs.length, reason: 'spawn-failed' };
  }

  async potion(card, lane, col) {
    const native = this.engine.hasPlantInCell?.(lane, col);
    if (native || this.ctx.entities.listInCell(lane, col, { kind: 'plant', alive: true }).length) {
      return { ok: false, reason: 'occupied' };
    }
    const r = await this.ctx.spawns.spawn({ kind: 'plant', type: card.type, at: { laneIndex: lane, columnIndex: col } });
    return r.ok ? { ok: true } : { ok: false, reason: 'spawn-failed' };
  }
}
