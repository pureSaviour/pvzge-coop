// One referee per match, in the hosting helper. Sender identity comes from the
// local bridge / guest socket, never from a side or winner supplied by a mod.
import { M, SIDES, otherSide, isForfeit, isZombieLife, isPlantLife, matchClock, plantResult, RECONNECT_WINDOW_MS, PAUSE_REFRESH_MS, PEER_TIMEOUT_MS, SNAPSHOT_MS } from '../../shared/protocol.js';
import { MatchEconomy } from '../../mod/src/match/economy.js';
import { DecaySuns } from '../../shared/decaySun.js';

const { PLANT, ZOMBIE } = SIDES;
const BOARD = new Set([M.SPAWNED, M.ANIMATION, M.MOVED, M.IMPACT, M.ITEM, M.SNAP]);

export class Referee {
  constructor({ matchId, hostSide, world, testMode, deliver }) {
    this.matchId = matchId;
    this.hostSide = hostSide;
    this.deliver = deliver;
    this.econ = new MatchEconomy(world, {}, { testMode });
    this.ready = false;
    this.paused = new Map();
    this.commands = new Map();
    this.pendingItems = new Set();
    if (world.items.some(card => card.handler === 'decaySun')) this.suns = new DecaySuns();
    this.live = new Map();
    this.missing = new Set();
    this.localDeaths = new Set();
    this.lastResync = -Infinity;
    this.retired = new Set();
    this.recentDeaths = [];
    this.creditablePlants = new Set();
    this.visuals = new Map();
    this.frame = 0;
    this.sample = 0;
    this.terminal = null;
    this.away = false;
  }

  both(packet) {
    if (!this.away || this.hostSide === PLANT) {
      const view = packet.econ ? { ...packet, econ: matchClock(packet.econ) }
        : packet.k === M.END ? plantResult(packet) : packet;
      this.deliver(PLANT, view);
    }
    if (!this.away || this.hostSide === ZOMBIE) this.deliver(ZOMBIE, packet);
  }

  startClock() {
    if (this.clock || this.terminal) return;
    this.lastTick = performance.now();
    this.clock = setInterval(() => this.syncClock(), SNAPSHOT_MS);
  }

  syncClock() {
    if (!this.clock) return;
    const now = performance.now();
    const seconds = (now - this.lastTick) / 1000;
    this.lastTick = now;
    this.tick(seconds);
  }

  fromLink(local, packet) {
    this.syncClock();
    this.receive(local ? this.hostSide : otherSide(this.hostSide), packet);
  }

  // Only the helper advances the match clock. Native pause reports cannot add time.
  tick(seconds) {
    if (!this.ready || this.terminal || this.away) return;
    if (this.paused.size) {
      for (const [side, remaining] of this.paused) {
        if (remaining <= seconds) this.setPause(side, false);
        else this.paused.set(side, remaining - seconds);
      }
      return;
    }
    this.econ.tick(seconds);
    if (this.suns?.drops.size) {
      this.econ.brains += this.suns.expire(this.econ.t, ({ id, lane, col }) => {
        this.deliver(ZOMBIE, { k: M.ITEM, frame: ++this.frame, at: this.econ.t,
          handler: 'decaySun', phase: 'land', id, lane, col });
      });
    }
    if (this.econ.timeLeft <= 0) this.finish(PLANT, 'timer');
  }

  disconnect() {
    if (this.terminal || this.away) return;
    this.away = true;
    this.timeout = setTimeout(() => this.finish(this.hostSide, 'disconnect'), RECONNECT_WINDOW_MS);
  }

  resume() {
    clearTimeout(this.timeout);
    this.syncClock();
    this.away = false;
    if (this.terminal) return this.both(this.terminal);
    for (const side of [PLANT, ZOMBIE]) {
      this.deliver(side, { k: M.PAUSE, paused: this.paused.has(otherSide(side)) });
    }
    if (this.ready) this.begin();
    this.deliver(PLANT, { k: M.RESYNC });
    for (const request of this.commands.values()) {
      if (request.execute) this.deliver(PLANT, request.execute);
    }
  }

  close() {
    this.suns?.drops.clear();
    clearTimeout(this.timeout);
    clearInterval(this.clock);
    this.timeout = this.clock = null;
  }

  begin() {
    this.ready = true;
    this.both({ k: M.BEGIN, econ: this.econ.state(), matchS: this.econ.rules.match_s, botLawn: this.botLawn });
  }

  receive(side, msg) {
    if (this.terminal || msg.matchId !== this.matchId) return;
    if (isForfeit(msg) && (!this.away || side === this.hostSide)) {
      return this.finish(otherSide(side), msg.op);
    }
    if (this.away) return;
    if (msg.k === M.NATIVE) return this.observe(side, msg);
    if (side === ZOMBIE) {
      if (msg.k === M.LOADOUT && !this.hasCards && Array.isArray(msg.zombies)) {
        this.econ.setLoadout(msg);
        this.hasCards = true;
        if (this.lawnReady) this.begin();
      } else if (msg.k === M.CMD) return this.command(msg);
      return;
    }
    if (msg.k === M.EXECUTED) return this.executed(msg);
    if (BOARD.has(msg.k) && this.lawnReady) this.board(msg);
  }

  setPause(side, paused) {
    if (!this.ready || typeof paused !== 'boolean') return;
    const previous = this.paused.has(side);
    // A lost resume must not leave an otherwise healthy connection frozen forever.
    if (paused) this.paused.set(side, (PEER_TIMEOUT_MS + PAUSE_REFRESH_MS) / 1000);
    else this.paused.delete(side);
    if (paused !== previous) this.deliver(otherSide(side), { k: M.PAUSE, paused });
  }

  observe(side, msg) {
    if (msg.event === 'pause') return this.setPause(side, msg.paused);
    if (msg.event === 'death') {
      if (!this.lawnReady || !this.live.has(msg.id)) return;
      if (side === PLANT) {
        if (!this.acceptSample(msg)) return;
        this.remove(msg);
      } else if (!this.localDeaths.has(msg.id)) {
        // A local disappearance can be a real death or an early model recycle.
        // Corroborate against the next native scan before committing a verdict.
        this.localDeaths.add(msg.id);
        if (this.localDeaths.size === 1 && this.econ.t - this.lastResync >= SNAPSHOT_MS / 1000) {
          this.lastResync = this.econ.t;
          this.deliver(PLANT, { k: M.RESYNC });
        }
      }
      return;
    }
    if (side !== PLANT) return;
    if (msg.event === 'ready' && !this.lawnReady) {
      this.lawnReady = true;
      this.botLawn = msg.botLawn === true;
      if (this.hasCards) this.begin();
    } else if (this.ready && msg.event === 'house') {
      this.finish(ZOMBIE, 'house');
    } else if (this.ready && msg.event === 'plantKilled' && Number.isFinite(msg.cost) && msg.cost >= 0 &&
        this.creditablePlants.delete(msg.id)) {
      this.econ.onPlantKilled(msg.cost);
    }
  }

  command(msg) {
    const { seq, id, lane, col, option, op } = msg;
    if (!Number.isSafeInteger(seq) || seq < 0 || typeof id !== 'string') return;
    const previous = this.commands.get(seq);
    if (previous) {
      if (previous.result) this.ack(seq, previous.result);
      return;
    }
    const reject = reason => this.ack(seq, { ok: false, reason });
    if (!this.ready) return reject('not-running');
    if (this.paused.size) return reject('busy');
    if (op === 'detonateSun') {
      // Clicks are free. Ignore client coordinates, damage and rewards.
      const drop = this.suns?.take(id, this.econ.t);
      if (!drop) return reject('sun-gone');
      const execute = { k: M.EXECUTE, seq, op, id, lane: drop.lane, col: drop.col };
      this.commands.set(seq, { execute });
      return this.deliver(PLANT, execute);
    }
    if (this.pendingItems.has(id)) return reject('busy');
    const check = this.econ.validate(id, lane, col, option);
    if (!check.ok) return reject(check.reason);
    const { card } = check;
    if (op !== (card.kind === 'zombie' ? 'placeZombie' : 'useItem')) return reject('unknown-card');
    if (card.handler === 'decaySun') {
      this.econ.commit(card);
      this.suns.cast(seq, this.econ.t);
      return this.ack(seq, { ok: true, reason: null });
    }
    if (card.kind === 'item') this.pendingItems.add(id);
    this.econ.commit(card);
    const execute = { k: M.EXECUTE, seq, id, lane, col, option };
    this.commands.set(seq, { card, execute });
    return this.deliver(PLANT, execute);
  }

  executed({ seq, ok, reason }) {
    const pending = this.commands.get(seq);
    if (!pending?.execute) return;
    if (pending.card) {
      this.pendingItems.delete(pending.card.id);
      if (ok !== true) this.econ.refund(pending.card);
    }
    this.ack(seq, { ok: ok === true, reason: ok === true ? null : String(reason || 'spawn-failed') });
  }

  ack(seq, result) {
    this.commands.set(seq, { result });
    this.deliver(ZOMBIE, { k: M.ACK, seq, ...result, econ: this.econ.state() });
  }

  acceptSample(msg) {
    if (!Number.isSafeInteger(msg.frame) || msg.frame <= this.sample) return false;
    this.sample = msg.frame;
    return true;
  }

  remove({ id, effect, source, position, mower, direction, flags, animation }) {
    if (this.retired.has(id)) return;
    this.live.delete(id);
    this.missing.delete(id);
    this.localDeaths.delete(id);
    const packet = { k: M.REMOVED, id, frame: ++this.frame, at: this.econ.t,
      effect, source, position, mower, direction, flags, animation };
    if (isZombieLife(id) || isPlantLife(id)) {
      this.retired.add(id);
      this.recentDeaths.push(packet);
      if (this.recentDeaths.length > 96) this.recentDeaths.shift();
    }
    this.both(packet);
  }

  reconcile({ ents, scannedZombies, scannedPlants }) {
    const present = new Set(ents.map(e => e[0]));
    for (const [id, kind] of this.live) {
      if (kind === 'plant' ? scannedPlants === false : scannedZombies === false) continue;
      if (present.has(id)) {
        this.missing.delete(id);
      } else if (kind === 'plant' || this.localDeaths.has(id) || this.missing.has(id)) {
        // Replace plants on the first complete scan. Zombies need corroboration.
        this.remove({ id });
      } else if (kind === 'zombie') this.missing.add(id);
      else this.live.delete(id);
      this.localDeaths.delete(id);
    }
  }

  board(msg) {
    const { k, id } = msg;
    const at = this.econ.t;
    const valid = e => Array.isArray(e) && typeof e[0] === 'string' && !this.retired.has(e[0]);
    if (k === M.ITEM && msg.replayUntil != null &&
        (!Number.isFinite(msg.replayUntil) || !Number.isFinite(msg.at) || msg.replayUntil < msg.at ||
         !Number.isFinite(msg.replayUntil - msg.at))) return;
    if (!this.acceptSample(msg)) return;
    if (k === M.SNAP || k === M.MOVED) {
      if (!Array.isArray(msg.ents)) return;
      msg = { ...msg, ents: msg.ents.filter(valid) };
    } else if (k === M.SPAWNED || k === M.IMPACT) {
      if (!valid(msg.e)) return;
      this.live.set(msg.e[0], msg.e[1]);
      if (k === M.SPAWNED && msg.e[1] === 'plant') this.creditablePlants.add(msg.e[0]);
    } else if (k === M.ANIMATION) {
      if (typeof id !== 'string' || this.retired.has(id)) return;
    }
    const packet = { ...msg, at };
    delete packet.matchId;
    if (k === M.ITEM) {
      if (Number.isFinite(msg.replayUntil)) packet.replayUntil = at + (msg.replayUntil - msg.at);
      this.visuals.set(msg.frame, packet);
    }
    if (k === M.SNAP) {
      this.reconcile(msg);
      if (this.econ.rules.lawnmower && Array.isArray(msg.mowers)) {
        msg.mowers.slice(0, 5).forEach((idle, i) => {
          if (this.mowers?.[i] && idle === false) this.econ.onMowerTriggered();
        });
        this.mowers = msg.mowers;
      }
      packet.ready = this.ready;
      packet.econ = this.econ.state();
      packet.botLawn = this.botLawn;
      this.recentDeaths = this.recentDeaths.filter(d => at - d.at <= 1);
      packet.deaths = this.recentDeaths.slice();
      // References inside snapshots must use the same frame numbers as the accepted events.
      const scene = packet.sceneItems = { ...msg.sceneItems };
      if (this.suns?.drops.size) scene.decaySun = this.suns.snapshot(at);
      else delete scene.decaySun;
      for (const key of ['storms', 'recentVisuals']) {
        if (Array.isArray(scene[key])) scene[key] = scene[key].map(v => this.visuals.get(v?.frame)).filter(Boolean);
      }
      for (const [key, visual] of this.visuals) if (at - visual.at > 5) this.visuals.delete(key);
    }
    if (k === M.SNAP || k === M.MOVED) for (const [entityId, kind] of msg.ents) {
      if (kind === 'plant' && !this.live.has(entityId)) this.creditablePlants.add(entityId);
      this.live.set(entityId, kind);
    }
    // Reconciliation can publish removals before this snapshot.
    packet.frame = ++this.frame;
    this.both(packet);
  }

  finish(winner, reason) {
    if (this.terminal) return;
    this.close();
    // A reservation is not a completed action. Cancel before copying the final stats.
    for (const request of this.commands.values()) {
      if (request.execute && request.card) this.econ.refund(request.card);
    }
    this.pendingItems.clear();
    this.commands.clear();
    this.terminal = { k: M.END, winner, reason, t: Math.round(this.econ.t), stats: { ...this.econ.stats } };
    this.both(this.terminal);
  }
}
