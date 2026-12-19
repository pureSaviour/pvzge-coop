#!/usr/bin/env node
// pvp-helper: local bridge between the PvP mod (running inside the game's WebView) and the network.
//   mod  <-- file bridge or loopback WebSocket -->  helper  <-- LAN TCP or UDP -->  other helper
// The desktop game's CSP blocks 127.0.0.1, so it talks to the helper through a file mailbox instead
// (%APPDATA%/com.pvzge.game/gp-next/mod-data/pvzge.pvp/bridge, see bridge.js).
// Options: --mod-port 47800 --peer-port 47802 --discovery-port 47801 --allow-origin <origin>
//          --bridge-dir <dir> --no-bridge --quiet
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { LanTransport, localIPv4 } from './lan.js';
import { Referee } from './referee.js';
import { SteamTransport } from './steam.js';
import { FileBridge, defaultBridgeDir } from './bridge.js';
import {
  PROTOCOL_VERSION, HELPER_PORT, PEER_PORT, DISCOVERY_PORT, C, M, MATCH_KINDS, SIDES, otherSide, decode, encode,
} from '../../shared/protocol.js';

export const HELPER_VERSION = '0.4.2';

export function parseArgs(argv) {
  const opts = { modPort: HELPER_PORT, peerPort: PEER_PORT, discoveryPort: DISCOVERY_PORT, allowOrigins: [], quiet: false, dumpDir: 'probe-dumps', bridge: true, bridgeDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === '--mod-port') opts.modPort = Number(next());
    else if (a === '--peer-port') opts.peerPort = Number(next());
    else if (a === '--discovery-port') opts.discoveryPort = Number(next());
    else if (a === '--allow-origin') opts.allowOrigins.push(next());
    else if (a === '--dump-dir') opts.dumpDir = next();
    else if (a === '--bridge-dir') opts.bridgeDir = next();
    else if (a === '--no-bridge') opts.bridge = false;
    else if (a === '--quiet') opts.quiet = true;
  }
  return opts;
}

// The game runs in a Tauri WebView; any other web page in a browser must not be able to drive the helper.
export function originAllowed(origin, extra = []) {
  if (!origin || origin === 'null') return true;
  if (extra.includes(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.protocol === 'tauri:') return true;
    return ['localhost', 'tauri.localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || /(^|\.)pvzge\.com$/.test(u.hostname);
  } catch {
    return false;
  }
}

// The file bridge is on for the command line (the real helper) but off by default when embedded (tests, the
// bot), so a test or bot never takes over the game's mailbox in %APPDATA%.
export function startHelper(opts = {}) {
  opts = { ...parseArgs([]), bridge: false, ...opts };
  const log = opts.quiet ? () => {} : (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
  const lan = new LanTransport({ discoveryPort: opts.discoveryPort, peerPort: opts.peerPort, log });
  // The single connected mod: a WebSocket (browser builds, tests, bot) or the file bridge (desktop game,
  // whose CSP blocks 127.0.0.1). Both are { kind, send(text), alive() }.
  let client = null;
  const toMod = msg => {
    if (!client?.alive()) return;
    if (client.protocol !== PROTOCOL_VERSION && msg.t !== C.WELCOME && msg.t !== C.ERROR) return;
    client.send(encode(msg));
  };
  let referee;
  const stopMatch = () => {
    referee?.close();
    referee = null;
  };
  const startMatch = (start, world) => {
    if (!world?.rules || world.id !== start.world || !Object.values(SIDES).includes(start.hostSide)) {
      throw new Error('缺少对局规则，请更新模组和联机助手');
    }
    stopMatch();
    const { matchId, hostSide, testMode } = start;
    const next = new Referee({ matchId, hostSide, world, testMode, deliver(side, msg) {
      const data = { ...msg, matchId };
      if (side === hostSide) toMod({ t: C.PEER, data });
      else lan.send(encode(data));
    } });
    sendToPeer(start);
    referee = next;
    referee.startClock();
  };
  function sendToPeer(data) {
    if (!lan.send(encode(data))) throw Object.assign(new Error('no peer'), { code: 'no-peer' });
  }
  function arbitrate(data, local) {
    if (!lan.room || !MATCH_KINDS.has(data?.k)) return false;
    referee?.fromLink(local, data);
    return true;
  }
  const dropClient = (endpoint, why) => {
    if (client !== endpoint) return;
    client = null;
    log('mod disconnected', why);
    stopMatch();
    lan.leave();   // the game closed or reloaded the mod; free the room
  };
  const onModText = async text => {
    const msg = decode(text);
    if (!msg || typeof msg.t !== 'string' || msg.t === 'beat') return;
    try { await handle(msg); } catch (e) {
      const failedStart = msg.data?.k === M.START && !msg.data.resume;
      toMod({ t: C.ERROR, code: e.code || 'failed', message: e.message, for: msg.t,
        ...(failedStart ? { failedStart: msg.data.matchId } : {}) });
    }
  };

  let bridge = null;
  if (opts.bridge !== false) {
    bridge = new FileBridge({ dir: opts.bridgeDir || defaultBridgeDir(), log });
    const endpoint = { kind: 'file', send: text => bridge.send(text), alive: () => bridge.alive };
    bridge.on('session', () => {
      if (client && client !== endpoint) { log('file bridge session replaces', client.kind); client.close?.(); }
      endpoint.protocol = null;
      client = endpoint;
      log('mod connected via file bridge');
    });
    bridge.on('message', text => { if (client !== endpoint) client = endpoint; onModText(text); });
    bridge.on('lost', () => dropClient(endpoint, '(file bridge silent)'));
  }

  lan.on('rooms', rooms => toMod({ t: C.ROOMS, rooms }));
  lan.on('addresses', addresses => {
    if (lan.room) toMod({ t: C.HOSTING, ...lan.hostingInfo() });
    toMod({ t: C.ROOMS, rooms: lan.listRooms(), addresses });
  });
  lan.on('fallback', () => toMod({ t: C.FALLBACK }));
  lan.on('peer-open', info => { log('peer open', info.role, info.remote); toMod({ t: C.PEER_OPEN, ...info }); });
  lan.on('peer-close', reason => {
    referee?.disconnect();
    log('peer closed', reason);
    toMod({ t: C.PEER_CLOSE, reason });
  });
  lan.on('peer-message', text => {
    const data = decode(text);
    if (data && !arbitrate(data, false)) toMod({ t: C.PEER, data });
  });
  lan.on('error', e => toMod({ t: C.ERROR, ...e }));

  const cors = res => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-allow-private-network', 'true');
  };
  const server = http.createServer((req, res) => {
    cors(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (!originAllowed(req.headers.origin, opts.allowOrigins)) { res.writeHead(403); res.end('origin not allowed'); return; }
    if (req.method === 'GET' && req.url === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, helperVersion: HELPER_VERSION, protocol: PROTOCOL_VERSION, modConnected: !!client, modLink: client?.kind || null, bridgeDir: bridge?.dir || null, peer: lan.peerRole, addresses: localIPv4().map(i => i.address) }));
      return;
    }
    if (req.method === 'POST' && req.url === '/probe') {
      const chunks = [];
      let size = 0;
      req.on('data', c => { size += c.length; if (size < 64 << 20) chunks.push(c); });
      req.on('end', () => {
        try {
          fs.mkdirSync(opts.dumpDir, { recursive: true });
          const body = Buffer.concat(chunks).toString('utf8');
          const kind = (decode(body) || {}).kind || 'dump';
          const file = path.join(opts.dumpDir, `${kind}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
          fs.writeFileSync(file, body);
          log('probe dump saved', path.resolve(file));
          res.writeHead(200); res.end('saved');
        } catch (e) { res.writeHead(500); res.end(e.message); }
      });
      return;
    }
    res.writeHead(404); res.end();
  });

  const wss = new WebSocketServer({ server, maxPayload: 1 << 20 });
  wss.on('error', e => log('websocket server:', e.message));
  wss.on('connection', (ws, req) => {
    if (!originAllowed(req.headers.origin, opts.allowOrigins)) { ws.close(4003, 'origin not allowed'); return; }
    if (client) { try { client.close?.(); } catch {} }
    const endpoint = { kind: 'ws', send: text => ws.send(text), alive: () => ws.readyState === 1, close: () => ws.close(4000, 'replaced') };
    client = endpoint;
    log('mod connected', req.headers.origin || '(no origin)');
    ws.on('message', raw => { if (client === endpoint) onModText(raw.toString()); });
    ws.on('close', () => dropClient(endpoint, '(websocket closed)'));
  });

  async function handle(msg) {
    if (msg.t !== C.HELLO && client?.protocol !== PROTOCOL_VERSION) {
      toMod({ t: C.ERROR, code: 'protocol', message: '联机协议不匹配，请更新模组和联机助手' });
      return;
    }
    switch (msg.t) {
      case C.HELLO: {
        const endpoint = client;
        endpoint.protocol = msg.protocol;
        if (msg.protocol !== PROTOCOL_VERSION) {
          // Even older mods check the protocol in WELCOME before enabling their lobby.
          toMod({ t: C.WELCOME, helperVersion: HELPER_VERSION, protocol: PROTOCOL_VERSION, transports: {}, addresses: [] });
          return;
        }
        await lan.startDiscovery();
        if (client !== endpoint || endpoint.protocol !== PROTOCOL_VERSION) return;
        toMod({ t: C.WELCOME, helperVersion: HELPER_VERSION, protocol: PROTOCOL_VERSION,
          transports: { lan: true, steam: SteamTransport.available() }, addresses: localIPv4().map(i => i.address) });
        toMod({ t: C.ROOMS, rooms: lan.listRooms() });
        if (lan.peer) toMod({ t: C.PEER_OPEN, role: lan.peerRole, remote: null, resumed: true });
        return;
      }
      case C.DISCOVER:
        await lan.startDiscovery();
        lan.discover(msg.on !== false);
        toMod({ t: C.ROOMS, rooms: lan.listRooms() });
        return;
      case C.HOST: {
        requireTransport(msg);
        const r = msg.room || {};
        const info = await lan.host({ name: String(r.name || '').slice(0, 40),
          hostName: String(r.hostName || '').slice(0, 24), meta: r.meta });
        if (info) toMod({ t: C.HOSTING, ...info });
        return;
      }
      case C.UNHOST:
        stopMatch();
        lan.stopHosting();
        return;
      case C.JOIN: {
        requireTransport(msg);
        const address = String(msg.address || '').trim();
        if (/^PVZ1\./i.test(address) || !/^[\w.\-:[\]]+$/.test(address)) throw Object.assign(new Error('bad address'), { code: 'bad-address' });
        const port = Number(msg.port) || opts.peerPort;
        if (!Number.isInteger(port) || port < 1 || port > 65535 ||
            (msg.roomId != null && !/^[a-f0-9-]{36}$/i.test(msg.roomId))) throw new Error('房间地址无效');
        await lan.join({ address, port, roomId: msg.roomId });
        return;
      }
      case C.SEND: {
        if (arbitrate(msg.data, true)) return;
        const start = lan.room && msg.data?.k === M.START;
        if (start && !msg.data.resume) return startMatch(msg.data, msg.world);
        if (start && msg.data.resume && referee?.matchId !== msg.data.matchId) throw new Error('对局已失效');
        if (lan.room && msg.data?.k === M.ROOM && msg.data.room?.phase === 'room') {
          stopMatch();
          if (!lan.peer) return;
        }
        sendToPeer(msg.data);
        if (start && msg.data.resume) referee.resume();
        return;
      }
      case C.LEAVE:
        stopMatch();
        lan.leave();
        return;
      default:
        throw Object.assign(new Error('unknown message ' + msg.t), { code: 'unknown' });
    }
  }
  function requireTransport(msg) {
    if (msg.transport && msg.transport !== 'lan') throw Object.assign(new Error('transport not available: ' + msg.transport), { code: 'transport' });
  }

  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.modPort, '127.0.0.1', () => {
      if (bridge) {
        try { bridge.start(); } catch (e) { log('file bridge unavailable:', e.message); bridge = null; }
      }
      log(`pvp-helper ${HELPER_VERSION} listening on 127.0.0.1:${opts.modPort} (peer tcp ${opts.peerPort}, discovery udp ${opts.discoveryPort})`);
      log('LAN addresses:', localIPv4().map(i => i.address).join(', ') || '(none)');
      resolve();
    });
  });

  return {
    ready, lan,
    async close() {
      stopMatch();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      bridge?.close();
      await new Promise(r => server.close(r));
      await lan.close();
    },
  };
}

const isMain = (() => {
  try { return process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')); }
  catch { return false; }
})();
if (isMain || process.env.PVP_HELPER_MAIN === '1') {
  const helper = startHelper(parseArgs(process.argv.slice(2)));
  helper.ready.catch(e => {
    console.error(e.code === 'EADDRINUSE' ? '端口被占用：可能已经有一个联机助手在运行。' : e.message);
    process.exit(1);
  });
  const stop = () => helper.close().finally(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
