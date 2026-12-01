import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startHelper } from '../helper/src/index.js';
import { HelperClient } from '../mod/src/net/helperClient.js';
import { createFileBridgeSocketClass, BRIDGE_DIR } from '../mod/src/net/fileBridge.js';

// Stand-in for the Tauri FS plugin (same call shapes as @tauri-apps/plugin-fs v2), rooted at a temp "AppData".
function fakeTauriFs(root) {
  const abs = p => path.join(root, p);
  return {
    BaseDirectory: { AppData: 14 },
    mkdir: (p, o) => fsp.mkdir(abs(p), { recursive: !!o?.recursive }),
    writeTextFile: (p, data, o) => (o?.append ? fsp.appendFile(abs(p), data) : fsp.writeFile(abs(p), data)),
    open: async p => {
      const h = await fsp.open(abs(p), 'r');
      let pos = 0;
      return {
        read: async buf => { const { bytesRead } = await h.read(buf, 0, buf.length, pos); pos += bytesRead; return bytesRead || null; },
        close: () => h.close(),
      };
    },
  };
}

const waitFor = (emitter, type, pred = () => true, ms = 8000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => { off(); reject(new Error('timeout waiting for ' + type)); }, ms);
  const off = emitter.on(type, (...a) => { if (pred(...a)) { clearTimeout(t); off(); resolve(a[0]); } });
});

test('mod <-> helper over the file bridge, relayed to a websocket peer', async t => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'pvp-bridge-'));
  const bridgeDir = path.join(appData, ...BRIDGE_DIR.split('/'));
  const a = startHelper({ modPort: 47930, peerPort: 47932, discoveryPort: 47931, quiet: true, bridge: true, bridgeDir });
  const b = startHelper({ modPort: 47940, peerPort: 47942, discoveryPort: 47931, quiet: true, bridge: false });
  const game = new HelperClient({ name: '游戏', url: 'file-bridge', WebSocketImpl: createFileBridgeSocketClass(fakeTauriFs(appData)) });
  const bot = new HelperClient({ name: 'Bot', url: 'ws://127.0.0.1:47940/', WebSocketImpl: WebSocket });
  t.after(async () => {
    game.close(); bot.close();
    await a.close(); await b.close();
    fs.rmSync(appData, { recursive: true, force: true });
  });
  await Promise.all([a.ready, b.ready]);

  const online = waitFor(game, 'status', s => s === 'online');
  game.connect();
  await online;
  assert.ok(fs.existsSync(path.join(bridgeDir, 'to-helper.jsonl')));
  const status = await (await fetch('http://127.0.0.1:47930/status')).json();
  assert.equal(status.modLink, 'file');

  const botOnline = waitFor(bot, 'status', s => s === 'online');
  bot.connect();
  await botOnline;

  // The game hosts through the bridge. Join directly so multicast delivery is independent.
  const hosting = waitFor(game, 'hosting');
  game.host('文件桥房间');
  const { port } = await hosting;
  assert.equal(port, 47932);
  const gameOpen = waitFor(game, 'peerOpen');
  bot.join('127.0.0.1', port);
  assert.equal((await gameOpen).role, 'host');

  // messages both ways, order preserved through the mailbox
  const got = [];
  const done = new Promise(resolve => game.on('peer', d => { got.push(d.n); if (got.length === 20) resolve(); }));
  for (let n = 0; n < 20; n++) bot.sendPeer({ k: 'ping', n });
  await done;
  assert.deepEqual(got, [...Array(20).keys()]);
  const back = [];
  const doneBack = new Promise(resolve => bot.on('peer', d => { back.push(d.n); if (back.length === 20) resolve(); }));
  for (let n = 0; n < 20; n++) game.sendPeer({ k: 'pong', n });
  await doneBack;
  assert.deepEqual(back, [...Array(20).keys()]);

  const packets = [];
  const off = bot.on('peer', packet => packets.push(packet));
  const end = waitFor(bot, 'peer', packet => packet.k === 'end');
  const snap = (frame, baseline = false) => game.sendPeer({ k: 'snap', matchId: 'test', frame, baseline });
  snap(1, true);
  snap(2);
  snap(3);
  game.sendPeer({ k: 'removed', matchId: 'test', frame: 4 });
  snap(5);
  snap(6);
  game.sendPeer({ k: 'end', matchId: 'test' });
  await end;
  off();
  assert.deepEqual(packets.map(packet => packet.frame ?? packet.k), [1, 3, 4, 6, 'end']);
});

test('file bridge socket gives up when no helper answers', async t => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'pvp-bridge-'));
  t.after(() => fs.rmSync(appData, { recursive: true, force: true }));
  const Socket = createFileBridgeSocketClass(fakeTauriFs(appData), { timeoutMs: 300, pollMs: 20 });
  const s = new Socket();
  const events = [];
  s.onopen = () => events.push('open');
  await new Promise(resolve => { s.onclose = () => { events.push('close'); resolve(); }; });
  assert.deepEqual(events, ['open', 'close']);
});
