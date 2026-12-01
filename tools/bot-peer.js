#!/usr/bin/env node
// Bot opponent for single-machine testing. Starts its own helper (different ports) and plays one side.
//
//   node tools/bot-peer.js --side zombie --join 127.0.0.1         # game hosts as plant side, bot joins as zombie
//   node tools/bot-peer.js --side plant --host                     # bot hosts; join "Bot 的房间" from the game
//   options: --world egypt (initial selection), --auto-start (skip guest selection), --test, --name Bot
//            --mod-port 47900 --peer-port 47903 --rate 1.5 (zombie commands per second) --zombies <id[,id...]>
//
// As the zombie side it really sends placement commands, so the game (authority) spawns them.
// As the plant side it collects sun, grows an economy and defends threatened lanes on a simulated lawn.
import fs from 'node:fs';
import WebSocket from 'ws';
import { startHelper } from '../helper/src/index.js';
import { HelperClient } from '../mod/src/net/helperClient.js';
import { LobbySession } from '../mod/src/net/session.js';
import { buildTables, dataHash, DATA_FILES } from '../mod/src/data/tables.js';
import { Authority } from '../mod/src/game/authority.js';
import { MAX_LOADOUT } from '../mod/src/match/economy.js';
import { M, SIDES, PEER_PORT } from '../shared/protocol.js';
import { createBotLawn } from './bot-lawn.js';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true) : def; };
const side = opt('side', 'zombie') === 'plant' ? SIDES.PLANT : SIDES.ZOMBIE;
const prefersWorld = opt('world', 'egypt');
const hosting = opt('host', false) === true;
const autoStart = opt('auto-start', false) === true;
const name = opt('name', 'Bot');
const modPort = Number(opt('mod-port', 47900));
const peerPort = Number(opt('peer-port', 47903));
const rate = Number(opt('rate', 1.5));
const testMode = opt('test', false) === true;
const zombieList = opt('zombies', null);
if (zombieList !== null && (side !== SIDES.ZOMBIE || typeof zombieList !== 'string')) {
  throw new Error('--zombies 仅用于僵尸方，需要提供逗号分隔的僵尸 ID');
}
const requestedZombies = zombieList === null ? null : [...new Set(zombieList.split(',').map(id => id.trim()))];
if (requestedZombies && (requestedZombies.includes('') || requestedZombies.length > MAX_LOADOUT)) {
  throw new Error(`--zombies 需要提供 1–${MAX_LOADOUT} 个僵尸 ID`);
}
const say = (...a) => console.log(new Date().toISOString().slice(11, 19), '[bot]', ...a);

const texts = Object.fromEntries(Object.entries(DATA_FILES).map(([k, p]) => [k, fs.readFileSync(new URL('../mod/' + p, import.meta.url), 'utf8')]));
const { version: modVersion } = JSON.parse(fs.readFileSync(new URL('../mod/pack.json', import.meta.url), 'utf8'));
const tables = buildTables(texts);
if (!tables.world(prefersWorld)?.enabled) throw new Error('未知或未开放的世界 ' + prefersWorld);
for (const id of requestedZombies ?? []) {
  if (!tables.worlds.some(world => world.enabled && world.zombies.some(card => card.enabled && card.id === id))) {
    throw new Error('未找到可用的僵尸 ID ' + id);
  }
}
const hash = dataHash(texts);

const helper = startHelper({ modPort, peerPort, quiet: true });
await helper.ready;
const link = new HelperClient({ url: `ws://127.0.0.1:${modPort}/`, name, WebSocketImpl: WebSocket });
const session = new LobbySession(link, { name, modVersion, dataHash: hash,
  defaultWorld: prefersWorld, isWorldEnabled: id => !!tables.world(id)?.enabled,
  guestChoosesWorld: hosting && !autoStart, initialTestMode: testMode });
link.connect();
await new Promise(r => link.on('status', s => s === 'online' && r()));
say(`helper on 127.0.0.1:${modPort}, peer port ${peerPort}, data ${hash}`);

session.on('notice', n => say('notice:', n.text));
let lastPhase = null;
let confirming = false;
session.on('change', () => {
  const r = session.room;
  if (!r) return;
  if (r.phase !== lastPhase) {
    lastPhase = r.phase;
    confirming = false;
    say('room phase', r.phase, 'side', session.mySide, 'world', r.world || '-');
  }
  if (r.peer && r.dataOk && r.phase === 'room') {
    if (session.mySide !== side) { if (r.isHost) session.swapSides(); else if (!r.swapAsked) { r.swapAsked = true; session.swapSides(); } return; }
    const mine = r.isHost ? r.ready.host : r.ready.guest;
    if (!mine) setTimeout(() => session.setReady(true), 300);
  }
  if (r.isHost && autoStart && r.phase === 'world' && !confirming) {
    confirming = true;
    setTimeout(() => session.confirmWorld(), 500);
  }
  if (r.isHost && r.phase === 'result' && !confirming) { confirming = true; setTimeout(() => session.backToRoom(), 3000); }
});

let stopCurrent = () => {};
session.on('start', s => { stopCurrent(); stopCurrent = s.side === SIDES.ZOMBIE ? playZombie(s) : playPlant(s); });

if (hosting) {
  session.hostRoom(`${name} 的房间`);
  say('hosting; join it from the game lobby');
} else {
  const target = String(opt('join', '127.0.0.1'));
  const [address, port] = target.split(':');
  session.joinRoom({ address, port: Number(port) || PEER_PORT, name: target });
  say('joining', target);
}

// ---------- zombie side: send real commands to the game ----------
function playZombie(start) {
  const w = tables.world(start.world);
  // no native seed chooser here: report the default loadout right away
  const enabled = w.zombies.filter(z => z.enabled);
  const cards = requestedZombies
    ? requestedZombies.map(id => enabled.find(card => card.id === id)).filter(Boolean)
    : enabled.slice(0, MAX_LOADOUT);
  if (requestedZombies && cards.length < requestedZombies.length) {
    say('本世界无法使用：', requestedZombies.filter(id => !cards.some(card => card.id === id)).join(', '));
  }
  if (requestedZombies) say('僵尸卡组', cards.map(card => card.id).join(', ') || '空');
  const load = () => session.sendMatch({ k: M.LOADOUT, zombies: cards.map(z => z.id), items: w.resource ? w.items.map(i => i.id) : [] }, start.matchId);
  load();
  const onBack = session.on('peerBack', load);
  let econ = null, timer = null, sent = 0, okCount = 0;
  const off = session.on('match', msg => {
    if (msg.k === M.BEGIN) econ = msg.econ;
    if (msg.k === M.SNAP || msg.k === M.ACK) econ = msg.econ || econ;
    if (timer === null && (msg.k === M.BEGIN || (msg.k === M.SNAP && msg.ready))) {
      say('match running');
      timer = setInterval(act, 1000 / rate);
    }
    if (msg.k === M.ACK) { if (msg.ok) okCount++; else say('refused:', msg.reason); }
    if (msg.k === M.SNAP && Math.random() < 0.05) say(`t=${econ.t}s brains=${econ.brains} (+${econ.rate}/s) entities=${msg.ents.length} placed=${okCount}/${sent}`);
    if (msg.k === M.END) { stop(); say('END', msg.winner, msg.reason, JSON.stringify(msg.stats)); session.finishMatch(msg); }
  });
  function act() {
    if (!econ) return;
    const usable = econ.testMode ? cards : cards.filter(c => econ.t >= c.unlock && !econ.cd?.[c.id] && econ.brains >= c.cost);
    if (!usable.length) return;
    const c = usable[Math.floor(Math.random() * usable.length)];
    const lane = Math.floor(Math.random() * 5), col = 8 + Math.floor(Math.random() * 3);
    sent++;
    session.sendMatch({ k: M.CMD, seq: sent, op: 'placeZombie', id: c.id, lane, col }, start.matchId);
  }
  function stop() { clearInterval(timer); off(); onBack(); }
  return stop;
}

// ---------- plant side: simulated authority ----------
function playPlant(start) {
  const world = tables.world(start.world);
  const lawn = createBotLawn(world);
  let loop;
  const authority = new Authority({ ctx: lawn.ctx, engine: lawn.engine, world, testMode: start.testMode, botLawn: true,
    send: m => session.sendMatch(m, start.matchId), log: m => say(m),
    onEnd: r => {
      clearInterval(loop);
      off();
      onBack();
      say('END', r.winner, r.reason, 'sun collected:', lawn.sunCollected);
      session.finishMatch(r);
    } });
  const off = session.on('match', msg => { if (msg.k === M.CMD) authority.onCommand(msg); else if (msg.k === M.LOADOUT) authority.onLoadout(msg); });
  const onBack = session.on('peerBack', () => {
    if (authority.ready) authority.sendBegin();
    authority.sendSnapshot(true);
  });
  authority.begin();
  let previous = performance.now();
  loop = setInterval(() => {
    const now = performance.now();
    if (authority.ready) lawn.step(Math.min((now - previous) / 1000, .25));
    previous = now;
  }, 50);
  return () => { clearInterval(loop); off(); onBack(); authority.stop(); };
}

process.on('SIGINT', async () => { session.leave(); await helper.close(); process.exit(0); });
