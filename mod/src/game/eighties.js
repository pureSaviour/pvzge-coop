import { BOOST_FACTOR, BoostHealth, poweredAttack } from './nativeBoost.js';
import { patchMethods } from './nativePatch.js';
import { HOLOGRAM } from './hologramChoir.js';

const native = file => globalThis.System?.get?.('chunks:///_virtual/' + file + '.ts');
// Walk factors include GE's own jam modifiers.
export const PARTY = {
  jam_punk:  { walk: 1.5, walkKey: 'JamPunkWalkSpeed', bonus: '移速 +50%', native: '朋克推开植物' },
  jam_pop:   { walk: .8, walkKey: 'JamPopWalkSpeed', incoming: .75, bonus: '减伤 25%', native: '移速 −20%，闪耀保护身后队友' },
  jam_rap:   { rate: BOOST_FACTOR + .25, bonus: '攻速共 +75%', native: '麦克范围攻击，霹雳舞踢出队友' },
  jam_8bit:  { regen: .01, bonus: '每秒回血 1%', native: '街机召唤像素僵尸' },
  jam_metal: { walk: 1.25, walkKey: 'JamMetalWalkSpeed', power: BOOST_FACTOR + .25, bonus: '攻击力共 +75%', native: '移速 +25%，巨尸发射音波' },
};
export const JAMS = Object.keys(PARTY);
const tracks = [...JAMS, 'jam_ballad'];

export function readParty(frame, at) {
  if (!JAMS.includes(frame?.jam) || !Number.isFinite(frame.left) || frame.left <= 0 || frame.left > 30 + 1e-8 ||
      !Number.isFinite(at) || !Number.isFinite(at + frame.left)) return null;
  const playing = tracks.includes(frame.playing) ? frame.playing : frame.jam;
  return { jam: frame.jam, playing, until: at + frame.left };
}

// The plant lawn samples GE's regular wave timeout once, independent of damage.
export const partyDuration = random => 25 + 5 * random();

// Use the same entry point as a wave's NotificationEvents. GE drives the BGM,
// both stage layers and LevelPlay.LevelJamList from this one selection.
export function nativeJamPlayer() {
  const { FrontYard: yard, JamStyle: styles } = native('FrontYard') ?? {};
  const lawn = yard?.component;
  if (!lawn || typeof yard.setJamEffect !== 'function' || !Number.isInteger(styles?.jam_clear)) return;
  let previous = lawn.baseJamEffect ?? styles.jam_clear;
  let applied;

  function set(style) {
    // The boombox temporarily owns the current song and restores baseJamEffect
    // itself. Calling setJamEffect now would overwrite currentJam silently.
    if (lawn.boomboxCD > 0) lawn.baseJamEffect = style;
    else yard.setJamEffect(style);
  }
  return {
    play(jam) {
      const style = styles[jam];
      if (!tracks.includes(jam) || !Number.isInteger(style) || yard.component !== lawn) {
        throw new Error('native jam unavailable');
      }
      if (applied !== undefined && lawn.baseJamEffect !== applied) {
        // A boss may have changed stage during the party.
        previous = lawn.baseJamEffect;
      }
      applied = style;
      if (lawn.baseJamEffect !== style || (lawn.boomboxCD <= 0 && lawn.currentJam !== style)) set(style);
    },
    current: () => tracks.find(key => styles[key] === lawn.currentJam),
    close() {
      if (applied === undefined || yard.component !== lawn) return;
      if (lawn.baseJamEffect === applied || lawn.currentJam === applied) set(previous);
      applied = undefined;
    },
  };
}

const ally = z => !z.hypnotized && !z.dead && !z[HOLOGRAM];

// Scale only the time consumed by attacks. GE's general speed controls walking,
// control effects and several timers that should retain their original rates.
function faster(rate, index = 0) {
  return original => function (...args) {
    if (ally(this)) args[index] *= rate;
    return original.apply(this, args);
  };
}

function boostAttacks(Zombie, health, findClass, stats, player) {
  const { rate = BOOST_FACTOR, power = BOOST_FACTOR } = stats;
  const type = name => native(name)?.[name] ?? findClass?.(name);
  const Boss = type('ZombossMechZombie');
  const proto = Zombie.prototype;
  return patchMethods(patch => {
    // Punk and Glitter bypass whenPlantDetected on their special attacks but
    // still call defaultDetectPlant. GE computes bite damage as dps * dt.
    const bite = patch(proto, 'dps', read => function () {
      return read.call(this) * (ally(this) ? power : 1);
    }, 'get');
    if (!bite || !patch(proto, 'defaultDetectPlant', faster(rate))) throw new Error('native bite unavailable');
    if (stats.walk) {
      // Replace only the currently playing song's factor. The boombox solo
      // contributes none, and GE still owns slows, stuns and other modifiers.
      patch(proto, 'defaultShouldSpeedScale', read => function (...args) {
        const speed = read.apply(this, args);
        if (!this.isWalking || !ally(this)) return speed;
        const playing = PARTY[player.current()];
        const nativeWalk = playing?.walkKey ? this.objdataOwnOrg?.[playing.walkKey] ?? playing.walk : 1;
        return speed * (stats.walk / (nativeWalk || 1));
      });
    }
    if (stats.incoming) {
      // Armor forwards *already reduced* overkill to the next layer.
      const absorbing = new WeakSet();
      patch(proto, 'damageToArmors', hit => function (...args) {
        if (absorbing.has(this)) return hit.apply(this, args);
        absorbing.add(this);
        try { return hit.apply(this, args); }
        finally { absorbing.delete(this); }
      });
      if (!patch(proto, 'damageScale', read => function (...args) {
        return read.apply(this, args) * (ally(this) && !absorbing.has(this) ? stats.incoming : 1);
      })) throw new Error('native damage scale unavailable');
    }
    patch(proto, 'characterOnDisable', disable => function (...args) {
      health.removeUnit(this);
      return disable.apply(this, args);
    });
    // GE writes a fresh animation rate on each characterUpdate, including a
    // fixed rate for Zomboss. Leave the boss's stage transition stun untouched.
    patch(proto, 'characterUpdate', update => function (...args) {
      const result = update.apply(this, args);
      const boss = Boss && this instanceof Boss;
      const attacking = boss ? !this.introing && !(this.mechStunningCD > 0)
        : this.isEating || this.switching && /^(Attack|Smash|Throw|Rotate)/.test(this.body?.currentAnimationName);
      if (attacking && ally(this) && !this.isWalking && this.body?.db) this.body.db.timeScale *= rate;
      return result;
    });
    patch(Boss?.prototype, 'specialZombieUpdate', faster(rate));
    patch(type('EightiesPunkZombie')?.prototype, 'specialZombieUpdateForced', faster(rate));
    patch(type('EightiesBreakDancerZombie')?.prototype, 'specialZombieUpdateBeforePlantDetect', faster(rate));
    // The heavy metal giant uses the second (unscaled) argument for guitar swings.
    const garg = type('EightiesGargantuarZombie')?.prototype;
    patch(garg, 'specialGargantuarUpdate', faster(rate, 1));
    const damage = key => fn => poweredAttack(fn, key, power);
    patch(garg, '_smash', damage('SmashDamage'));
    // Guitar waves get their own damage from ProjectileProps after the smash.
    // Change only the projectile instance launched at plants during this cast.
    const plant = native('Character')?.CharacterType?.plant ?? 1;
    patch(native('Projectiles')?.PrjFunctions, 'shootOnePea', shoot => function (...args) {
      const shot = shoot.apply(this, args);
      if (args[0] !== 'eighties_gargantuar_wave' || args[5] !== plant) return shot;
      return shot?.then?.(projectile => {
        if (Number.isFinite(projectile?.damage)) projectile.damage *= power;
        return projectile;
      }) ?? shot;
    });
    patch(type('EightiesMCZombie')?.prototype, 'attack', damage('JamAttackDamage'));
    patch(type('EightiesGlitterZombie')?.prototype, 'whenZombieDetected', damage('WheelDamageToZombie'));
    patch(Boss?.prototype, 'stabOnLnC', damage('StompDamageToZombies'));
    patch(type('EightiesSpeaker')?.prototype, '_hit', damage('HitDamage'));
  });
}

export function createMusicParty(Zombie, findClass) {
  const pool = native('CharacterManager')?.ZombiePool;
  const player = nativeJamPlayer();
  if (!Zombie || !pool?.cm || !player) return;
  const health = new BoostHealth();
  let restore;
  return {
    boosted: z => health.boosted(z),
    start(jam) {
      restore = boostAttacks(Zombie, health, findClass, PARTY[jam], player);
      this.update(jam);
    },
    update(jam) {
      player.play(jam);
      health.sync(pool.pool().filter(ally));
    },
    heal(fraction) {
      for (const z of pool.pool()) {
        if (!ally(z) || !health.boosted(z) || !(z.health > 0 && z.health < z.toughness)) continue;
        const amount = z.toughness * fraction;
        if (z.hitPointHealths?.length) {
          // During a deferred transition GE has already capped HP at the
          // next threshold, but currentStage still points to the old one.
          if (z.willChangeStage >= 0) continue;
          // Native boss heal() calls onDamaged and can rewind a completed stage.
          const cap = z.hitPointHealths.at(-1 - z.currentStage) ?? z.toughness;
          if (z.health < cap) z.health = Math.min(cap, z.health + amount);
        } else z.heal(amount);
      }
    },
    playing: player.current,
    close() {
      try { restore?.(); }
      finally {
        try { health.clear(); }
        finally { player.close(); }
      }
    },
  };
}
