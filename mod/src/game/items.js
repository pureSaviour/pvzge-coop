// Scene item effects and their replication. The economy resolves the chosen option and target before dispatch.
// sandstorm (Egypt): sweeps the chosen lane from the back line to column `param`, one column every
//         SANDSTORM_STEP_MS; up to 3 zombies it reaches are picked up and carried along column by column
//         within their lane, keeping their health. The visual starts with the sweep.
// necromancy (Egypt): 3 tombstones on random free cells right of column `param`, then every tombstone of
//         that type raises a random zombie (native "亡灵返乡"). Each step falls back to plain spawns.
// The native lawn reports visual events to the referee for ordered playback.
import { LANES, LAST_LAWN_COL as BACK_LINE, onLawn } from '../match/economy.js';
import { ModernSkills } from './modern.js';
import { ZOMBIE_ENTRANCE } from './zombieEntrance.js';
import { Tsunami, TSUNAMI_SECONDS } from './beach.js';
import { OctopusParty } from './octopus.js';
import { SharkAttack } from './shark.js';
import { DesertTravel } from './desert.js';
import { MinecartHeist } from './minecart.js';
import { CHI_SECONDS, RACK_TYPES } from './kongfu.js';
import { STUN_SECONDS, WIND_SECONDS } from './sky.js';
import { CRISIS_SECONDS } from './future.js';
import { JAMS, PARTY, partyDuration } from './eighties.js';
import { HologramChoir } from './hologramChoir.js';
import { POLAR_SECONDS } from './polarDomain.js';
import { SNOWSTORM_DELAY } from './iceage.js';
import { NightStorm } from './lostCity.js';
import { TrapBombardment } from './trapBombardment.js';
import { RainforestDrop } from './rainforestDrop.js';
import { SkyRaid } from './skyRaid.js';
import { SunPlunder } from './sunPlunder.js';
import { DECAY_DAMAGE, decayCell } from '../../../shared/decaySun.js';

export const SANDSTORM_MAX = 3;
export const SANDSTORM_STEP_MS = 150;
export const SANDSTORM_TAIL_SECONDS = 0.85;
export const MAX_FOG_COLUMNS = 5;
export const PIRATE_LANDING_WAVE = ['swashbuckler', 'swashbuckler', 'seagull', 'cannon', 'pirate_captain'];
const PIRATE_LANDING_PLACEMENTS = {
  // Native lane spawns choose their own anchor. Column 5 is the fallback.
  swashbuckler: { col: 4, entrance: ZOMBIE_ENTRANCE.FROM_LANE },
};
export const GOLD_RUSH_DELAY = 8;
const GOLD_RUSH_FIRST = ['chicken_farmer', 'west_bull'];
const GOLD_RUSH_SECOND = ['prospector', 'prospector', 'west_bull_veteran', 'poncho'];
export const GOLD_RUSH_TYPES = [...new Set([...GOLD_RUSH_FIRST, ...GOLD_RUSH_SECOND])];
export const BRONZE_TYPES = ['kongfu_bronze_strong', 'kongfu_bronze_hook', 'kongfu_bronze_chi'];
export const BRONZE_WAVE_INTERVAL = 5;
const ALL_LANES = Array.from({ length: LANES }, (_, lane) => lane);
const RACK_COUNT = 4;
const CANNON_MAX_TARGETS = 3;
export const CANNON_FLIGHT_SECONDS = 0.8;
export const KEG_BLAST_SECONDS = .55;
const CANNON_REPLAY_SECONDS = 1;

// Potions sit on the plant layer but belong to the zombie side: they must not count as plants.
export const isPotion = codename => typeof codename === 'string' && codename.startsWith('zombiepotion_');

export function plantSunCost(plants, codename, unknown = 0) {
  try {
    const props = plants.getProps(codename);
    const raw = (props?.objdata ?? props)?.SunCost;
    if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim())) return unknown;
    const cost = Number(raw);
    return Number.isFinite(cost) && cost >= 0 ? cost : unknown;
  } catch { return unknown; }
}

function skipCannonTarget(plants, codename) {
  // PVZGE tags both instant effects and traps waiting for their first activation.
  try {
    const feature = plants?.getFeature?.(codename);
    return (feature?.objdata ?? feature)?.TAGS?.includes('losingPlant') === true;
  } catch { return true; } // Skip just the unreadable plant.
}

function stillInCell({ plant, codename, life }, [lane, col]) {
  try {
    if (life?.aborted || !plant.isAlive()) return false;
    const current = plant.snapshot();
    return current.codename === codename && current.laneIndex === lane && current.columnIndex === col;
  } catch { return false; }
}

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
  ['snowstorm', {
    use: (items, card) => items.snowstorm(card.type),
    visual: (engine, v, textures, elapsed) => engine.playSnowstormWarning?.(effectClock(elapsed)) ?? false,
  }],
  ['polarDomain', { use: items => items.castPolarDomain() }],
  ['frostArmor', { use: items => items.grantFrostArmor() }],
  ['nightStorm', { use: items => items.startNightStorm() }],
  ['trapBombardment', { use: (items, card, lane, col) => items.trapBombardment.cast(lane, col) }],
  ['rainforestDrop', { use: (items, card) => items.airdrop.cast(card.type) }],
  ['tsunami', { use: items => items.tsunami() }],
  ['octopusParty', { use: items => items.octopusParty.cast() }],
  ['sharkAttack', { use: (items, card, lane) => items.sharkAttack.cast(lane) }],
  ['thunder', {
    use: (items, card) => items.engine.castThunder?.(card.param, items.lifetime.signal) ?? { ok: false, reason: 'unsupported' },
    snapshot: engine => engine.skyCharges?.(),
    visual: (engine, event) => engine.playThunder?.(event) ?? false,
  }],
  ['turbulence', { use: items => items.turbulence() }],
  ['skyRaid', { use: (items, card, lane) => items.skyRaid.cast(lane) }],
  ['mechCrisis', { use: items => items.mechCrisis() }],
  ['musicParty', { use: (items, card) => items.musicParty(card.option) }],
  ['hologramChoir', { use: items => items.choir.cast() }],
  ['powderKeg', { use: (items, card, lane, col, seq, targetId) => items.armKeg(lane, col, card.param, targetId) }],
  ['pirateLanding', { use: items => items.summonWave(PIRATE_LANDING_WAVE, PIRATE_LANDING_PLACEMENTS) }],
  ['goldRush', { use: items => items.goldRush() }],
  ['desertTravel', { use: items => (items.desert ??= new DesertTravel(items)).cast() }],
  ['minecartHeist', { use: (items, card, lane) => items.minecart.cast(lane) }],
  ['chiHole', {
    use: items => items.chiHole(),
    visual: (engine, v, textures, elapsed) => engine.placeChiHole?.(true, Math.max(0, elapsed?.() ?? 0)) ?? false,
  }],
  ['weaponRack', { use: (items, card) => items.placeWeaponRacks(card.minCol) }],
  ['bronzeFormation', { use: items => items.bronzeFormation() }],
  ['rift', { use: items => items.modern.openRift() }],
  ['portal', { use: (items, card, lane, col) => items.modern.placePortal(lane, col) }],
  ['potion', { use: (items, card, lane, col) => items.potion(card, lane, col) }],
  ['fog', {
    use: (items, card) => items.addFog(card.param),
    snapshot: engine => engine.fogSnapshot?.(),
    sync: (engine, tiles) => engine.syncFog?.(tiles),
  }],
  ['dino', {
    use: (items, card, lane) => items.dino(card, lane),
    visual: (engine, v) => engine.spawnDinosaur?.(v.type, v.lane) ?? false,
  }],
  ['sandstorm', {
    use: (items, card, lane) => items.sandstorm(card, lane),
    visual: (engine, v, textures, elapsed) => engine.playSandstorm?.(v.lane, v.from, v.to, textures?.items?.sandstorm, v.seconds, elapsed) ?? false,
  }],
  ['necromancy', { use: (items, card) => items.necromancy(card) }],
  ['sunPlunder', { use: (items, card, lane, col, seq) => items.sunPlunder.cast(lane, col, seq) }],
  ['bombardment', {
    use: (items, card) => items.bombardment(card.param),
    visual: (engine, v, textures, elapsed) => {
      const cells = cannonEffectCells(v.cells);
      if (!cells.length) return true;
      if (v.phase === 'flight') return engine.playCannonFlight?.(cells, elapsed) ?? false;
      return engine.playCannonImpact?.(cells) === true;
    },
  }],
]);

export function cannonEffectCells(cells) {
  if (!Array.isArray(cells)) return [];
  // Ignore duplicate positions in incoming visual events.
  const valid = cells.slice(0, CANNON_MAX_TARGETS).filter(cell => Array.isArray(cell) && onLawn(cell[0], cell[1]));
  return valid.filter(([l, c], i) => valid.findIndex(([row, col]) => row === l && col === c) === i);
}

// A temporarily unavailable match clock must never turn into a wall clock.
export function effectClock(elapsed) {
  if (!elapsed) {
    const start = performance.now();
    return () => (performance.now() - start) / 1000;
  }
  let last = 0;
  return () => (last = elapsed() ?? last);
}

// Hold the reticle for the first quarter of the flight, then accelerate toward the target.
export function cannonFlightProgress(age) {
  const t = Math.max(0, (age / CANNON_FLIGHT_SECONDS - 0.25) / 0.75);
  return Math.min(1, t * t);
}

export function playItemVisual(engine, visual, textures, elapsed) {
  return EFFECTS.get(visual.handler)?.visual?.(engine, visual, textures, elapsed) ?? false;
}

export function syncSceneItems(engine, scene) {
  for (const [handler, state] of Object.entries(scene || {})) EFFECTS.get(handler)?.sync?.(engine, state);
}

export class SceneItems {
  constructor({ ctx, engine, world = null, log = () => {}, random = Math.random, visual = () => {}, moved = () => {},
    now = () => 0, stepMs = SANDSTORM_STEP_MS, spawnZombie, spawnType, announceZombie, armKeg, onDrowned = () => {} }) {
    this.visual = visual;     // visual(event, local = true) reports to the referee and optionally plays here
    this.stepMs = stepMs;
    this.ctx = ctx;
    this.engine = engine;
    this.world = world;
    this.log = log;
    this.random = random;
    this.moved = moved;
    this.spawnType = spawnType;
    this.armKeg = armKeg;
    this.announceZombie = announceZombie;
    this.onDrowned = onDrowned;
    this.tsunamis = [];
    this.spawnZombie = spawnZombie ?? ((type, laneIndex, columnIndex) =>
      ctx.spawns.spawn({ kind: 'zombie', type, at: { laneIndex, columnIndex } }));
    this.now = now;
    this.lifetime = new AbortController();
    this.pendingWaves = [];
    this.storms = new Map();
    this.recentVisuals = new Map();
    this.cannonImpact = new Set();
    this.noEnergyKills = new Set();
    this.handlers = new Set(world?.items?.map(item => item.handler));
    if (this.handlers.has('minecartHeist')) this.minecart = new MinecartHeist(this);
    if (this.handlers.has('hologramChoir')) this.choir = new HologramChoir(this);
    if (this.handlers.has('octopusParty')) this.octopusParty = new OctopusParty(this);
    if (this.handlers.has('sharkAttack')) this.sharkAttack = new SharkAttack(this);
    if (this.handlers.has('trapBombardment')) this.trapBombardment = new TrapBombardment(this);
    if (this.handlers.has('rainforestDrop')) this.airdrop = new RainforestDrop(this);
    if (this.handlers.has('skyRaid')) this.skyRaid = new SkyRaid(this);
    if (this.handlers.has('sunPlunder')) this.sunPlunder = new SunPlunder(this);
    if (this.handlers.has('mechCrisis')) {
      try { this.crisis = engine?.createMechCrisis?.(); }
      catch (e) { this.log('mech crisis init: ' + e.message); }
    }
    if (this.handlers.has('rift') || this.handlers.has('portal')) this.modern = new ModernSkills(this);
  }

  async use(card, lane, col, seq, targetId) {
    return EFFECTS.get(card.handler)?.use(this, card, lane, col, seq, targetId) ?? { ok: false, reason: 'unsupported' };
  }

  snapshot() {
    const scene = {};
    if (this.world?.id === 'lostcity') {
      try {
        const cooldowns = this.engine?.lostCityTrapCooldowns?.();
        if (cooldowns) scene.lostCityTraps = cooldowns;
      } catch (e) { this.log('trap snapshot: ' + e.message); }
    }
    if (this.tsunamis.length) scene.tsunami = this.tsunamis.map(wave => wave.snapshot(this.now()));
    if (this.octopusParty?.shots.length) scene.octopusParty = this.octopusParty.snapshot();
    if (this.sharkAttack?.sharks.length) scene.sharkAttack = this.sharkAttack.snapshot();
    if (this.trapBombardment?.drop) scene.trapBombardment = this.trapBombardment.snapshot();
    if (this.airdrop?.flights.length) scene.rainforestDrop = this.airdrop.snapshot();
    if (this.skyRaid?.raids.length) scene.skyRaid = this.skyRaid.snapshot();
    if (this.sunPlunder?.idol) scene.sunPlunder = this.sunPlunder.snapshot();
    if (this.desert?.balls.length) scene.desertTravel = this.desert.snapshot();
    if (this.minecart?.carts.length) scene.minecartHeist = this.minecart.snapshot();
    if (this.choir?.frames.length) scene.hologramChoir = this.choir.snapshot();
    if (this.wind) scene.turbulence = { age: this.now() - this.wind.start, cells: this.wind.cells };
    if (this.polar) scene.polarDomain = { left: this.polar.until - this.now() };
    if (this.crisisUntil != null) scene.mechCrisis = { left: this.crisisUntil - this.now() };
    if (this.party) {
      const { jam, effect, until } = this.party;
      scene.musicParty = { jam, playing: effect.playing?.() ?? jam, left: until - this.now() };
    }
    if (this.modern) scene.modern = this.modern.snapshot();
    for (const handler of this.handlers) {
      const state = EFFECTS.get(handler)?.snapshot?.(this.engine);
      if (state !== undefined) scene[handler] = state;
    }
    for (const [frame, storm] of this.storms) {
      if (this.now() >= storm.at + storm.seconds + SANDSTORM_TAIL_SECONDS) this.storms.delete(frame);
    }
    if (this.storms.size) scene.storms = [...this.storms.values()];
    for (const [frame, event] of this.recentVisuals) {
      if (this.now() >= event.replayUntil) this.recentVisuals.delete(frame);
    }
    if (this.recentVisuals.size) scene.recentVisuals = [...this.recentVisuals.values()];
    return scene;
  }

  close() {
    this.lifetime.abort();
    try { this.frostArmor?.close(); }
    catch (e) { this.log('frost armor cleanup: ' + e.message); }
    this.frostArmor = null;
    this.endPolarDomain();
    this.nightStorm?.restore();
    this.nightStorm = null;
    this.trapBombardment?.close();
    if (this.airdrop) this.airdrop.flights.length = 0;
    this.skyRaid?.close();
    this.sunPlunder?.close();
    this.endWind();
    this.endParty();
    this.crisisUntil = null;
    try { this.crisis?.close(); }
    catch (e) { this.log('mech crisis cleanup: ' + e.message); }
    this.crisis = null;
    this.modern?.close();
    this.desert?.close();
    this.minecart?.close();
    this.choir?.close();
    this.tsunamis.length = 0;
    this.octopusParty?.close();
    if (this.sharkAttack) this.sharkAttack.sharks.length = 0;
    this.pendingWaves.length = 0;
    this.storms.clear();
    this.recentVisuals.clear();
    this.cannonImpact.clear();
    this.noEnergyKills.clear();
  }

  tick() {
    if (this.polar && this.now() + 1e-8 >= this.polar.until) this.endPolarDomain();
    this.frostArmor?.tick();
    if (this.trapBombardment?.drop) this.trapBombardment.tick();
    if (this.airdrop?.flights.length) this.airdrop.tick();
    if (this.skyRaid?.raids.length) this.skyRaid.tick();
    this.sunPlunder?.tick();
    if (this.nightStorm) {
      this.nightStorm.update(this);
      if (!this.nightStorm.frame) this.nightStorm = null;
    }
    for (const wave of this.tsunamis) {
      try { wave.tick(this); }
      catch (e) { this.log('tsunami scan: ' + e.message); }
    }
    while (this.tsunamis.length && this.now() - this.tsunamis[0].start + 1e-8 >= TSUNAMI_SECONDS) this.tsunamis.shift();
    if (this.sharkAttack?.sharks.length) this.sharkAttack.tick();
    this.octopusParty?.tick();
    if (this.wind) this.updateWind();
    if (this.crisisUntil != null) this.updateCrisis();
    if (this.party) this.updateParty();
    this.modern?.tick();
    this.minecart?.tick();
    this.choir?.tick();
    this.desert?.tick();
    // Only running lawn time advances these waves, including across a reconnect.
    while (this.pendingWaves.length && this.pendingWaves[0].at <= this.now() + 1e-8) {
      this.pendingWaves.shift().spawn();
    }
  }

  castPolarDomain() {
    if (this.lifetime.signal.aborted) return { ok: false, reason: 'match-over' };
    try {
      // A test-mode recast resets the clock without stacking modifiers.
      const effect = this.polar?.effect ?? this.engine.startPolarDomain?.();
      if (!effect) return { ok: false, reason: 'unsupported' };
      this.polar = { effect, until: this.now() + POLAR_SECONDS };
      return { ok: true, snapshot: true };
    } catch (e) {
      this.log('polar domain: ' + e.message);
      return { ok: false, reason: 'unsupported' };
    }
  }

  endPolarDomain() {
    const polar = this.polar;
    this.polar = null;
    try { polar?.effect.close(); }
    catch (e) { this.log('polar domain cleanup: ' + e.message); }
  }

  grantFrostArmor() {
    if (this.lifetime.signal.aborted) return { ok: false, reason: 'match-over' };
    this.frostArmor ??= this.engine.createFrostArmor?.();
    return this.frostArmor?.cast() ?? { ok: false, reason: 'unsupported' };
  }

  async snowstorm(type) {
    const { signal } = this.lifetime;
    if (signal.aborted) return { ok: false, reason: 'match-over' };
    if (!type || !this.engine.castSnowstorm) return { ok: false, reason: 'unsupported' };
    const started = await this.engine.castSnowstorm(type, signal, id => this.announceZombie?.(id, type));
    if (signal.aborted) return { ok: false, reason: 'match-over' };
    if (!started) return { ok: false, reason: 'spawn-failed' };
    const event = this.visual({ handler: 'snowstorm', replayUntil: this.now() + SNOWSTORM_DELAY }, false);
    if (event) this.recentVisuals.set(event.frame, event);
    return { ok: true, snapshot: true };
  }

  startNightStorm() {
    this.nightStorm?.restore();
    this.nightStorm = new NightStorm(this);
    return { ok: true };
  }

  // The referee owns the falling suns. Resolve only the approved cell,
  // using its live layers at click time, even if it was empty at cast time.
  detonateSun(id, lane, col) {
    if (!this.handlers.has('decaySun') || !decayCell(lane, col)) return { ok: false, reason: 'no-target' };
    // Finish the query before applying damage. Only a failure here proves
    // that the same drop can safely be restored by the referee.
    let targets;
    try { targets = [...this.ctx.entities.list({ kind: 'plant', alive: true })]; }
    catch (e) {
      this.log('decay sun scan: ' + e.message);
      return { ok: false, reason: 'unsupported', sunUnspent: true };
    }
    this.damagePlantLayers(targets, lane, col, 0, DECAY_DAMAGE);
    try { this.visual({ handler: 'decaySun', id, lane, col }); }
    catch (e) { this.log('decay sun visual: ' + e.message); }
    return { ok: true };
  }

  explodeKeg(lane, col, damage) {
    if (this.lifetime.signal.aborted || !onLawn(lane, col)) return;
    try {
      const targets = [...this.ctx.entities.list({ kind: 'plant', alive: true })];
      this.damagePlantLayers(targets, lane, col, 1, damage);
    } catch (e) { this.log('powder keg scan: ' + e.message); }
    const event = this.visual({ handler: 'powderKeg', lane, col, replayUntil: this.now() + KEG_BLAST_SECONDS });
    if (event) this.recentVisuals.set(event.frame, event);
  }

  damagePlantLayers(targets, lane, col, radius, damage) {
    const seen = new Set();
    const hit = [];
    for (const plant of targets) {
      try {
        if (seen.has(plant.id) || plant.signal?.aborted || !plant.isAlive()) continue;
        const snap = plant.snapshot();
        const row = snap.laneIndex, column = snap.columnIndex;
        if (!onLawn(row, column) || Math.abs(row - lane) > radius || Math.abs(column - col) > radius ||
            isPotion(snap.codename) ||
            snap.team === 'zombie' || snap.team === 'neutral') continue;
        seen.add(plant.id);
        hit.push({ plant, row, column });
      } catch (e) { this.log(`plant layer ${plant.id}: ${e.message}`); }
    }
    // Mark all target layers before damage so synchronous watchDeath callbacks withhold energy.
    for (const { plant } of hit) this.noEnergyKills.add(plant.id);
    for (const { plant, row, column } of hit) {
      try {
        if (!plant.signal?.aborted && plant.isAlive() && !this.engine.damagePlantLayer?.(plant.id, row, column, damage)) {
          plant.damage(damage);
        }
      } catch (e) { this.log(`plant layer ${plant.id}: ${e.message}`); }
    }
    for (const { plant } of hit) {
      try { if (!plant.signal?.aborted && plant.isAlive()) this.noEnergyKills.delete(plant.id); }
      catch {}
    }
  }

  musicParty(jam) {
    if (this.lifetime.signal.aborted) return { ok: false, reason: 'match-over' };
    if (this.party) return { ok: false, reason: 'party-active' };
    if (!JAMS.includes(jam)) return { ok: false, reason: 'bad-option' };
    try {
      const effect = this.engine.createMusicParty?.();
      if (!effect) return { ok: false, reason: 'unsupported' };
      const start = this.now();
      this.party = { effect, jam, until: start + partyDuration(this.random), nextHeal: start + 1 };
      effect.start(jam);
      return { ok: true, snapshot: true };
    } catch (e) {
      this.log('music party: ' + e.message);
      this.endParty();
      return { ok: false, reason: 'unsupported' };
    }
  }

  updateParty() {
    const party = this.party;
    const { effect, jam, until } = party;
    const now = this.now();
    try {
      const active = now + 1e-8 < until;
      if (active) effect.update(jam);
      const regen = PARTY[jam].regen;
      const ticks = Math.floor(Math.min(now, until) + 1e-8 - party.nextHeal) + 1;
      if (regen && ticks > 0) {
        party.nextHeal += ticks;
        effect.heal(ticks * regen);
      }
      if (active) return;
    } catch (e) { this.log('music party update: ' + e.message); }
    this.endParty();
  }

  endParty() {
    const party = this.party;
    this.party = null;
    try { party?.effect.close(); }
    catch (e) { this.log('music party cleanup: ' + e.message); }
  }

  mechCrisis() {
    // A second cast buys time without reinstalling hooks or boosting health twice.
    if (this.crisisUntil == null) {
      if (!this.crisis || !this.updateCrisis(true)) return { ok: false, reason: 'unsupported' };
      this.crisisUntil = this.now();
    }
    this.crisisUntil += CRISIS_SECONDS;
    return { ok: true, snapshot: true };
  }

  updateCrisis(cast = false) {
    try {
      if (cast) this.crisis.start();
      else if (this.now() + 1e-8 < this.crisisUntil) this.crisis.update();
      else return this.endCrisis();
      return true;
    } catch (e) {
      this.log('mech crisis: ' + e.message);
      this.endCrisis();
    }
  }

  endCrisis() {
    this.crisisUntil = null;
    try { this.crisis.end(); }
    catch (e) { this.log('mech crisis restore: ' + e.message); }
  }

  tsunami() {
    this.tsunamis.push(new Tsunami(this.now()));
    return { ok: true, snapshot: true };
  }

  turbulence() {
    // Recasting refreshes both deadlines, never compounding the multiplier.
    const effect = this.wind?.effect ?? this.engine.startTurbulence?.();
    if (!effect) return { ok: false, reason: 'unsupported' };
    this.wind = { start: this.now(), cells: [], effect };
    return this.updateWind() ? { ok: true, snapshot: true } : { ok: false, reason: 'unsupported' };
  }

  updateWind() {
    const age = this.now() - this.wind.start + 1e-8;
    if (age >= STUN_SECONDS) return this.endWind();
    try {
      this.wind.cells = this.wind.effect.update(age < WIND_SECONDS);
      return true;
    } catch (e) {
      this.log('turbulence: ' + e.message);
      this.endWind();
    }
  }

  endWind() {
    try { this.wind?.effect.close(); }
    catch (e) { this.log('turbulence cleanup: ' + e.message); }
    this.wind = null;
  }

  summonWave(types, placements) {
    return this.finishWave(ALL_LANES.flatMap(lane =>
      types.map(type => this.summonInLane(type, lane, placements?.[type]))));
  }

  async finishWave(attempts) {
    const results = await Promise.all(attempts);
    if (this.lifetime.signal.aborted) return { ok: false, reason: 'match-over' };
    // Only refund a completely failed wave. A retry must not duplicate live summons for free.
    return results.some(Boolean) ? { ok: true } : { ok: false, reason: 'spawn-failed' };
  }

  async summonWaves(interval, first, ...later) {
    const start = this.now();
    const result = await first();
    if (!result.ok || this.lifetime.signal.aborted) return result;
    // Overlapping casts in test mode can interleave their follow-up waves.
    later.forEach((spawn, i) => this.pendingWaves.push({ at: start + interval * (i + 1), spawn }));
    this.pendingWaves.sort((a, b) => a.at - b.at);
    return result;
  }

  goldRush() {
    return this.summonWaves(GOLD_RUSH_DELAY,
      () => this.summonWave(GOLD_RUSH_FIRST), () => this.summonWave(GOLD_RUSH_SECOND));
  }

  bronzeFormation() {
    const wave = () => {
      const lanes = [...ALL_LANES, this.pick(ALL_LANES, 1)[0]];
      return this.finishWave(lanes.map(lane => this.summonInLane(this.pick(BRONZE_TYPES, 1)[0], lane)));
    };
    return this.summonWaves(BRONZE_WAVE_INTERVAL, wave, wave, wave);
  }

  async summonInLane(type, lane, { col = BACK_LINE, entrance = ZOMBIE_ENTRANCE.APPEAR } = {}) {
    if (this.lifetime.signal.aborted) return false;
    try {
      const result = await this.spawnZombie(type, lane, col, entrance);
      if (result.ok) return true;
      this.log(`summon ${type} in lane ${lane}: ${result.reason}`);
    } catch (e) { this.log(`summon ${type} in lane ${lane}: ${e.message}`); }
    return false;
  }

  async waitForEffect(seconds, fallbackMs = seconds * 1000) {
    const { signal } = this.lifetime;
    if (signal.aborted) return;
    const clock = this.ctx.clock;
    if (typeof clock?.sleep === 'function' && clock.isAvailable?.() !== false) {
      try { if (seconds > 0) await clock.sleep(seconds, { signal }); }
      catch (e) { if (!signal.aborted) throw e; }
      return;
    }
    await new Promise(resolve => {
      const timer = setTimeout(done, fallbackMs);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
  }

  addFog(columns) {
    if (!Number.isInteger(columns) || columns < 1 || columns > MAX_FOG_COLUMNS) return { ok: false, reason: 'bad-option' };
    const tiles = this.engine.fogSnapshot?.();
    if (!Array.isArray(tiles)) return { ok: false, reason: 'unsupported' };
    const next = fogColumnCount(tiles) + columns;
    if (next > MAX_FOG_COLUMNS) return { ok: false, reason: 'fog-limit' };
    return this.engine.setFogColumns?.(next) ? { ok: true, snapshot: true } : { ok: false, reason: 'unsupported' };
  }

  async dino(card, lane) {
    return (await this.engine.spawnDinosaur(card.type, lane))
      ? { ok: true, visual: { handler: 'dino', type: card.type, lane } }
      : { ok: false, reason: 'unsupported' };
  }

  chiHole() {
    if (!this.engine.placeChiHole?.(false, 0, this.lifetime.signal)) return { ok: false, reason: 'unsupported' };
    // The native hole already plays its own effects here. Only replay it on the other lawn.
    const event = this.visual({ handler: 'chiHole', replayUntil: this.now() + CHI_SECONDS }, false);
    if (event) this.recentVisuals.set(event.frame, event);
    return { ok: true, snapshot: true };
  }

  async placeWeaponRacks(minCol) {
    const { engine, lifetime: { signal } } = this;
    if (typeof engine.canPlaceWeaponRack !== 'function' || typeof engine.spawnWeaponRack !== 'function') {
      return { ok: false, reason: 'unsupported' };
    }
    const cells = [];
    for (let lane = 0; lane < LANES; lane++) {
      for (let col = minCol; col <= BACK_LINE; col++) {
        if (engine.canPlaceWeaponRack(lane, col)) cells.push({ lane, col });
      }
    }
    if (cells.length < RACK_COUNT) return { ok: false, reason: 'rack-space' };
    const targets = Array.from({ length: RACK_COUNT }, () => ({
      ...this.drawOne(cells), type: this.pick(RACK_TYPES, 1)[0],
    }));
    const placed = [];
    try {
      await engine.prepareWeaponRacks?.(targets.map(t => t.type));
      // Redraw cells that became unavailable during loading, before the first throw.
      for (const target of targets) {
        while (!signal.aborted && !engine.canPlaceWeaponRack(target.lane, target.col)) {
          if (!cells.length) return { ok: false, reason: 'rack-space' };
          Object.assign(target, this.drawOne(cells));
        }
      }
      if (signal.aborted) return { ok: false, reason: 'match-over' };
      // Drain every spawn even if one fails, so a late rack cannot escape
      // rollback. Never yield between final validation and the four throws.
      const results = await Promise.allSettled(targets.map(async ({ lane, col, type }) =>
        engine.spawnWeaponRack(lane, col, type)));
      for (const result of results) {
        if (result.status === 'rejected') this.log('weapon rack: ' + result.reason);
        else if (result.value) placed.push(result.value);
      }
      if (!signal.aborted && placed.length === RACK_COUNT && placed.every(rack => rack.ready?.() !== false)) {
        // Once the first plant is thrown we cannot undo its death or score.
        // A broken particle or plant callback must not cancel the other racks.
        for (const rack of placed) {
          try { rack.commit?.(); } catch (e) { this.log('weapon rack effect: ' + e.message); }
        }
        return { ok: true, snapshot: true };
      }
    } catch (e) { this.log('weapon rack: ' + e.message); }
    for (const rack of placed) {
      try { rack.eliminate(); } catch (e) { this.log('weapon rack cleanup: ' + e.message); }
    }
    return { ok: false, reason: signal.aborted ? 'match-over' : 'spawn-failed' };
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
        await this.waitForEffect(start + (BACK_LINE - col + 1) * stepSeconds - this.now(), this.stepMs);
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
        if (!busy.length && !this.sunPlunder?.occupies(lane, col) &&
            !tombs.some(t => t.laneIndex === lane && t.columnIndex === col)) cells.push({ lane, col });
      }
    }
    return cells;
  }

  drawOne(pool) {
    return pool.splice(Math.floor(this.random() * pool.length), 1)[0];
  }

  pick(list, n) {
    const pool = [...list], out = [];
    while (pool.length && out.length < n) out.push(this.drawOne(pool));
    return out;
  }

  cannonTargets(candidates, count) {
    const pool = [...candidates];
    const costs = pool.map(target => target.cost);
    const high = Math.max(...costs), low = Math.min(...costs);
    const chosen = [];
    const take = matches => {
      if (chosen.length >= count) return;
      const group = pool.filter(matches);
      if (!group.length) return;
      const target = group.length === 1 ? group[0] : this.pick(group, 1)[0];
      chosen.push(target);
      pool.splice(pool.indexOf(target), 1);
    };
    take(t => t.cost === high);
    take(t => t.cost === low);
    take(t => t.cost > low && t.cost < high);
    // On a lawn with fewer price tiers, fill any remaining slots without replacement.
    return chosen.concat(this.pick(pool, count - chosen.length));
  }

  cannonVisual(phase, cells, seconds) {
    const event = this.visual({ handler: 'bombardment', phase, cells, replayUntil: this.now() + seconds });
    if (event) this.recentVisuals.set(event.frame, event);
    return event;
  }

  cannonCandidates() {
    const stacks = new Map(), seen = new Set();
    for (const plant of this.ctx.entities.list({ kind: 'plant', alive: true })) {
      if (seen.has(plant.id)) continue;
      const { team, codename, laneIndex: lane, columnIndex: col } = plant.snapshot();
      if (!onLawn(lane, col) || !codename || team === 'zombie' || team === 'neutral' || isPotion(codename)) continue;
      seen.add(plant.id);
      const key = lane + ',' + col;
      if (!stacks.has(key)) stacks.set(key, { cell: [lane, col], plants: [], cost: 0, eligible: false });
      const stack = stacks.get(key);
      stack.plants.push({ plant, codename, life: plant.signal });
      // Single-use plants contribute to the total, but cannot qualify a tile on their own.
      const cost = plantSunCost(this.ctx.plants, codename, null);
      if (cost === null) continue;
      stack.cost += cost;
      if (!stack.eligible && !skipCannonTarget(this.ctx.plants, codename)) stack.eligible = true;
    }
    return [...stacks.values()].filter(({ eligible, cell }) => eligible &&
      (!this.engine.cannonTargetAvailable || this.engine.cannonTargetAvailable(...cell) === true));
  }

  async bombardment(count) {
    if (count == null || Number.isNaN(count) || count === '') count = CANNON_MAX_TARGETS;
    if (!Number.isInteger(count) || count < 1 || count > CANNON_MAX_TARGETS) return { ok: false, reason: 'bad-option' };
    const candidates = this.cannonCandidates();
    if (!candidates.length) return { ok: false, reason: 'no-target' };
    const shots = this.cannonTargets(candidates, count);
    const signal = this.lifetime.signal;
    const flight = this.cannonVisual('flight', shots.map(stack => stack.cell), CANNON_FLIGHT_SECONDS);
    try {
      await this.waitForEffect(CANNON_FLIGHT_SECONDS);
    } finally {
      if (flight) this.recentVisuals.delete(flight.frame);
    }
    if (signal.aborted) return { ok: false, reason: 'match-over' };

    const cells = [], eliminated = [];
    this.cannonImpact.clear();
    this.noEnergyKills.clear();
    let reason = 'no-target';
    for (const { cell, plants } of shots) {
      // Check every lifetime before the first elimination can remove a dependent plant.
      const present = plants.filter(p => stillInCell(p, cell));
      if (!present.length) continue;
      // Removing the support can synchronously report deaths for the entire stack.
      for (const { plant } of present) this.cannonImpact.add(plant.id);
      reason = 'spawn-failed';
      const before = eliminated.length;
      for (const { plant, codename, life } of present) {
        try {
          if (!life?.aborted && plant.isAlive()) {
            const result = plant.eliminate();
            if (!result.ok || plant.isAlive()) {
              this.log(`pirate cannon eliminate ${plant.id}: ${result.reason || 'still alive'}`);
              continue;
            }
          }
          eliminated.push({ id: plant.id, codename });
        } catch (e) { this.log('pirate cannon eliminate: ' + e.message); }
      }
      if (eliminated.length > before) cells.push(cell);
    }
    if (!cells.length) return { ok: false, reason };
    this.log(`pirate cannon: ${eliminated.length} plants on ${cells.length}/${shots.length} tiles, selected tile costs ${shots.map(t => t.cost).join(',')}, hit ${cells.map(cell => cell.join(',')).join(' ')}`);
    this.cannonVisual('impact', cells, CANNON_REPLAY_SECONDS);
    return { ok: true, snapshot: true, eliminated };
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
