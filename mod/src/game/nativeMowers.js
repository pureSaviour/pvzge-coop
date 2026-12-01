const LANES = 5;
const BLEND_SECONDS = .25;

function isActive(mower) {
  return !!mower && (!mower.node || (mower.node.isValid && mower.node.activeInHierarchy)) && !mower.dead;
}

function boardX(Square, lane, x) {
  if (!Number.isFinite(x) || !Square.SquareWidth) return null;
  return Math.round((x - Square.getSquareWorldPosition(lane, 0).x) / Square.SquareWidth * 1000) / 1000;
}

function frameOf(Square, lane, mower) {
  const x = boardX(Square, lane, mower.worldPositionX);
  return x === null ? null : [x, !mower.switching && !!mower.linearVelocity?.x];
}

function replace(target, key, wrapped) {
  const own = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value: wrapped });
  return () => {
    if (target[key] !== wrapped) return;
    if (own) Object.defineProperty(target, key, own);
    else delete target[key];
  };
}

export function watchMowers(Square, LawnMower, Zombie, onImpact) {
  if (!Square?.getLane || !LawnMower?.prototype?.detectEnemy || !Zombie?.prototype?.meetMower) return null;
  const mowers = [];
  const { detectEnemy } = LawnMower.prototype;
  const { meetMower } = Zombie.prototype;
  let detecting = null;
  const restoreDetect = replace(LawnMower.prototype, 'detectEnemy', function (...args) {
    const previous = detecting;
    detecting = this;
    mowers[this.lIndex] = this;
    try { return detectEnemy.apply(this, args); }
    finally { detecting = previous; }
  });
  const restoreImpact = replace(Zombie.prototype, 'meetMower', function (...args) {
    if (!detecting || !this.isAlive()) return meetMower.apply(this, args);
    const lane = detecting.lIndex;
    const x = boardX(Square, lane, this.worldPositionX);
    const mower = frameOf(Square, lane, detecting);
    const result = meetMower.apply(this, args);
    if (!this.isAlive()) onImpact(this.uuid, [lane, x], mower, args[0]);
    return result;
  });
  return {
    snapshot() {
      return Array.from({ length: LANES }, (_, lane) => {
        const idle = Square.getLane(lane)?.mower;
        if (idle) { mowers[lane] = idle; return null; }
        const mower = mowers[lane];
        return isActive(mower) ? frameOf(Square, lane, mower) : null;
      });
    },
    close() { restoreImpact(); restoreDetect(); },
  };
}

export function mirrorMowers(Square) {
  if (!Square?.getLane) return null;
  const lanes = [];

  function get(lane) {
    const mower = Square.getLane(lane)?.mower;
    const current = lanes[lane];
    if (!mower || current?.mower === mower) return current;
    current?.restore();
    const entry = { mower, launched: false, followsAuthority: false };
    const { move } = mower;
    const restoreDetect = replace(mower, 'detectEnemy', () => {});
    const restoreMove = replace(mower, 'move', function (...args) {
      return entry.followsAuthority ? this.realWorldPosition : move?.apply(this, args);
    });
    entry.restore = () => { restoreMove(); restoreDetect(); };
    lanes[lane] = entry;
    return entry;
  }

  function launch(entry) {
    if (entry.launched) return;
    entry.launched = true;
    entry.mower.launch();
  }

  function position(entry, lane, x) {
    if (Number.isFinite(x) && typeof Square.getSquareWorldPosition === 'function') {
      entry.mower.worldPositionX = Square.getSquareWorldPosition(lane, 0).x + x * Square.SquareWidth;
    }
  }

  function follow(entry, lane, frame, immediate = false) {
    if (!isActive(entry.mower) || !Array.isArray(frame) || !Number.isFinite(frame[0])) return;
    const [x, moving] = frame;
    entry.followsAuthority = true;
    launch(entry);
    if (moving && entry.mower.switching) entry.mower.animationListener?.({ name: 'switchingFalse' });
    if (immediate || entry.x === undefined) {
      entry.x = entry.from = entry.to = x;
      entry.blend = 1;
      position(entry, lane, x);
    } else if (entry.to !== x) {
      entry.from = entry.x;
      entry.to = x;
      entry.blend = 0;
    }
  }

  return {
    sync(available, frames, at) {
      for (let lane = 0; lane < LANES; lane++) {
        const entry = get(lane);
        if (!entry) continue;
        if (!Array.isArray(frames)) {
          if (available?.[lane] === false) launch(entry);
          continue;
        }
        if (frames[lane]) {
          follow(entry, lane, frames[lane], Number.isFinite(at));
          entry.sampleAt = at;
        }
        else if (available?.[lane] === false && isActive(entry.mower)) entry.mower.fade?.();
      }
    },
    impact(lane, frame, at) {
      if (!Number.isInteger(lane) || lane < 0 || lane >= LANES) return;
      const entry = get(lane);
      if (entry) {
        follow(entry, lane, frame, true);
        if (Number.isFinite(frame?.[0])) entry.sampleAt = at;
      }
    },
    interpolate(frames, at, time) {
      lanes.forEach((entry, lane) => {
        const end = frames?.[lane]?.[0];
        if (!entry.followsAuthority || !isActive(entry.mower) || !Number.isFinite(end) || !(at > entry.sampleAt)) return;
        const ratio = Math.min(1, Math.max(0, (time - entry.sampleAt) / (at - entry.sampleAt)));
        position(entry, lane, entry.x + (end - entry.x) * ratio);
      });
    },
    tick(dt) {
      lanes.forEach((entry, lane) => {
        if (!entry.followsAuthority || !(entry.blend < 1) || !isActive(entry.mower)) return;
        entry.blend = Math.min(1, entry.blend + dt / BLEND_SECONDS);
        entry.x = entry.from + (entry.to - entry.from) * entry.blend;
        position(entry, lane, entry.x);
      });
    },
    close() { lanes.forEach(entry => entry.restore()); },
  };
}
