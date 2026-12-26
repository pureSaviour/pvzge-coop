// Native lawn adapter. Reports observations and runs only commands approved by the host helper.
import { M, SIDES, SNAPSHOT_MS, packEntity, isZombieLife, zombieLifeId, plantLifeId } from '../../../shared/protocol.js';
import { MatchPause } from './matchPause.js';
import { itemChoice, MAX_SPAWN_COL } from '../match/economy.js';
import { SceneItems, isPotion, plantSunCost } from './items.js';
import { ZOMBIE_ENTRANCE } from './zombieEntrance.js';
import { RACK_TYPES } from './kongfu.js';
import { OCTOPUS_TYPE } from './octopus.js';
import { readDecaySuns } from '../../../shared/decaySun.js';

// The native zombie adapter only accepts columns 0-8 (probe: columns 9/10 -> cell-unavailable).
export const NATIVE_MAX_COL = 8;

export const SYNC_KINDS = ['plant', 'zombie', 'tomb'];   // graves, weapon racks and octopuses share the tomb channel

export class NativeLawn {
  constructor({ ctx, engine, send, world, botLawn = false, log = () => {}, trace = () => {}, onVisual = () => {} }) {
    this.onVisual = onVisual;
    this.ctx = ctx;
    this.engine = engine;
    this.send = send;
    this.world = world;
    this.botLawn = botLawn;
    this.log = log;
    this.trace = trace;
    this.traceSnapshotAt = -Infinity;
    this.ready = false;
    this.time = 0;
    this.items = new SceneItems({ ctx, engine, world, log, visual: (v, local) => this.emitVisual(v, local),
      spawnZombie: (type, lane, col, entrance) => this.spawnZombie(type, lane, col, entrance),
      spawnType: id => this.zombies.get(id)?.type,
      onDrowned: (snap, x) => this.onDrowned(snap, x),
      moved: handles => this.announceMove(handles), now: () => this.time });
    this.commands = new Map();
    this.sequence = 0;
    this.tombTypes = [...new Set(world.items
      .filter(item => item.handler === 'necromancy')
      .map(item => item.type || 'gravestone_egypt'))];
    if (this.items.handlers.has('weaponRack')) this.tombTypes.push(...RACK_TYPES);
    if (this.items.handlers.has('octopusParty')) this.tombTypes.push(OCTOPUS_TYPE);
    this.offs = [];
    this.running = false;
    this.ended = false;
    this.known = new Map();   // native plant or tomb id -> current lifetime
    this.plantSequence = 0;
    this.plantIds = new Map(); // retained for delayed kill credit after removal
    // Cocos can reuse a pooled component UUID after a death. Each lifetime gets its own wire id.
    this.zombies = new Map();
    this.deadZombies = new Set();
    this.zombieSequence = 0;
    this.pause = new MatchPause(engine, send);
  }

  begin() {
    const { ctx } = this;
    this.running = true;
    if (this.world.id === 'dark') {
      try {
        const off = this.engine.watchFogTargets?.();
        if (off) this.offs.push(off);
      } catch (e) { this.log('fog targeting: ' + e.message); }
    }
    try {
      // The boss guard wraps the same pools as fog. Remove it first on exit.
      const off = this.engine.watchBossFriendlyFire?.();
      if (off) this.offs.unshift(off);
    } catch (e) { this.log('boss friendly fire: ' + e.message); }
    try { ctx.player.setSun(this.world.rules.sun_start); } catch (e) { this.log('setSun failed: ' + e.message); }
    this.releasePlantStart = this.engine.holdPlantStart?.();
    this.send({ k: M.NATIVE, event: 'ready', botLawn: this.botLawn });
    this.offs.push(ctx.clock.onTick(tick => this.tick(tick)));
    this.offs.push(ctx.runtime.setInterval(() => this.sendSnapshot(), SNAPSHOT_MS));
    for (const kind of SYNC_KINDS.filter(kind => kind !== 'zombie')) {
      this.offs.push(ctx.entities.watch({ kind }, ev => this.onEntity(ev, kind), { emitInitial: true, emitRemoved: true, intervalMs: 100, fields: ['identity', 'alive'] }));
    }
    const stopPlantDefeats = this.engine.watchPlantDefeats?.((id, effect, source, position, before, direction) => {
      if (!this.running) return;
      if (!this.known.has(id) && before?.codename) {
        this.publish({ k: M.SPAWNED, e: packEntity(this.describeHandle(null, 'plant', before)) });
      }
      this.forgetEntity(id, { effect, source: this.zombies.get(source)?.id, position, direction });
    }, id => !this.known.has(id));
    if (stopPlantDefeats) this.offs.push(stopPlantDefeats);
    if (this.items.handlers.has('weaponRack')) {
      const off = this.engine.watchRackCollisions?.();
      if (off) this.offs.push(off);
    }
    if (this.world.rules.lawnmower) this.mowerWatch = this.engine.watchMowers?.((id, position, mower, direction) => {
      if (!this.running || !this.zombies.has(id)) return;
      this.deadZombies.add(id);
      this.retireZombie(id, { effect: 'mower', position, mower, direction });
    });
    this.offs.push(ctx.entities.watchDeath(ev => this.onDeath(ev)));
    this.watchProjectileImpacts();
    this.offs.push(ctx.game.watchState(ev => this.onState(ev.current), { intervalMs: 200 }));
    this.sendSnapshot();
  }

  onMessage(msg) {
    if (this.ended) return;
    if (msg.k === M.END) return this.conclude(msg);
    if (msg.k === M.BEGIN && !this.ready) {
      this.ready = true;
      this.releasePlantStart?.();
      this.releasePlantStart = null;
      this.pause.start(this.ctx);
    }
    if (msg.k === M.RESYNC) this.sendSnapshot(true);
    if (msg.k === M.SNAP && this.items.handlers.has('decaySun')) {
      this.decaySuns = readDecaySuns(msg.sceneItems?.decaySun, this.time);
    }
    if (msg.k === M.REMOVED && isZombieLife(msg.id)) {
      // The referee may confirm a missing lifetime before our second scan.
      // Never eliminate the next occupant of a recycled UUID.
      for (const [rawId, life] of this.zombies) {
        if (life.id !== msg.id) continue;
        this.releaseZombie(rawId);
        this.deadZombies.add(rawId);
        try {
          if (life.handle && !life.handle.signal?.aborted && life.handle.isAlive()) life.handle.eliminate();
        } catch (e) { this.log('confirmed removal: ' + e.message); }
        break;
      }
    }
    if (msg.k === M.PAUSE) this.pause.setPeer(msg.paused);
    if (msg.k === M.EXECUTE && this.running && this.ready) return this.onExecute(msg);
  }

  tick(tick) {
    if (!this.running || !this.ready) return;
    this.pause.sample(tick.paused);
    if (!this.pause.held && tick.deltaSeconds > 0) {
      this.time += tick.deltaSeconds;
      this.items.tick();
    }
  }

  emitVisual(v, local = true) {
    if (!this.running) return;
    const packet = this.publish({ k: M.ITEM, ...v });
    if (local) this.onVisual(packet);
    return packet;
  }

  reportDeath(details) {
    return this.publish({ ...details, k: M.NATIVE, event: 'death' });
  }

  publish(msg) {
    const packet = { ...msg, frame: ++this.sequence, at: this.time };
    const sent = this.send(packet) !== false;
    if (msg.k === M.ANIMATION || msg.event === 'death' || msg.k === M.SPAWNED) {
      const e = msg.e;
      this.trace(msg.event || msg.k, { frame: packet.frame, at: packet.at, sent, id: msg.id ?? e?.[0],
        kind: e?.[1], type: e?.[2], effect: msg.effect, animation: msg.animation ?? e?.[9] });
    } else if (msg.k === M.SNAP && (msg.baseline || packet.at - this.traceSnapshotAt >= 2)) {
      this.traceSnapshotAt = packet.at;
      const zombies = msg.ents.filter(e => e[1] === 'zombie');
      this.trace('snapshot', { frame: packet.frame, at: packet.at, sent, baseline: msg.baseline, ready: msg.ready,
        entities: msg.ents.length, zombies: zombies.length, withoutAnimation: zombies.filter(e => !e[9]).length,
        sample: zombies.slice(0, 4).map(e => ({ id: e[0], type: e[2], animation: e[9], elevation: e[14], facing: e[15] })) });
    }
    return packet;
  }

  describeHandle(h, kind, snap = h.snapshot()) {
    let life, frame;
    if (kind === 'plant') {
      life = this.trackPlant(snap, h);
      try {
        const animation = this.engine.plantAnimation?.(snap.id);
        if (animation) frame = { animation, boardX: snap.columnIndex };
        if (this.items.handlers.has('chiHole')) frame = { ...frame, ...this.engine.chiPlantFrame?.(snap.id) };
      } catch {}
    }
    if (kind === 'zombie') {
      life = this.zombies.get(snap.id);
      if (life && h) life.handle = h;
      try { frame = this.engine.zombieFrame?.(snap.id, snap.laneIndex, snap.position?.x, this.items.crisis); } catch {}
      if (life && !life.unwatchDeath && Number.isInteger(snap.laneIndex)) {
        try {
          life.unwatchDeath = this.engine.watchZombieDeath?.(snap.id, snap.laneIndex, (details, dead) => {
            if (!this.running || this.zombies.get(snap.id) !== life) return;
            life.death = details;
            if (dead) this.queueDeath(snap.id, life);
          });
        } catch (e) { this.log('zombie death watch: ' + e.message); }
      }
      if (life && !life.unwatchAnimation && Number.isInteger(snap.laneIndex)) {
        try {
          life.unwatchAnimation = this.engine.watchZombieAnimation?.(snap.id, snap.laneIndex, animation => {
            if (this.running && this.zombies.get(snap.id) === life && !this.deadZombies.has(snap.id)) {
              this.publish({ k: M.ANIMATION, id: life.id, animation });
            }
          });
        } catch (e) { this.log('zombie animation watch: ' + e.message); }
      }
    }
    return {
      id: life?.id ?? snap.id, kind, type: life?.type || frame?.nativeType || snap.codename, lane: snap.laneIndex, col: snap.columnIndex,
      x: snap.position ? snap.position.x : null, hp: snap.health ? snap.health.totalCurrent : null,
      ...frame,
    };
  }

  trackPlant(snap, handle) {
    const raw = snap.id;
    let life = this.known.get(raw);
    if (life && (life.type !== snap.codename || life.removing || life.signal?.aborted)) {
      this.forgetEntity(raw);
      life = null;
    }
    if (!life) {
      life = { id: plantLifeId(++this.plantSequence), kind: 'plant', type: snap.codename, signal: handle?.signal };
      this.known.set(raw, life);
      this.plantIds.set(raw, life.id);
    }
    // The first observation can be a snapshot, or precede creation of the armature.
    try { life.offSound ??= this.sounds?.watchPlant(raw); }
    catch (e) { this.log('plant sound watch: ' + e.message); }
    if (!life.unwatch) {
      try {
        life.unwatch = this.engine.watchPlantAnimation?.(raw, animation => {
          if (this.running && this.known.get(raw) === life) this.publish({ k: M.ANIMATION, id: life.id, animation });
        });
      } catch (e) { this.log('plant animation watch: ' + e.message); }
    }
    return life;
  }

  forgetEntity(raw, details) {
    const life = this.known.get(raw);
    if (!life) return;
    this.known.delete(raw);
    try { life.unwatch?.(); } catch {}
    try { life.offSound?.(); } catch (e) { this.log('plant sound cleanup: ' + e.message); }
    if (this.running) this.reportDeath({ id: life.id, ...details });
  }

  onEntity(ev, kind) {
    if (!this.running) return;
    if (ev.type === 'added' && ev.current?.alive && ev.current.codename) {
      const previous = this.known.get(ev.current.id);
      if (kind !== 'plant' && previous) return;
      let tuple;
      try { tuple = packEntity(this.describeHandle(ev.handle, kind)); } catch { return; }
      if (previous?.id === tuple[0]) return;
      if (kind !== 'plant') this.known.set(ev.current.id, { id: tuple[0], kind });
      this.publish({ k: M.SPAWNED, e: tuple });
    } else if (ev.type === 'removed' || (ev.type === 'changed' && ev.current && !ev.current.alive)) {
      const id = (ev.previous || ev.current).id;
      const current = this.known.get(id);
      if (!current) return;
      if (ev.handle?.signal?.aborted && current.signal && !current.signal.aborted) return;
      current.removing = true;
      const remove = () => {
        if (this.running && this.known.get(id) === current) this.forgetEntity(id);
      };
      if (kind === 'plant') queueMicrotask(remove);  // A synchronous native burn or smash supplies the effect first.
      else remove();
    }
  }

  onDeath(ev) {
    if (!this.running) return;
    const before = ev.before;
    if (this.items.drowning === before?.id) return; // onDrowned confirms this after the native action.
    const life = this.zombies.get(before?.id);
    if (life) {
      try {
        const frame = this.engine.zombieFrame?.(before.id, before.laneIndex, before.position?.x);
        if (Number.isFinite(frame?.boardX)) life.lastPosition = [before.laneIndex, frame.boardX];
      } catch {}
      this.queueDeath(before.id, life);
      return;
    }
    const plant = this.known.get(before?.id);
    // A native burn/smash can retire the model before GP-Next reports the kill.
    if (plant?.kind !== 'plant' && !this.plantIds.has(before?.id)) return;
    if (ev.target?.signal?.aborted && plant?.signal && !plant.signal.aborted) return;
    this.onEntity({ type: 'removed', previous: before, handle: ev.target }, 'plant');
    // The cannon reports confirmed hits after elimination, including dependent layers.
    if (isPotion(before.codename) || this.items.cannonImpact.has(before.id)) return;
    const sourceTeam = ev.source && (ev.source.team || (typeof ev.source.snapshot === 'function' ? ev.source.snapshot().team : null));
    if (sourceTeam && sourceTeam !== 'zombie') return;
    this.reportPlantKill(before);
  }

  reportPlantKill({ id, codename }, cost = plantSunCost(this.ctx.plants, codename)) {
    this.send({ k: M.NATIVE, event: 'plantKilled', id: this.plantIds.get(id), cost });
  }

  onDrowned(snap, x) {
    const details = { effect: 'tsunami', position: [snap.laneIndex, x] };
    if (snap.kind === 'zombie') {
      this.deadZombies.add(snap.id);
      this.retireZombie(snap.id, details);
    } else {
      // A plant can arrive and drown between two watcher samples.
      if (!this.known.has(snap.id) && snap.codename) {
        this.publish({ k: M.SPAWNED, e: packEntity(this.describeHandle(null, 'plant', snap)) });
      }
      // As for the pirate cannon, a mass elimination cannot fund the next cast.
      this.reportPlantKill(snap, 0);
      this.forgetEntity(snap.id, details);
    }
  }

  queueDeath(rawId, life) {
    if (this.deadZombies.has(rawId)) return;
    this.deadZombies.add(rawId);
    // A synchronous playDie or meetMower can supply the exact action after watchDeath fires.
    queueMicrotask(() => {
      if (this.running && this.zombies.get(rawId) === life) this.retireZombie(rawId);
    });
  }

  watchProjectileImpacts() {
    const { impacts } = this.ctx;
    try {
      if (!impacts?.supports('zombie', 'direct')) return;
      const off = impacts.watch(event => {
        const target = event.targetAfter;
        if (!this.running || !event.accepted || !target || !this.zombies.has(target.id)) return;
        if (!(event.targetBefore?.health?.totalCurrent > target.health?.totalCurrent)) return;
        try {
          this.publish({ k: M.IMPACT, e: packEntity(this.describeHandle(event.target, 'zombie', target)) });
        } catch (e) { this.log('projectile impact: ' + e.message); }
      }, { targetKind: 'zombie', impactKind: 'direct' });
      if (off) this.offs.push(off);
    } catch (e) { this.log('projectile impact watch: ' + e.message); }
  }

  onState(state) {
    if (!this.running || !state) return;
    if (state.outcome === 'lost' || state.phase === 'lost') this.send({ k: M.NATIVE, event: 'house' });
  }

  async onExecute(msg) {
    let outcome = this.commands.get(msg.seq);
    if (!outcome) {
      outcome = Promise.resolve().then(() => this.executeCommand(msg));
      this.commands.set(msg.seq, outcome);
    }
    const result = await outcome;
    if (this.running) this.send({ k: M.EXECUTED, seq: msg.seq, ...result });
  }

  async executeCommand({ id, lane, col, option, op }) {
    if (op === 'detonateSun' && this.running) {
      let result;
      try { result = this.items.detonateSun(id, lane, col); }
      catch (e) {
        this.log('decay sun: ' + e.message);
        return { ok: false, reason: 'unsupported' };
      }
      if (result.ok) {
        try { this.sendSnapshot(); }
        catch (e) { this.log('decay sun snapshot: ' + e.message); }
      }
      return result;
    }
    const base = [...this.world.zombies, ...this.world.items].find(card => card.id === id && card.enabled);
    const card = base && itemChoice(base, option);
    if (!this.running || !card) return { ok: false, reason: 'unknown-card' };
    if (card.kind === 'zombie' && this.engine.supportsZombie?.(card.type) === false) {
      return { ok: false, reason: 'native-zombie-required' };
    }
    let result;
    try {
      result = card.kind === 'zombie' ? await this.spawnZombie(card.type, lane, col) : await this.items.use(card, lane, col);
    } catch (e) {
      this.log('command failed: ' + e.message);
      result = { ok: false, reason: 'spawn-failed' };
    }
    if (card.handler === 'bombardment') {
      this.items.cannonImpact.clear();
      // A zero reward still credits the kill and consumes its lifetime at the referee.
      for (const plant of result.eliminated || []) {
        this.reportPlantKill(plant, 0);
        this.forgetEntity(plant.id);
      }
    }
    if (result.ok && result.visual) this.emitVisual(result.visual, false);
    if (result.ok && result.snapshot) {
      try { this.sendSnapshot(); } catch (e) { this.log(card.handler + ' snapshot: ' + e.message); }
    }
    return { ok: result.ok, reason: result.ok ? null : result.reason || 'spawn-failed' };
  }

  // Off-board columns (9, 10) are accepted from the UI but spawn on the back line.
  async spawnZombie(type, lane, col, entrance = ZOMBIE_ENTRANCE.APPEAR) {
    const c = Math.min(col, NATIVE_MAX_COL, MAX_SPAWN_COL);
    const native = await this.engine.spawnZombieAt?.(type, lane, c, entrance);
    if (!this.running) return { ok: false, reason: 'match-over' };
    if (native != null) {
      const main = native[0];
      if (!main) return { ok: false, reason: 'spawn-failed' };
      this.announceZombie(main.uuid, type);
      return { ok: true, col: c };
    }
    const r = await this.ctx.spawns.spawn({ kind: 'zombie', type, at: { laneIndex: lane, columnIndex: c } });
    if (r.ok) {
      // the zombie, not its armour entity; announce it at once with the type it was spawned as
      const h = r.entities.find(e => e.kind === 'zombie') || r.entities[0];
      this.announceZombie(h.id, type, h);
      return { ok: true, col: c };
    }
    this.log(`spawn ${type} at ${lane},${c} refused: ${r.reason}`);
    return { ok: false, reason: 'spawn-failed' };
  }

  announceZombie(id, type, handle) {
    if (!this.running) return;
    if (this.items.crisisUntil != null) this.items.updateCrisis();
    this.deadZombies.delete(id);
    this.trackZombie(id, type);
    try {
      const h = handle || this.ctx.entities.list({ kind: 'zombie', alive: true }).find(e => e.id === id);
      if (h) this.publish({ k: M.SPAWNED, e: packEntity(this.describeHandle(h, 'zombie')) });
    } catch (e) { this.log('announce spawn failed: ' + e.message); }
  }

  trackZombie(rawId, nativeType) {
    const current = this.zombies.get(rawId);
    if (current) {
      // A snapshot can run before the spawn command completes and supply only the base type.
      if (!nativeType) return current;
      if (!current.type) {
        current.type = nativeType;
        return current;
      }
      this.retireZombie(rawId);
    }
    const life = { id: zombieLifeId(++this.zombieSequence), type: nativeType, missed: 0 };
    this.zombies.set(rawId, life);
    return life;
  }

  releaseZombie(rawId) {
    const life = this.zombies.get(rawId);
    if (!life) return;
    this.zombies.delete(rawId);
    try { life.unwatchAnimation?.(); } catch {}
    try { life.unwatchDeath?.(); } catch {}
    return life;
  }

  retireZombie(rawId, details) {
    const life = this.releaseZombie(rawId);
    if (!life) return;
    const death = details || life.death;
    this.reportDeath({ id: life.id, ...death, position: death?.position ?? life.lastPosition });
  }

  announceMove(handles) {
    if (!this.running) return;
    const ents = [];
    for (const handle of handles) {
      try {
        this.trackZombie(handle.id);
        ents.push(packEntity(this.describeHandle(handle, 'zombie')));
      } catch (e) { this.log('announce movement: ' + e.message); }
    }
    if (ents.length) this.publish({ k: M.MOVED, ents });
  }

  sendSnapshot(baseline = false) {
    if (!this.running) return;
    // begin() sends the first snapshot immediately. Retry if the mixer loads later.
    try { this.sounds ??= this.engine.watchBattleSounds?.(); }
    catch (e) { this.log('sound watch: ' + e.message); }
    const ents = [];
    const seenZombies = new Set();
    const seenPlants = new Set();
    let scannedPlants = true;
    let scannedZombies = true;
    for (const kind of SYNC_KINDS) {
      try {
        for (const h of this.ctx.entities.list({ kind, alive: true })) {
          try {
            const snap = h.snapshot();
            if (!snap.alive) continue;
            if (kind === 'plant') {
              if (seenPlants.has(snap.id) || h.signal?.aborted) continue;
              if (!snap.codename) { scannedPlants = false; continue; }
              seenPlants.add(snap.id);
            }
            if (kind === 'zombie') {
              if (seenZombies.has(snap.id)) continue;
              seenZombies.add(snap.id);
              if (this.deadZombies.has(snap.id)) continue;
              this.trackZombie(snap.id).missed = 0;
            }
            const d = this.describeHandle(h, kind, snap);
            if (d.type) ents.push(packEntity(d));
            else if (kind === 'zombie') scannedZombies = false;
          } catch {
            if (kind === 'zombie') scannedZombies = false;
            if (kind === 'plant') scannedPlants = false;
          }
        }
      } catch (e) {
        if (kind === 'zombie') scannedZombies = false;
        if (kind === 'plant') scannedPlants = false;
        this.log(`list ${kind} failed: ${e.message}`);
      }
    }
    if (scannedPlants) {
      for (const [raw, life] of this.known) {
        if (life.kind === 'plant' && !seenPlants.has(raw)) this.forgetEntity(raw);
      }
    }
    if (scannedZombies) {
      for (const id of this.deadZombies) {
        if (!seenZombies.has(id)) this.deadZombies.delete(id);
      }
      for (const [id, life] of this.zombies) {
        if (!seenZombies.has(id) && ++life.missed >= 2) {
          // The helper decides missing lifetimes using complete scans and peer observations.
          // Release local hooks here even if a native death callback was missed.
          if (life.death) this.retireZombie(id);
          else this.releaseZombie(id);
        }
      }
    }
    for (const type of this.tombTypes) {
      try {
        for (const tomb of this.engine.listTombs?.(type) || []) {
          const index = ents.findIndex(([, kind, , lane, col]) =>
            kind === 'tomb' && lane === tomb.laneIndex && col === tomb.columnIndex);
          // GP-Next may report a generic grid item with no health. Keep its
          // event ID while taking the actual binding and HP from the square.
          if (index >= 0 && type !== OCTOPUS_TYPE) continue;
          const entry = packEntity({ id: ents[index]?.[0] ?? tomb.id, kind: 'tomb', type,
            lane: tomb.laneIndex, col: tomb.columnIndex, hp: tomb.hp });
          if (index >= 0) ents[index] = entry;
          else ents.push(entry);
        }
      } catch (e) { this.log('list native tombs failed: ' + e.message); }
    }
    let sunDrops;
    try {
      this.sunDrops ??= this.engine.watchSunDrops?.();
      sunDrops = this.sunDrops?.snapshot();
    } catch (e) { this.log('sun snapshot: ' + e.message); }
    let projectiles;
    try {
      this.projectiles ??= this.engine.watchProjectiles?.();
      projectiles = this.projectiles?.snapshot();
    } catch (e) { this.log('projectile snapshot: ' + e.message); }
    let sounds;
    try { sounds = this.sounds?.snapshot(baseline || !this.ready || this.pause.held); }
    catch (e) { this.log('sound snapshot: ' + e.message); }
    this.publish({ k: M.SNAP, baseline, scannedZombies, scannedPlants, ents, sceneItems: this.items.snapshot(), projectiles, sounds,
      ...(this.world.rules.lawnmower ? { mowers: this.engine.mowerLanes?.(), mowerFrames: this.mowerWatch?.snapshot() } : {}),
      ...(sunDrops ? { sunDrops } : {}) });
  }

  conclude({ winner, reason }) {
    const wasRunning = this.running;
    this.ended = true;
    this.stop();
    // Only touch the native level while it is ours and running (not after the player left it).
    if (wasRunning && reason !== 'left') {
      if (winner === SIDES.PLANT) {
        for (const z of safeList(this.ctx, { kind: 'zombie', alive: true })) { try { z.eliminate(); } catch {} }
        this.engine.forceWin();
      }
      if (winner === SIDES.ZOMBIE && reason === 'surrender') this.engine.forceLose();
    }
  }

  stop() {
    this.running = false;
    this.decaySuns?.clear();
    this.items.close();
    for (const id of this.known.keys()) this.forgetEntity(id);
    this.plantIds.clear();
    for (const id of this.zombies.keys()) this.releaseZombie(id);
    this.mowerWatch?.close();
    this.mowerWatch = null;
    this.pause.stop();
    this.releasePlantStart?.();
    this.releasePlantStart = null;
    try { this.sunDrops?.close?.(); } catch (e) { this.log('sun cleanup: ' + e.message); }
    this.sunDrops = null;
    try { this.projectiles?.close?.(); } catch (e) { this.log('projectile cleanup: ' + e.message); }
    this.projectiles = null;
    try { this.sounds?.close(); } catch (e) { this.log('sound cleanup: ' + e.message); }
    this.sounds = null;
    for (const off of this.offs.splice(0)) { try { off(); } catch {} }
  }
}

function safeList(ctx, query) {
  try { return ctx.entities.list(query); } catch { return []; }
}
