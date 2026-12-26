import { LANES, LAST_LAWN_COL, onLawn } from '../match/economy.js';

// GE counts StartingWaveLocation from the zombie side. Only column 0 is dry.
export const BEACH_TIDE_COLUMNS = 8;
export const FIRST_WATER_COL = LAST_LAWN_COL + 1 - BEACH_TIDE_COLUMNS;

// Board coordinates are tile centres, from 0 to 8. Start and end beyond
// the outermost tiles so the curling lip enters and leaves the lawn.
export const SWEEP_SECONDS = 2.5;
export const SPLASH_SECONDS = 1;
export const TSUNAMI_SECONDS = SWEEP_SECONDS + SPLASH_SECONDS;
export const tsunamiFront = age => LAST_LAWN_COL + 1 - (LAST_LAWN_COL + 2) * age / SWEEP_SECONDS;
const onBoard = (lane, x) => Number.isInteger(lane) && lane >= 0 && lane < LANES &&
  Number.isFinite(x) && x >= -.5 && x <= LAST_LAWN_COL + .5;

// GE uses LivesInDeepWater for drowning. A snorkeller retains that ability
// while eating or walking on dry sand. The bot has no native property table.
const divers = new Set(['beach_snorkel', 'beach_octopus', 'beach_fisherman']);
function protectedType(type) {
  if (typeof type !== 'string') return false;
  const id = type.replace(/^RTID\(([^@]+)@.*\)$/, '$1');
  return divers.has(id) || /(?:^|_)gargantuar(?:_|$)|^(?:zomboss|kongfu_boss)/i.test(id);
}

const waterTags = new Set(['aquatic', 'deepAquatic', 'amphibious', 'aquavine', 'fly']);
const waterPlants = new Set(['tanglekelp', 'guacodile', 'seashroom', 'seashooter', 'seashooter_mgp',
  'lotorpedo', 'tallnut', 'aquavine', 'hollybarrierleaf', 'hollybarrierleafplantfood']);

function plantTags(ctx, unit, type) {
  if (unit?.TAGS) return unit.TAGS;
  try {
    const feature = ctx.plants?.getFeature?.(type);
    return (feature?.objdata ?? feature)?.TAGS ?? [];
  } catch { return []; }
}

// GP-Next may label both the handle and its snapshot as "entity". Only
// the single-kind query reliably identifies which pool supplied a unit.
function* waveTargets(entities, crossedColumn) {
  for (const kind of crossedColumn ? ['zombie', 'plant'] : ['zombie']) {
    const seen = new Set();
    for (const h of entities.list({ kind, alive: true })) {
      if (h.signal?.aborted || seen.has(h.id)) continue;
      seen.add(h.id);
      yield { kind, h };
    }
  }
}

export class Tsunami {
  constructor(start) {
    this.start = start;
    this.front = tsunamiFront(0);
    this.hits = [];
    this.previous = new Map();
    this.checked = new Map();
  }

  snapshot(now) {
    return { age: now - this.start, hits: this.hits.slice() };
  }

  tick(items) {
    const age = items.now() - this.start;
    this.hits = this.hits.filter(([t]) => age - t < SPLASH_SECONDS);
    if (this.front <= -1) return;
    const next = tsunamiFront(Math.min(SWEEP_SECONDS, age)) - 1e-8;
    // A long tick can cross several columns. Sample their live layers only
    // when crossed, so a plant placed in the wake is safe.
    const crossedColumn = Math.ceil(this.front) !== Math.ceil(next);
    const pads = new Set(), plants = [], positions = new Map();
    const { ctx, engine, log } = items;
    for (const { kind, h } of waveTargets(ctx.entities, crossedColumn)) {
      try {
        const raw = h.snapshot();
        const snap = raw.kind === kind ? raw : { ...raw, kind };
        const { laneIndex: lane, columnIndex: col, codename: type } = snap;
        if (!snap.alive || !Number.isInteger(lane) || lane < 0 || lane >= LANES) continue;
        if (kind === 'plant') {
          if (!onLawn(lane, col) || col >= this.front || col < next || snap.team === 'zombie' ||
              snap.team === 'neutral' || type?.startsWith('zombiepotion_')) continue;
          const unit = engine.tsunamiTarget?.(kind, h.id, lane)?.unit;
          const tags = plantTags(ctx, unit, type);
          const cell = lane * (LAST_LAWN_COL + 1) + col;
          if (type === 'lilypad' || tags.includes('lilypad') || (unit && unit.plantInLnC?.lilypad === unit)) {
            pads.add(cell);
            continue;
          }
          if (unit?.aquaticPlant || unit?.deepAquatic || unit?.amphibiousPlant || unit?.flyingPlant ||
              unit?.isAquaVine || tags.some(tag => waterTags.has(tag)) || waterPlants.has(type)) continue;
          plants.push({ h, snap, unit, cell });
          continue;
        }
        const target = engine.tsunamiTarget?.(kind, h.id, lane);
        const unit = target?.unit;
        if (unit?.isGargantuar || unit?.isBoss || unit?.objdataOwn?.LivesInDeepWater ||
            [type, h.codename, unit?.Zombie_Type, items.spawnType?.(h.id)].some(protectedType)) continue;
        const x = target?.boardX ?? engine.zombieFrame?.(h.id, lane, snap.position?.x)?.boardX ?? col;
        if (!onBoard(lane, x)) continue;
        // Compare both ends of the movement to catch a fast zombie moving
        // across the front between ticks, in either direction.
        const previous = this.previous.get(h.id);
        const from = previous && previous.signal === h.signal ? previous.x : x;
        positions.set(h.id, { x, signal: h.signal });
        if ((from < this.front) !== (x < next)) this.drown(items, h, snap, unit, x, age);
      } catch (e) { log('tsunami target ' + h.id + ': ' + e.message); }
    }
    // Resolve the supports before rolling, regardless of pool iteration order.
    for (const { h, snap, unit, cell } of plants) {
      if (this.checked.has(h.id) && this.checked.get(h.id) === h.signal) continue;
      this.checked.set(h.id, h.signal);
      // A shore column outside the lily pad zone gets the same single roll
      // as a supported plant. The CLI lawn uses the level's fixed tide line.
      const { laneIndex: lane, columnIndex: col } = snap;
      const protectedPlant = pads.has(cell) || unit?.plantInLnC?.hasLilyPad ||
        !(engine.lilyPadColumn?.(lane, col) ?? col >= FIRST_WATER_COL);
      if (protectedPlant && items.random() >= .1) continue;
      this.drown(items, h, snap, unit, snap.columnIndex, age);
    }
    this.previous = positions;
    this.front = next;
  }

  drown(items, h, snap, unit, x, age) {
    try {
      if (h.signal?.aborted || !h.isAlive()) return;
      items.drowning = h.id;
      // Native deep-water deaths bypass armor and leave the underlying
      // terrain (including a surviving lily pad) untouched.
      if (snap.kind === 'plant' && unit?.drown) unit.drown();
      else if (snap.kind === 'zombie' && unit?.chomp) unit.chomp();
      else h.eliminate();
      if (!h.signal?.aborted && h.isAlive()) return;
      this.hits.push([age, snap.laneIndex, x, snap.kind]);
      items.onDrowned(snap, x);
    } catch (e) { items.log('tsunami defeat ' + h.id + ': ' + e.message); }
    finally { items.drowning = null; }
  }
}

// The referee re-stamps packets. Keep all impact times relative to their
// own cast so a baseline can restore an overlapping wave mid-splash.
export function readTsunamis(frames, at) {
  if (!Array.isArray(frames) || !Number.isFinite(at)) return [];
  return frames.slice(-16).filter(f => Number.isFinite(f?.age) && f.age >= 0 &&
    f.age < TSUNAMI_SECONDS && Array.isArray(f.hits)).map(({ age, hits }) => ({
    start: at - age,
    hits: hits.slice(-128).filter(hit => Array.isArray(hit) && Number.isFinite(hit[0]) && hit[0] >= 0 &&
      hit[0] <= age && age - hit[0] < SPLASH_SECONDS && onBoard(hit[1], hit[2]) &&
      (hit[3] === 'plant' || hit[3] === 'zombie')),
  }));
}
