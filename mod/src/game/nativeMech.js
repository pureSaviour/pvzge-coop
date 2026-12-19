// Zomboss movement bypasses walkPixelPerSecond. Remember each Cocos tween's
// own rate across mid-jump casts, replacement, hypnosis and early teardown.
export function mechMovement(Mech, zombies, multiplier, keys = ['moveTween']) {
  if (typeof Mech !== 'function' || typeof zombies?.pool !== 'function') return;
  const boosted = new Map();
  return active => {
    const moving = new Set();
    if (active && zombies.cm) {
      for (const z of zombies.pool()) {
        if (!(z instanceof Mech) || z.dead || z.hypnotized) continue;
        for (const key of keys) {
          const tween = z[key];
          if (typeof tween?.timeScale !== 'function' || typeof tween.getTimeScale !== 'function') continue;
          moving.add(tween);
          if (boosted.has(tween)) continue;
          const speed = tween.getTimeScale();
          if (!Number.isFinite(speed)) continue;
          boosted.set(tween, speed);
          tween.timeScale(speed * multiplier);
        }
      }
    }
    for (const [tween, speed] of boosted) {
      if (moving.has(tween)) continue;
      boosted.delete(tween);
      if (tween.getTimeScale() === speed * multiplier) tween.timeScale(speed);
    }
  };
}
