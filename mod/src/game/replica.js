// Zombie side = replica. Mirrors the authority's board: spawns what it is told, removes what died,
// and pulls health/position back in line on every snapshot. Native entities the authority does not know
// (summons from the local simulation) are removed after a short grace period.
import { M, SNAPSHOT_MS, unpackEntity } from '../../../shared/protocol.js';
import { fogColumnCount, SANDSTORM_TAIL_SECONDS, syncSceneItems } from './items.js';

const ORPHAN_GRACE_MS = 1500;
const MISSING_GRACE_MS = 1000;
const HP_TOLERANCE = 2;
const POSITION_BLEND_SECONDS = SNAPSHOT_MS / 1000;
const MAX_PLAYBACK_LAG = 2;
const COMMAND_TIMEOUT_MS = 4000;
const MISSING_FROM_BASELINE = {};

export class Replica {
  constructor({ ctx, send, engine = null, log = () => {}, trace = () => {}, now = () => Date.now(), onVisual = () => {} }) {
    this.onVisual = onVisual;
    this.ctx = ctx;
    this.engine = engine;
    this.send = send;
    this.log = log;
    this.trace = trace;
    this.now = now;
    this.byRemote = new Map();     // authority id -> { handle, lastSeen }
    this.byLocal = new Map();      // local id -> authority id
    this.pending = new Map();      // authority id -> latest frame while its local spawn is pending
    this.pendingRemovals = new Map();
    this.retired = new Set();      // explicit authoritative deaths also cancel in-flight spawns
    this.repaired = new Set();     // at most one repair for a locally missing copy
    this.orphans = new Map();      // local id -> first seen
    this.econ = null;
    this.fogColumns = 0;
    this.running = false;
    this.seq = 0;
    this.waiting = new Map();      // seq -> command and its pending result
    this.latestFrame = 0;
    this.playedStorms = new Set();
    this.traceSnapshotAt = -Infinity;
    this.stats = { snapshots: 0, animations: 0, stale: 0, resets: 0, stalls: 0, seeks: 0 };
    this.resetTimeline();
  }

  begin() {
    if (this.running) return;
    this.running = true;
    this.mowers = this.engine?.replicaMowers?.();
    this.mowers?.sync();
    this.offMotion = this.ctx.clock?.onTick?.(({ deltaSeconds, paused }) => {
      this.advanceMotion(paused ? 0 : deltaSeconds);
    });
  }
  stop() {
    this.running = false;
    this.offMotion?.();
    this.offMotion = null;
    for (const [id, entry] of this.byRemote) {
      if (entry.motion) this.remove(id);
    }
    this.mowers?.close();
    this.mowers = null;
    try { this.sunDrops?.close(); } catch (e) { this.log('sun cleanup: ' + e.message); }
    this.sunDrops = null;
    for (const command of this.waiting.values()) {
      clearTimeout(command.timer);
      command.resolve?.({ ok: false, reason: 'match-over' });
    }
    this.waiting.clear();
    this.resetTimeline();
    this.playedStorms.clear();
  }

  // ---------- commands to the authority ----------
  command(op, id, lane, col, option) {
    let command = [...this.waiting.values()].find(({ msg }) =>
      msg.op === op && msg.id === id && msg.lane === lane && msg.col === col && msg.option === option);
    if (command?.result) return command.result;
    const isNew = !command;
    if (isNew) {
      command = { msg: { k: M.CMD, seq: ++this.seq, op, id, lane, col, option } };
      this.waiting.set(command.msg.seq, command);
    }
    const result = new Promise(resolve => { command.resolve = resolve; });
    command.result = result;
    command.timer = setTimeout(() => this.finishCommand(command, false, 'unconfirmed'), COMMAND_TIMEOUT_MS);
    if (this.send(command.msg) === false) {
      if (isNew) this.waiting.delete(command.msg.seq);
      this.finishCommand(command, false, isNew ? 'disconnected' : 'unconfirmed');
    }
    return result;
  }

  finishCommand(command, ok, reason) {
    clearTimeout(command.timer);
    command.resolve?.({ ok, reason });
    command.resolve = command.result = null;
  }

  resume() {
    const timed = this.playTime != null || this.waitingForBaseline;
    this.resetTimeline();
    this.waitingForBaseline = timed;
    this.playbackScale = timed ? 0 : 1;
    this.trace('resume', this.diagnostics());
    for (const { msg } of this.waiting.values()) this.send(msg);
  }

  onAck(msg) {
    if (msg.econ) this.econ = msg.econ;
    const command = this.waiting.get(msg.seq);
    if (command) {
      this.waiting.delete(msg.seq);
      this.finishCommand(command, !!msg.ok, msg.reason);
    }
  }

  // ---------- mirroring ----------
  async ensure(e) {
    if (!e || !e.type || this.retired.has(e.id)) return;
    if (this.pending.has(e.id)) { this.pending.set(e.id, e); return; }
    const entry = this.byRemote.get(e.id);
    if (entry && safeAlive(entry.handle) && entry.type === e.type) { entry.lastSeen = this.now(); return; }
    if (entry && safeAlive(entry.handle)) { this.log(`mirror ${e.id}: ${entry.type} → ${e.type}`); this.remove(e.id); }
    else if (entry) {
      if (e.kind === 'zombie' && this.repaired.has(e.id)) return;
      if (e.kind === 'zombie') this.repaired.add(e.id);
      this.remove(e.id);
    }
    this.pending.set(e.id, e);
    try {
      const col = Math.max(0, Math.min(e.kind === 'zombie' ? 10 : 8, e.col ?? 8));
      let r = await this.ctx.spawns.spawn({ kind: e.kind, type: e.type, at: { laneIndex: e.lane ?? 0, columnIndex: col } });
      if (!r.ok && col > 8) r = await this.ctx.spawns.spawn({ kind: e.kind, type: e.type, at: { laneIndex: e.lane ?? 0, columnIndex: 8 } });
      if (!r.ok) { this.log(`mirror ${e.kind} ${e.type} failed: ${r.reason}`); return; }
      // an armoured zombie may come back as [zombie, armour]: map the zombie, never the armour
      const handle = r.entities.find(h => h.kind === e.kind) || r.entities[0];
      const removed = this.pendingRemovals.get(e.id);
      const latest = this.pending.get(e.id);
      if (!this.running || removed || this.retired.has(e.id) || latest.type !== e.type) {
        const removal = this.running ? removed : undefined;
        const motion = e.kind === 'zombie' && this.engine?.trackReplicaZombie?.(handle.id, e.lane);
        if (motion) {
          try {
            // positionAtImpact already saved the hit coordinates while the model was loading.
            if (removal?.effect === 'mower' && Number.isFinite(latest.boardX)) {
              motion.position(latest.boardX, latest.lane, latest.pose, latest);
            }
          } finally { motion.close(removal); }
        } else this.eliminate(handle, removal);
        return;
      }
      const local = { handle, type: e.type, lastSeen: this.now(), motion: null };
      this.byRemote.set(e.id, local);
      this.byLocal.set(handle.id, e.id);
      this.orphans.delete(handle.id);
      if (e.kind === 'zombie') this.trace('mapped', { id: e.id, localId: handle.id, type: e.type, frame: latest.frame });
      this.correct(local, latest, latest.flash === true);
    } catch (err) {
      this.log('mirror error: ' + err.message);
    } finally {
      // A command can reveal the true armoured type after a provisional snapshot started spawning.
      const latest = this.pending.get(e.id);
      const replace = this.running && latest.type !== e.type && !this.pendingRemovals.has(e.id);
      this.pending.delete(e.id);
      this.pendingRemovals.delete(e.id);
      if (replace) this.ensure(latest);
    }
  }

  forget(remoteId) {
    const entry = this.byRemote.get(remoteId);
    if (!entry) return;
    this.byRemote.delete(remoteId);
    this.byLocal.delete(entry.handle.id);
  }

  remove(remoteId, message) {
    const entry = this.byRemote.get(remoteId);
    if (!entry) return;
    this.forget(remoteId);
    try {
      if (entry.motion) entry.motion.close(message);
      else this.eliminate(entry.handle, message);
    } catch {}
  }

  positionAtImpact(id, position, at) {
    if (!Array.isArray(position)) return;
    const [lane, x] = position;
    if (!Number.isInteger(lane) || lane < 0 || lane >= 5 || !Number.isFinite(x)) return;
    const entry = this.byRemote.get(id);
    if (!entry?.motion) {
      const pending = this.pending.get(id);
      if (pending) this.pending.set(id, { ...pending, lane, boardX: x, at });
      return;
    }
    entry.lane = lane;
    entry.x = entry.fromX = entry.toX = x;
    entry.sample = { x, at, elevation: entry.elevation };
    entry.blend = 1;
    entry.motion.position(x, lane, entry.pose, entry.visual, this.playbackScale, entry.elevation);
  }

  eliminate(handle, message) {
    if (!safeAlive(handle)) return;
    if (message?.effect === 'smash' || message?.effect === 'burn') {
      const source = this.byRemote.get(message.source)?.handle.id;
      try { if (this.engine?.playPlantDefeat?.(handle.id, message.effect, source)) return; } catch {}
    }
    handle.eliminate();
  }

  correct(entry, e, flash = false) {
    const { handle } = entry;
    let snap;
    try { snap = handle.snapshot(); } catch { return; }
    if (e.kind === 'zombie') this.setMotionTarget(entry, e, snap);
    const knightHp = e.knightHp;
    let knightSynced = false;
    if (e.kind === 'zombie' && Number.isFinite(knightHp) && knightHp >= 0 && entry.motion?.syncKnightHelmet) {
      try {
        if (!entry.motion.syncKnightHelmet(knightHp)) return;
        knightSynced = true;
        snap = handle.snapshot();
      } catch (error) { this.log('mirror knight helmet: ' + error.message); return; }
    }
    const local = snap.health?.totalCurrent;
    const applyHealth = () => {
      if (!Number.isFinite(local) || !Number.isFinite(e.hp)) return;
      // Damage takes the natural order (armour first) and never kills: the zombie is alive on the authority,
      // which alone decides deaths (REMOVED). 0.4.2 used armorProtection:false, which hit the body of armoured
      // zombies directly, killed them and made the next snapshot respawn them, over and over.
      if (local - e.hp > (flash ? 0 : HP_TOLERANCE)) {
        const amount = Math.min(local - e.hp, local - 1);
        const armorProtection = !(knightSynced && knightHp > 0);
        if (amount > 0) { try { handle.damage(amount, { flash, armorProtection }); } catch {} }
      }
      else if (e.hp - local > HP_TOLERANCE) { try { handle.heal(e.hp - local); } catch {} }
    };
    if (entry.motion) entry.motion.applyHealth(applyHealth);
    else applyHealth();
  }

  setMotionTarget(entry, e, snap) {
    const x = Number.isFinite(e.boardX) ? e.boardX : e.col;
    if (!Number.isFinite(x) || !Number.isInteger(e.lane) || e.lane < 0 || e.lane >= 5) return;
    if (!entry.motion) {
      const motion = this.engine?.trackReplicaZombie?.(entry.handle.id, snap.laneIndex, (event, visual, detail) => {
        if (event === 'seek') this.stats.seeks++;
        this.trace('animation-' + event, { id: e.id, localId: entry.handle.id, type: entry.type,
          frame: visual?.animationFrame ?? visual?.frame, at: visual?.animationAt ?? visual?.at,
          playTime: this.playTime, animation: visual?.animation, ...detail });
      });
      if (!motion) {
        if (!entry.motionMissing) this.trace('missing-native-zombie', { id: e.id, localId: entry.handle.id, type: entry.type, frame: e.frame });
        entry.motionMissing = true;
        return;
      }
      Object.assign(entry, { motion, x, fromX: x, toX: x, blend: 1, lane: e.lane, pose: e.pose || 'idle', elevation: e.elevation });
      motion.position(x, e.lane, entry.pose, e, this.playbackScale);
    }
    entry.sample = { x, at: e.at, elevation: e.elevation };
    if (x !== entry.toX) {
      entry.fromX = entry.x;
      entry.toX = x;
      entry.blend = 0;
    }
    entry.lane = e.lane;
    entry.pose = e.pose || (entry.toX !== entry.x ? 'walk' : 'idle');
    entry.visual = e;
  }

  advanceMotion(dt) {
    if (!this.running || !Number.isFinite(dt) || dt < 0) return;
    const before = this.playTime;
    this.playbackScale = this.waitingForBaseline || dt === 0 ? 0 : 1;
    if (this.playTime != null) {
      const waited = Math.min(this.bufferWait, dt);
      this.bufferWait -= waited;
      this.playTime = Math.min(this.latestTime, this.playTime + dt - waited);
      const elapsed = this.playTime - before;
      this.playbackScale = dt > 0 ? Math.max(0, Math.min(1, elapsed / dt)) : 0;
      this.stallSeconds = elapsed > 0 || waited > 0 ? 0 : this.stallSeconds + dt;
      if (this.stallSeconds >= .3 && !this.stallReported) {
        this.stallReported = true;
        this.stats.stalls++;
        this.trace('playback-stalled', this.diagnostics());
      } else if (elapsed > 0 && this.stallReported) {
        this.stallReported = false;
        this.trace('playback-resumed', this.diagnostics());
      }
      while (this.timeline.length && this.timeline[0].at <= this.playTime + 1e-9) this.applyFrame(this.timeline.shift());
    }
    // A hit can be the last known position before a zombie disappears from the next snapshot.
    // Use the first intervening sample per zombie. A discrete move blocks interpolation across it.
    const targets = new Map();
    let next;
    for (const packet of this.timeline) {
      if (packet.k === M.SNAP) { next = packet; break; }
      if (packet.k === M.MOVED) {
        for (const id of packet.entities.keys()) if (!targets.has(id)) targets.set(id, null);
      } else if (packet.k === M.IMPACT && packet.entity) {
        const e = packet.entity;
        if (!targets.has(e.id)) targets.set(e.id, e);
      } else if (packet.k === M.REMOVED && Array.isArray(packet.position)) {
        const id = packet.effect === 'mower' ? packet.id : packet.source;
        const [lane, boardX] = packet.position;
        if (id && !targets.has(id)) targets.set(id, { lane, boardX, at: packet.at });
      }
    }
    if (this.playTime == null) {
      this.sunDrops?.tick(dt);
      this.mowers?.tick?.(dt);
    } else {
      this.sunDrops?.interpolate?.(next?.sunDrops, next?.at, this.playTime);
      this.mowers?.interpolate?.(next?.mowerFrames, next?.at, this.playTime);
    }
    for (const [id, entry] of this.byRemote) {
      if (!entry.motion) continue;
      const { sample } = entry;
      let elevation = sample?.elevation;
      if (this.playTime != null && Number.isFinite(sample?.at)) {
        const target = targets.has(id) ? targets.get(id) : next?.entities.get(id);
        const to = target?.boardX ?? target?.col;
        const span = (target?.at ?? sample.at) - sample.at;
        const ratio = Math.min(1, Math.max(0, (this.playTime - sample.at) / (span || 1)));
        entry.x = target?.lane === entry.lane && span > 0 && Number.isFinite(to) ? sample.x + (to - sample.x) * ratio : sample.x;
        if (span > 0 && Number.isFinite(elevation) && Number.isFinite(target?.elevation)) {
          elevation += (target.elevation - elevation) * ratio;
        }
      } else {
        entry.blend = Math.min(1, entry.blend + dt / POSITION_BLEND_SECONDS);
        entry.x = entry.fromX + (entry.toX - entry.fromX) * entry.blend;
      }
      entry.elevation = elevation;
      entry.motion.position(entry.x, entry.lane, entry.pose, entry.visual, this.playbackScale, elevation);
    }
  }

  onSnapshot(msg) {
    if (!this.running) return;
    try { syncSceneItems(this.engine, msg.sceneItems); } catch (e) { this.log('scene items: ' + e.message); }
    for (const storm of msg.sceneItems?.storms || []) this.playVisual(storm);
    this.mowers ??= this.engine?.replicaMowers?.();
    this.mowers?.sync(msg.mowers, msg.mowerFrames, msg.at);
    if (Array.isArray(msg.sunDrops)) {
      try {
        this.sunDrops ??= this.engine?.mirrorSunDrops?.();
        this.sunDrops?.sync(msg.sunDrops, msg.at);
      } catch (e) { this.log('sun mirror: ' + e.message); }
    }
    const now = this.now();
    const present = msg.entities ?? decodeEntities(msg);
    for (const e of present.values()) this.applyEntity(e, now);
    for (const [remoteId, entry] of [...this.byRemote]) {
      if (!present.has(remoteId) && (msg.baseline || now - entry.lastSeen > MISSING_GRACE_MS)) this.remove(remoteId);
    }
    if (msg.baseline) {
      for (const id of this.pending.keys()) {
        if (!present.has(id) && !this.pendingRemovals.has(id)) this.pendingRemovals.set(id, MISSING_FROM_BASELINE);
      }
    }
    this.sweepOrphans(now);
  }

  applyEntity(e, now = this.now()) {
    if (this.retired.has(e.id)) return;
    if (this.pendingRemovals.get(e.id) === MISSING_FROM_BASELINE) this.pendingRemovals.delete(e.id);
    const entry = this.byRemote.get(e.id);
    if (entry && safeAlive(entry.handle) && entry.type === e.type) { entry.lastSeen = now; this.correct(entry, e, e.flash === true); }
    else this.ensure(e);
  }

  sweepOrphans(now) {
    let locals = [];
    try { locals = this.ctx.entities.list({ kinds: ['plant', 'zombie', 'tomb'], alive: true }); } catch { return; }
    const seen = new Set();
    for (const h of locals) {
      if (this.byLocal.has(h.id)) continue;
      seen.add(h.id);
      const first = this.orphans.get(h.id);
      if (first === undefined) this.orphans.set(h.id, now);
      else if (now - first > ORPHAN_GRACE_MS) { try { h.eliminate(); } catch {} this.orphans.delete(h.id); }
    }
    for (const id of [...this.orphans.keys()]) if (!seen.has(id)) this.orphans.delete(id);
  }

  onMessage(msg) {
    if (msg.k === M.ACK) { this.onAck(msg); return; }
    if (!this.running) return;
    if (msg.k === M.BEGIN) { if (msg.econ) this.econ = msg.econ; return; }
    const timed = Number.isSafeInteger(msg.frame) && Number.isFinite(msg.at);
    if (timed && msg.frame <= this.latestFrame) {
      this.stats.stale++;
      return;
    }
    if (msg.k === M.SNAP) {
      if (msg.econ) this.econ = msg.econ;
      if (Array.isArray(msg.sceneItems?.fog)) this.fogColumns = fogColumnCount(msg.sceneItems.fog);
    }
    if (msg.k === M.IMPACT) {
      const e = unpackEntity(msg.e);
      if (!e) return;
      msg = { ...msg, entity: { ...e, at: msg.at, frame: msg.frame, flash: true } };
    }
    if (!timed) {
      this.applyFrame(msg);
      return;
    }
    this.latestFrame = msg.frame;
    this.latestTime = Math.max(this.latestTime, msg.at);
    if (msg.k === M.SNAP || msg.k === M.MOVED) msg = { ...msg, entities: decodeEntities(msg) };
    if (msg.k === M.SNAP) {
      this.stats.snapshots++;
      if (this.playTime == null || msg.baseline || msg.at - this.playTime > MAX_PLAYBACK_LAG) {
        this.stats.resets++;
        this.trace('baseline', { frame: msg.frame, at: msg.at, previousTime: this.playTime,
          queued: this.timeline.length, reason: msg.baseline ? 'authority' : this.playTime == null ? 'first-snapshot' : 'lag' });
        this.timeline = [];
        this.playTime = msg.at;
        this.bufferWait = POSITION_BLEND_SECONDS;
        this.waitingForBaseline = false;
        this.playbackScale = 0;
        this.stallSeconds = 0;
        this.stallReported = false;
        this.onSnapshot({ ...msg, baseline: true });
        return;
      }
      if (msg.at - this.traceSnapshotAt >= 2) {
        this.traceSnapshotAt = msg.at;
        this.trace('snapshot', { frame: msg.frame, at: msg.at, entities: msg.entities.size, ...this.diagnostics() });
      }
    }
    if (this.playTime == null || msg.at <= this.playTime) this.applyFrame(msg);
    else this.timeline.push(msg);
  }

  resetTimeline() {
    this.timeline = [];
    this.playTime = null;
    this.latestTime = 0;
    this.bufferWait = 0;
    this.playbackScale = 1;
    this.waitingForBaseline = false;
    this.stallSeconds = 0;
    this.stallReported = false;
  }

  diagnostics() {
    return { ...this.stats, latestFrame: this.latestFrame, latestTime: this.latestTime, playTime: this.playTime,
      playbackScale: this.playbackScale, queued: this.timeline.length, mapped: this.byRemote.size, pending: this.pending.size };
  }

  playVisual(msg) {
    if (msg.handler === 'sandstorm' && Number.isSafeInteger(msg.frame)) {
      if (this.playedStorms.has(msg.frame) || this.playTime >= msg.at + msg.seconds + SANDSTORM_TAIL_SECONDS) return;
      this.playedStorms.add(msg.frame);
    }
    this.onVisual(msg);
  }

  applyFrame(msg) {
    switch (msg.k) {
      case M.SPAWNED: {
        const e = unpackEntity(msg.e);
        if (e) this.ensure({ ...e, at: msg.at, frame: msg.frame });
        break;
      }
      case M.ANIMATION: {
        const entry = this.byRemote.get(msg.id);
        const pending = this.pending.get(msg.id);
        const action = { animation: msg.animation, animationFrame: msg.frame, animationAt: msg.at };
        this.stats.animations++;
        this.trace('animation-event', { id: msg.id, frame: msg.frame, at: msg.at, playTime: this.playTime,
          animation: msg.animation, mapped: Boolean(entry?.motion), pending: Boolean(pending) });
        if (entry?.visual) {
          entry.visual = { ...entry.visual, ...action };
          // A later snapshot or death can also fall within this tick.
          entry.motion.position(entry.x, entry.lane, entry.pose, entry.visual, this.playbackScale, entry.elevation);
        }
        if (pending) this.pending.set(msg.id, { ...pending, ...action });
        break;
      }
      case M.MOVED:
        for (const e of (msg.entities ?? decodeEntities(msg)).values()) this.applyEntity(e);
        break;
      case M.IMPACT: this.applyEntity(msg.entity); break;
      case M.REMOVED: {
        const id = String(msg.id);
        if (msg.effect === 'mower') {
          this.mowers?.impact?.(msg.position?.[0], msg.mower, msg.at);
          this.positionAtImpact(id, msg.position, msg.at);
        } else if (msg.source) {
          this.positionAtImpact(msg.source, msg.position, msg.at);
        }
        if (id.startsWith('z:') || this.pending.get(id)?.kind === 'zombie') this.retired.add(id);
        if (this.pending.has(id)) this.pendingRemovals.set(id, msg);
        this.remove(id, msg);
        break;
      }
      case M.ITEM:
        this.playVisual(msg);
        break;
      case M.SNAP: this.onSnapshot(msg); break;
    }
  }
}

function decodeEntities(msg) {
  const entities = new Map();
  for (const tuple of msg.ents || []) {
    const e = unpackEntity(tuple);
    if (e) entities.set(e.id, { ...e, at: msg.at, frame: msg.frame });
  }
  return entities;
}

function safeAlive(handle) {
  try { return !!handle && handle.isAlive(); } catch { return false; }
}
