// LAN transport: UDP room discovery (multicast + broadcast) and one WebSocket peer link.
import { EventEmitter } from 'node:events';
import dgram from 'node:dgram';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import {
  APP_ID, PROTOCOL_VERSION, DISCOVERY_PORT, PEER_PORT, MULTICAST_GROUP,
  ANNOUNCE_INTERVAL_MS, ROOM_EXPIRE_MS, PEER_HEARTBEAT_MS, PEER_TIMEOUT_MS,
  decode, isAnnouncement,
} from '../../shared/protocol.js';

export function localIPv4() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      out.push({ name, address: a.address, broadcast: broadcastOf(a.address, a.netmask) });
    }
  }
  return out;
}

function broadcastOf(address, netmask) {
  const ip = address.split('.').map(Number);
  const mask = (netmask || '255.255.255.0').split('.').map(Number);
  return ip.map((b, i) => (b | (~mask[i] & 255)) & 255).join('.');
}

export class LanTransport extends EventEmitter {
  constructor({ discoveryPort = DISCOVERY_PORT, peerPort = PEER_PORT, log = () => {} } = {}) {
    super();
    this.discoveryPort = discoveryPort;
    this.peerPort = peerPort;
    this.log = log;
    this.rooms = new Map();          // id -> room
    this.udp = null;
    this.server = null;              // WebSocketServer when hosting
    this.room = null;                // our announced room
    this.peer = null;                // WebSocket to the other player
    this.peerRole = null;
    this.timers = [];
  }

  // ---------- discovery ----------
  async startDiscovery() {
    if (this.udp) return;
    const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.udp = udp;
    udp.on('error', e => this.emit('error', { code: 'udp', message: e.message }));
    udp.on('message', (buf, rinfo) => this.onDatagram(buf, rinfo));
    await new Promise((resolve, reject) => {
      udp.once('error', reject);
      udp.bind(this.discoveryPort, () => { udp.off('error', reject); resolve(); });
    });
    udp.setBroadcast(true);
    udp.setMulticastLoopback(true);
    udp.setMulticastTTL(1);
    for (const iface of [{ address: undefined }, ...localIPv4()]) {
      try { udp.addMembership(MULTICAST_GROUP, iface.address); } catch { /* interface may not support multicast */ }
    }
    this.timers.push(setInterval(() => this.expireRooms(), 1000));
    this.log('discovery listening on udp', this.discoveryPort);
  }

  onDatagram(buf, rinfo) {
    const msg = decode(buf.toString('utf8'));
    if (!isAnnouncement(msg) || msg.protocol !== PROTOCOL_VERSION) return;
    if (this.room && msg.id === this.room.id) return;
    const existed = this.rooms.has(msg.id);
    const room = {
      id: msg.id, name: String(msg.name || '').slice(0, 40), hostName: String(msg.hostName || '').slice(0, 24),
      address: rinfo.address, port: msg.port, players: msg.players | 0, meta: msg.meta || {}, seen: Date.now(),
    };
    const before = existed ? JSON.stringify({ ...this.rooms.get(msg.id), seen: 0 }) : '';
    this.rooms.set(msg.id, room);
    if (!existed || before !== JSON.stringify({ ...room, seen: 0 })) this.emit('rooms', this.listRooms());
  }

  expireRooms() {
    const now = Date.now();
    let changed = false;
    for (const [id, room] of this.rooms) if (now - room.seen > ROOM_EXPIRE_MS) { this.rooms.delete(id); changed = true; }
    if (changed) this.emit('rooms', this.listRooms());
  }

  listRooms() {
    return [...this.rooms.values()].map(({ seen, ...room }) => room).sort((a, b) => a.name.localeCompare(b.name));
  }

  announce() {
    if (!this.room || !this.udp) return;
    const payload = Buffer.from(JSON.stringify({
      app: APP_ID, protocol: PROTOCOL_VERSION, id: this.room.id, name: this.room.name,
      hostName: this.room.hostName, port: this.peerPort, players: this.peer ? 2 : 1, meta: this.room.meta,
    }));
    const targets = new Set([MULTICAST_GROUP, '255.255.255.255', ...localIPv4().map(i => i.broadcast)]);
    for (const address of targets) this.udp.send(payload, this.discoveryPort, address, () => {});
  }

  // ---------- hosting ----------
  async host({ name, hostName, meta }) {
    if (this.peer) throw Object.assign(new Error('already connected'), { code: 'busy' });
    await this.startDiscovery();
    this.stopHosting();
    const server = new WebSocketServer({ port: this.peerPort, host: '0.0.0.0', maxPayload: 1 << 20 });
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', e => reject(Object.assign(new Error(e.message), { code: e.code === 'EADDRINUSE' ? 'port-in-use' : 'listen' })));
    });
    server.on('connection', (ws, req) => {
      if (this.peer) { ws.close(4001, 'room full'); return; }
      this.attachPeer(ws, 'host', req.socket.remoteAddress);
    });
    this.server = server;
    this.room = { id: randomUUID(), name: name || '房间', hostName: hostName || os.hostname(), meta: meta || {} };
    this.announceTimer = setInterval(() => this.announce(), ANNOUNCE_INTERVAL_MS);
    this.announce();
    this.log('hosting room', this.room.name, 'on tcp', this.peerPort);
    return { port: this.peerPort, roomId: this.room.id, addresses: localIPv4().map(i => i.address) };
  }

  stopHosting() {
    clearInterval(this.announceTimer);
    this.announceTimer = null;
    this.room = null;
    if (this.server) { try { this.server.close(); } catch {} this.server = null; }
  }

  // ---------- joining ----------
  join({ address, port }) {
    if (this.peer) return Promise.reject(Object.assign(new Error('already connected'), { code: 'busy' }));
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://${address}:${port || this.peerPort}`, { handshakeTimeout: 4000, maxPayload: 1 << 20 });
      const fail = e => reject(Object.assign(new Error(e.message || String(e)), { code: 'connect' }));
      ws.once('error', fail);
      ws.once('unexpected-response', (_, res) => fail(new Error('HTTP ' + res.statusCode)));
      ws.once('open', () => {
        ws.off('error', fail);
        this.attachPeer(ws, 'guest', address);
        resolve({ remote: address });
      });
    });
  }

  attachPeer(ws, role, remote) {
    this.peer = ws;
    this.peerRole = role;
    let lastPong = Date.now();
    ws.on('pong', () => { lastPong = Date.now(); });
    const beat = setInterval(() => {
      if (Date.now() - lastPong > PEER_TIMEOUT_MS) { ws.terminate(); return; }
      try { ws.ping(); } catch {}
    }, PEER_HEARTBEAT_MS);
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      this.emit('peer-message', data.toString('utf8'));
    });
    ws.on('close', (code, reason) => {
      clearInterval(beat);
      if (this.peer !== ws) return;
      this.peer = null;
      this.peerRole = null;
      const why = code === 4001 ? 'room-full' : Date.now() - lastPong > PEER_TIMEOUT_MS ? 'timeout' : String(reason || code);
      this.emit('peer-close', why);
      this.announce();
    });
    ws.on('error', () => {});
    this.emit('peer-open', { role, remote });
    this.announce();
  }

  send(text) {
    if (!this.peer || this.peer.readyState !== WebSocket.OPEN) return false;
    this.peer.send(text);
    return true;
  }

  leave() {
    if (this.peer) { const ws = this.peer; this.peer = null; this.peerRole = null; try { ws.close(1000, 'leave'); } catch {} }
    this.stopHosting();
  }

  async close() {
    this.leave();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.udp) { try { this.udp.close(); } catch {} this.udp = null; }
  }
}
