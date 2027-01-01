import { LANES, LAST_LAWN_COL, onLawn } from '../mod/src/match/economy.js';
import { BRONZE_TYPES, fogTiles, GOLD_RUSH_TYPES, isPotion, PIRATE_LANDING_WAVE } from '../mod/src/game/items.js';
import { WIND_SPEED } from '../mod/src/game/sky.js';
import { CART_HP, CART_START, WALK_SPEED } from '../mod/src/game/minecart.js';
import { TRANSPORT, TRANSPORT_HP, PARATROOPER, HOVER_COL, transportX } from '../mod/src/game/skyRaid.js';
import { POLAR_RATE, POLAR_WALK, POLAR_FIRE_POWER } from '../mod/src/game/polarDomain.js';
import { absorbFrost, FROST_HP } from '../mod/src/game/frostArmor.js';
import { ICEBLOCK_TYPE, WIND_ROW_GAP, SNOWSTORM_COUNT, SNOWSTORM_DELAY, SNOWSTORM_FIRST_COL, SNOWSTORM_END_COL } from '../mod/src/game/iceage.js';
import { FIRST_WATER_COL } from '../mod/src/game/beach.js';
import { OCTOPUS_TYPE, OCTOPUS_HP } from '../mod/src/game/octopus.js';
import { IDOL_HP } from '../shared/sunPlunder.js';
import { CRISIS_FACTOR, isMechanicalType } from '../mod/src/game/future.js';
import { PARTY } from '../mod/src/game/eighties.js';
import { BOOST_FACTOR } from '../mod/src/game/nativeBoost.js';
import { CHI_DISTANCE, CHI_START, CHI_STEP, RACK_TYPES } from '../mod/src/game/kongfu.js';

const PLANTS = {
  sunflower: { cost: 50, hp: 300, cooldown: 5, interval: 9 },
  peashooter: { cost: 100, hp: 300, cooldown: 4, interval: 1.4 },
  firepeashooter: { hp: 300, interval: 1.4, fire: true },
  skyshooter: { cost: 100, hp: 300, cooldown: 4, interval: 1.4 },
  wallnut: { cost: 50, hp: 1200, cooldown: 15 },
  lilypad: { cost: 25, hp: 300, cooldown: 5 },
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
const ICEBLOCK_HP = 600;
// GE starts a new row every half second. Both blasts hit the same tile
// together, starting on the right after two 150 ms steps.
const WIND_TILES = Array.from({ length: LANES }, (_, lane) =>
  Array.from({ length: LAST_LAWN_COL + 1 }, (_, offset) =>
    ({ lane, col: LAST_LAWN_COL - offset, delay: lane * WIND_ROW_GAP + .15 * (offset + 2) }))
).flat().sort((a, b) => a.delay - b.delay);

// The CLI peer has no game process: it runs a small authoritative lawn and sends regular game snapshots.
export function createBotLawn(world) {
  const entities = new Map(), plants = new Map(), drops = [];
  const pads = new Map();
  const water = col => world.id === 'beach' && col >= FIRST_WATER_COL && col <= LAST_LAWN_COL;
  const topPlant = tile => plants.get(tile) ?? pads.get(tile);
  const racks = new Map(), bindings = new Map(), holes = [];
  const snowstorms = [], winds = [];
  const bound = p => bindings.has(key(p.lane, p.col));
  let absorbSun;
  const canBindOctopus = (lane, col) => {
    const p = topPlant(key(lane, col));
    return onLawn(lane, col) && !!p && !bound(p) && !isPotion(p.type);
  };
  const freeCell = (lane, col) => !plants.has(key(lane, col)) && !racks.has(key(lane, col)) && !bindings.has(key(lane, col));
  const canPlaceWeaponRack = (lane, col) => onLawn(lane, col) && !racks.has(key(lane, col)) &&
    !(plants.get(key(lane, col))?.landing > t);
  const peas = [], hits = [];
  let intercept;
  const watches = new Set(), deathWatches = new Set(), stateWatches = new Set();
  const plantDefeats = new Set(), mowerImpacts = new Set();
  const ticks = new Set(), intervals = new Set(), availableAt = new Map();
  const mowers = Array(LANES).fill(!!world.rules.lawnmower);
  const movingMowers = Array(LANES).fill(null);
  const basicType = world.zombies.find(card => card.enabled)?.type;
  const ordinaryTypes = new Set([basicType, ...['armor1', 'armor2', 'armor3', 'armor4', 'flag'].map(suffix => basicType + '_' + suffix),
    world.id + '_imp']);
  const future = world.id === 'future';
  const simulatedTypes = new Set(['beach', 'eighties'].includes(world.id) ? world.zombies.map(card => card.type) : []);
  const supportsZombie = type => ordinaryTypes.has(type) || gargantuar(type) || torch(type) ||
    simulatedTypes.has(type) || (future && isMechanicalType(type));
  // Allow summoned waves to be tested with basic movement. Individual cards still
  // require native abilities and are checked via supportsZombie before spawning.
  const summonTypes = new Set({ cowboy: GOLD_RUSH_TYPES, pirate: PIRATE_LANDING_WAVE, kongfu: BRONZE_TYPES }[world.id]);
  const sky = world.id === 'sky';
  const shooter = sky ? 'skyshooter' : 'peashooter';
  let polar = false;
  let windy = false;
  let crisis = false;
  let party = null;
  const mechFactor = e => crisis && e.kind === 'zombie' && isMechanicalType(e.type) ? CRISIS_FACTOR : 1;
  const healthFactor = e => party && e.kind === 'zombie' ? BOOST_FACTOR : mechFactor(e);
  const attackRate = z => party ? party.rate ?? BOOST_FACTOR : mechFactor(z);
  const incoming = e => party && e.kind === 'zombie' && !e.hologram ? party.incoming ?? 1 : 1 / mechFactor(e);
  function setParty(stats) {
    if (party === stats) return;
    party = stats;
    for (const z of entities.values()) {
      if (z.kind !== 'zombie' || z.hologram) continue;
      const factor = stats ? BOOST_FACTOR : 1 / BOOST_FACTOR;
      z.hp *= factor;
      z.maxHp *= factor;
    }
  }
  function setCrisis(active) {
    if (active === crisis) return;
    crisis = active;
    for (const e of entities.values()) {
      if (e.kind !== 'zombie' || !isMechanicalType(e.type)) continue;
      e.hp = active ? e.hp * CRISIS_FACTOR : e.hp / CRISIS_FACTOR;
      e.maxHp = active ? e.maxHp * CRISIS_FACTOR : e.maxHp / CRISIS_FACTOR;
    }
  }
  const teamOf = e => isPotion(e.type) ? 'zombie' : e.kind === 'plant' || e.kind === 'zombie' ? e.kind : 'neutral';
  let fog = [];
  let seq = 0, sunSeq = 0, t = 0, sun = 0, sunCollected = 0, nextAction = 0, skyAt = 6, ended = false;
  const snapshot = e => ({
    id: e.id, kind: e.kind, codename: e.type, laneIndex: e.lane, columnIndex: e.col,
    position: { x: e.x }, team: teamOf(e), alive: entities.has(e.id),
    // Simulated zombie health is for combat only. The client draws its native armor at native health.
    health: e.kind === 'zombie' && e.type !== TRANSPORT ? null : { totalCurrent: e.hp, totalMax: e.maxHp },
  });
  const handle = e => ({
    id: e.id, kind: e.kind, codename: e.type, team: teamOf(e),
    snapshot: () => snapshot(e), isAlive: () => entities.has(e.id),
    damage: (amount, options) => {
      if (e.inCart) return { ok: true };
      const type = options?.damageType;
      const fire = type === 'fire' || type === 1;
      if (e.type === ICEBLOCK_TYPE && fire) amount *= 3;
      const overflow = absorbFrost(e.frost, amount * incoming(e), fire);
      e.hp = Math.max(0, e.hp - overflow);
      if (e.hp === 0) remove(e);
      return { ok: true };
    },
    moveToCell: (lane, col) => { e.lane = lane; e.col = col; e.x = col; return true; },
    eliminate: () => { remove(e); return { ok: true }; },
  });
  const list = ({ kind, kinds, team, teams, alive = true } = {}) => {
    const allowedKinds = kinds ?? (kind == null ? null : [kind].flat());
    const allowedTeams = teams ?? (team == null ? null : [team].flat());
    if (!alive) return [];
    return [...entities.values()].filter(e => (!allowedKinds || allowedKinds.includes(e.kind))
      && (!allowedTeams || allowedTeams.includes(teamOf(e)))).map(handle);
  };

  function add(kind, type, lane, col) {
    const hp = kind === 'zombie'
      ? (/gargantuar|mech|zomboss/i.test(type) ? 1100 : /armor[2-4]|bucket|brick/i.test(type) ? 530 : /armor1|cone/i.test(type) ? 360 : 190)
      : type === ICEBLOCK_TYPE ? ICEBLOCK_HP : type === OCTOPUS_TYPE ? OCTOPUS_HP : (PLANTS[type]?.hp ?? (RACK_TYPES.includes(type) ? 800 : 300));
    const e = { id: `bot:${++seq}`, kind, type, lane, col, x: col, next: t + 4, pose: 'idle' };
    e.hp = e.maxHp = hp * healthFactor(e);
    if (windy && type === 'skyshooter') e.dizzy = true;
    entities.set(e.id, e);
    if (kind === 'plant') (type === 'lilypad' ? pads : plants).set(key(lane, col), e);
    if (kind === 'tomb' && RACK_TYPES.includes(type)) racks.set(key(lane, col), e);
    if (kind === 'tomb' && (type === OCTOPUS_TYPE || type === ICEBLOCK_TYPE || type === 'sun_plunder')) bindings.set(key(lane, col), e);
    for (const w of watches) {
      if (w.kind === kind) w.fn({ type: 'added', handle: handle(e), current: snapshot(e) });
    }
    return e;
  }

  function remove(e, source = null, effect = null, direction) {
    if (!entities.has(e.id)) return;
    const before = snapshot(e);
    entities.delete(e.id);
    if (e.kind === 'plant') (e.type === 'lilypad' ? pads : plants).delete(key(e.lane, e.col));
    if (e.kind === 'tomb') (RACK_TYPES.includes(e.type) ? racks : bindings).delete(key(e.lane, e.col));
    if (effect && e.kind === 'plant') {
      for (const fn of plantDefeats) fn(e.id, effect, source?.id, source && [source.lane, source.x], undefined, direction);
    }
    for (const fn of deathWatches) fn({ before, target: handle(e), source: source?.kind ? { team: source.kind } : source });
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
    if (sky && col >= 3 && type !== shooter) return false;
    if (sun < p.cost || t < (availableAt.get(type) ?? 0) || !freeCell(lane, col)) return false;
    if (col < 0 || col > Math.min(8, world.rules.plant_max_col)) return false;
    // Buy the support first so both spawn events and reconnect snapshots
    // describe a valid stack. A surviving pad can support another plant.
    if (water(col) && !pads.has(key(lane, col))) {
      if (sun < p.cost + PLANTS.lilypad.cost || t < (availableAt.get('lilypad') ?? 0)) return false;
      sun -= PLANTS.lilypad.cost;
      availableAt.set('lilypad', t + PLANTS.lilypad.cooldown);
      add('plant', 'lilypad', lane, col);
    }
    sun -= p.cost;
    availableAt.set(type, t + p.cooldown);
    add('plant', type, lane, col);
    return true;
  }

  function choosePlant(rows) {
    function firstFree(type, lane, cols) {
      return cols.some(col => plant(type, lane, col));
    }
    const defended = lane => [...plants.values()].some(p => p.lane === lane && p.type === shooter);
    const threatened = rows.map((row, lane) => ({ lane, front: row[0] })).filter(r => r.front)
      .sort((a, b) => a.front.x - b.front.x);
    for (const { lane, front } of threatened) {
      const ahead = Math.ceil(front.x) - 1;
      const cols = sky ? [3, 2, 1, 0] : [1, 2, 0, 3];
      if (!defended(lane) && firstFree(shooter, lane, cols.filter(col => col <= ahead))) return;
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
      if (firstFree(shooter, lane, [2, 3, 1, 0].filter(col => col < front.x))) return;
    }
  }

  function attackPlant(z, plant, dt) {
    const rate = attackRate(z);
    if (z.smash) {
      z.smash.age += dt * rate;
      if (z.smash.age >= 1.25 && !z.smash.hit) {
        z.smash.hit = true;
        if (!bound(z.smash.target)) remove(z.smash.target, z, 'smash');
      }
      if (z.smash.age < 3) return true;
      z.smash = null;
    }
    if (torch(z.type)) {
      const reach = z.type === 'explorer' ? EGYPT_TORCH_REACH : .85;
      for (const target of plants.values()) {
        const distance = z.x - target.x;
        if (target.lane === z.lane && PLANTS[target.type] && !bound(target) && distance >= 0 && distance <= reach) remove(target, z, 'burn');
      }
      return false;
    }
    if (!plant || plant.dizzy || bound(plant) || !entities.has(plant.id) || !PLANTS[plant.type] || z.x - plant.x >= .43) return false;
    if (z.hologram) {
      z.pose = 'eat';
    } else if (gargantuar(z.type)) {
      z.pose = 'idle';
      z.smash = { target: plant, start: t, age: 0, hit: false };
    } else {
      z.pose = 'eat';
      const power = party ? party.power ?? BOOST_FACTOR : rate;
      plant.hp -= (90 * power) * (dt * rate);
      if (plant.hp <= 0) remove(plant, z);
    }
    return true;
  }

  // Reserve the destination immediately, as native leapTo does.
  function advanceHoles() {
    for (const hole of holes) {
      while (hole.steps && hole.next <= t) {
        for (const p of [...plants.values()].sort((a, b) => b.col - a.col)) {
          if (p.landing > hole.next) continue;
          if (!hole.limit.has(p)) hole.limit.set(p, p.col + CHI_DISTANCE);
          const col = p.col + 1;
          if (col > hole.limit.get(p)) continue;
          if (col > LAST_LAWN_COL) { remove(p, null, 'chiHole'); continue; }
          if (racks.has(key(p.lane, col))) { remove(p, null, 'throwAway', 1); continue; }
          if (plants.has(key(p.lane, col))) continue;
          plants.delete(key(p.lane, p.col));
          p.landing = hole.next + (col - p.col) * CHI_STEP;
          p.x = p.col = col;
          plants.set(key(p.lane, col), p);
        }
        hole.steps--;
        hole.next += CHI_STEP;
      }
    }
    while (holes.length && !holes[0].steps) holes.shift();
  }

  function pickUpRack(z) {
    if (!/^kongfu(?:_armor[124])?$/.test(z.type) || z.helmet || z.col < 0 || z.col > 8) return false;
    const rack = racks.get(key(z.lane, z.col));
    if (!rack) return false;
    remove(rack);
    if (rack.type === 'kongfu_rack_helmet') {
      z.helmet = 1600;
      return false;
    }
    remove(z);
    const armed = add('zombie', rack.type.replace('_rack_', '_'), z.lane, z.col);
    armed.x = z.x;
    return true;
  }

  function checkLane(lane, row, dt) {
    const front = row.find(z => !z.hologram && z.x <= HOUSE_X && entities.has(z.id));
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

  function dropSun(col, lane, fromSky, value = DEFAULT_SUN_VALUE) {
    absorbSun?.(value, col, lane - (fromSky ? 7 : .4), remainder => { value = remainder; });
    if (!value) return;
    const airTime = fromSky ? 2.7 : .55;
    const collectAt = fromSky ? skyAt + .8 : t + .8;
    drops.push({ id: ++sunSeq, col, lane, fromSky, value, start: t, airTime, collectAt });
  }

  function sunSnapshot() {
    return drops.map(drop => {
      const progress = Math.min(1, (t - drop.start) / drop.airTime);
      const height = drop.fromSky ? 7 * (1 - progress) : (1 - progress) * (.4 + 2 * progress);
      return [drop.id, drop.col, drop.lane, Math.round(height * 1000) / 1000, drop.value];
    });
  }

  const peaFrame = p => [p.id, p.fire ? 'pea_flame_yellow' : 'pea', p.lane, p.x, .31, 0, .42, .42, 'Idle'];
  function advancePeas(rows, dt) {
    for (let i = peas.length - 1; i >= 0; i--) {
      const pea = peas[i];
      const next = pea.x + dt * 7;
      const target = rows[pea.lane].find(z => !z.inCart && z.x >= pea.x - (z.cart ? .55 : .25) &&
        z.x <= next + (z.cart ? .55 : .25) && entities.has(z.id));
      const shield = intercept?.(pea.lane, pea.x, next, pea.damage, edge => target && target.x - (target.cart ? .55 : .25) < edge);
      if (shield != null) {
        pea.x = shield;
        hits.push([...peaFrame(pea), true]);
        peas.splice(i, 1);
        continue;
      }
      if (target) {
        pea.x = target.x;
        hits.push([...peaFrame(pea), true]);
        const melt = target.type === ICEBLOCK_TYPE && pea.fire ? 3 : 1;
        const damage = absorbFrost(target.frost, pea.damage * melt * incoming(target), pea.fire);
        const blocked = Math.min(target.helmet || 0, damage);
        if (blocked) target.helmet -= blocked;
        target.hp -= damage - blocked;
        if (target.hp <= 0) remove(target, { team: 'plant' });
      }
      if (target || next > 9) peas.splice(i, 1);
      else pea.x = next;
    }
  }

  function advanceWinds() {
    for (let i = winds.length - 1; i >= 0; i--) {
      const wave = winds[i];
      while (!wave.signal.aborted && wave.next < WIND_TILES.length && t + 1e-8 >= wave.at + WIND_TILES[wave.next].delay) {
        const { lane, col } = WIND_TILES[wave.next++];
        const tile = key(lane, col);
        const block = bindings.get(tile);
        if (block?.type === ICEBLOCK_TYPE) block.hp = block.maxHp;
        else if (!block && !racks.has(tile) && plants.has(tile) && !PLANTS[plants.get(tile).type]?.fire) {
          add('tomb', ICEBLOCK_TYPE, lane, col);
        }
      }
      if (wave.signal.aborted || wave.next === WIND_TILES.length) winds.splice(i, 1);
    }
  }

  // Without a level controller, approximate GE's least-health lane selection
  // and its three-second slide plus one second at rest.
  function advanceSnowstorms() {
    while (snowstorms.length && snowstorms[0].at <= t + 1e-8) {
      const { type, signal, announce, at } = snowstorms.shift();
      if (signal.aborted) continue;
      const health = Array(LANES).fill(0);
      for (const z of entities.values()) if (z.kind === 'zombie') health[z.lane] += z.hp;
      for (let i = 0; i < SNOWSTORM_COUNT; i++) {
        const least = Math.min(...health);
        const lanes = health.flatMap((hp, lane) => hp === least ? [lane] : []);
        const lane = lanes[Math.floor(Math.random() * lanes.length)];
        const col = SNOWSTORM_FIRST_COL + Math.floor(Math.random() * (SNOWSTORM_END_COL - SNOWSTORM_FIRST_COL));
        const z = add('zombie', type, lane, LAST_LAWN_COL);
        z.storm = { at, target: col + Math.random() * .6 - .3 };
        z.pose = 'snowstorm';
        health[lane] += z.hp;
        announce(z.id);
      }
    }
  }

  function step(dt) {
    if (ended || !(dt > 0)) return;
    t += dt;
    if (winds.length) advanceWinds();
    if (snowstorms.length) advanceSnowstorms();
    if (holes.length) advanceHoles();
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
    const targets = bindings.size ? rows.map(row => row.slice()) : rows;
    if (bindings.size) {
      for (const tomb of bindings.values()) targets[tomb.lane].push(tomb);
      for (const row of targets) row.sort((a, b) => a.x - b.x);
    }
    advancePeas(targets, dt);
    if (t >= nextAction) {
      choosePlant(rows);
      nextAction = t + .7;
    }
    for (const p of plants.values()) {
      if (p.chargeUntil <= t) delete p.charge;
      if (p.dizzy || bound(p) || p.charge === -2) { p.next += dt; continue; }
      if (p.charge === 0) p.next += dt / 2;
      if (polar && p.type === shooter) p.next += dt * (1 - POLAR_RATE);
      if (p.next > t) continue;
      if (p.type === 'sunflower') {
        dropSun(p.col, p.lane, false);
        p.next = t + PLANTS.sunflower.interval;
      } else if (p.type === shooter || PLANTS[p.type]?.fire) {
        const target = targets[p.lane].find(z => z.x > p.x && entities.has(z.id)
          && !fog.some(([lane, col]) => z.lane === lane && z.col === col));
        if (target) {
          p.shot = { id: ++seq, at: t };
          const fire = !!PLANTS[p.type].fire;
          const damage = 25 * (polar && fire ? POLAR_FIRE_POWER : 1);
          peas.push({ id: p.shot.id, lane: p.lane, x: p.x + .4, damage, fire });
          p.next = t + PLANTS[p.type].interval;
        }
      }
    }
    for (const [lane, row] of rows.entries()) {
      for (const z of row) {
        if (!entities.has(z.id) || z.type === TRANSPORT || z.cart || z.riding) continue;
        if (z.descent) {
          const age = t - z.descent.start;
          z.x = z.col + (HOVER_COL - z.col) * Math.max(0, 1 - age);
          if (age < 1) continue;
          delete z.descent;
        }
        if (z.storm) {
          const age = t - z.storm.at;
          z.x = z.storm.target + (LAST_LAWN_COL - z.storm.target) * Math.max(0, 1 - age / 3) ** 2;
          z.col = Math.round(z.x);
          if (age < 4) continue;
          delete z.storm;
        }
        if (racks.size && pickUpRack(z)) continue;
        const p = topPlant(key(z.lane, Math.floor(z.x)));
        if (attackPlant(z, p, dt)) continue;
        z.pose = 'walk';
        z.x -= (/imp|flag|runner/i.test(z.type) ? .38 : WALK_SPEED) * dt * (polar ? POLAR_WALK : 1) *
          (windy ? WIND_SPEED : 1) * (party?.walk ?? mechFactor(z));
        if (z.hologram) z.x = Math.max(0, z.x);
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
      if (kind === 'zombie' && !supportsZombie(type) && !summonTypes.has(type)) {
        return { ok: false, reason: 'native-zombie-required', entities: [] };
      }
      if (kind === 'plant' && !freeCell(laneIndex, columnIndex)) return { ok: false, reason: 'occupied' };
      if (kind === 'plant' && world.id === 'beach') {
        const supported = pads.has(key(laneIndex, columnIndex));
        if (type === 'lilypad' && (!water(columnIndex) || supported)) return { ok: false, reason: 'cell-unavailable' };
        if (water(columnIndex) && !supported && ['sunflower', 'peashooter', 'wallnut'].includes(type)) {
          return { ok: false, reason: 'cell-unavailable' };
        }
      }
      return { ok: true, entities: [handle(add(kind, type, laneIndex, columnIndex))] };
    } },
  };
  const engine = {
    supportsZombie,
    hologramSources: () => [...entities.values()].filter(e => e.kind === 'zombie' && !e.hologram),
    prepareHologram(hp) {
      let z;
      return {
        get id() { return z?.id; },
        mount(lane, x) {
          z = add('zombie', 'eighties', lane, Math.round(x));
          z.hologram = true;
          z.x = x;
          z.hp = z.maxHp = hp;
        },
        read: () => entities.has(z.id) ? { lane: z.lane, x: z.x, eating: z.pose === 'eat' } : null,
        close() { if (z) remove(z); },
      };
    },
    spawnMinecart(lane) {
      const cart = add('zombie', 'minecart', lane, LAST_LAWN_COL);
      cart.cart = true;
      cart.x = CART_START;
      cart.hp = cart.maxHp = CART_HP;
      return {
        id: cart.id, walkSpeed: WALK_SPEED,
        health: () => entities.has(cart.id) ? cart.hp : 0,
        move(x) { cart.x = x; cart.col = Math.round(x); },
        close() { remove(cart); },
      };
    },
    boardMinecart(id, lane) {
      const z = entities.get(id);
      if (!z || z.lane !== lane || z.cart || z.riding) return;
      z.riding = z.inCart = true;
      z.pose = 'idle';
      return {
        alive: () => entities.has(id),
        move(x, lift) { z.x = x; z.col = Math.round(x); z.lift = lift; },
        unload() { z.inCart = false; },
        close() { z.riding = z.inCart = false; delete z.lift; },
      };
    },
    minecartHit(_id, lane, col, damage) {
      const plant = topPlant(key(lane, col));
      if (plant) handle(plant).damage(damage);
      return true;
    },
    spawnSunIdol(lane, col, absorb) {
      if (!freeCell(lane, col)) return;
      const idol = add('tomb', 'sun_plunder', lane, col);
      idol.hp = idol.maxHp = IDOL_HP;
      absorbSun = absorb;
      return {
        health: () => entities.has(idol.id) ? idol.hp : 0,
        close() { absorbSun = null; remove(idol); },
        scatter(value) {
          for (let left = value; left > 0; left -= DEFAULT_SUN_VALUE) {
            dropSun(col, lane, false, Math.min(left, DEFAULT_SUN_VALUE));
          }
        },
      };
    },
    spawnSkyTransport(lane) {
      const ship = add('zombie', TRANSPORT, lane, HOVER_COL);
      ship.hp = ship.maxHp = TRANSPORT_HP;
      ship.x = transportX(0);
      ship.opened = -Infinity;
      return {
        id: ship.id,
        health: () => entities.has(ship.id) ? ship.hp : 0,
        move(x) { ship.x = x; },
        open() { ship.opened = t; },
        drop(col) {
          const imp = add('zombie', PARATROOPER, lane, col);
          imp.x = HOVER_COL;
          imp.descent = { start: t };
          return imp.id;
        },
        close: () => remove(ship),
      };
    },
    createFrostArmor: () => ({
      cast() {
        let equipped = false;
        for (const z of entities.values()) {
          if (z.kind !== 'zombie' || z.frost?.hp === FROST_HP) continue;
          z.frost = { hp: FROST_HP };
          equipped = true;
        }
        return equipped ? { ok: true, snapshot: true } : { ok: false, reason: 'no-target' };
      },
      hp: id => entities.get(id)?.frost?.hp,
      tick() {},
      close() { for (const z of entities.values()) delete z.frost; },
    }),
    startPolarDomain() {
      polar = true;
      return { close() { polar = false; } };
    },
    castSnowstorm(type, signal, announce) {
      if (!supportsZombie(type) || signal.aborted) return false;
      winds.push({ at: t, signal, next: 0 });
      snowstorms.push({ at: t + SNOWSTORM_DELAY, type, signal, announce });
      return true;
    },
    createMusicParty: () => ({
      start(jam) { setParty(PARTY[jam]); },
      update() {},
      heal(fraction) {
        for (const z of entities.values()) {
          if (z.kind === 'zombie' && !z.hologram) z.hp = Math.min(z.maxHp, z.hp + z.maxHp * fraction);
        }
      },
      close() { setParty(null); },
    }),
    createMechCrisis: () => ({
      start() { setCrisis(true); },
      update() {},
      end() { setCrisis(false); },
      close() { setCrisis(false); },
    }),
    startTurbulence() {
      return {
        update(active) {
          windy = active;
          const cells = [];
          for (const p of plants.values()) {
            if (active && p.type === 'skyshooter') p.dizzy = true;
            if (p.dizzy) cells.push([p.lane, p.col]);
          }
          return cells;
        },
        close() {
          windy = false;
          for (const p of plants.values()) p.dizzy = false;
        },
      };
    },
    // The CLI has no level controller. Exercise the visual path and charge
    // combinations on its single-layer board. Damage events require GE.
    castThunder(count) {
      const pick = pool => pool[Math.floor(Math.random() * pool.length)];
      const all = [...plants.values()];
      if (!all.length) return { ok: false, reason: 'no-target' };
      const charged = [], sign = pick([-1, 1]);
      const full = p => [0, 2, -2].includes(p.charge);
      let target = pick(all);
      while (target && charged.length < count) {
        charged.push(target);
        if (!full(target)) {
          target.charge = (target.charge ?? 0) + sign;
          target.chargeUntil = t + 60;
        }
        target = pick(all.filter(p => !charged.includes(p) && !full(p) &&
          Math.abs(p.lane - target.lane) <= 1 && Math.abs(p.col - target.col) <= 1));
      }
      const cells = charged.map(p => [p.lane, p.col]);
      return { ok: true, visual: { handler: 'thunder', sign, cells }, snapshot: true };
    },
    skyCharges: () => [...plants.values()].filter(p => p.charge != null).map(p => [p.lane, p.col, p.charge]),
    placeChiHole() {
      holes.push({ next: t + CHI_START, steps: CHI_DISTANCE, limit: new Map() });
      return true;
    },
    chiPlantFrame(id) {
      const p = entities.get(id);
      if (p?.landing > t) return { boardX: p.col - (p.landing - t) / CHI_STEP };
    },
    canBindOctopus,
    spawnOctopus(lane, col) {
      if (!canBindOctopus(lane, col)) return;
      const squid = handle(add('tomb', OCTOPUS_TYPE, lane, col));
      squid.hasPlants = () => !!topPlant(key(lane, col));
      return squid;
    },
    canPlaceWeaponRack,
    spawnWeaponRack(lane, col, type, replica = false) {
      if (!RACK_TYPES.includes(type) || !canPlaceWeaponRack(lane, col)) return;
      const plant = plants.get(key(lane, col));
      if (plant && replica) return;
      const rack = handle(add('tomb', type, lane, col));
      rack.ready = () => rack.isAlive() && plants.get(key(lane, col)) === plant;
      rack.commit = () => { if (plant) remove(plant, null, 'throwAway', -1); };
      return rack;
    },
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
    watchProjectiles: () => ({ snapshot: () => hits.splice(0).concat(peas.map(peaFrame)), close() {} }),
    plantAnimation(id) {
      const plant = entities.get(id);
      if (plant?.type !== shooter && !PLANTS[plant?.type]?.fire) return;
      if (plant.dizzy || bound(plant)) return ['Idle', 0, 0, 0, 0];
      const shot = plant.shot;
      const rate = polar && plant.type === shooter ? POLAR_RATE : 1;
      return shot && (t - shot.at) * rate < .5 ? ['Shoot', shot.id, 1, (t - shot.at) * 2 * rate, rate] : ['Idle', 0, 0, t % 1, rate];
    },
    interceptFlatShots(callback) {
      intercept = callback;
      return () => { intercept = null; };
    },
    zombieBoardX: (_id, _lane, x) => x,
    pushZombieLeft(id, lane, distance) {
      const z = entities.get(id);
      if (!z || z.lane !== lane) return false;
      z.x -= distance;
      z.col = Math.round(z.x);
      return true;
    },
    zombieFrame(id, _lane, x) {
      const zombie = entities.get(id);
      if (zombie?.lift != null) return { boardX: x, elevation: zombie.lift, pose: zombie.pose };
      if (zombie?.type === TRANSPORT) {
        const age = t - zombie.opened;
        return { boardX: x, elevation: .85, animation: age < .8
          ? ['Jump', Math.round(zombie.opened * 1000), 1, age / .8, 1] : ['Waiting', 0, 0, t % 1, 1] };
      }
      if (zombie?.descent) {
        const age = t - zombie.descent.start;
        return { boardX: x, elevation: .85 * (1 - age ** 2), animation: ['Parachute_Open', 0, 0, age, 1] };
      }
      const attack = zombie?.smash;
      return {
        boardX: x,
        crisisHp: zombie && healthFactor(zombie) > 1,
        pose: zombie?.pose,
        animation: attack ? ['Smash', Math.round(attack.start * 1000), 1,
          Math.min(1, attack.age / 3), attackRate(zombie)] : undefined,
        ignited: zombie && torch(zombie.type) ? true : undefined,
        knightHp: zombie?.helmet,
      };
    },
    spawnDinosaur: async () => false,
  };
  return { ctx, engine, step, get sun() { return sun; }, get sunCollected() { return sunCollected; } };
}
