import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import WebSocket from 'ws';
import { startHelper } from '../helper/src/index.js';
import { Referee } from '../helper/src/referee.js';
import { HelperClient } from '../mod/src/net/helperClient.js';
import { LobbySession } from '../mod/src/net/session.js';
import { MatchController } from '../mod/src/game/match.js';
import { Hud } from '../mod/src/ui/hud.js';
import { buildTables, DATA_FILES } from '../mod/src/data/tables.js';
import { fakeGame, fakeEngine } from './fakeGame.js';

const tables = buildTables(Object.fromEntries(Object.entries(DATA_FILES).map(([key, file]) =>
  [key, fs.readFileSync(new URL('../mod/' + file, import.meta.url), 'utf8')])));

async function until(predicate, description) {
  const start = performance.now();
  while (!predicate()) {
    if (performance.now() - start > 5000) assert.fail('Timed out waiting for ' + description);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function player(t, modPort, peerPort, options = {}) {
  const helper = startHelper({ modPort, peerPort, discoveryPort: 47961, quiet: true, ...options });
  await helper.ready;
  const link = new HelperClient({ url: 'ws://127.0.0.1:' + modPort, WebSocketImpl: WebSocket });
  const session = new LobbySession(link, { name: String(modPort), dataHash: 'same', getWorld: tables.world });
  const game = fakeGame();
  let loaded;
  const ctx = { ...game.ctx, levels: { onLevelLoaded(fn) { loaded = fn; return () => {}; } } };
  const engine = { ...fakeEngine(), async startCustomLevel() { loaded(); return { ok: true }; } };
  const match = new MatchController({ ctx, engine, session, tables, log() {} });
  t.after(async () => {
    match.dispose();
    session.dispose();
    link.close();
    await helper.close();
  });
  link.connect();
  await until(() => link.status === 'online', 'helper connection');
  return { helper, game, session, match };
}

test('real helper sockets, swapped sides, placement, reconnect, death and confirmed result', async t => {
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  host.session.hostRoom('test');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.swapSides();
  await until(() => guest.session.mySide === 'plant', 'side swap');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.confirmWorld();
  await until(() => guest.match.lawn && host.match.replica, 'both levels');
  guest.game.setState({ running: true });
  await until(() => host.match.replica.running && guest.match.lawn.ready, 'referee begin');
  const card = tables.world('egypt').zombies.find(z => z.id === 'mummy');
  assert.equal((await host.match.place(card, 1, 8)).ok, true);
  await until(() => { host.game.tick(.2); return host.game.find('zombie').length === 1; }, 'mirror spawn');
  assert.equal(guest.game.find('zombie').length, 1);

  let resumed = false;
  host.session.on('peerBack', () => { resumed = true; });
  guest.helper.lan.peer.terminate();
  await until(() => resumed && !guest.match.state.peerLost && !host.match.replica.waitingForBaseline, 'reconnect baseline');
  assert.equal(host.game.spawned.length, 1);
  guest.game.kill(guest.game.find('zombie')[0].id);
  await until(() => { host.game.tick(.2); return !host.game.find('zombie').length; }, 'confirmed death');
  assert.equal(host.match.replica.retired.size, 1);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'verdict');
  assert.equal(host.match.state.result.stats.brainsSpent, card.cost);
  assert.equal(guest.match.state.result.stats.brainsSpent, undefined);
  assert.equal(guest.session.room.result.stats.brainsSpent, undefined);
  assert.equal(guest.match.state.econ.brains, undefined);
  assert.equal(guest.match.state.result.winner, host.match.state.result.winner);
  assert.equal(host.match.state.result.stats.zombiesPlaced, 1);
  assert.equal(host.match.state.result.winner, 'zombie');
});

test('a discovered room falls back to reliable UDP when TCP is blocked, including reconnect', async t => {
  const host = await player(t, 47960, 47962);
  // Give the guest a distinct local socket since these two "computers" share loopback.
  const guest = await player(t, 47970, 47972, { discoveryPort: 47971 });
  const lan = guest.helper.lan;
  lan.discoveryPort = 47961;
  let connections = 0;
  host.helper.lan.on('peer-open', () => { connections++; });
  host.session.hostRoom('campus');
  await until(() => host.session.room?.hosting, 'room');
  host.helper.lan.server.close(); // UDP announcements remain active, no TCP listener
  const { roomId, port } = host.session.room.hosting;
  const address = '127.0.0.1';
  host.helper.lan.discoveryPort = 47971;
  host.helper.lan.announce(address);
  host.helper.lan.discoveryPort = 47961;
  await until(() => guest.session.link.rooms.some(r => r.id === roomId), 'UDP discovery');
  guest.session.joinRoom({ roomId, port, address });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'UDP hello');
  assert.equal(guest.session.room.via, 'UDP');
  assert.equal(host.session.room.via, 'UDP');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.confirmWorld();
  await until(() => host.match.lawn && guest.match.replica, 'levels');
  host.game.setState({ running: true });
  await until(() => guest.match.replica.running && host.match.lawn.ready, 'referee');
  const card = tables.world('egypt').zombies.find(z => z.id === 'mummy');
  assert.equal((await guest.match.place(card, 1, 8)).ok, true);
  assert.equal(guest.match.state.econ.sun, undefined);
  assert.ok(guest.match.state.econ.brains < 150);
  guest.helper.lan.peer.terminate();
  await until(() => connections > 1 && host.session.room.hello && guest.session.room.hello &&
    !guest.match.replica.waitingForBaseline && !host.match.state.peerLost, 'UDP reconnect');
  assert.deepEqual(Object.keys(host.match.state.econ).sort(), ['t', 'testMode', 'timeLeft']);
  host.match.surrender();
  await until(() => guest.match.state.resultConfirmed && host.match.state.resultConfirmed, 'verdict');
  assert.equal(host.match.state.result.stats.brainsSpent, undefined);
  assert.equal(guest.match.state.result.stats.brainsSpent, card.cost);
  host.session.leave();
  await until(() => !host.helper.lan.room && !guest.helper.lan.peer, 'release room');
});

test('pirate landing charges once and mirrors all 25 zombies across a reconnect', async t => {
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  host.session.hostRoom('pirate');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('pirate');
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'pirate levels');
  host.game.setState({ running: true });
  const mirror = guest.match.replica;
  await until(() => mirror.running && host.match.lawn.ready, 'pirate begin');
  const [cannon, landing] = tables.world('pirate').items;
  const plant = host.game.add('plant', 'peashooter', 2, 3);
  host.game.kill(plant.id);
  host.game.interval(); // Fake lawn timers only run when advanced explicitly.
  await until(() => guest.match.state.econ.energy === 2, 'gunpowder from a normal kill');
  assert.equal((await guest.match.place(cannon)).reason, 'locked');
  guest.match.useItem(landing);
  await until(() => {
    guest.game.tick(.2);
    return guest.game.find('zombie').length === 25 && guest.match.state.econ.energy === 0;
  }, 'pirate wave');
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'pirate baseline');
  for (const { game } of [host, guest]) {
    const zombies = game.find('zombie');
    assert.equal(zombies.length, 25);
    for (let lane = 0; lane < 5; lane++) {
      assert.deepEqual(zombies.filter(z => z.lane === lane).map(z => z.codename).sort(),
        ['cannon', 'pirate_captain', 'seagull', 'swashbuckler', 'swashbuckler']);
    }
  }
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'pirate verdict');
  assert.equal(guest.match.state.result.stats.itemsUsed, 1);
  assert.equal(guest.match.state.result.stats.brainsSpent, 0);
});

test('modern skills cross the helper sockets, including both portal clicks and the rift summon', async t => {
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  host.session.hostRoom('modern');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('modern');
  host.session.setTestMode(true);
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'modern levels');
  host.game.setState({ running: true });
  await until(() => guest.match.replica.running && host.match.lawn.ready, 'modern begin');
  const [rift, portal] = tables.world('modern').items;
  const warnings = [];
  const hud = Object.assign(Object.create(Hud.prototype), {
    match: guest.match, tables, update() {}, overlay: { toast: message => warnings.push(message) },
    engine: { screenToCell: (col, lane) => ({ laneIndex: lane, columnIndex: col }) },
  });
  guest.match.useItem(portal);
  await hud.click(3, 0, []);
  await hud.click(4, 0, []);
  await hud.click(3, 3, []);
  assert.deepEqual(warnings, ['传送门只能放在第 5–9 列', '传送门只能放在第 5–9 列']);
  assert.equal(guest.match.selectedId, 'portal');
  assert.match(hud.barHtml(guest.match.state.econ), /放 B 门/);
  await hud.click(6, 3, []);
  assert.equal(guest.match.selectedId, null);
  host.match.lawn.items.random = () => 0;
  guest.match.useItem(rift);
  const mirror = guest.match.replica;
  await until(() => { guest.game.tick(.2); return mirror.modern?.rifts.length; }, 'rift and paired gates');
  assert.deepEqual(mirror.modern.portals, [{ group: 1, a: [0, 4], b: [3, 6], left: 30 }]);
  host.game.tick(6);
  await until(() => { guest.game.tick(.2); return guest.game.find('zombie', 'mummy').length; }, 'cross-world summon');
  host.game.tick(.1);
  host.game.interval();
  await until(() => { guest.game.tick(.2); return guest.game.find('zombie')[0]?.lane === 3; }, 'portal transport');
  assert.equal(guest.game.find('zombie')[0].col, 6);
  assert.equal(guest.game.spawned.length, 1);
  for (let i = 0; i < 3; i++) assert.equal((await guest.match.place(rift)).ok, true);
  await until(() => { guest.game.tick(.2); return mirror.modern?.rifts.length === 4; }, 'four simultaneous rifts');
  assert.equal((await guest.match.place(rift)).reason, 'rift-limit');
  for (const lane of [1, 2]) {
    assert.equal((await guest.match.place(portal, lane, 4)).ok, true);
    assert.equal((await guest.match.place(portal, lane, 8)).ok, true);
  }
  await until(() => { guest.game.tick(.2); return mirror.modern?.portals[2]?.b; }, 'three portal pairs');
  assert.deepEqual(mirror.modern.portals.map(p => p.group), [1, 2, 3]);
  assert.equal((await guest.match.place(portal, 4, 4)).reason, 'portal-limit');
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'modern verdict');
  assert.equal(host.match.state.result.stats.itemsUsed, 7);
});

test('Future peers share the mech boost and remaining green suns across a reconnect', async t => {
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  let active = false, casts = 0;
  host.match.engine.createMechCrisis = () => ({
    start() { active = true; casts++; }, update() {}, end() { active = false; }, close() { active = false; },
  });
  host.session.hostRoom('future');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('future');
  host.session.setTestMode(true);
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'Future levels');
  host.game.setState({ running: true });
  const mirror = guest.match.replica;
  await until(() => mirror.running && host.match.lawn.ready, 'Future begin');
  const [card, sun] = tables.world('future').items;
  assert.equal((await guest.match.place(card, null, null)).ok, true);
  await until(() => { guest.game.tick(.1); return mirror.crisisStart != null; }, 'crisis countdown');
  assert.equal(active, true);
  assert.ok((await guest.match.place(sun, null, null)).ok);
  await until(() => {
    host.game.interval();
    guest.game.tick(.1);
    return mirror.decaySuns?.size === 4 && host.match.lawn.decaySuns?.size === 4;
  }, 'four green suns');
  const [{ id, lane, col }] = mirror.decaySuns.values();
  const target = host.game.add('plant', 'wallnut', lane, col, 1500);
  await host.match.detonateSun(id);
  assert.equal(target.getHealth().current, 1500);
  assert.ok((await guest.match.detonateSun(id)).ok);
  assert.equal(target.getHealth().current, 800);
  host.game.tick(3.25);
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'Future baseline');
  assert.ok(Math.abs(mirror.playTime - mirror.crisisStart - 3.25) < 1e-8);
  assert.equal(casts, 1);
  assert.equal(mirror.decaySuns.size, 3);
  assert.ok(!mirror.decaySuns.has(id));
  assert.equal(target.getHealth().current, 800);
  host.game.tick(1.75);
  host.game.interval();
  await until(() => { guest.game.tick(.1); return mirror.crisisStart == null; }, 'boost expiry');
  assert.equal(active, false);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'Future verdict');
  assert.equal(host.match.state.result.stats.itemsUsed, 2);
});

test('Sky City relays the native lightning path and resumes in the one-second wind recovery', async t => {
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  host.session.hostRoom('sky');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('sky');
  host.session.setTestMode(true);
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'Sky City levels');
  const cells = [[0, 4], [1, 5]], bolts = [];
  let boosted, charges = [];
  host.match.engine.castThunder = () => {
    charges = cells.map(cell => [...cell, -1]);
    return { ok: true, visual: { handler: 'thunder', cells, sign: -1 }, snapshot: true };
  };
  host.match.engine.skyCharges = () => charges;
  host.match.engine.startTurbulence = () => ({
    update(active) { boosted = active; return cells; }, close() { boosted = false; },
  });
  guest.match.engine.playThunder = event => { bolts.push([event.cells, event.sign]); return true; };
  let mirrored;
  guest.match.engine.mirrorSkyCharges = () => ({ sync(value) { mirrored = value; }, close() {} });
  host.game.setState({ running: true });
  const mirror = guest.match.replica;
  await until(() => mirror.running && host.match.lawn.ready, 'Sky City begin');
  const [thunder, wind] = tables.world('sky').items;
  assert.ok((await guest.match.place(thunder, null, null)).ok);
  assert.ok((await guest.match.place(wind, null, null)).ok);
  await until(() => { guest.game.tick(.1); return mirror.wind && mirrored?.length; }, 'wind and charges');
  assert.deepEqual(bolts, [[cells, -1]]);
  assert.deepEqual(mirrored, charges);
  assert.deepEqual(mirror.wind.cells, cells);
  assert.equal(boosted, true);
  host.game.tick(3.5);
  assert.equal(boosted, false);
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'recovery baseline');
  assert.ok(Math.abs(mirror.playTime - mirror.wind.start - 3.5) < 1e-8);
  assert.equal(bolts.length, 1);
  host.game.tick(.5);
  host.game.interval();
  await until(() => { guest.game.tick(.1); return !mirror.wind; }, 'recovered plants');
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'Sky City verdict');
  assert.equal(host.match.state.result.stats.itemsUsed, 2);
});

test('Kongfu helper peers share four racks, a plant throw, pickup and a single hole', async t => {
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  host.session.hostRoom('kongfu');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('kongfu');
  host.session.setTestMode(true);
  let reportDefeat;
  host.match.engine.watchPlantDefeats = fn => { reportDefeat = fn; };
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'Kongfu levels');
  const casts = [], throws = [];
  Object.assign(host.match.engine, {
    canPlaceWeaponRack: () => true,
    spawnWeaponRack(lane, col, type) {
      for (const plant of host.game.ctx.entities.listInCell(lane, col, { kind: 'plant' })) {
        host.game.kill(plant.id);
        reportDefeat(plant.id, 'throwAway');
      }
      return host.game.add('tomb', type, lane, col);
    },
    placeChiHole(replica = false) { casts.push(replica); return true; },
  });
  Object.assign(guest.match.engine, {
    playPlantDefeat(id, effect) {
      throws.push([guest.game.ents.get(id).col, effect]);
      guest.game.kill(id);
      return true;
    },
    placeChiHole(replica) { casts.push(replica); return true; },
    moveChiPlant(id, e) { guest.game.ents.get(id).col = e.col; },
  });
  host.game.setState({ running: true });
  await until(() => guest.match.replica.running && host.match.lawn.ready, 'Kongfu begin');
  const [hole, rack] = tables.world('kongfu').items;
  const plant = host.game.add('plant', 'sunflower', 2, 1);
  host.game.add('plant', 'wallnut', 0, 5);
  await until(() => { guest.game.tick(.2); return guest.game.find('plant').length === 2; }, 'plants before racks');
  host.match.lawn.items.random = () => 0;
  guest.match.useItem(rack);
  await until(() => { guest.game.tick(.2); return guest.game.find('tomb').length === 4; }, 'rack placements');
  assert.deepEqual(throws, [[5, 'throwAway']]);
  assert.equal(guest.game.find('plant').length, 1);
  assert.deepEqual(guest.game.find('tomb').map(e => [e.codename, e.col]),
    [4, 5, 6, 7].map(col => ['kongfu_rack_torch', col]));
  host.game.kill(host.game.find('tomb')[0].id);
  guest.match.useItem(hole);
  await until(() => { guest.game.tick(.2); return casts.length === 2; }, 'both hole effects');
  plant.moveToCell(2, 3);
  host.game.interval();
  await until(() => { guest.game.tick(.2); return guest.game.find('plant')[0]?.col === 3; }, 'pull');
  assert.equal(guest.game.find('tomb').length, 3);
  assert.deepEqual(casts, [false, true]);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'Kongfu verdict');
  assert.equal(host.match.state.result.stats.itemsUsed, 2);
});

test('a failed START creates no ticking referee and releases the failed match', async t => {
  const host = await player(t, 47960, 47962);
  const clock = t.mock.method(Referee.prototype, 'startClock');
  host.session.hostRoom('test');
  await until(() => host.session.room.hosting, 'room');
  // Simulate the socket disappearing just before the host sends START.
  Object.assign(host.session.room, { phase: 'world', world: 'egypt', peer: true, hello: true });
  host.session.confirmWorld();
  await until(() => host.session.room.phase === 'room', 'failed start rollback');
  assert.equal(clock.mock.callCount(), 0);
  assert.equal(host.session.room.matchId, null);
  assert.equal(host.match.active, false);
});

test('the local host can quit a level while the guest socket is absent', async t => {
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  host.session.hostRoom('test');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'levels');
  guest.session.lastJoin = null;
  guest.helper.lan.peer.terminate();
  await until(() => host.match.state.peerLost, 'disconnect');
  Object.assign(host.match.engine, { cc: {}, sceneName: () => 'map' });
  host.match.checkLeftLevel();
  await until(() => host.match.state.resultConfirmed, 'local verdict');
  assert.equal(host.match.state.result.reason, 'left');
  assert.equal(host.match.state.result.winner, 'zombie');
});
