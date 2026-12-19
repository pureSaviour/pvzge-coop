// GE lawn.dropSun starts a purple sun 700 - round(random * 200) units up.
// dropping.move integrates -3 at 0.5 * 60 per second with zero gravity.
// specialOnGroundHit resolves the sun immediately, with no ground timer.
export const SUN_FALL_SPEED = 3 * .5 * 60;
export const SUN_MAX_SECONDS = 700 / SUN_FALL_SPEED;
export const DECAY_DAMAGE = 700;
export const DECAY_BRAINS = 50;
const COLUMNS = 4;
const LANES = 5;

export const decayCell = (lane, col) => Number.isInteger(lane) && lane >= 0 && lane < LANES &&
  Number.isInteger(col) && col >= 0 && col < COLUMNS;

// One authoritative drop per id. The referee owns both mutually exclusive
// outcomes so a retransmission cannot earn brains after a successful click.
export class DecaySuns {
  drops = new Map();

  cast(seq, now, random = Math.random) {
    const cells = Array.from({ length: LANES * COLUMNS }, (_, i) => i);
    const wave = [];
    for (let i = 0; i < 4; i++) {
      const [index] = cells.splice(Math.floor(random() * cells.length), 1);
      const duration = (700 - Math.round(random() * 200)) / SUN_FALL_SPEED;
      const id = `sun:${seq}:${i}`;
      wave.push({ id, lane: Math.floor(index / COLUMNS), col: index % COLUMNS, end: now + duration });
    }
    // Keep all four original durations. In a shared column give the higher
    // destination the greater height so neither orb hides the other.
    for (let col = 0; col < COLUMNS; col++) {
      const line = wave.filter(drop => drop.col === col).sort((a, b) => a.lane - b.lane);
      const ends = line.map(drop => drop.end).sort((a, b) => b - a);
      line.forEach((drop, i) => { drop.end = ends[i]; });
    }
    for (const drop of wave) this.drops.set(drop.id, drop);
  }

  expire(now, onLand) {
    let brains = 0;
    for (const [id, drop] of this.drops) {
      if (now + 1e-8 < drop.end) continue;
      this.drops.delete(id);
      brains += DECAY_BRAINS;
      onLand?.(drop);
    }
    return brains;
  }

  take(id, now) {
    const drop = this.drops.get(id);
    if (!drop || now + 1e-8 >= drop.end) return;
    this.drops.delete(id);
    return drop;
  }

  snapshot(now) {
    return Array.from(this.drops.values(), ({ id, lane, col, end }) => [id, lane, col, end - now]);
  }
}

// The two clients need only a local deadline and the destination cell.
export function readDecaySuns(frames, at) {
  const suns = new Map();
  if (!Array.isArray(frames) || !Number.isFinite(at)) return suns;
  for (const frame of frames) {
    if (!Array.isArray(frame)) continue;
    const [id, lane, col, left] = frame;
    if (typeof id !== 'string' || !/^sun:\d+:[0-3]$/.test(id) || !decayCell(lane, col) ||
        !Number.isFinite(left) || left <= 0 || left > SUN_MAX_SECONDS + 1e-8) continue;
    suns.set(id, { id, lane, col, end: at + left });
  }
  return suns;
}
