import { LANES } from '../mod/src/match/economy.js';
import { fogTiles } from '../mod/src/game/items.js';

const PLANTS = {
  sunflower: { cost: 50, hp: 300, cooldown: 5, interval: 9 },
  peashooter: { cost: 100, hp: 300, cooldown: 4, interval: 1.4 },
  wallnut: { cost: 50, hp: 1200, cooldown: 15 },
};
const key = (lane, col) => lane * 9 + col;
const gargantuar = type => type.includes('gargantuar');
const torch = type => type === 'explorer' || type === 'kongfu_torch';
// Egyptian Explorer reached a Wall-nut 1.62 cells away in the native 0.16.27 level.
const EGYPT_TORCH_REACH = 1.65;
const HOUSE_X = -.7;
const MOWER_START_X = -.98;
const MOWER_REACH = .42;
const MOWER_SPEED = 3.5 * 60 / 68;
const MOWER_WINDUP = .25;
const DEFAULT_SUN_VALUE = 50;

// The CLI peer has no game process: it runs a small authoritative lawn and sends regular game snapshots.
export function createBotLawn(world) {
  const entities = new Map(), plants = new Map(), drops = [];
  const watches = new Set(), deathWatches = new Set(), stateWatches = new Set();
  const plantDefeats = new Set(), mowerImpacts = new Set();
  const ticks = new Set(), intervals = new Set(), availableAt = new Map();
  const mowers = Array(LANES).fill(!!world.rules.lawnmower);
  const movingMowers = Array(LANES).fill(null);
  const basicType = world.zombies.find(card => card.enabled)?.type;
  const ordinaryTypes = new Set([basicType, ...['armor1', 'armor2', 'armor3', 'armor4', 'flag'].map(suffix => basicType + '_' + suffix),
    world.id + '_imp']);
  const supportsZombie = type => ordinaryTypes.has(type) || gargantuar(type) || torch(type);
  let fog = [];
  let seq = 0, sunSeq = 0, t = 0, sun = 0, sunCollected = 0, nextAction = 0, skyAt = 6, ended = false;
  const snapshot = e => ({
    id: e.id, kind: e.kind, codename: e.type, laneIndex: e.lane, columnIndex: e.col,
    position: { x: e.x }, team: e.kind, alive: entities.has(e.id),
    // Simulated zombie health is for combat only. The client draws its native armor at native health.
    health: e.kind === 'zombie' ? null : { totalCurrent: e.hp, totalMax: e.maxHp },
  });
  const handle = e => ({
    id: e.id, kind: e.kind, snapshot: () => snapshot(e), isAlive: () => entities.has(e.id),
    damage: amount => {
      e.hp = Math.max(0, e.hp - amount);
      if (e.hp === 0) remove(e);
      return { ok: true };
    },
    moveToCell: (lane, col) => { e.lane = lane; e.col = col; e.x = col; return true; },
    eliminate: () => { remove(e); return { ok: true }; },
  });
  const list = ({ kind, kinds = kind ? [kind] : null, alive = true } = {}) =>
    alive ? [...entities.values()].filter(e => !kinds || kinds.includes(e.kind)).map(handle) : [];

  function add(kind, type, lane, col) {
    const hp = kind === 'zombie'
      ? (/gargantuar|mech|zomboss/i.test(type) ? 1100 : /armor[2-4]|bucket|brick/i.test(type) ? 530 : /armor1|cone/i.test(type) ? 360 : 190)
      : (PLANTS[type]?.hp ?? 300);
    const e = { id: `bot:${++seq}`, kind, type, lane, col, x: col, hp, maxHp: hp, next: t + 4, pose: 'idle' };
    entities.set(e.id, e);
    if (kind === 'plant') plants.set(key(lane, col), e);
    for (const w of watches) {
      if (w.kind === kind) w.fn({ type: 'added', handle: handle(e), current: snapshot(e) });
    }
    return e;
  }

  function remove(e, source = null, effect = null) {
    if (!entities.has(e.id)) return;
    const before = snapshot(e);
    entities.delete(e.id);
    if (e.kind === 'plant') plants.delete(key(e.lane, e.col));
    for (const fn of deathWatches) fn({ before, target: handle(e), source: source?.kind ? { team: source.kind } : source });
    if (effect && e.kind === 'plant') {
      for (const fn of plantDefeats) fn(e.id, effect, source?.id, source && [source.lane, source.x]);
    }
    for (const w of watches) {
      if (w.kind === e.kind) w.fn({ type: 'removed', handle: handle(e), previous: before });
    }
  }

  function lose() {
    ended = true;
    for (const fn of stateWatches) fn({ current: { phase: 'lost', outcome: 'lost' } });
  }

  function subscribe(set, fn) {
    set.add(fn);
    return () => set.delete(fn);
  }
  function plant(type, lane, col) {
    const p = PLANTS[type];
    if (sun < p.cost || t < (availableAt.get(type) ?? 0) || plants.has(key(lane, col))) return false;
    if (col < 0 || col > Math.min(8, world.rules.plant_max_col)) return false;
    sun -= p.cost;
    availableAt.set(type, t + p.cooldown);
    add('plant', type, lane, col);
    return true;
  }

  function choosePlant(rows) {
    function firstFree(type, lane, cols) {
      return cols.some(col => plant(type, lane, col));
    }
    const defended = lane => [...plants.values()].some(p => p.lane === lane && p.type === 'peashooter');
    const threatened = rows.map((row, lane) => ({ lane, front: row[0] })).filter(r => r.front)
      .sort((a, b) => a.front.x - b.front.x);
    for (const { lane, front } of threatened) {
      const ahead = Math.ceil(front.x) - 1;
      if (!defended(lane) && firstFree('peashooter', lane, [1, 2, 0, 3].filter(col => col <= ahead))) return;
      if (front.x < 5 && ahead >= 2 && firstFree('wallnut', lane, [ahead, ahead - 1].filter(col => col >= 2))) return;
    }
    const flowers = [...plants.values()].filter(p => p.type === 'sunflower');
    if (flowers.length < 6) {
      for (const col of [0, 1]) {
        for (let lane = 0; lane < LANES; lane++) {
          if ((rows[lane][0]?.x ?? 9) > col + 1 && plant('sunflower', lane, col)) return;
        }
      }
    }
    for (const { lane, front } of threatened) {
      if (firstFree('peashooter', lane, [2, 3, 1, 0].filter(col => col < front.x))) return;
    }
  }

  function attackPlant(z, plant, dt) {
    if (z.smash) {
      if (t >= z.smash.hitAt && !z.smash.hit) {
        z.smash.hit = true;
        remove(z.smash.target, z, 'smash');
      }
      if (t < z.smash.endAt) return true;
      z.smash = null;
    }
    if (torch(z.type)) {
      const reach = z.type === 'explorer' ? EGYPT_TORCH_REACH : .85;
      for (const target of plants.values()) {
        const distance = z.x - target.x;
        if (target.lane === z.lane && PLANTS[target.type] && distance >= 0 && distance <= reach) remove(target, z, 'burn');
      }
      return false;
    }
    if (!plant || !entities.has(plant.id) || !PLANTS[plant.type] || z.x - plant.x >= .43) return false;
    if (gargantuar(z.type)) {
      z.pose = 'idle';
      z.smash = { target: plant, start: t, hitAt: t + 1.25, endAt: t + 3, hit: false };
    } else {
      z.pose = 'eat';
      plant.hp -= 90 * dt;
      if (plant.hp <= 0) remove(plant, z);
    }
    return true;
  }

  function checkLane(lane, row, dt) {
    const front = row.find(z => z.x <= HOUSE_X && entities.has(z.id));
    if (front && mowers[lane]) {
      mowers[lane] = false;
      movingMowers[lane] = { x: MOWER_START_X, moveAt: t + MOWER_WINDUP };
    }
    const mower = movingMowers[lane];
    if (mower) {
      const moving = t >= mower.moveAt;
      const from = mower.x;
      mower.x += Math.min(dt, Math.max(0, t - mower.moveAt)) * MOWER_SPEED;
      for (const z of row) {
        if (z.x < from - MOWER_REACH || z.x > mower.x + MOWER_REACH || !entities.has(z.id)) continue;
        const contactX = Math.max(from, z.x - MOWER_REACH);
        for (const hit of mowerImpacts) hit(z.id, [lane, z.x], [contactX, moving], moving);
        remove(z, { team: 'plant' });
      }
      if (mower.x > 10) movingMowers[lane] = null;
    }
    if (front && entities.has(front.id)) lose();
  }

  function dropSun(col, lane, fromSky) {
    const airTime = fromSky ? 2.7 : .55;
    const collectAt = fromSky ? skyAt + .8 : t + .8;
    drops.push({ id: ++sunSeq, col, lane, fromSky, value: DEFAULT_SUN_VALUE, start: t, airTime, collectAt });
  }

  function sunSnapshot() {
    return drops.map(drop => {
      const progress = Math.min(1, (t - drop.start) / drop.airTime);
      const height = drop.fromSky ? 7 * (1 - progress) : (1 - progress) * (.4 + 2 * progress);
      return [drop.id, drop.col, drop.lane, Math.round(height * 1000) / 1000, drop.value];
    });
  }

  function step(dt) {
    if (ended || !(dt > 0)) return;
    t += dt;
    if (!world.rules.night && t >= skyAt - 2.5) {
      const index = Math.round((skyAt - 6) / 7);
      dropSun(2 + index % 5, 1 + index % 3, true);
      skyAt += 7;
    }
    for (let i = drops.length - 1; i >= 0; i--) {
      if (drops[i].collectAt > t) continue;
      const [{ value }] = drops.splice(i, 1);
      sun += value;
      sunCollected += value;
    }
    const rows = Array.from({ length: LANES }, () => []);
    for (const e of entities.values()) if (e.kind === 'zombie') rows[e.lane].push(e);
    for (const row of rows) row.sort((a, b) => a.x - b.x);
    if (t >= nextAction) {
      choosePlant(rows);
      nextAction = t + .7;
    }
    for (const p of plants.values()) {
      if (p.next > t) continue;
      if (p.type === 'sunflower') {
        dropSun(p.col, p.lane, false);
        p.next = t + PLANTS.sunflower.interval;
      } else if (p.type === 'peashooter') {
        const target = rows[p.lane].find(z => z.x > p.x && entities.has(z.id));
        if (target) {
          target.hp -= 25;
          if (target.hp <= 0) remove(target, { team: 'plant' });
          p.next = t + PLANTS.peashooter.interval;
        }
      }
    }
    for (const [lane, row] of rows.entries()) {
      for (const z of row) {
        if (!entities.has(z.id)) continue;
        const p = plants.get(key(z.lane, Math.floor(z.x)));
        if (attackPlant(z, p, dt)) continue;
        z.pose = 'walk';
        z.x -= (/imp|flag|runner/i.test(z.type) ? .38 : .26) * dt;
        z.col = Math.round(z.x);
      }
      checkLane(lane, row, dt);
      if (ended) return;
    }
    for (const fn of ticks) fn({ deltaSeconds: dt, paused: false });
    for (const interval of intervals) {
      interval.elapsed += dt * 1000;
      if (interval.elapsed >= interval.ms) {
        interval.elapsed %= interval.ms;
        interval.fn();
      }
    }
  }

  const ctx = {
    clock: { onTick: fn => subscribe(ticks, fn) },
    runtime: { setInterval: (fn, ms) => subscribe(intervals, { fn, ms, elapsed: 0 }) },
    game: { watchState: fn => subscribe(stateWatches, fn) },
    player: { setSun: value => { sun = value; } },
    plants: { getProps: type => ({ SunCost: PLANTS[type]?.cost ?? 0 }) },
    entities: {
      list,
      listInCell: (lane, col, query) => list(query).filter(h => {
        const e = entities.get(h.id);
        return e.lane === lane && e.col === col;
      }),
      watch: ({ kind }, fn) => subscribe(watches, { kind, fn }),
      watchDeath: fn => subscribe(deathWatches, fn),
    },
    spawns: { async spawn({ kind, type, at: { laneIndex, columnIndex } }) {
      if (kind === 'zombie' && !supportsZombie(type)) return { ok: false, reason: 'native-zombie-required', entities: [] };
      if (kind === 'plant' && plants.has(key(laneIndex, columnIndex))) return { ok: false, reason: 'occupied' };
      return { ok: true, entities: [handle(add(kind, type, laneIndex, columnIndex))] };
    } },
  };
  const engine = {
    supportsZombie,
    setFogColumns(columns) {
      const tiles = fogTiles(columns);
      if (!tiles) return false;
      fog = tiles;
      return true;
    },
    fogSnapshot: () => fog,
    forceWin: () => true, forceLose: () => true,
    mowerLanes: () => [...mowers], mowerCount: () => mowers.filter(Boolean).length,
    watchMowers(fn) {
      return {
        snapshot: () => movingMowers.map(mower => mower && [mower.x, t >= mower.moveAt]),
        close: subscribe(mowerImpacts, fn),
      };
    },
    watchPlantDefeats: fn => subscribe(plantDefeats, fn),
    watchSunDrops: () => ({ snapshot: sunSnapshot }),
    zombieFrame(id, _lane, x) {
      const zombie = entities.get(id);
      const attack = zombie?.smash;
      return {
        boardX: x,
        pose: zombie?.pose,
        animation: attack ? ['Smash', Math.round(attack.start * 1000), 1,
          Math.min(1, (t - attack.start) / (attack.endAt - attack.start)), 1] : undefined,
        ignited: zombie && torch(zombie.type) ? true : undefined,
      };
    },
    spawnDinosaur: async () => false,
  };
  return { ctx, engine, step, get sun() { return sun; }, get sunCollected() { return sunCollected; } };
}
