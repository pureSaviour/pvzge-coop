import { LANES, LAST_LAWN_COL, onLawn } from '../match/economy.js';
import { patchMethod, patchMethods } from './nativePatch.js';
import { mechMovement } from './nativeMech.js';
import { playThunderSound } from './nativeSounds.js';

export const WIND_SECONDS = 3;
export const STUN_SECONDS = WIND_SECONDS + 1;
export const WIND_SPEED = 1.3;
const native = name => globalThis.System?.get?.('chunks:///_virtual/' + name + '.ts');
const validCell = cell => Array.isArray(cell) && onLawn(cell[0], cell[1]);
const CELL_COUNT = LANES * (LAST_LAWN_COL + 1);

// The referee timestamps packets on its own clock. Carry elapsed lawn time
// so a new baseline can resume in the middle of either phase.
export function readWindFrame(frame, at) {
  if (!Number.isFinite(at) || !Number.isFinite(frame?.age) || frame.age < 0 ||
      frame.age >= STUN_SECONDS || !Array.isArray(frame.cells)) return null;
  return { start: at - frame.age, cells: frame.cells.slice(0, CELL_COUNT).filter(validCell) };
}

// LnC sets flyingPlant from the fly tag. The pot and every layer it
// supports share a plantInLnC, including on the deck.
export function airborne(plant) {
  const cell = plant?.plantInLnC;
  return onLawn(cell?.lIndex, cell?.cIndex) && !plant.dead && plant.node?.activeInHierarchy !== false &&
    (plant.flyingPlant || plant.TAGS?.includes('fly') || plant.TAGS?.includes('floawerPot') ||
      cell.hasFloawerPot || cell.floawerpot === plant);
}

// Native setStun clears itself on invincible/just-planted units and still
// calls unscaled combat updates. Keep this stun independent of that timer.
function stunPlant(plant, release) {
  // Sound tracking may wrap an instance after a mid-wind planting. Its
  // saved methods must pass through even if it outlives this override.
  let active = true;
  const flags = ['eaterDetectable', 'smasherDetectable'].filter(key => plant[key] === true);
  const Rectangle = native('CharacterManager')?.Rectangle;
  const empty = Rectangle && !Object.hasOwn(plant, 'bodyRec') ? new Rectangle() : null;
  const restore = patchMethods(patch => {
    patch(plant, 'shouldSpeedScale', original => function (...args) {
      return !active || this.dead ? original.apply(this, args) : 0;
    });
    for (const key of ['specialPlantUpdate', 'specialPlantUpdateIgnoredLogic', 'specialPlantUpdateForce',
      'specialPlantLateUpdate', 'animationListener', 'specialPlantOnMouseDown', 'food', 'isUmbrella', 'umbrella', 'plantHeat']) {
      patch(plant, key, original => function (...args) {
        return !active || this.dead ? original.apply(this, args) : false;
      });
    }
    // A pooled component may be back on another square before the next tick.
    patch(plant, 'characterOnDisable', original => function (...args) {
      release();
      return original.apply(this, args);
    });
  });
  if (!restore) return;
  function undo() {
    active = false;
    try { restore(); }
    finally {
      // Contact blockers such as Tall-nut can also stop a leap without a bite.
      if (empty && Object.getOwnPropertyDescriptor(plant, 'bodyRec')?.value === empty) delete plant.bodyRec;
      for (const key of flags) plant[key] = true;
    }
    if (!plant.dead && plant.node?.isValid !== false) {
      if (!(plant.stunned > 0) && !plant.sheepend) plant.specialPlantOnUnsheepend?.();
      plant.anmControl?.fixTimeScale?.(plant.shouldSpeedScale?.() ?? 1);
    }
  }
  try {
    if (empty) Object.defineProperty(plant, 'bodyRec', { value: empty, configurable: true });
    for (const key of flags) plant[key] = false;
    if (!(plant.stunned > 0) && !plant.sheepend) plant.specialPlantOnSheepend?.();
    plant.anmControl?.fixTimeScale?.(0);
    return undo;
  } catch (e) {
    undo();
    throw e;
  }
}

function boostZombies(Zombie) {
  // All normal walkers and fliers, including newly spawned units, pass
  // through this calculation. Do not accelerate bites or ability timers.
  return patchMethods(patch => {
    patch(Zombie.prototype, 'walkPixelPerSecond', speed => function (...args) {
      return speed.apply(this, args) * (this.hypnotized ? 1 : WIND_SPEED);
    });
    // Drones integrate their own velocity. Their update also handles DPS,
    // so only add the extra flight distance after a free movement step.
    patch(native('SkyDroneZombie')?.SkyDroneZombie?.prototype, 'specialZombieUpdateIgnoredLogic', update => function (dt, ...args) {
      const result = update.call(this, dt, ...args);
      if (!this.hypnotized && !this.following && !this.dead) {
        this.worldPositionX += this._vx * dt * (WIND_SPEED - 1);
        this.worldPositionY += this._vy * dt * (WIND_SPEED - 1);
      }
      return result;
    });
    patch(native('SkyImpZombie')?.SkyImpZombie?.prototype, 'specialZombieUpdate', update => function (scaled, dt, ...args) {
      return update.call(this, scaled, this.jumping && !this.hypnotized ? dt * WIND_SPEED : dt, ...args);
    });
  });
}

export function startTurbulence(Zombie, plants, log = () => {}) {
  if (typeof Zombie?.prototype?.walkPixelPerSecond !== 'function' || !plants?.cm || typeof plants.pool !== 'function') return;
  const stunned = new Map();
  const moveMechs = mechMovement(native('SkyZombossMechZombie')?.SkyZombossMechZombie,
    native('CharacterManager')?.ZombiePool, WIND_SPEED);
  let unboost;
  function stopBoost() {
    const restore = unboost;
    unboost = null;
    try { restore?.(); }
    finally { moveMechs?.(false); }
  }
  function release(plant) {
    const restore = stunned.get(plant);
    stunned.delete(plant);
    try { restore?.(); } catch (e) { log('wind release: ' + e.message); }
  }
  return {
    update(windy) {
      if (windy) {
        unboost ??= boostZombies(Zombie);
        if (!unboost) throw new Error('native movement unavailable');
        moveMechs?.(true);
        for (const plant of plants.pool()) {
          if (stunned.has(plant) || !airborne(plant)) continue;
          const restore = stunPlant(plant, () => release(plant));
          if (restore) stunned.set(plant, restore);
        }
      } else if (unboost) stopBoost();
      const cells = new Map();
      for (const plant of stunned.keys()) {
        const cell = plant.plantInLnC;
        if (plant.dead || plant.node?.isValid === false || !cell) release(plant);
        else if (onLawn(cell.lIndex, cell.cIndex)) {
          cells.set(cell.lIndex * (LAST_LAWN_COL + 1) + cell.cIndex, [cell.lIndex, cell.cIndex]);
        }
      }
      return [...cells.values()];
    },
    close() {
      try { stopBoost(); }
      finally { for (const plant of stunned.keys()) release(plant); }
    },
  };
}

// Different controllers can share a single LnC prototype across native frames.
const pendingThunder = new WeakSet();

// Only the plant client runs the GE action. Observe its actual chain to
// avoid rolling new targets or applying another charge on the replica.
export async function castThunder(controller, count, signal) {
  if (signal?.aborted) return { ok: false, reason: 'match-over' };
  if (!Number.isInteger(count) || count < 1 || count > CELL_COUNT) return { ok: false, reason: 'bad-option' };
  const LnC = native('LnC')?.LnC;
  const pool = native('CharacterManager')?.PlantPool;
  if (typeof controller?.readWave_ThunderChargeWaveAction !== 'function' || !pool?.cm ||
      typeof pool.pool !== 'function' || typeof LnC?.prototype?.addSkyCharge !== 'function') {
    return { ok: false, reason: 'unsupported' };
  }
  const proto = LnC.prototype;
  if (pendingThunder.has(proto)) return { ok: false, reason: 'busy' };
  if (!pool.pool()?.some(p => p?.plantInLnC && !p.dead)) return { ok: false, reason: 'no-target' };
  const cells = [];
  const strike = { LinkedPlantCount: count };
  const restore = patchMethod(proto, 'addSkyCharge', add => function (sign) {
    const result = add.call(this, sign);
    if (sign === strike.Sign && cells.length < count && onLawn(this.lIndex, this.cIndex)) {
      // GE applies the entire chain synchronously before sleeping again.
      // Stop listening before other attacks in the next frame can add charges.
      if (!cells.length) queueMicrotask(restore);
      cells.push([this.lIndex, this.cIndex]);
    }
    return result;
  });
  if (!restore) return { ok: false, reason: 'unsupported' };
  pendingThunder.add(proto);
  let finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    try { restore(); }
    finally { pendingThunder.delete(proto); }
  }
  try {
    signal?.addEventListener('abort', finish, { once: true });
    // A missing Sign lets the native wave choose the polarity.
    await controller.readWave_ThunderChargeWaveAction({
      TimeBeforeFirst: { Min: 0, Max: 0 }, TimeBetween: { Min: 0, Max: 0 }, Thunders: [strike],
    });
  } finally {
    finish();
    signal?.removeEventListener('abort', finish);
  }
  if (signal?.aborted) return { ok: false, reason: 'match-over' };
  if (!cells.length) return { ok: false, reason: 'no-target' };
  return { ok: true, visual: { handler: 'thunder', cells, sign: strike.Sign }, snapshot: true };
}

export function playThunder(square, event) {
  const { cells, sign } = event ?? {};
  if (typeof square?.getLnC !== 'function' || !Array.isArray(cells) || ![1, -1].includes(sign)) return false;
  const chain = cells.slice(0, CELL_COUNT).map(cell => validCell(cell) && square.getLnC(cell[0], cell[1]));
  if (!chain.length || chain.some(c => c?.inLane?.prjLayer == null ||
      typeof c.plantPoint?.worldPosition?.toVec2 !== 'function')) return false;
  const particles = native('Particles')?.particle;
  const pools = native('NodePools');
  const reed = native('LightningReed')?.lightningreed;
  const polarity = sign === 1 ? 'Positive' : 'Negative';
  const strike = 'skyThunder' + polarity, link = 'skyThunderLink' + polarity, hit = 'skyThunderHit' + polarity;
  if (typeof pools?.instantiatePooly !== 'function' || typeof particles?.[strike] !== 'function') return false;
  if (chain.length > 1 && (typeof reed?.spawnParticleLink !== 'function' ||
      typeof particles[link] !== 'function' || typeof particles[hit] !== 'function')) return false;
  const prefab = particles[strike]();
  const bolt = prefab && pools.instantiatePooly(prefab);
  if (!bolt) return false;
  const first = chain[0];
  bolt.parent = first.inLane.prjLayer;
  bolt.worldPosition = first.plantPoint.worldPosition;
  native('levelController')?.LevelPlay?.shakeScreen?.();
  playThunderSound();
  for (let i = 1; i < chain.length; i++) {
    const a = chain[i - 1], b = chain[i];
    const line = particles[link](), impact = particles[hit]();
    if (!line || !impact) continue;
    reed.spawnParticleLink(a.plantPoint.worldPosition.toVec2(), b.plantPoint.worldPosition.toVec2(), line, impact,
      (a.lIndex > b.lIndex ? a : b).inLane.prjLayer);
  }
  return true;
}

export function skyCharges(square) {
  if (typeof square?.getLnC !== 'function') return;
  const charges = [];
  for (let lane = 0; lane < LANES; lane++) {
    for (let col = 0; col <= LAST_LAWN_COL; col++) {
      const charge = square.getLnC(lane, col)?.SkyChargePSD?.currentCharge;
      if (Number.isFinite(charge)) charges.push([lane, col, charge]);
    }
  }
  return charges;
}

// Keep the effect detached from LnC. Both its damage listener and its
// slow/stuck logic require inLnC. Only the authoritative lawn owns those.
export function mirrorSkyCharges(square) {
  const active = new Map();
  const pools = native('NodePools');
  const particle = native('Particles')?.particle;
  const Charge = native('SkyChargeParticle')?.SkyChargeParticle;
  if (typeof square?.getLnC !== 'function' || typeof pools?.instantiatePooly !== 'function' ||
      typeof pools.NodePools?.destroyPooly !== 'function' || typeof particle?.skycharge !== 'function' || !Charge) return;
  return {
    sync(charges) {
      if (!Array.isArray(charges)) return;
      const missing = new Set(active.keys());
      for (const item of charges.slice(0, CELL_COUNT)) {
        if (!validCell(item) || ![-2, -1, 0, 1, 2].includes(item[2])) continue;
        const [lane, col, value] = item;
        const cell = square.getLnC(lane, col);
        if (cell?.inLane?.prjLayer == null || !cell.plantPoint?.worldPosition) continue;
        missing.delete(cell);
        let entry = active.get(cell);
        if (!entry || entry.node.isValid === false) {
          active.delete(cell);
          const prefab = particle.skycharge();
          const node = prefab && pools.instantiatePooly(prefab);
          if (!node) continue;
          node.parent = cell.inLane.prjLayer;
          node.worldPosition = cell.plantPoint.worldPosition;
          const effect = typeof node.getComponent === 'function' && node.getComponent(Charge);
          if (typeof effect?.setCharge !== 'function' || typeof effect.die !== 'function') {
            pools.NodePools.destroyPooly(node);
            continue;
          }
          entry = { node, effect };
          active.set(cell, entry);
        }
        const { effect } = entry;
        if (effect.currentCharge !== value) {
          effect.currentCharge = NaN;
          effect.setCharge(value);
        }
      }
      for (const cell of missing) {
        const { node, effect } = active.get(cell);
        active.delete(cell);
        if (node.isValid !== false) effect.die();
      }
    },
    close() {
      for (const { node } of active.values()) if (node.isValid !== false) pools.NodePools.destroyPooly(node);
      active.clear();
    },
  };
}
