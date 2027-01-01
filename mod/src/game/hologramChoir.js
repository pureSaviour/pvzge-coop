import { onLawn } from '../match/economy.js';

export const CHOIR_SECONDS = 6;
export const NOTES_SECONDS = .75;
export const HOLOGRAM = Symbol('hologram');
const validLane = lane => onLawn(lane, 0);

// Use card models plus the variants summoned by the arcade and the stage.
export function choirTypes(world) {
  return new Set([...world.zombies.map(z => z.type), 'eighties_8bit_armor1', 'eighties_8bit_armor2',
    'zombossmech_eighties2', 'zombossmech_modern_eighties']);
}

export class HologramChoir {
  constructor(items) {
    this.items = items;
    this.types = choirTypes(items.world);
    this.frames = [];
    this.ids = new Set();
    this.sequence = 0;
  }

  async cast() {
    const { engine, lifetime: { signal }, now, log, spawnType } = this.items;
    if (!engine.hologramSources || !engine.prepareHologram) return { ok: false, reason: 'unsupported' };
    const sources = engine.hologramSources().filter(s => validLane(s.lane) && Number.isFinite(s.x) &&
      Number.isFinite(s.maxHp) && s.maxHp > 0 && !this.ids.has(s.id));
    if (!sources.length) return { ok: false, reason: 'no-target' };
    // Prepare detached hitboxes first. A failed load or match exit must never
    // leave half a team on the lawn, or a live proxy awaiting its private ID.
    const batch = sources.map(s => {
      const type = this.types.has(s.type) ? s.type : spawnType?.(s.id);
      return { id: ++this.sequence, type: this.types.has(type) ? type : 'eighties',
        lane: s.lane, x: Math.max(0, s.x - 1), eating: false };
    });
    let committed = false;
    try {
      const ready = await Promise.allSettled(batch.map(async (f, i) => {
        f.body = await engine.prepareHologram(sources[i].maxHp * .3);
        if (!f.body) throw new Error('missing hologram hitbox');
      }));
      if (signal.aborted) return { ok: false, reason: 'match-over' };
      const failure = ready.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
      const start = now();
      for (const f of batch) {
        f.start = start;
        f.body.mount(f.lane, f.x);
        f.targetId = f.body.id;
        this.ids.add(f.targetId);
      }
      this.frames.push(...batch);
      committed = true;
      return { ok: true, snapshot: true };
    } catch (e) {
      log('choir cast: ' + e.message);
      return { ok: false, reason: 'spawn-failed' };
    } finally {
      if (!committed) for (const f of batch) this.release(f);
    }
  }

  release(f) {
    if (!f.body) return;
    try { f.body.close(); }
    catch (e) { this.items.log('choir cleanup: ' + e.message); }
    this.ids.delete(f.targetId);
    f.body = null;
  }

  tick() {
    if (!this.frames.length) return;
    const now = this.items.now();
    this.frames = this.frames.filter(f => {
      if (f.broken != null) return now - f.broken < NOTES_SECONDS;
      if (now - f.start >= CHOIR_SECONDS - 1e-8) {
        this.release(f);
        return false;
      }
      let pose;
      try { pose = f.body.read(); }
      catch (e) { this.items.log('choir target: ' + e.message); }
      if (!pose) {
        this.release(f);
        f.broken = now;
      } else {
        f.x = pose.x;
        f.lane = pose.lane;
        f.eating = pose.eating;
      }
      return true;
    });
  }

  snapshot() {
    const now = this.items.now();
    return this.frames.map(f => [f.id, f.type, f.lane, Math.round(f.x * 1000) / 1000, f.eating,
      now - f.start, f.broken == null ? null : now - f.broken]);
  }

  close() {
    for (const f of this.frames) this.release(f);
    this.frames.length = 0;
  }
}

export function readChoir(raw, at, types) {
  const frames = new Map();
  if (!Array.isArray(raw) || !Number.isFinite(at)) return frames;
  for (const row of raw) {
    if (!Array.isArray(row)) continue;
    const [id, type, lane, x, eating, age, burst] = row;
    if (!Number.isSafeInteger(id) || id <= 0 || !types.has(type) || !validLane(lane) ||
        !Number.isFinite(x) || x < 0 || x > 32 || typeof eating !== 'boolean' ||
        !Number.isFinite(age) || age < 0 || age >= CHOIR_SECONDS + NOTES_SECONDS ||
        (burst === null ? age >= CHOIR_SECONDS : !Number.isFinite(burst) || burst < 0 ||
          burst > age || burst >= NOTES_SECONDS || age - burst >= CHOIR_SECONDS)) continue;
    frames.set(id, { id, type, lane, x, eating, start: at - age, broken: burst == null ? null : at - burst,
      sampleX: x, at });
  }
  return frames;
}

// Mirror motion on the same buffered clock as the projectiles. Pose changes,
// lane changes and the note burst must wait for their own snapshot.
export function interpolateChoir(frames, next, now) {
  for (const f of frames) {
    const to = next.get(f.id);
    if (f.broken != null || !to || f.type !== to.type || f.lane !== to.lane || to.at <= f.at) continue;
    const ratio = Math.min(1, Math.max(0, (now - f.at) / (to.at - f.at)));
    f.x = f.sampleX + (to.sampleX - f.sampleX) * ratio;
  }
}
