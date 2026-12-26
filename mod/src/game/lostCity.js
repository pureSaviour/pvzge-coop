export const NIGHT_STORM_SECONDS = 6;
export const FLASH_STARTS = [2, 4];
const LIGHT_SECONDS = 1;

// The return to daylight at six seconds is silent. Only the two windows
// below trigger thunder, even when a frame arrives late or after a pause.
export function nightStormFrame(age) {
  const time = age + 1e-8;
  if (!(age >= 0 && time < NIGHT_STORM_SECONDS)) return null;
  const index = FLASH_STARTS.findIndex(start => time >= start && time < start + LIGHT_SECONDS);
  const progress = index < 0 ? 0 : Math.max(0, age - FLASH_STARTS[index]) / LIGHT_SECONDS;
  return { age, flash: index + 1, progress };
}

// Only the plant lawn owns a storm. The zombie replica never receives an
// item event, a sound request or a visual state for it.
export class NightStorm {
  constructor(items) {
    this.start = items.now();
    this.log = items.log;
    this.update(items);
  }

  update({ now, engine }) {
    const previous = this.frame;
    this.frame = nightStormFrame(now() - this.start);
    if (previous?.flash === this.frame?.flash) return;
    this.restore();
    if (!this.frame) return;
    try {
      if (this.frame.flash) engine.playThunderSound?.();
      else this.restoreLawn = engine.blackoutLawn?.();
    } catch (e) { this.log('night storm: ' + e.message); }
  }

  // Pausing stops the lawn clock. Keep drawing its last frame, including
  // when the DOM is the only thing hiding the lawn.
  overlayFrame() {
    return this.restoreLawn ? null : this.frame;
  }

  restore() {
    try { this.restoreLawn?.(); }
    catch (e) { this.log('night storm cleanup: ' + e.message); }
    this.restoreLawn = null;
  }
}
