// Lobby / room state machine. The room host owns the room state and pushes it to the guest.
//   room -> (both ready) -> world -> (host confirms) -> match -> result -> room
import { Emitter } from '../util/emitter.js';
import { M, SIDES, otherSide, PROTOCOL_VERSION } from '../../../shared/protocol.js';

const MATCH_KINDS = new Set([M.BEGIN, M.LOADOUT, M.CMD, M.ACK, M.SPAWNED, M.ANIMATION, M.MOVED, M.IMPACT, M.REMOVED, M.ITEM, M.SNAP, M.END]);
export const RECONNECT_WINDOW_MS = 30000;

export class LobbySession extends Emitter {
  constructor(link, { name, modVersion, dataHash, defaultWorld = 'egypt', isWorldEnabled = () => true,
    guestChoosesWorld = false, initialTestMode = false, now = () => Date.now(), timers = globalThis } = {}) {
    super();
    this.link = link;
    this.me = name || '玩家';
    this.modVersion = modVersion;
    this.dataHash = dataHash;
    this.defaultWorld = defaultWorld;
    this.isWorldEnabled = isWorldEnabled;
    this.guestChoosesWorld = guestChoosesWorld;
    this.initialTestMode = initialTestMode;
    this.now = now;
    this.timers = timers;
    this.room = null;
    this.notice = null;
    this.lastJoin = null;
    this.joining = false;
    this.rejoinTimer = null;
    this.disconnectedAt = null;
    this.offs = [
      link.on('peerOpen', info => this.onPeerOpen(info)),
      link.on('peerClose', reason => this.onPeerClose(reason)),
      link.on('peer', msg => this.onPeer(msg)),
      link.on('hosting', info => { if (this.room?.isHost) { this.room.hosting = info; this.changed(); } }),
      link.on('error', e => this.onLinkError(e)),
      link.on('status', () => this.changed()),
      link.on('rooms', () => this.changed()),
    ];
    this.pingTimer = timers.setInterval(() => this.ping(), 2000);
  }

  dispose() {
    this.offs.forEach(off => off());
    this.timers.clearInterval(this.pingTimer);
    this.timers.clearTimeout(this.rejoinTimer);
    this.clear();
  }

  // ---------- derived ----------
  get mySide() {
    if (!this.room) return null;
    return this.room.isHost ? this.room.hostSide : otherSide(this.room.hostSide);
  }
  get peerName() {
    return this.room ? (this.room.isHost ? this.room.names.guest : this.room.names.host) : null;
  }
  get bothReady() {
    return !!this.room && this.room.ready.host && this.room.ready.guest;
  }
  get canChooseWorld() {
    const r = this.room;
    return !!r?.peer && r.phase === 'world' && r.isHost !== r.guestChoosesWorld;
  }

  changed() { this.emit('change', this); }
  say(text, level = 'info') { this.notice = { text, level, at: this.now() }; this.emit('notice', this.notice); this.changed(); }

  // ---------- actions ----------
  hostRoom(name) {
    if (this.room) this.leave();
    this.room = newRoom({ isHost: true, name: name || `${this.me} 的房间`, me: this.me });
    this.room.guestChoosesWorld = this.guestChoosesWorld;
    this.link.host(this.room.name, { modVersion: this.modVersion });
    this.changed();
  }

  joinRoom({ address, port, name }) {
    if (this.room) this.leave();
    this.lastJoin = { address, port, name };
    this.joining = true;
    this.link.join(address, port);
    this.changed();
  }

  leave() {
    if (this.room) this.send({ k: M.LEAVE });
    const wasHost = this.room?.isHost;
    this.link.leave();
    if (wasHost) this.link.unhost();
    this.room = null;
    this.joining = false;
    this.lastJoin = null;
    this.timers.clearTimeout(this.rejoinTimer);
    this.changed();
  }

  setReady(ready) {
    const r = this.room;
    if (!r || r.phase !== 'room') return;
    if (r.isHost) { r.ready.host = !!ready; this.advance(); this.broadcast(); }
    else { r.ready.guest = !!ready; this.send({ k: M.READY, ready: !!ready }); }
    this.changed();
  }

  swapSides() {
    const r = this.room;
    if (!r || r.phase !== 'room') return;
    if (!r.isHost) { this.send({ k: M.SWAP }); return; }
    r.hostSide = otherSide(r.hostSide);
    r.ready.host = r.ready.guest = false;
    this.broadcast();
    this.changed();
  }

  selectWorld(world) {
    this.changeWorld({ world });
  }

  setTestMode(enabled) {
    this.changeWorld({ testMode: !!enabled });
  }

  // Both players go straight into the level; each picks cards in the native seed chooser there
  // (the zombie side's loadout reaches the authority as M.LOADOUT).
  confirmWorld() {
    this.changeWorld({ start: true });
  }

  changeWorld(settings) {
    if (!this.canChooseWorld) return;
    if (!this.room.isHost) { this.send({ k: M.WORLD, ...settings }); return; }
    this.applyWorld(settings);
  }

  applyWorld({ world, testMode, start: shouldStart }) {
    const r = this.room;
    if (world !== undefined && (typeof world !== 'string' || !this.isWorldEnabled(world))) return;
    if (world !== undefined) r.world = world;
    if (typeof testMode === 'boolean' && r.peerTestMode) r.testMode = testMode;
    if (shouldStart !== true) { this.broadcast(); this.changed(); return; }
    if (!r.world || !this.isWorldEnabled(r.world)) return;
    r.phase = 'match';
    r.matchId = Math.random().toString(36).slice(2, 10);
    r.result = null;
    r.authorityEnd = null;
    this.broadcast();
    const start = { k: M.START, matchId: r.matchId, world: r.world, hostSide: r.hostSide, testMode: r.testMode };
    this.send(start);
    this.emit('start', { ...start, side: this.mySide });
    this.changed();
  }

  // Authority reports the end of a match (also called on the replica when END arrives).
  finishMatch(result, { confirmed = false } = {}) {
    const r = this.room;
    if (!r || (r.phase !== 'match' && r.phase !== 'result')) return;
    if (r.phase === 'result' && r.result?.winner != null && !confirmed) return;
    r.phase = 'result';
    r.result = result;
    if (r.isHost) this.broadcast();
    this.changed();
  }

  // force: only for a match that never got going (level failed to load); a running match ends through END.
  backToRoom({ force = false } = {}) {
    const r = this.room;
    if (!r?.isHost || !(r.phase === 'result' || (force && r.phase === 'match'))) return;
    r.phase = 'room';
    r.ready.host = r.ready.guest = false;
    this.broadcast();
    this.changed();
  }

  // Either player may ask to go back to the room after a match; the host applies it.
  requestBackToRoom() {
    const r = this.room;
    if (!r || r.phase !== 'result') return;
    if (r.isHost) this.backToRoom();
    else this.send({ k: M.BACK });
  }

  sendMatch(msg, matchId = this.room?.matchId) {
    const r = this.room;
    if (!matchId || matchId !== r?.matchId) return false;
    const packet = { ...msg, matchId };
    if (msg.k === M.END && this.mySide === SIDES.PLANT) r.authorityEnd = packet;
    if (!r.hello || !r.dataOk) return false;
    return this.send(packet);
  }

  resumePeer() {
    const terminal = this.room?.authorityEnd;
    if (terminal) this.send(terminal);
    else this.emit('peerBack');
  }

  // ---------- link events ----------
  onPeerOpen(info) {
    this.timers.clearTimeout(this.rejoinTimer);
    if (info.role === 'host') {
      if (!this.room?.isHost) return;
      this.room.peer = true;
    } else {
      this.joining = false;
      if (!this.room || this.room.isHost) this.room = newRoom({ isHost: false, name: this.lastJoin?.name || '房间', me: this.me });
      this.room.peer = true;
    }
    this.room.hello = false;
    this.disconnectedAt = null;
    this.send({ k: M.HELLO, name: this.me, modVersion: this.modVersion, protocol: PROTOCOL_VERSION, dataHash: this.dataHash, testModeSupported: true,
      matchId: this.room.matchId || null });
    this.changed();
  }

  onPeerClose(reason) {
    const r = this.room;
    if (this.joining && !r) { this.joining = false; this.say(reason === 'room-full' ? '房间已满' : '无法加入房间', 'error'); return; }
    if (!r) return;
    r.peer = false;
    r.hello = false;
    if (r.phase === 'match' || (r.phase === 'result' && r.matchId && reason !== 'leave')) {
      this.disconnectedAt = this.now();
      this.emit('peerLost', reason);
      this.say('对手断线，等待重连（30 秒）…', 'warning');
      if (!r.isHost) this.tryRejoin();
      return;
    }
    if (r.isHost) {
      r.names.guest = null;
      r.ready.guest = false;
      r.ready.host = false;
      r.phase = 'room';
      this.say(reason === 'leave' ? '对手离开了房间' : '对手断线了', 'warning');
    } else {
      this.room = null;
      this.say(reason === 'leave' ? '房主关闭了房间' : '与房主的连接断开了', 'warning');
    }
    this.changed();
  }

  tryRejoin() {
    if (!this.lastJoin || !this.room || this.room.peer) return;
    if (this.now() - this.disconnectedAt > RECONNECT_WINDOW_MS) return;
    this.link.join(this.lastJoin.address, this.lastJoin.port);
    this.rejoinTimer = this.timers.setTimeout(() => this.tryRejoin(), 3000);
  }

  onLinkError(e) {
    if (e?.for === 'join' || e?.code === 'connect') { this.joining = false; this.say('无法连接到房间：' + (e.message || ''), 'error'); return; }
    if (e?.code === 'port-in-use') { this.room = null; this.say('联机端口被占用，无法建房', 'error'); return; }
    if (e?.code === 'protocol') { this.say(e.message, 'error'); return; }
    if (e?.message) this.say('联机助手：' + e.message, 'warning');
  }

  onPeer(msg) {
    const r = this.room;
    if (!msg || !r) return;
    if (MATCH_KINDS.has(msg.k)) {
      if (r.hello && r.dataOk && msg.matchId && msg.matchId === r.matchId &&
          (r.phase === 'match' || (r.phase === 'result' && msg.k === M.END))) this.emit('match', msg);
      return;
    }
    switch (msg.k) {
      case M.HELLO: {
        const name = String(msg.name || '对手').slice(0, 24);
        r.peerTestMode = msg.testModeSupported === true;
        r.dataOk = msg.dataHash === this.dataHash && msg.protocol === PROTOCOL_VERSION;
        r.hello = true;
        if (!r.dataOk) this.say('双方的模组版本或数据表不一致，无法开局', 'error');
        if (r.isHost) {
          r.names.guest = name;
          const sameMatch = r.dataOk && msg.matchId && msg.matchId === r.matchId;
          if (sameMatch && r.authorityEnd) {
            this.resumePeer();
          } else if (sameMatch && (r.phase === 'match' || r.phase === 'result')) {
            this.send({ k: M.START, matchId: r.matchId, world: r.world, hostSide: r.hostSide, testMode: r.testMode, resume: true });
            this.resumePeer();
          }
          if (r.phase !== 'match' && !r.peerTestMode) r.testMode = false;
          this.broadcast();
        } else {
          r.names.host = name;
        }
        this.changed();
        return;
      }
      case M.ROOM:
        if (r.isHost) return;
        if (r.authorityEnd && msg.room?.matchId === r.matchId && msg.room.phase === 'match') return;
        if (this.mySide === SIDES.PLANT && msg.room?.matchId === r.matchId &&
            msg.room.phase === 'result' && !msg.room.result?.winner) return;
        Object.assign(r, pickShared(msg.room), { isHost: false });
        this.changed();
        return;
      case M.READY:
        if (!r.isHost || r.phase !== 'room') return;
        r.ready.guest = !!msg.ready;
        this.advance();
        this.broadcast();
        this.changed();
        return;
      case M.WORLD:
        if (r.isHost && r.guestChoosesWorld && r.phase === 'world' && r.peer && r.dataOk) this.applyWorld(msg);
        return;
      case M.SWAP:
        if (r.isHost) this.swapSides();
        return;
      case M.BACK:
        if (r.isHost && r.phase === 'result') this.backToRoom();
        return;
      case M.START:
        if (r.isHost || !r.hello || !r.dataOk || (msg.resume && msg.matchId !== r.matchId)) return;
        if (!msg.resume || r.phase !== 'result') r.phase = 'match';
        if (!msg.resume) { r.result = null; r.authorityEnd = null; }
        r.matchId = msg.matchId;
        r.world = msg.world;
        r.hostSide = msg.hostSide;
        r.testMode = msg.testMode === true;
        this.emit(msg.resume ? 'resume' : 'start', { ...msg, testMode: r.testMode, side: this.mySide });
        if (msg.resume) this.resumePeer();
        this.changed();
        return;
      case M.LEAVE:
        // peerClose follows; nothing else to do
        return;
      case M.PING:
        this.send({ k: M.PONG, ts: msg.ts });
        return;
      case M.PONG:
        if (Number.isFinite(msg.ts)) { r.ping = Math.max(0, Math.round(this.now() - msg.ts)); this.changed(); }
        return;
    }
  }

  advance() {
    const r = this.room;
    if (r?.isHost && r.phase === 'room' && r.peer && r.hello && r.dataOk && r.ready.host && r.ready.guest) {
      r.phase = 'world';
      r.world = r.world || this.defaultWorld;
      if (r.matchId == null && r.peerTestMode && this.initialTestMode) r.testMode = true;
    }
  }

  broadcast() {
    if (this.room?.isHost && this.room.peer) this.send({ k: M.ROOM, room: pickShared(this.room) });
  }

  send(msg) {
    if (!this.room?.peer && msg.k !== M.HELLO) return false;   // peer away: drop instead of flooding the helper
    return this.link.sendPeer(msg);
  }

  ping() {
    if (this.room?.peer) this.send({ k: M.PING, ts: this.now() });
  }
}

function newRoom({ isHost, name, me }) {
  return {
    isHost, name, phase: 'room', hostSide: SIDES.PLANT,
    ready: { host: false, guest: false },
    names: isHost ? { host: me, guest: null } : { host: null, guest: me },
    world: null, guestChoosesWorld: false, testMode: false, peerTestMode: false, peer: false, hello: false, dataOk: true,
    ping: null, matchId: null, result: null, authorityEnd: null, hosting: null,
  };
}

function pickShared(room) {
  const { name, phase, hostSide, ready, names, world, matchId, result, testMode, guestChoosesWorld } = room || {};
  return { name, phase, hostSide, ready: { ...ready }, names: { ...names }, world, matchId, result,
    testMode: testMode === true, guestChoosesWorld: guestChoosesWorld === true };
}

