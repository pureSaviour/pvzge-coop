import { patchMethods } from './nativePatch.js';

const native = name => globalThis.System?.get?.('chunks:///_virtual/' + name + '.ts');
const MAX_SOUNDS = 32;
const CLIP_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const EFFECT_NAME = /^(?:Plant_[A-Za-z0-9_]+|Zombie_[A-Za-z0-9_]+Hit\d*)$/;
const PRODUCE_FRAME = /^produce(?:food|sound|\d+)?$/i;

export function playThunderSound() {
  native('SoundRescourses')?.sounds?.playSkyThunderSound?.();
}

function isValidSoundKey(key) {
  return typeof key === 'string' && key.length <= 96 && (CLIP_ID.test(key) || EFFECT_NAME.test(key));
}

// The game queues requests, merges rapid volleys and picks a random clip in
// lateUpdate. Tag combat requests, then sample only the actual mixer output.
export function watchBattleSounds(findPlant, log = () => {}) {
  const mixer = native('SoundRescourses')?.sounds?.sr;
  if (typeof mixer?.playOneShot !== 'function' || typeof mixer.lateUpdate !== 'function') return;
  const Shot = native('commonShot')?.commonShot;
  const zombie = native('Character')?.CharacterType?.zombie ?? 0;
  const requested = new Set();
  let active = false, sequence = 0;
  let previous = [], current = [];

  const combat = (original, include) => function (...args) {
    const before = active;
    active = !include || include.apply(this, args);
    try { return original.apply(this, args); }
    finally { active = before; }
  };
  function record(clip, volume, speed = 1) {
    if (!requested.has(clip) || current.length >= MAX_SOUNDS || !(volume > 0)) return;
    try {
      const key = typeof clip === 'string' ? clip : clip?._uuid;
      if (isValidSoundKey(key)) current.push([++sequence, key, Math.min(1, volume), speed]);
    } catch (e) { log('combat sound: ' + e.message); }
  }
  const restore = patchMethods(patch => {
    patch(Shot?.prototype, 'playPopSound', original => combat(original, function () {
      return this.enemyType === zombie;
    }));
    patch(native('Zombie')?.Zombie?.prototype, 'playHurtSound', combat);
    patch(native('Armor')?.Armor?.prototype, 'playHurtSound', combat);
    for (const key of ['play', 'playArray', 'playTauri', 'playArrayTauri']) {
      patch(mixer, key, original => function (clips, ...args) {
        if (active) {
          if (Array.isArray(clips)) for (const clip of clips) requested.add(clip);
          else if (clips) requested.add(clips);
        }
        return original.call(this, clips, ...args);
      });
    }
    // The player's local volume stays local. Only Cocos takes a fourth argument before speed.
    patch(mixer, 'playOneShot', original => function (clip, volume, localVolume, mode, speed) {
      record(clip, volume, speed);
      return original.apply(this, arguments);
    });
    patch(mixer, 'playOneShotTauri', original => function (name, volume, localVolume, speed) {
      record(name, volume, speed);
      return original.apply(this, arguments);
    });
    patch(mixer, 'lateUpdate', original => function (...args) {
      try { return original.apply(this, args); }
      finally { requested.clear(); }
    });
  });
  return {
    watchPlant(id) {
      const plant = findPlant(id);
      if (!plant) return;
      return patchMethods(patch => {
        // Plants such as Shine Vine can both produce sun and attack.
        patch(plant, 'animationListener', original => combat(original, event => !PRODUCE_FRAME.test(event?.name)));
        for (const key of ['characterUpdate', 'specialPlantLateUpdate', 'specialPlantFood']) {
          patch(plant, key, combat);
        }
      });
    },
    snapshot(baseline) {
      // Consecutive snapshots can be coalesced by the file bridge. Repeat a
      // batch once, except when resuming a match with a fresh baseline.
      const batch = baseline ? [] : previous.concat(current);
      previous = baseline ? [] : current;
      current = [];
      return batch.length ? batch : undefined;
    },
    close() {
      requested.clear();
      restore?.();
    },
  };
}

// Only resolve local, loaded Cocos clips or native effect names. Never run a
// plant or projectile callback to reproduce its sound.
export function mirrorBattleSounds(cc, log = () => {}) {
  const mixer = native('SoundRescourses')?.sounds?.sr;
  if (!mixer) return;
  const AudioClip = cc?.AudioClip ?? cc?.js?.getClassByName?.('cc.AudioClip');
  let effects;
  const audio = native('TauriAudioAPI');
  if (audio?.tauriListAudioClips) {
    Promise.resolve().then(() => audio.tauriListAudioClips()).then(names => {
      effects = new Set(names.filter(name => EFFECT_NAME.test(name)));
    }).catch(e => log('sound list: ' + e.message));
  }
  let last = 0;
  const waiting = new Map();
  function play(key, volume, speed) {
    if (EFFECT_NAME.test(key)) {
      if (!effects) return false;
      // The local mixer applies SoundFXVolume on flush. The sending side
      // already applied cooldowns and selected the variant.
      if (effects.has(key)) mixer.playTauri?.(key, volume, 0, 0, false, true, speed);
    } else if (AudioClip) {
      const clip = cc.assetManager?.assets?.get(key);
      if (!clip) return false; // Plant or projectile prefab is still loading.
      if (clip instanceof AudioClip) mixer.playOneShot?.(clip, volume, undefined, NaN, speed);
    }
    return true;
  }
  return {
    sync(batch, at, baseline) {
      if (baseline) waiting.clear();
      if (Array.isArray(batch)) for (const entry of batch.slice(0, MAX_SOUNDS * 2)) {
        if (!Array.isArray(entry)) continue;
        const [id, key, volume, speed] = entry;
        if (!Number.isSafeInteger(id) || id <= last || !isValidSoundKey(key) ||
            !Number.isFinite(volume) || volume <= 0 || volume > 1 || !Number.isFinite(speed) || speed <= 0 || speed > 4) continue;
        last = id;
        if (!baseline && waiting.size < MAX_SOUNDS * 3) waiting.set(id, { key, volume, speed, at });
      }
      for (const [id, event] of waiting) {
        try {
          if (at - event.at <= .25 && !play(event.key, event.volume, event.speed)) continue;
        } catch (e) { log('sound mirror: ' + e.message); }
        waiting.delete(id);
      }
    },
  };
}
