import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startHelper, originAllowed } from '../helper/src/index.js';
import { C } from '../shared/protocol.js';

function modClient(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const inbox = [];
  const waiters = [];
  ws.on('message', raw => {
    const msg = JSON.parse(raw.toString());
    inbox.push(msg);
    for (const w of [...waiters]) if (w.pred(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
  });
  return {
    ws,
    open: new Promise(r => ws.once('open', r)),
    send: msg => ws.send(JSON.stringify(msg)),
    waitFor(pred, ms = 6000) {
      const hit = inbox.find(pred);
      if (hit) { inbox.splice(inbox.indexOf(hit), 1); return Promise.resolve(hit); }
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => { if (waiters.includes(w)) { waiters.splice(waiters.indexOf(w), 1); reject(new Error('timeout waiting')); } }, ms);
      });
    },
  };
}

test('embedded helpers never watch the game mailbox unless asked', async () => {
  const h = startHelper({ modPort: 47950, peerPort: 47952, discoveryPort: 47951, quiet: true });
  await h.ready;
  const status = await (await fetch('http://127.0.0.1:47950/status')).json();
  assert.equal(status.bridgeDir, null);
  const duplicate = startHelper({ modPort: 47950, bridge: true, quiet: true });
  await assert.rejects(duplicate.ready, { code: 'EADDRINUSE' });
  await duplicate.close();
  await h.close();
});

test('origin filter accepts the game and rejects other sites', () => {
  assert.equal(originAllowed(undefined), true);
  assert.equal(originAllowed('tauri://localhost'), true);
  assert.equal(originAllowed('http://tauri.localhost'), true);
  assert.equal(originAllowed('https://play.pvzge.com'), true);
  assert.equal(originAllowed('https://evil.example'), false);
  assert.equal(originAllowed('https://evil.example', ['https://evil.example']), true);
});

test('two helpers discover each other, connect and relay both ways', async t => {
  const discoveryPort = 47911;
  const a = startHelper({ modPort: 47910, peerPort: 47912, discoveryPort, quiet: true, dumpDir: 'probe-dumps-test' });
  const b = startHelper({ modPort: 47920, peerPort: 47922, discoveryPort, quiet: true, dumpDir: 'probe-dumps-test' });
  t.after(async () => { await a.close(); await b.close(); });
  await Promise.all([a.ready, b.ready]);

  const ma = modClient(47910), mb = modClient(47920);
  await Promise.all([ma.open, mb.open]);
  ma.send({ t: C.HELLO, name: 'A' });
  mb.send({ t: C.HELLO, name: 'B' });
  const welcome = await ma.waitFor(m => m.t === C.WELCOME);
  assert.equal(welcome.transports.lan, true);
  assert.equal(welcome.transports.steam, false);
  await mb.waitFor(m => m.t === C.WELCOME);

  ma.send({ t: C.HOST, transport: 'lan', room: { name: '测试房间', hostName: 'A' } });
  const hosting = await ma.waitFor(m => m.t === C.HOSTING);
  assert.equal(hosting.port, 47912);

  const rooms = await mb.waitFor(m => m.t === C.ROOMS && m.rooms.some(r => r.name === '测试房间'));
  const room = rooms.rooms.find(r => r.name === '测试房间');
  assert.equal(room.port, 47912);

  mb.send({ t: C.JOIN, transport: 'lan', address: '127.0.0.1', port: room.port });
  assert.equal((await ma.waitFor(m => m.t === C.PEER_OPEN)).role, 'host');
  assert.equal((await mb.waitFor(m => m.t === C.PEER_OPEN)).role, 'guest');

  mb.send({ t: C.SEND, data: { k: 'hello', name: 'B' } });
  assert.deepEqual((await ma.waitFor(m => m.t === C.PEER)).data, { k: 'hello', name: 'B' });
  ma.send({ t: C.SEND, data: { k: 'room', phase: 'room' } });
  assert.equal((await mb.waitFor(m => m.t === C.PEER)).data.phase, 'room');

  // a steam request is refused cleanly
  ma.send({ t: C.HOST, transport: 'steam', room: { name: 'x' } });
  assert.equal((await ma.waitFor(m => m.t === C.ERROR)).code, 'transport');

  mb.send({ t: C.LEAVE });
  await ma.waitFor(m => m.t === C.PEER_CLOSE);
});
