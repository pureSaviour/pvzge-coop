// Browser-side link to the local pvp-helper (ws://127.0.0.1:47800). Reconnects automatically.
import { Emitter } from '../util/emitter.js';
import { C, HELPER_PORT, PROTOCOL_VERSION, encode, decode } from '../../../shared/protocol.js';

export class HelperClient extends Emitter {
  constructor({ url = `ws://127.0.0.1:${HELPER_PORT}/`, name = '玩家', WebSocketImpl = globalThis.WebSocket } = {}) {
    super();
    this.url = url;
    this.name = name;
    this.WebSocketImpl = WebSocketImpl;
    this.socket = null;
    this.status = 'offline';       // offline | connecting | online
    this.transports = { lan: false, steam: false };
    this.addresses = [];
    this.rooms = [];
    this.peerRole = null;
    this.retryMs = 1000;
    this.closed = false;
    this.timer = null;
  }

  connect() {
    if (this.closed || this.socket) return;
    this.setStatus('connecting');
    let socket;
    try { socket = new this.WebSocketImpl(this.url); }
    catch (e) { this.scheduleRetry(); return; }
    this.socket = socket;
    socket.onopen = () => {
      this.retryMs = 1000;
      this.raw({ t: C.HELLO, name: this.name, protocol: PROTOCOL_VERSION });
    };
    socket.onmessage = ev => this.onMessage(decode(ev.data));
    socket.onerror = () => {};
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      const hadPeer = !!this.peerRole;
      this.peerRole = null;
      this.rooms = [];
      this.setStatus('offline');
      if (hadPeer) this.emit('peerClose', 'helper-lost');
      this.scheduleRetry();
    };
  }

  scheduleRetry() {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 8000);
  }

  setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', status);
  }

  onMessage(msg) {
    if (!msg || typeof msg.t !== 'string') return;
    switch (msg.t) {
      case C.WELCOME:
        this.transports = msg.transports || {};
        this.addresses = msg.addresses || [];
        if (msg.protocol !== PROTOCOL_VERSION) this.emit('error', { code: 'protocol', message: '联机助手版本与模组不匹配，请更新联机助手' });
        this.setStatus('online');
        break;
      case C.ROOMS: this.rooms = msg.rooms || []; this.emit('rooms', this.rooms); break;
      case C.HOSTING: this.emit('hosting', msg); break;
      case C.PEER_OPEN: this.peerRole = msg.role; this.emit('peerOpen', msg); break;
      case C.PEER: this.emit('peer', msg.data); break;
      case C.PEER_CLOSE: this.peerRole = null; this.emit('peerClose', msg.reason); break;
      case C.ERROR: this.emit('error', msg); break;
    }
  }

  raw(msg) {
    if (!this.socket || this.socket.readyState !== 1) return false;
    this.socket.send(encode(msg));
    return true;
  }

  discover() { return this.raw({ t: C.DISCOVER, transport: 'lan', on: true }); }
  host(name, meta) { return this.raw({ t: C.HOST, transport: 'lan', room: { name, hostName: this.name, meta } }); }
  unhost() { return this.raw({ t: C.UNHOST }); }
  join(address, port) { return this.raw({ t: C.JOIN, transport: 'lan', address, port }); }
  sendPeer(data) { return this.raw({ t: C.SEND, data }); }
  leave() { this.peerRole = null; return this.raw({ t: C.LEAVE }); }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    if (this.socket) { const s = this.socket; this.socket = null; try { s.close(); } catch {} }
    this.clear();
  }
}
