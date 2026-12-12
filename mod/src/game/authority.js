// Plant side = authority. Runs the real simulation, owns the economy, executes zombie-side commands,
// and streams entity events + snapshots to the replica.
import { M, SIDES, SNAPSHOT_MS, packEntity } from '../../../shared/protocol.js';
import { MatchEconomy, MAX_SPAWN_COL } from '../match/economy.js';
import { SceneItems, isPotion } from './items.js';

// The native zombie adapter only accepts columns 0-8 (probe: columns 9/10 -> cell-unavailable).
export const NATIVE_MAX_COL = 8;

export const SYNC_KINDS = ['plant', 'zombie', 'tomb'];   // tombs: Egypt's raise-dead graves

export class Authority {
  constructor({ ctx, engine, send, world, loadout, testMode = false, botLawn = false, log = () => {}, trace = () => {}, onEnd = () => {}, onVisual = () => {} }) {
    this.onVisual = onVisual;
    this.ctx = ctx;
    this.engine = engine;
    this.send = send;
    this.world = world;
    this.botLawn = botLawn;
    this.log = log;
    this.trace = trace;
    this.traceSnapshotAt = -Infinity;
    this.onEnd = onEnd;
    this.econ = new MatchEconomy(world, loadout || {}, { testMode });
    // The zombie side picks its cards in the native chooser of its own level and reports them (M.LOADOUT);
    // until then the clock does not run. A loadout given up front (tests, bot) makes it ready at once.
    this.ready = !!loadout?.zombies?.length;
    this.items = new SceneItems({ ctx, engine, world, log, visual: v => this.emitVisual(v),
      moved: handles => this.announceMove(handles), now: () => this.econ.t });
    this.pendingItems = new Set();
    this.commands = new Map();
    this.sequence = 0;
    this.tombTypes = [...new Set(world.items
      .filter(item => item.handler === 'necromancy')
      .map(item => item.type || 'gravestone_egypt'))];
    this.offs = [];
    this.running = false;
    this.ended = false;
    this.known = new Map();   // entity id -> packed tuple last sent
    // Cocos can reuse a pooled component UUID after a death. Each lifetime gets its own wire id.
    this.zombies = new Map();
    this.deadZombies = new Set();
    this.zombieSequence = 0;
    this.paused = false;
  }

  begin() {
    const { ctx } = this;
    this.running = true;
    try { ctx.player.setSun(this.world.rules.sun_start); } catch (e) { this.log('setSun failed: ' + e.message); }
    if (!this.ready) this.releasePlantStart = this.engine.holdPlantStart?.();
    this.offs.push(ctx.clock.onTick(tick => this.tick(tick)));
    this.offs.push(ctx.runtime.setInterval(() => this.sendSnapshot(), SNAPSHOT_MS));
    for (const kind of SYNC_KINDS.filter(kind => kind !== 'zombie')) {
      this.offs.push(ctx.entities.watch({ kind }, ev => this.onEntity(ev, kind), { emitInitial: true, emitRemoved: true, intervalMs: 100, fields: ['identity', 'alive'] }));
    }
    const stopPlantDefeats = this.engine.watchPlantDefeats?.((id, effect, source, position, before) => {
      if (!this.running) return;
      if (!this.known.delete(id) && before?.codename) {
        this.publish({ k: M.SPAWNED, e: packEntity(this.describeHandle(null, 'plant', before)) });
      }
      this.publish({ k: M.REMOVED, id, effect, source: this.zombies.get(source)?.id, position });
    }, id => !this.known.has(id));
    if (stopPlantDefeats) this.offs.push(stopPlantDefeats);
    if (this.world.rules.lawnmower) this.mowerWatch = this.engine.watchMowers?.((id, position, mower, direction) => {
      if (!this.running || !this.zombies.has(id)) return;
      this.deadZombies.add(id);
      this.retireZombie(id, { effect: 'mower', position, mower, direction });
    });
    this.offs.push(ctx.entities.watchDeath(ev => this.onDeath(ev)));
    this.watchProjectileImpacts();
    this.offs.push(ctx.game.watchState(ev => this.onState(ev.current), { intervalMs: 200 }));
    if (this.ready) this.sendBegin();
    this.sendSnapshot();
  }

  sendBegin() {
    this.send({ k: M.BEGIN, econ: this.econ.state(), matchS: this.world.rules.match_s, botLawn: this.botLawn });
  }

  onLoadout(msg) {
    if (this.ready || this.ended) return;
    this.econ.setLoadout({ zombies: msg.zombies, items: msg.items });
    this.ready = true;
    this.releasePlantStart?.();
    this.releasePlantStart = null;
    this.log('zombie loadout: ' + [...this.econ.cards.keys()].join(', '));
    if (this.running) this.sendBegin();
  }

  tick(tick) {
    if (!this.running || !this.ready || tick.paused) return;
    this.econ.tick(tick.deltaSeconds);
    if (this.world.rules.lawnmower) this.checkMowers();
    if (this.econ.timeLeft <= 0) this.end(SIDES.PLANT, 'timer');
  }

  emitVisual(v, local = true) {
    if (!this.running) return;
    const packet = this.publish({ k: M.ITEM, ...v });
    if (local) this.onVisual(packet);
    return packet;
  }

  publish(msg) {
    const packet = { ...msg, frame: ++this.sequence, at: this.econ.t };
    const sent = this.send(packet) !== false;
    if (msg.k === M.ANIMATION || msg.k === M.REMOVED || msg.k === M.SPAWNED) {
      const e = msg.e;
      this.trace(msg.k, { frame: packet.frame, at: packet.at, sent, id: msg.id ?? e?.[0],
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

  // A launched mower is a lane the zombies broke through: scene energy bonus.
  checkMowers() {
    const count = this.engine.mowerCount?.();
    if (count === null || count === undefined) return;
    if (this.mowers !== undefined && count < this.mowers) {
      for (let i = count; i < this.mowers; i++) this.econ.onMowerTriggered();
    }
    this.mowers = count;
  }

  describeHandle(h, kind, snap = h.snapshot()) {
    let life, frame;
    if (kind === 'zombie') {
      life = this.zombies.get(snap.id);
      try { frame = this.engine.zombieFrame?.(snap.id, snap.laneIndex, snap.position?.x); } catch {}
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

  onEntity(ev, kind) {
    if (!this.running) return;
    if (ev.type === 'added' && ev.current?.alive && ev.current.codename && !this.known.has(ev.current.id)) {
      let tuple;
      try { tuple = packEntity(this.describeHandle(ev.handle, kind)); } catch { return; }
      this.known.set(ev.current.id, tuple);
      this.publish({ k: M.SPAWNED, e: tuple });
    } else if (ev.type === 'removed' || (ev.type === 'changed' && ev.current && !ev.current.alive)) {
      const id = (ev.previous || ev.current).id;
      const current = this.known.get(id);
      const remove = () => {
        if (this.running && this.known.get(id) === current && this.known.delete(id)) this.publish({ k: M.REMOVED, id });
      };
      if (kind === 'plant') queueMicrotask(remove);  // A synchronous native burn or smash supplies the effect first.
      else remove();
    }
  }

  onDeath(ev) {
    if (!this.running) return;
    const before = ev.before;
    const life = this.zombies.get(before?.id);
    if (life) {
      this.deadZombies.add(before.id);
      // Native contact can emit a generic death before meetMower returns with the impact geometry.
      queueMicrotask(() => {
        if (this.running && this.zombies.get(before.id) === life) this.retireZombie(before.id);
      });
      return;
    }
    if (before?.kind !== 'plant' || isPotion(before.codename)) return;
    const sourceTeam = ev.source && (ev.source.team || (typeof ev.source.snapshot === 'function' ? ev.source.snapshot().team : null));
    if (sourceTeam && sourceTeam !== 'zombie') return;
    this.econ.onPlantKilled(this.plantSunCost(before.codename));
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

  plantSunCost(codename) {
    try {
      const props = this.ctx.plants.getProps(codename);
      const data = props?.objdata || props;
      return Number(data?.SunCost) || 0;
    } catch { return 0; }
  }

  onState(state) {
    if (!this.running || !state) return;
    if (state.outcome === 'lost' || state.phase === 'lost') this.end(SIDES.ZOMBIE, 'house');
    else if (state.outcome === 'won' || state.phase === 'won') this.end(SIDES.PLANT, 'native');
  }

  // Command from the zombie player.
  async onCommand(msg) {
    if (!Number.isSafeInteger(msg.seq) || msg.seq < 0) return;
    let outcome = this.commands.get(msg.seq);
    if (!outcome) {
      outcome = Promise.resolve().then(() => this.executeCommand(msg));
      this.commands.set(msg.seq, outcome);
    }
    const result = await outcome;
    if (!this.ended) this.send({ k: M.ACK, seq: msg.seq, ...result, econ: this.econ.state() });
  }

  async executeCommand(msg) {
    const reply = (ok, reason = null) => ({ ok, reason });
    // A surrender (also: the zombie player left the level) counts even before the match clock runs.
    if (msg.op === 'surrender') {
      if (this.ended) return reply(false, 'match-over');
      this.surrender(SIDES.ZOMBIE);
      return reply(true);
    }
    if (!this.running) return reply(false, 'not-running');
    if (!this.ready) return reply(false, 'not-running');
    const lane = msg.lane;
    const col = Number.isInteger(msg.col) ? msg.col : null;
    if (this.pendingItems.has(msg.id)) return reply(false, 'busy');
    const check = this.econ.validate(msg.id, lane, col, msg.option);
    if (!check.ok) return reply(false, check.reason);
    const card = check.card;
    if (card.kind === 'zombie' && this.engine.supportsZombie?.(card.type) === false) return reply(false, 'native-zombie-required');
    if (card.kind === 'item') this.pendingItems.add(card.id);
    this.econ.commit(card);
    let result;
    try {
      result = card.kind === 'zombie' ? await this.spawnZombie(card.type, lane, col) : await this.items.use(card, lane, col);
    } catch (e) {
      this.log('command failed: ' + e.message);
      result = { ok: false, reason: 'spawn-failed' };
    } finally {
      if (card.kind === 'item') this.pendingItems.delete(card.id);
    }
    if (!result.ok) this.econ.refund(card);
    if (result.ok && result.visual) this.emitVisual(result.visual, false);
    if (result.ok && (card.handler === 'fog' || card.handler === 'bombardment')) {
      try { this.sendSnapshot(); } catch (e) { this.log(card.handler + ' snapshot: ' + e.message); }
    }
    return reply(result.ok, result.ok ? null : result.reason || 'spawn-failed');
  }

  // Off-board columns (9, 10) are accepted from the UI but spawn on the back line.
  async spawnZombie(type, lane, col) {
    const c = Math.min(col, NATIVE_MAX_COL, MAX_SPAWN_COL);
    const native = await this.engine.spawnZombieAt?.(type, lane, c);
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
    const life = { id: `z:${++this.zombieSequence}`, type: nativeType, missed: 0 };
    this.zombies.set(rawId, life);
    return life;
  }

  retireZombie(rawId, details) {
    const life = this.zombies.get(rawId);
    if (!life) return;
    this.zombies.delete(rawId);
    try { life.unwatchAnimation?.(); } catch {}
    this.publish({ k: M.REMOVED, id: life.id, ...details });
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
    const ents = [];
    const seenZombies = new Set();
    let scannedZombies = false;
    for (const kind of SYNC_KINDS) {
      try {
        for (const h of this.ctx.entities.list({ kind, alive: true })) {
          try {
            const snap = h.snapshot();
            if (!snap.alive) continue;
            if (kind === 'zombie') {
              if (seenZombies.has(snap.id)) continue;
              seenZombies.add(snap.id);
              if (this.deadZombies.has(snap.id)) continue;
              this.trackZombie(snap.id).missed = 0;
            }
            const d = this.describeHandle(h, kind, snap);
            if (d.type) ents.push(packEntity(d));
          } catch {}
        }
        if (kind === 'zombie') scannedZombies = true;
      } catch (e) { this.log(`list ${kind} failed: ${e.message}`); }
    }
    if (scannedZombies) {
      for (const id of this.deadZombies) {
        if (!seenZombies.has(id)) this.deadZombies.delete(id);
      }
      for (const [id, life] of this.zombies) {
        if (!seenZombies.has(id) && ++life.missed >= 2) this.retireZombie(id);
      }
    }
    for (const type of this.tombTypes) {
      try {
        for (const tomb of this.engine.listTombs?.(type) || []) {
          if (!ents.some(([, kind, , lane, col]) => kind === 'tomb' && lane === tomb.laneIndex && col === tomb.columnIndex)) {
            ents.push(packEntity({ id: tomb.id, kind: 'tomb', type, lane: tomb.laneIndex, col: tomb.columnIndex }));
          }
        }
      } catch (e) { this.log('list native tombs failed: ' + e.message); }
    }
    let sunDrops;
    try {
      this.sunDrops ??= this.engine.watchSunDrops?.();
      sunDrops = this.sunDrops?.snapshot();
    } catch (e) { this.log('sun snapshot: ' + e.message); }
    this.publish({ k: M.SNAP, baseline, ready: this.ready, botLawn: this.botLawn, econ: this.econ.state(), ents, sceneItems: this.items.snapshot(),
      ...(this.world.rules.lawnmower ? { mowers: this.engine.mowerLanes?.(), mowerFrames: this.mowerWatch?.snapshot() } : {}),
      ...(sunDrops ? { sunDrops } : {}) });
  }

  surrender(side) {
    this.end(side === SIDES.PLANT ? SIDES.ZOMBIE : SIDES.PLANT, 'surrender');
  }

  end(winner, reason) {
    if (this.ended) return;
    const wasRunning = this.running;
    this.ended = true;
    this.running = false;
    this.sendSnapshot = () => {};
    const result = { winner, reason, t: Math.round(this.econ.t), stats: { ...this.econ.stats } };
    this.send({ k: M.END, ...result });
    this.stop();
    // Only touch the native level while it is ours and running (not after the player left it).
    if (wasRunning && reason !== 'left') {
      if (winner === SIDES.PLANT && reason !== 'native') {
        for (const z of safeList(this.ctx, { kind: 'zombie', alive: true })) { try { z.eliminate(); } catch {} }
        this.engine.forceWin();
      }
      if (winner === SIDES.ZOMBIE && reason === 'surrender') this.engine.forceLose();
    }
    this.onEnd(result);
  }

  stop() {
    this.running = false;
    this.items.close();
    for (const life of this.zombies.values()) { try { life.unwatchAnimation?.(); } catch {} }
    this.zombies.clear();
    this.mowerWatch?.close();
    this.mowerWatch = null;
    this.releasePlantStart?.();
    this.releasePlantStart = null;
    try { this.sunDrops?.close?.(); } catch (e) { this.log('sun cleanup: ' + e.message); }
    this.sunDrops = null;
    for (const off of this.offs.splice(0)) { try { off(); } catch {} }
  }
}

function safeList(ctx, query) {
  try { return ctx.entities.list(query); } catch { return []; }
}
