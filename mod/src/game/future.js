import { mechMovement } from './nativeMech.js';
import { patchMethods } from './nativePatch.js';

export const CRISIS_SECONDS = 5;
export const CRISIS_FACTOR = 1.5;
const native = name => globalThis.System?.get?.('chunks:///_virtual/' + name + '.ts')?.[name];

// The bot has no GE classes. These are the Future cards with a mechanical
// body, including the Imp and Zomboss which do not inherit MechZombie.
const mechanicalTypes = new Set(['future_protector', 'future_protector_veteran', 'future_protector_shield',
  'future_imp', 'mech_cone', 'football_mech', 'disco_mech', 'future_gargantuar', 'zombossmech_future']);
export const isMechanicalType = type => mechanicalTypes.has(type);

export function readCrisisEnd(frame, at) {
  if (!frame || !Number.isFinite(at)) return null;
  // Earlier protocol 7 lawns only reported the age of a single cast.
  const left = frame.left ?? (Number.isFinite(frame.age) && frame.age >= 0 ? CRISIS_SECONDS - frame.age : 0);
  return Number.isFinite(left) && left > 0 && Number.isFinite(at + left) ? at + left : null;
}

// GE reads the HP cap from a prototype getter backed by shared properties.
// Shadow it only on the affected body/armor. Zomboss also compares absolute
// HP thresholds to decide when to switch stages and draw the boss bar.
export class CrisisHealth {
  active = new Map();

  boosted(unit) {
    return this.active.has(unit);
  }

  add(part) {
    if (this.active.has(part) || !Number.isFinite(part?.health) || part.health <= 0 ||
        !Number.isFinite(part.toughness) || part.toughness <= 0) return;
    const own = Object.getOwnPropertyDescriptor(part, 'toughness');
    const stages = part.hitPointHealths;
    const scaled = Array.isArray(stages) ? stages.map(hp => hp * CRISIS_FACTOR) : null;
    Object.defineProperty(part, 'toughness', { configurable: true, value: part.toughness * CRISIS_FACTOR });
    this.active.set(part, { own, stages, scaled });
    part.health *= CRISIS_FACTOR;
    if (scaled) part.hitPointHealths = scaled;
  }

  remove(part) {
    const state = this.active.get(part);
    if (!state) return;
    this.active.delete(part);
    if (state.own) Object.defineProperty(part, 'toughness', state.own);
    else delete part.toughness;
    if (state.scaled && part.hitPointHealths === state.scaled) part.hitPointHealths = state.stages;
    // Preserve damage and healing during the buff. Never restore a saved HP value.
    if (part.health > 0) part.health = Math.min(part.toughness, part.health / CRISIS_FACTOR);
  }

  removeUnit(unit) {
    if (!this.boosted(unit)) return;
    this.remove(unit);
    for (const armor of unit.armors ?? []) this.remove(armor);
  }

  sync(units) {
    const before = this.active.size;
    const parts = new Set();
    for (const z of units) {
      parts.add(z);
      for (const armor of z.armors ?? []) parts.add(armor);
    }
    for (const part of this.active.keys()) if (!parts.has(part)) this.remove(part);
    const retained = this.active.size;
    for (const part of parts) this.add(part);
    return retained !== before || this.active.size !== retained;
  }

  clear() {
    for (const part of this.active.keys()) this.remove(part);
  }
}

// Native special attacks read damage directly from their own props. Give the
// synchronous attack a private view without editing a shared prefab or level.
function damageView(props, key) {
  return Object.create(props, { [key]: { value: props[key] * CRISIS_FACTOR } });
}

function poweredAttack(attack, key) {
  return function (...args) {
    if (this.hypnotized || this.dead) return attack.apply(this, args);
    const own = this._objdataOwn;
    // Football Mech reads the shared value when pushing a hypnotized zombie.
    const shared = key === 'PushFailDamage' && this.objdata;
    // The laser's delay uses raw dt, while its sweep already uses scaled dt.
    if (key === 'EyeLaserTotalDamage') args[1] *= CRISIS_FACTOR;
    this._objdataOwn = damageView(own, key);
    try {
      if (shared) this.objdata = damageView(shared, key);
      return attack.apply(this, args);
    } finally {
      this._objdataOwn = own;
      if (shared) this.objdata = shared;
    }
  };
}

// Only the plant-side lawn installs combat hooks. The replica already plays
// the authoritative animation rates, positions and health changes.
export function createMechCrisis(Zombie) {
  const Mech = native('MechZombie'), Imp = native('FutureImpZombie'), Boss = native('ZombossMechZombie');
  const pool = globalThis.System?.get?.('chunks:///_virtual/CharacterManager.ts')?.ZombiePool;
  const moveBoss = mechMovement(Boss, pool, CRISIS_FACTOR, ['moveTween', 'jumpHeightTween']);
  if (!Zombie || !Mech || !Imp || !moveBoss) return;
  const health = new CrisisHealth();
  const eligible = z => !z.dead && !z.hypnotized && (z instanceof Mech || z instanceof Imp || z instanceof Boss ||
    ((z.master instanceof Mech || z.Zombie_Type === 'future_protector_shield') && !z.master?.hypnotized));

  // Boss stage changes, interrupted charges and EMP all share mechStunningCD.
  // Remember the cause before a cast so only an actual peach stun is released.
  const empBosses = new WeakSet();
  const unwatch = patchMethods(patch => {
    patch(Boss.prototype, 'stunAction', stun => function (...args) {
      empBosses.delete(this);
      return stun.apply(this, args);
    });
    patch(Boss.prototype, 'empStun', emp => function (...args) {
      const alreadyStunned = this.mechStunningCD > 0 && !empBosses.has(this);
      const result = emp.apply(this, args);
      if (!alreadyStunned && this.mechStunningCD > 0) empBosses.add(this);
      return result;
    });
  });

  function boost() {
    return patchMethods(patch => {
      function required(proto, key, wrap) {
        if (!patch(proto, key, wrap)) throw new Error('missing native ' + key);
      }
      // Components can leave and re-enter the pool between two clock ticks.
      patch(Zombie.prototype, 'characterOnDisable', disable => function (...args) {
        health.removeUnit(this);
        return disable.apply(this, args);
      });
      // GE uses this clock for walking, bite intervals, attack animations and
      // ability timers. The attack power multiplier below is independent.
      required(Zombie.prototype, 'shouldSpeedScale', speed => function (...args) {
        const rate = speed.apply(this, args);
        return eligible(this) && !(this.mechStunningCD > 0) ? rate * CRISIS_FACTOR : rate;
      });
      required(Zombie.prototype, 'damageScale', damage => function (...args) {
        const rate = damage.apply(this, args);
        return eligible(this) ? rate / CRISIS_FACTOR : rate;
      });
      for (const kind of ['Plant', 'Zombie', 'Tomb', 'Gum']) {
        required(Zombie.prototype, 'when' + kind + 'Detected', hit => function (target, details, dt) {
          if (eligible(this)) details = details.replaceDamage(details.damage * CRISIS_FACTOR);
          return hit.call(this, target, details, dt);
        });
      }
      for (const type of [Mech, Imp, Boss]) {
        required(type.prototype, 'empStun', emp => function (...args) {
          if (!eligible(this)) return emp.apply(this, args);
        });
      }
      const garg = native('FutureGargantuarZombie')?.prototype;
      required(garg, 'specialMechUpdate', fn => poweredAttack(fn, 'EyeLaserTotalDamage'));
      required(garg, '_smash', fn => poweredAttack(fn, 'SmashDamage'));
      required(native('FutureMechFootballZombie')?.prototype, '_pushPlants', fn => poweredAttack(fn, 'PushFailDamage'));
      required(Boss.prototype, 'stabOnLnC', fn => poweredAttack(fn, 'StompDamageToZombies'));
      // The boss sets a fixed animation rate each frame. Its walk methods also
      // use lockedTimeScale to compute tween duration, so leave that getter alone.
      required(Boss.prototype, 'characterUpdate', update => function (...args) {
        const result = update.apply(this, args);
        if (eligible(this) && !this.introing && !this.isWalking && !(this.mechStunningCD > 0) && this.body?.db) {
          this.body.db.timeScale *= CRISIS_FACTOR;
        }
        return result;
      });
    });
  }

  let restore;
  function update() {
    if (!pool.cm) throw new Error('zombie pool unavailable');
    const units = [];
    for (const z of pool.pool()) {
      if (!eligible(z)) continue;
      units.push(z);
      if (z.empCD > 0) {
        z.empCD = 0;
        z.body.playAnimation('StunEnd', Infinity);
      }
      if (empBosses.delete(z) && z.mechStunningCD > 0 && !z.stunningBetweenStages) {
        z.stunRollBackTween?.stop();
        z.stunEnd();
      }
    }
    health.sync(units);
    moveBoss(true);
  }
  function end() {
    const undo = restore;
    restore = null;
    try { undo?.(); }
    finally {
      health.clear();
      moveBoss(false);
    }
  }
  return {
    boosted: z => health.boosted(z),
    start() {
      restore ??= boost();
      update();
    },
    update, end,
    close() {
      try { end(); }
      finally { unwatch?.(); }
    },
  };
}
