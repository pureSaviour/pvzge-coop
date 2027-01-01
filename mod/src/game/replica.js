// Mirrors the referee's accepted board, reports unexpected local deaths and native pause changes,
// and pulls health/position back in line on every snapshot. Native entities the authority does not know
// (summons from the local simulation) are removed after a short grace period.
import { M, SNAPSHOT_MS, unpackEntity, isZombieLife, isPlantLife } from '../../../shared/protocol.js';
import { MatchPause } from './matchPause.js';
import { fogColumnCount, SANDSTORM_TAIL_SECONDS, syncSceneItems } from './items.js';
import { readModernScene } from './modern.js';
import { readWindFrame } from './sky.js';
import { readTsunamis } from './beach.js';
import { readSharks } from './shark.js';
import { readPolarEnd } from './polarDomain.js';
import { ICEBLOCK_TYPE } from './iceage.js';
import { OCTOPUS_TYPE, readOctopusParty } from './octopus.js';
import { readTumbleweeds } from './desert.js';
import { readMinecarts } from './minecart.js';
import { readCrisisEnd } from './future.js';
import { readParty } from './eighties.js';
import { choirTypes, readChoir, interpolateChoir } from './hologramChoir.js';
import { readTrapDrop } from './trapBombardment.js';
import { readFlights } from './rainforestDrop.js';
import { readSkyRaids, HOVER_COL, TRANSPORT } from './skyRaid.js';
import { readDecaySuns } from '../../../shared/decaySun.js';
import { readIdol } from '../../../shared/sunPlunder.js';
import { RACK_TYPES } from './kongfu.js';

const ORPHAN_GRACE_MS = 1500;
const MISSING_GRACE_MS = 1000;
const HP_TOLERANCE = 2;
const POSITION_BLEND_SECONDS = SNAPSHOT_MS / 1000;
const MAX_PLAYBACK_LAG = 2;
const COMMAND_TIMEOUT_MS = 4000;
const MISSING_FROM_SCAN = {};
const isRack = entry => entry.kind === 'tomb' && RACK_TYPES.includes(entry.type);
const isPad = entry => entry.kind === 'plant' && entry.type === 'lilypad';
const isBinding = entry => entry.kind === 'tomb' && (entry.type === OCTOPUS_TYPE || entry.type === ICEBLOCK_TYPE);
const isFixedTomb = entry => isRack(entry) || isBinding(entry);
// Grid nodes can be recycled between snapshots. A changed cell requires a fresh spawn.
const sameSpawn = (a, b) => a.type === b.type && a.kind === b.kind &&
  (!isFixedTomb(b) || (a.lane === b.lane && a.col === b.col));

export class Replica {
  constructor({ ctx, send, world, engine = null, log = () => {}, trace = () => {}, now = () => Date.now(), onVisual = () => {} }) {
    this.onVisual = onVisual;
    this.ctx = ctx;
    this.engine = engine;
    this.hasChiHole = world?.items?.some(item => item.handler === 'chiHole');
    this.hasWind = world?.items?.some(item => item.handler === 'turbulence');
    this.hasTsunami = world?.items?.some(item => item.handler === 'tsunami');
    this.hasShark = world?.items?.some(item => item.handler === 'sharkAttack');
    if (world?.id === 'beach') this.loadingPads = new Map();
    if (world?.id === 'pirate') this.powderKegs = new Set();
    this.hasOctopusParty = world?.items?.some(item => item.handler === 'octopusParty');
    this.hasDesert = world?.items?.some(item => item.handler === 'desertTravel');
    this.hasMinecart = world?.items?.some(item => item.handler === 'minecartHeist');
    this.hasPolar = world?.items?.some(item => item.handler === 'polarDomain');
    this.hasCrisis = world?.items?.some(item => item.handler === 'mechCrisis');
    this.hasParty = world?.items?.some(item => item.handler === 'musicParty');
    if (world?.items?.some(item => item.handler === 'hologramChoir')) this.choirTypes = choirTypes(world);
    this.hasAirdrop = world?.items?.some(item => item.handler === 'rainforestDrop');
    this.hasSkyRaid = world?.items?.some(item => item.handler === 'skyRaid');
    this.hasLostCityTraps = world?.id === 'lostcity';
    this.hasDecaySuns = world?.items?.some(item => item.handler === 'decaySun');
    this.hasSunPlunder = world?.items?.some(item => item.handler === 'sunPlunder');
    this.hasThunder = world?.items?.some(item => item.handler === 'thunder');
    this.pause = new MatchPause(engine, send);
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
    this.playedVisuals = new Set();
    this.deferredVisuals = new Map();
    this.traceSnapshotAt = -Infinity;
    this.stats = { snapshots: 0, animations: 0, stale: 0, resets: 0, stalls: 0, seeks: 0 };
    this.resetTimeline();
  }

  begin() {
    if (this.running) return;
    this.running = true;
    if (this.hasLostCityTraps) {
      try {
        this.traps = this.engine?.mirrorLostCityTraps?.();
        this.traps?.sync();
      } catch (e) { this.log('trap setup: ' + e.message); }
    }
    this.mowers = this.engine?.replicaMowers?.();
    this.mowers?.sync();
    this.offDeath = this.ctx.entities.watchDeath?.(ev => {
      const id = this.byLocal.get(ev.before?.id);
      // remove() forgets the mapping before playing a confirmed death. Do not echo it.
      if (this.running && id && !this.retired.has(id)) this.send({ k: M.NATIVE, event: 'death', id });
    });
    this.pause.start(this.ctx);
    this.offMotion = this.ctx.clock?.onTick?.(({ deltaSeconds, paused }) => {
      this.pause.sample(paused);
      this.advanceMotion(this.pause.held ? 0 : deltaSeconds);
    });
  }
  stop() {
    for (const msg of this.timeline) if (msg.k === M.REMOVED) this.applyFrame(msg);
    this.running = false;
    this.pause.stop();
    this.offDeath?.();
    this.offDeath = null;
    this.offMotion?.();
    this.offMotion = null;
    for (const [id, entry] of this.byRemote) {
      if (entry.motion || entry.plant || isFixedTomb(entry)) this.remove(id);
    }
    this.mowers?.close();
    this.mowers = null;
    try { this.traps?.close(); } catch (e) { this.log('trap cleanup: ' + e.message); }
    this.traps = null;
    this.trapDrop = null;
    try { this.restoreFog?.(); } catch (e) { this.log('fog cleanup: ' + e.message); }
    this.restoreFog = null;
    try { this.sunDrops?.close(); } catch (e) { this.log('sun cleanup: ' + e.message); }
    this.sunDrops = null;
    try { this.projectiles?.close?.(); } catch (e) { this.log('projectile cleanup: ' + e.message); }
    this.projectiles = null;
    this.sounds = null;
    this.modern = null;
    this.wind = null;
    this.tsunamis = [];
    this.sharks = [];
    this.loadingPads?.clear();
    this.powderKegs?.clear();
    this.octopusShots = [];
    this.flights = [];
    this.skyRaids = [];
    this.idol = null;
    this.tumbleweeds = [];
    this.minecarts = [];
    this.holograms = [];
    this.polarUntil = null;
    this.crisisUntil = null;
    this.syncParty(null);
    this.decaySuns?.clear();
    try { this.charges?.close(); } catch (e) { this.log('sky charge cleanup: ' + e.message); }
    this.charges = null;
    for (const command of this.waiting.values()) {
      clearTimeout(command.timer);
      command.resolve?.({ ok: false, reason: 'match-over' });
    }
    this.waiting.clear();
    this.resetTimeline();
    this.playedVisuals.clear();
    this.deferredVisuals.clear();
    this.frozenTime = null;
  }

  // ---------- commands to the authority ----------
  command(op, id, lane, col, option, targetId) {
    let command = [...this.waiting.values()].find(({ msg }) =>
      msg.op === op && msg.id === id && msg.lane === lane && msg.col === col && msg.option === option && msg.targetId === targetId);
    if (command?.result) return command.result;
    const isNew = !command;
    if (isNew) {
      command = { msg: { k: M.CMD, seq: ++this.seq, op, id, lane, col, option } };
      if (targetId != null) command.msg.targetId = targetId;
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
    this.frozenTime = this.playTime ?? this.frozenTime;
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
    if (entry && safeAlive(entry.handle) && sameSpawn(entry, e)) { entry.lastSeen = this.now(); return; }
    if (entry && safeAlive(entry.handle)) { this.log(`mirror ${e.id}: ${entry.type} → ${e.type}`); this.remove(e.id); }
    else if (entry) {
      if (e.kind === 'zombie' && this.repaired.has(e.id)) return;
      if (e.kind === 'zombie') this.repaired.add(e.id);
      this.remove(e.id);
    }
    this.pending.set(e.id, e);
    try {
      // The transport can be off-board during entry and exit. Spawn it on
      // a valid cell, then apply the authoritative continuous coordinates.
      const col = e.type === TRANSPORT ? HOVER_COL : Math.max(0, Math.min(e.kind === 'zombie' ? 10 : 8, e.col ?? 8));
      let r;
      const bind = e.type === ICEBLOCK_TYPE ? this.engine?.spawnIceBlock : this.engine?.spawnOctopus;
      if (isBinding(e) && bind) {
        const tomb = await bind.call(this.engine, e.lane, e.col, true);
        if (!tomb) return; // Wait for the plants to finish spawning on this tile.
        r = { ok: true, entities: [tomb] };
      } else if (isRack(e) && this.engine?.spawnWeaponRack) {
        const rack = await this.engine.spawnWeaponRack(e.lane, e.col, e.type, true);
        if (!rack) return; // A plant may still be moving out. Retry on the next snapshot.
        r = { ok: true, entities: [rack] };
      } else {
        const request = { kind: e.kind, type: e.type, at: { laneIndex: e.lane ?? 0, columnIndex: col } };
        const tile = e.lane * 9 + col;
        const pad = e.kind === 'plant' && this.loadingPads?.get(tile);
        if (pad && !isPad(e)) {
          // Planting before the supporting model loads can drown a mirrored
          // plant locally. A newer snapshot may also have removed it meanwhile.
          const support = await pad;
          if (!support.ok || !this.running || this.pendingRemovals.has(e.id) || this.retired.has(e.id)) return;
        }
        const spawn = this.ctx.spawns.spawn(request);
        if (this.loadingPads && isPad(e)) {
          this.loadingPads.set(tile, spawn);
          try { r = await spawn; }
          finally { if (this.loadingPads.get(tile) === spawn) this.loadingPads.delete(tile); }
        } else r = await spawn;
      }
      if (!r.ok && col > 8) r = await this.ctx.spawns.spawn({ kind: e.kind, type: e.type, at: { laneIndex: e.lane ?? 0, columnIndex: 8 } });
      if (!r.ok) { this.log(`mirror ${e.kind} ${e.type} failed: ${r.reason}`); return; }
      // an armoured zombie may come back as [zombie, armour]: map the zombie, never the armour
      const handle = r.entities.find(h => h.kind === e.kind) || r.entities[0];
      const removed = this.pendingRemovals.get(e.id);
      const latest = this.pending.get(e.id);
      if (!this.running || removed || this.retired.has(e.id) || !sameSpawn(e, latest)) {
        const removal = this.running ? removed : undefined;
        const motion = e.kind === 'zombie' && this.engine?.trackReplicaZombie?.(handle.id, e.lane);
        if (motion) {
          try {
            // positionAtImpact already saved the hit coordinates while the model was loading.
            if (removal?.position && Number.isFinite(latest.boardX)) {
              motion.position(latest.boardX, latest.lane, latest.pose, latest);
            }
          } finally { motion.close(removal); }
        } else this.eliminate(handle, removal, e.kind);
        return;
      }
      const local = { handle, type: e.type, kind: e.kind, lastSeen: this.now(), motion: null };
      if (isFixedTomb(e)) { local.lane = e.lane; local.col = e.col; }
      this.byRemote.set(e.id, local);
      this.byLocal.set(handle.id, e.id);
      this.orphans.delete(handle.id);
      if (e.kind === 'zombie') this.trace('mapped', { id: e.id, localId: handle.id, type: e.type, frame: latest.frame });
      this.correct(local, latest, latest.flash === true);
    } catch (err) {
      this.log('mirror error: ' + err.message);
    } finally {
      // A later snapshot can reveal the true armoured type or a replacement rack.
      const latest = this.pending.get(e.id);
      const replace = this.running && !sameSpawn(e, latest) && !this.pendingRemovals.has(e.id);
      this.pending.delete(e.id);
      this.pendingRemovals.delete(e.id);
      if (replace) this.ensure(latest);
    }
  }

  frostArmorHp(localId) {
    return this.byRemote.get(this.byLocal.get(localId))?.frostHp;
  }

  forget(remoteId) {
    const entry = this.byRemote.get(remoteId);
    if (!entry) return;
    this.byRemote.delete(remoteId);
    this.powderKegs?.delete(remoteId);
    this.byLocal.delete(entry.handle.id);
  }

  remove(remoteId, message) {
    const entry = this.byRemote.get(remoteId);
    if (!entry) return;
    this.forget(remoteId);
    try {
      entry.plant?.close();
    } catch (error) { this.log('plant cleanup: ' + error.message); }
    try {
      if (entry.motion) entry.motion.close(message);
      else this.eliminate(entry.handle, message, entry.kind);
    } catch (error) { this.log('mirror removal: ' + error.message); }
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

  eliminate(handle, message, kind) {
    if (!safeAlive(handle)) return;
    if (kind === 'plant' && message?.effect === 'chiHole') {
      try { if (this.engine?.absorbChiPlant?.(handle.id)) return; } catch {}
    }
    if (message?.effect === 'smash' || message?.effect === 'burn' ||
        (kind === 'plant' && (message?.effect === 'throwAway' || message?.effect === 'tsunami'))) {
      const source = this.byRemote.get(message.source)?.handle.id;
      try { if (this.engine?.playPlantDefeat?.(handle.id, message.effect, source, message.direction)) return; } catch {}
    }
    if (kind === 'plant') {
      try { if (this.engine?.discardReplicaPlant?.(handle.id)) return; }
      catch (e) { this.log('discard plant: ' + e.message); }
    }
    handle.eliminate();
  }

  guardPlant(entry) {
    // Called immediately after spawn, including SPAWNED before the first snapshot.
    // Retry before replay if the native pool didn't expose the plant yet.
    if (entry.plant) return;
    try { entry.plant = this.engine?.trackReplicaPlant?.(entry.handle.id); }
    catch (error) { this.log('plant tracking: ' + error.message); }
  }

  correct(entry, e, flash = false) {
    const { handle } = entry;
    if (entry.kind === 'plant') this.guardPlant(entry);
    let snap;
    try { snap = handle.snapshot(); } catch { return; }
    if (e.kind === 'zombie') {
      if (this.powderKegs) {
        entry.lane = e.lane;
        entry.col = Number.isFinite(e.boardX) ? Math.round(e.boardX) : e.col;
      }
      entry.frostHp = e.frostHp;
      this.setMotionTarget(entry, e, snap);
      // Change the local cap before correcting HP. Otherwise healing is capped
      // at normal health and expiry looks like a new hit against the armor.
      if (this.hasCrisis || this.hasParty) {
        try {
          if (entry.motion?.syncCrisisHealth?.(e.crisisHp)) snap = handle.snapshot();
        } catch (error) { this.log('mirror crisis health: ' + error.message); return; }
      }
    }
    if (e.kind === 'plant' && this.hasChiHole) {
      try { this.engine?.moveChiPlant?.(handle.id, e); }
      catch (error) { this.log('chi hole movement: ' + error.message); }
    }
    if (e.kind === 'plant' && e.animation) this.playPlantAction(entry, e.animation);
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
      const tolerance = isBinding(e) ? 0 : HP_TOLERANCE;
      if (local - e.hp > (flash ? 0 : tolerance)) {
        const amount = Math.min(local - e.hp, local - 1);
        const armorProtection = !(knightSynced && knightHp > 0);
        if (amount > 0) {
          // Armor plays its own hit sound, independently of the zombie body.
          const options = e.kind === 'zombie'
            ? { flash, armorProtection, armorKnockSound: false, bodyKnockSound: false }
            : { flash, armorProtection };
          try { handle.damage(amount, options); } catch {}
        }
      }
      else if (e.hp - local > tolerance) { try { handle.heal(e.hp - local); } catch {} }
    };
    if (entry.motion) entry.motion.applyHealth(applyHealth);
    else applyHealth();
  }

  playPlantAction(entry, animation) {
    try {
      entry.rate = Number.isFinite(animation?.[4]) ? animation[4] : 1;
      entry.plant?.speed(entry.rate * this.playbackScale);
      this.engine?.syncPlantAnimation?.(entry.handle.id, animation, this.playbackScale);
    } catch (e) { this.log('plant animation: ' + e.message); }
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
        if (Number.isInteger(e.col) && e.col >= 0 && e.col <= 8 &&
            (snap.laneIndex !== e.lane || snap.columnIndex !== e.col)) {
          try { entry.handle.moveToCell?.(e.lane, e.col); } catch {}
        }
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
        const id = packet.source ?? packet.id;
        const [lane, boardX] = packet.position;
        if (id && !targets.has(id)) targets.set(id, { lane, boardX, at: packet.at });
      }
    }
    if (this.playTime == null) {
      this.sunDrops?.tick(dt);
      this.mowers?.tick?.(dt);
    } else {
      this.sunDrops?.interpolate?.(next?.sunDrops, next?.at, this.playTime);
      this.projectiles?.interpolate?.(next?.projectiles, next?.at, this.playTime);
      this.mowers?.interpolate?.(next?.mowerFrames, next?.at, this.playTime);
      if (this.holograms?.length && next?.choir) interpolateChoir(this.holograms, next.choir, this.playTime);
    }
    for (const [id, entry] of this.byRemote) {
      entry.plant?.speed((entry.rate ?? 1) * this.playbackScale);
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

  syncParty(party) {
    this.party = party;
    try {
      if (party) {
        this.jamPlayer ??= this.engine?.mirrorMusicParty?.();
        this.jamPlayer?.play(party.playing);
      } else {
        const player = this.jamPlayer;
        this.jamPlayer = null;
        player?.close();
      }
    } catch (e) { this.log('mirror music party: ' + e.message); }
  }

  onSnapshot(msg) {
    if (!this.running) return;
    if (this.hasLostCityTraps) this.trapDrop = readTrapDrop(msg.sceneItems?.trapBombardment, msg.at);
    try { this.traps?.sync(msg.sceneItems?.lostCityTraps); }
    catch (e) { this.log('trap mirror: ' + e.message); }
    this.modern = readModernScene(msg.sceneItems?.modern);
    if (this.powderKegs) {
      const ids = msg.sceneItems?.powderKegs;
      this.powderKegs = new Set(Array.isArray(ids) ? ids.filter(isZombieLife) : []);
    }
    if (this.hasWind) this.wind = readWindFrame(msg.sceneItems?.turbulence, msg.at);
    if (this.hasTsunami) this.tsunamis = readTsunamis(msg.sceneItems?.tsunami, msg.at);
    if (this.hasShark) this.sharks = readSharks(msg.sceneItems?.sharkAttack, msg.at);
    if (this.hasOctopusParty) this.octopusShots = readOctopusParty(msg.sceneItems?.octopusParty, msg.at);
    if (this.hasAirdrop) this.flights = readFlights(msg.sceneItems?.rainforestDrop, msg.at);
    if (this.hasSkyRaid) this.skyRaids = readSkyRaids(msg.sceneItems?.skyRaid, msg.at);
    if (this.hasSunPlunder) this.idol = readIdol(msg.sceneItems?.sunPlunder, msg.at);
    if (this.hasDesert) this.tumbleweeds = readTumbleweeds(msg.sceneItems?.desertTravel, msg.at);
    if (this.hasMinecart) this.minecarts = readMinecarts(msg.sceneItems?.minecartHeist, msg.at);
    if (this.hasPolar) this.polarUntil = readPolarEnd(msg.sceneItems?.polarDomain, msg.at);
    if (this.hasCrisis) this.crisisUntil = readCrisisEnd(msg.sceneItems?.mechCrisis, msg.at);
    if (this.hasParty) this.syncParty(readParty(msg.sceneItems?.musicParty, msg.at));
    if (this.choirTypes) {
      const frames = msg.choir instanceof Map ? msg.choir : readChoir(msg.sceneItems?.hologramChoir, msg.at, this.choirTypes);
      this.holograms = [...frames.values()];
    }
    if (this.hasThunder) {
      const charges = msg.sceneItems?.thunder;
      if (Array.isArray(charges) && (charges.length || this.charges)) {
        try {
          this.charges ??= this.engine?.mirrorSkyCharges?.();
          this.charges?.sync(charges);
        } catch (e) { this.log('sky charges: ' + e.message); }
      }
    }
    // A baseline or a long frame hitch can skip queued events while a model is still on screen.
    if (Array.isArray(msg.deaths)) {
      for (const d of msg.deaths) {
        if (d?.k === M.REMOVED && (this.byRemote.has(d.id) || this.pending.has(d.id))) this.applyFrame(d);
      }
    }
    if (msg.sceneItems?.fog?.length) {
      try { this.restoreFog ??= this.engine?.lightenReplicaFog?.(); }
      catch (e) { this.log('fog visibility: ' + e.message); }
    }
    try {
      syncSceneItems(this.engine, msg.sceneItems);
    } catch (e) { this.log('scene items: ' + e.message); }
    for (const storm of msg.sceneItems?.storms || []) this.playVisual(storm);
    for (const event of msg.sceneItems?.recentVisuals || []) this.playVisual(event);
    this.mowers ??= this.engine?.replicaMowers?.();
    this.mowers?.sync(msg.mowers, msg.mowerFrames, msg.at);
    if (Array.isArray(msg.sunDrops)) {
      try {
        this.sunDrops ??= this.engine?.mirrorSunDrops?.();
        this.sunDrops?.sync(msg.sunDrops, msg.at);
      } catch (e) { this.log('sun mirror: ' + e.message); }
    }
    if (Array.isArray(msg.projectiles)) {
      try {
        this.projectiles ??= this.engine?.mirrorProjectiles?.();
        this.projectiles?.sync(msg.projectiles, msg.at);
      } catch (e) { this.log('projectile mirror: ' + e.message); }
    }
    const now = this.now();
    try {
      if (Array.isArray(msg.sounds)) this.sounds ??= this.engine?.mirrorBattleSounds?.();
      this.sounds?.sync(msg.sounds, msg.at ?? now / 1000, msg.baseline || this.pause.held);
    } catch (e) { this.log('sound mirror: ' + e.message); }
    const present = msg.entities ?? decodeEntities(msg);
    // Retire missing plants before spawning replacements. A complete scan may
    // contain multiple valid layers on a tile. Never deduplicate by coordinates.
    for (const [remoteId, entry] of [...this.byRemote]) {
      if (entry.kind === 'plant' && msg.scannedPlants === false) continue;
      if (msg.scannedZombies === false && isZombieLife(remoteId)) continue;
      if (!present.has(remoteId) && (entry.kind === 'plant' || isFixedTomb(entry) || msg.baseline || now - entry.lastSeen > MISSING_GRACE_MS)) this.remove(remoteId);
    }
    for (const [id, pending] of this.pending) {
      if (pending.kind === 'plant' ? msg.scannedPlants === false : !isFixedTomb(pending) && !msg.baseline) continue;
      if (msg.scannedZombies === false && isZombieLife(id)) continue;
      if (!present.has(id) && !this.pendingRemovals.has(id)) this.pendingRemovals.set(id, MISSING_FROM_SCAN);
    }
    // Native pools need not list a lily pad before the plant sitting on it.
    if (this.loadingPads) {
      for (const e of present.values()) if (isPad(e)) this.applyEntity(e, now);
    }
    for (const e of present.values()) if (!this.loadingPads || !isPad(e)) this.applyEntity(e, now);
    this.sweepOrphans(now);
  }

  applyEntity(e, now = this.now()) {
    if (this.retired.has(e.id)) return;
    if (this.pendingRemovals.get(e.id) === MISSING_FROM_SCAN) this.pendingRemovals.delete(e.id);
    const entry = this.byRemote.get(e.id);
    if (entry && safeAlive(entry.handle) && sameSpawn(entry, e)) { entry.lastSeen = now; this.correct(entry, e, e.flash === true); }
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
      else if (now - first > ORPHAN_GRACE_MS) { try { this.eliminate(h, null, h.kind); } catch {} this.orphans.delete(h.id); }
    }
    for (const id of [...this.orphans.keys()]) if (!seen.has(id)) this.orphans.delete(id);
  }

  onMessage(msg) {
    if (msg.k === M.ACK) { this.onAck(msg); return; }
    if (!this.running) return;
    if (msg.k === M.PAUSE) { this.pause.setPeer(msg.paused); return; }
    if (msg.k === M.BEGIN) { if (msg.econ) this.econ = msg.econ; return; }
    const timed = Number.isSafeInteger(msg.frame) && Number.isFinite(msg.at);
    if (timed && msg.frame <= this.latestFrame) {
      this.stats.stale++;
      return;
    }
    if (msg.k === M.SNAP) {
      if (msg.econ) this.econ = msg.econ;
      // Input is live. Don't let an older queued playback frame bring a
      // consumed button back after an acknowledgement.
      if (this.hasDecaySuns) this.decaySuns = readDecaySuns(msg.sceneItems?.decaySun, msg.at);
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
      if (this.choirTypes) msg.choir = readChoir(msg.sceneItems?.hologramChoir, msg.at, this.choirTypes);
      this.stats.snapshots++;
      if (this.playTime == null || msg.baseline || msg.at - this.playTime > MAX_PLAYBACK_LAG) {
        this.stats.resets++;
        this.trace('baseline', { frame: msg.frame, at: msg.at, previousTime: this.playTime,
          queued: this.timeline.length, reason: msg.baseline ? 'authority' : this.playTime == null ? 'first-snapshot' : 'lag' });
        this.timeline = [];
        this.playTime = msg.at;
        this.frozenTime = null;
        this.bufferWait = POSITION_BLEND_SECONDS;
        this.waitingForBaseline = false;
        this.playbackScale = 0;
        this.stallSeconds = 0;
        this.stallReported = false;
        this.onSnapshot({ ...msg, baseline: true });
        for (const visual of this.deferredVisuals.values()) this.playVisual(visual);
        this.deferredVisuals.clear();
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
    const until = msg.handler === 'sandstorm' ? msg.at + msg.seconds + SANDSTORM_TAIL_SECONDS : msg.replayUntil;
    if (Number.isSafeInteger(msg.frame) && Number.isFinite(until)) {
      if (this.waitingForBaseline) {
        this.deferredVisuals.set(msg.frame, msg);
        return;
      }
      if (this.playedVisuals.has(msg.frame) || this.playTime >= until) return;
      this.playedVisuals.add(msg.frame);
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
        if (entry?.kind === 'plant') {
          this.guardPlant(entry);
          this.playPlantAction(entry, msg.animation);
        } else if (entry?.visual) {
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
        if (this.retired.has(id)) break;
        if (msg.effect === 'mower') {
          this.mowers?.impact?.(msg.position?.[0], msg.mower, msg.at);
        }
        this.positionAtImpact(msg.source ?? id, msg.position, msg.at);
        this.trace('removed', { id, frame: msg.frame, at: msg.at, playTime: this.playTime,
          position: msg.position, effect: msg.effect, animation: msg.animation });
        if (isZombieLife(id) || isPlantLife(id) || this.pending.get(id)?.kind === 'zombie') this.retired.add(id);
        if (this.pending.has(id)) this.pendingRemovals.set(id, msg);
        this.remove(id, msg);
        break;
      }
      case M.ITEM:
        if (msg.handler === 'decaySun') this.decaySuns?.delete(msg.id);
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
  try { return !!handle && !handle.signal?.aborted && handle.isAlive(); } catch { return false; }
}
