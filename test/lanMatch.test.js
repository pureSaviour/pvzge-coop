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
import { OCTOPUS_TYPE } from '../mod/src/game/octopus.js';
import { lostCityTrapCooldowns, mirrorLostCityTraps } from '../mod/src/game/lostCity.js';
import { ICEBLOCK_TYPE } from '../mod/src/game/iceage.js';
import { createFrostArmor } from '../mod/src/game/frostArmor.js';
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

test('pirate landing mirrors 25 zombies and an armed swashbuckler keeps its keg across a reconnect', async t => {
  let referee;
  const startClock = Referee.prototype.startClock;
  t.mock.method(Referee.prototype, 'startClock', function () {
    referee = this;
    return startClock.call(this);
  });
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
  const [cannon, landing, keg] = tables.world('pirate').items;
  const plant = host.game.add('plant', 'peashooter', 2, 3);
  host.game.kill(plant.id);
  host.game.interval(); // Fake lawn timers only run when advanced explicitly.
  await until(() => guest.match.state.econ.energy === 2, 'gunpowder from a normal kill');
  assert.equal((await guest.match.place(cannon)).reason, 'locked');
  assert.equal((await guest.match.place(landing)).reason, 'locked');
  referee.econ.t = 45;
  guest.match.useItem(landing);
  await until(() => {
    guest.game.tick(.2);
    return guest.game.find('zombie').length === 25 && guest.match.state.econ.energy === 0;
  }, 'pirate wave');
  const checkPositions = game => {
    const zombies = game.find('zombie');
    assert.equal(zombies.length, 25);
    for (const z of zombies) assert.equal(z.col, z.codename === 'swashbuckler' ? 4 : 8, z.codename);
  };
  checkPositions(guest.game);
  referee.econ.addEnergy(1);
  const [other, carrier] = host.game.find('zombie', 'swashbuckler').filter(z => z.lane === 2);
  const target = host.match.lawn.zombies.get(carrier.id).id;
  assert.ok((await guest.match.place(keg, 2, 4, null, target)).ok);
  await until(() => {
    guest.game.tick(.2);
    return mirror.powderKegs.has(target);
  }, 'keg attached to the second swashbuckler');
  assert.equal(host.match.lawn.zombies.get(other.id).keg, undefined);
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'pirate baseline');
  for (const { game } of [host, guest]) {
    const zombies = game.find('zombie');
    checkPositions(game);
    for (let lane = 0; lane < 5; lane++) {
      assert.deepEqual(zombies.filter(z => z.lane === lane).map(z => z.codename).sort(),
        ['cannon', 'pirate_captain', 'seagull', 'swashbuckler', 'swashbuckler']);
    }
  }
  assert.deepEqual([...mirror.powderKegs], [target]);
  const victim = host.game.add('plant', 'wallnut', 1, 3, 1200);
  host.game.kill(carrier.id);
  await until(() => {
    guest.game.tick(.2);
    return !mirror.powderKegs.size && !mirror.byRemote.has(target);
  }, 'keg detonated after reconnect');
  assert.equal(victim.getHealth().current, 300);
  assert.ok(other.alive);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'pirate verdict');
  assert.equal(guest.match.state.result.stats.itemsUsed, 2);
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

test('Egypt idol survives a socket reconnect, mirrors damage and pays once without exposing the brain balance', async t => {
  let referee, capture, hp;
  const clock = Referee.prototype.startClock;
  t.mock.method(Referee.prototype, 'startClock', function () {
    referee = this;
    return clock.call(this);
  });
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  host.match.engine.spawnSunIdol = (lane, col, absorb) => {
    hp = 600;
    capture = absorb;
    return { health: () => hp, close() { hp = 0; }, scatter: assert.fail };
  };
  host.session.hostRoom('egypt');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'Egypt levels');
  host.game.setState({ running: true });
  const mirror = guest.match.replica;
  await until(() => mirror.running && host.match.lawn.ready, 'Egypt begin');
  const card = tables.world('egypt').items[2];
  referee.econ.t = 75;
  referee.econ.energy = 2;
  assert.equal((await guest.match.place(card, 3, 6)).ok, true);
  assert.equal(mirror.econ.energy, 0);
  host.game.tick(4);
  hp = 120;
  capture(50, 1, 1, left => assert.equal(left, 0));
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'idol baseline');
  assert.deepEqual([mirror.idol.lane, mirror.idol.col, mirror.idol.hp, mirror.idol.stored], [3, 6, 120, 50]);
  assert.ok(Math.abs(mirror.playTime - mirror.idol.start - 4) < 1e-8);
  referee.econ.t = 90;
  const before = referee.econ.brains;
  host.game.tick(8);
  host.game.interval();
  host.game.interval();
  await until(() => mirror.econ.brains >= before + 49 && host.match.lawn.items.sunPlunder.confirmed, 'idol settlement');
  assert.ok(mirror.econ.brains < before + 100);
  assert.equal(host.match.state.econ.brains, undefined);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'Egypt verdict');
  assert.equal(guest.match.state.result.stats.itemsUsed, 1);
});

test('Eighties peers resume the jam and live holograms through reconnect without recasting or restarting', async t => {
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  const starts = [], tracks = [];
  let mounted = 0, closed = 0;
  host.match.engine.hologramSources = () => [{ id: 'boss', lane: 2, x: 8.2, maxHp: 1000, type: 'zombossmech_eighties' }];
  host.match.engine.prepareHologram = hp => ({
    id: 'decoy',
    mount(lane, x) { assert.equal(hp, 300); mounted++; },
    read: () => ({ lane: 2, x: 6.8, eating: true }),
    close() { closed++; },
  });
  host.match.engine.createMusicParty = () => ({
    start(jam) { starts.push(jam); }, update() {}, close() { starts.push('end'); },
  });
  guest.match.engine.mirrorMusicParty = () => {
    let last;
    return {
      play(jam) { if (jam !== last) tracks.push(jam); last = jam; },
      close() { tracks.push('end'); },
    };
  };
  host.session.hostRoom('eighties');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('eighties');
  host.session.setTestMode(true);
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'Eighties levels');
  host.game.setState({ running: true });
  const mirror = guest.match.replica;
  await until(() => mirror.running && host.match.lawn.ready, 'Eighties begin');
  host.match.lawn.items.random = () => .5;
  const [card, choir] = tables.world('eighties').items;
  assert.ok((await guest.match.place(card, null, null, 'jam_rap')).ok);
  await until(() => { guest.game.tick(.2); return mirror.party?.jam === 'jam_rap'; }, 'party');
  host.game.tick(10);
  assert.ok((await guest.match.place(choir, null, null)).ok);
  await until(() => { guest.game.tick(.2); return mirror.holograms?.length; }, 'choir');
  host.game.tick(2);
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'party baseline');
  assert.equal(mounted, 1);
  const [copy] = mirror.holograms;
  assert.deepEqual([copy.type, copy.lane, copy.x, copy.eating, mirror.playTime - copy.start],
    ['zombossmech_eighties', 2, 6.8, true, 2]);
  assert.ok(Math.abs(mirror.party.until - mirror.playTime - 15.5) < 1e-8);
  assert.equal((await guest.match.place(card, null, null, 'jam_metal')).reason, 'party-active');
  assert.deepEqual(starts, ['jam_rap']);
  assert.deepEqual(tracks, starts);
  host.game.tick(15.5);
  host.game.interval();
  await until(() => { guest.game.tick(.2); return !mirror.party; }, 'party expiry');
  assert.deepEqual(mirror.holograms, []);
  assert.equal(closed, 1);
  assert.deepEqual(tracks, ['jam_rap', 'end']);
  assert.deepEqual(starts, tracks);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'Eighties verdict');
  assert.equal(guest.match.state.result.stats.itemsUsed, 2);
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
  await until(() => { guest.game.tick(.1); return mirror.crisisUntil != null; }, 'crisis countdown');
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
  assert.ok((await guest.match.place(card, null, null)).ok);
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'Future baseline');
  assert.ok(Math.abs(mirror.crisisUntil - mirror.playTime - 6.75) < 1e-8);
  assert.equal(casts, 1);
  assert.equal(mirror.decaySuns.size, 3);
  assert.ok(!mirror.decaySuns.has(id));
  assert.equal(target.getHealth().current, 800);
  host.game.tick(1.75);
  assert.equal(active, true);
  host.game.tick(5);
  host.game.interval();
  await until(() => { guest.game.tick(.1); return mirror.crisisUntil == null; }, 'boost expiry');
  assert.equal(active, false);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'Future verdict');
  assert.equal(host.match.state.result.stats.itemsUsed, 3);
});

test('Wild West peers keep tumbleweed hits and a loaded minecart through a reconnect', async t => {
  let referee;
  const startClock = Referee.prototype.startClock;
  t.mock.method(Referee.prototype, 'startClock', function () {
    referee = this;
    return startClock.call(this);
  });
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  let shoot;
  let parked = false;
  Object.assign(host.match.engine, {
    interceptFlatShots(fn) { shoot = fn; return () => { shoot = null; }; },
    spawnMinecart() {
      return { id: 'cart', walkSpeed: .3, health: () => 975, move() {}, close() { parked = true; } };
    },
    boardMinecart(id) {
      return { alive: () => true, move(x) { host.game.ents.get(id).x = x * 80; }, unload() {}, close() {} };
    },
    zombieBoardX: (_id, _lane, x) => x / 80,
    pushZombieLeft(id, _lane, distance) { host.game.ents.get(id).x -= distance * 80; return true; },
    zombieFrame: (_id, _lane, x) => ({ boardX: x / 80 }),
  });
  host.session.hostRoom('cowboy');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('cowboy');
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'West levels');
  host.game.setState({ running: true });
  const mirror = guest.match.replica;
  await until(() => mirror.running && host.match.lawn.ready, 'West begin');
  host.game.kill(host.game.add('plant', 'peashooter', 0, 0).id);
  const zombie = host.game.add('zombie', 'cowboy', 2, 8);
  host.game.interval();
  await until(() => guest.match.state.econ.energy === 2, 'West energy');
  referee.econ.t = 15;
  const card = tables.world('cowboy').items.find(i => i.id === 'desert_travel');
  assert.ok((await guest.match.place(card, null, null)).ok);
  assert.equal(zombie.snapshot().position.x, 7 * 80);
  referee.econ.t = 30;
  referee.econ.energy = 2;
  host.game.add('zombie', 'cowboy', 3, 8);
  const cart = tables.world('cowboy').items.find(i => i.id === 'minecart_heist');
  assert.ok((await guest.match.place(cart, 3, 0)).ok);
  host.game.tick(.25);
  shoot(1, 6, 8, 200);
  shoot(4, 6, 8, 700);
  host.game.interval();
  await until(() => { guest.game.tick(.1); return mirror.tumbleweeds?.[4]?.hp === 0; }, 'shield broken');
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'West baseline');
  assert.deepEqual(mirror.tumbleweeds.map(b => b.hp), [700, 500, 700, 700, 0]);
  assert.equal(mirror.minecarts.length, 1);
  assert.equal(mirror.minecarts[0].count, 1);
  assert.equal(mirror.minecarts[0].hp, 975);
  assert.ok(Math.abs(mirror.playTime - mirror.minecarts[0].start - .25) < 1e-8);
  assert.ok(Math.abs(mirror.playTime - mirror.tumbleweeds[0].start - .25) < 1e-8);
  host.game.tick(4);
  host.game.interval();
  await until(() => { guest.game.tick(.1); return mirror.tumbleweeds.length === 4; }, 'finished burst');
  assert.equal(zombie.snapshot().position.x, 7 * 80);
  assert.equal(guest.match.state.econ.energy, 0);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'West verdict');
  assert.equal(guest.match.state.result.stats.itemsUsed, 2);
  assert.equal(parked, true);
  assert.equal(shoot, null);
});

test('Beach peers resume a wave after reconnect and roll once for each pad occupant and shore plant', async t => {
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  host.session.hostRoom('beach');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('beach');
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'Beach levels');
  host.game.setState({ running: true });
  const mirror = guest.match.replica;
  await until(() => mirror.running && host.match.lawn.ready, 'Beach begin');
  const fuel = host.game.add('plant', 'peashooter', 0, 1);
  host.game.kill(fuel.id);
  host.game.add('plant', 'lilypad', 3, 7);
  host.game.add('plant', 'sunflower', 3, 7);
  host.game.add('plant', 'wallnut', 2, 0);
  host.game.add('plant', 'peashooter', 4, 0);
  host.game.add('zombie', 'beach_armor2', 1, 8);
  host.game.add('zombie', 'beach_snorkel', 1, 6);
  host.game.interval();
  let rolls = 0;
  host.match.lawn.items.random = () => ++rolls === 2 ? .29 : .3;
  await until(() => guest.match.state.econ.energy === 2, 'energy from ordinary kill');
  assert.ok((await guest.match.place(tables.world('beach').items[0], null, null)).ok);
  host.game.tick(.6);
  host.game.interval();
  await until(() => {
    guest.game.tick(.1);
    return mirror.tsunamis?.[0]?.hits.length === 1 && guest.game.find('zombie').length === 1;
  }, 'drowned zombie on both boards');
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'Beach baseline');
  assert.ok(guest.match.state.econ.cd.tsunami > 0);
  assert.equal(guest.match.state.econ.cd.octopus_party, undefined);
  assert.ok(Math.abs(mirror.playTime - mirror.tsunamis[0].start - .6) < 1e-8);
  assert.deepEqual(mirror.tsunamis[0].hits, [[.6, 1, 8, 'zombie']]);
  assert.equal(rolls, 1);
  host.game.tick(2);
  host.game.interval();
  await until(() => { guest.game.tick(.1); return mirror.tsunamis?.[0]?.hits[0]?.[3] === 'plant'; }, 'last tile');
  assert.equal(rolls, 3);
  for (const { game } of [host, guest]) {
    assert.deepEqual(game.find('plant').map(p => p.codename).sort(), ['lilypad', 'peashooter', 'sunflower']);
    assert.deepEqual(game.find('zombie').map(z => z.codename), ['beach_snorkel']);
  }
  assert.equal(guest.match.state.econ.energy, 0);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'Beach verdict');
  assert.equal(guest.match.state.result.stats.itemsUsed, 1);
  assert.equal(guest.match.state.result.stats.plantsKilled, 2);
});

test('Beach peers reconnect mid-swim and confirm one shark bite without a second target or energy', async t => {
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  host.session.hostRoom('beach');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('beach');
  host.session.setTestMode(true);
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'Beach levels');
  host.game.setState({ running: true });
  const mirror = guest.match.replica;
  await until(() => mirror.running && host.match.lawn.ready, 'Beach begin');
  host.game.add('plant', 'tanglekelp', 1, 1);
  host.game.add('plant', 'lilypad', 1, 4);
  host.game.add('plant', 'sunflower', 1, 4);
  host.game.interval();
  const card = tables.world('beach').items.find(i => i.id === 'shark_attack');
  assert.ok((await guest.match.place(card, 1, 0)).ok);
  host.game.tick(2);
  host.game.interval();
  const waitFor = (fn, label) => until(() => { guest.game.tick(.1); return fn(); }, label);
  await waitFor(() => mirror.sharks?.length && guest.game.find('plant').length === 3, 'shark swimming');
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'shark baseline');
  assert.ok(Math.abs(mirror.playTime - mirror.sharks[0].start - 2) < 1e-8);
  host.game.tick(1);
  host.game.interval();
  await waitFor(() => mirror.sharks?.[0]?.hit === 4 && guest.game.find('plant').length === 1, 'single bite');
  host.game.tick(2);
  host.game.interval();
  await waitFor(() => !mirror.sharks.length, 'shark gone');
  for (const { game } of [host, guest]) assert.deepEqual(game.find('plant').map(p => p.codename), ['tanglekelp']);
  assert.equal(guest.match.state.econ.energy, 1);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'Beach verdict');
  assert.equal(guest.match.state.result.stats.plantsKilled, 2);
});

test('Beach peers restore the four octopus timers, damage and early release across a disconnect', async t => {
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  host.session.hostRoom('beach');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('beach');
  host.session.setTestMode(true);
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'Beach levels');
  for (const { game, match } of [host, guest]) {
    match.engine.canBindOctopus = (lane, col) => !!game.ctx.entities.listInCell(lane, col, { kind: 'plant' }).length;
    match.engine.spawnOctopus = (lane, col) => {
      if (!match.engine.canBindOctopus(lane, col)) return;
      const h = game.add('tomb', OCTOPUS_TYPE, lane, col, 400);
      h.hasPlants = () => match.engine.canBindOctopus(lane, col);
      return h;
    };
  }
  host.game.setState({ running: true });
  const mirror = guest.match.replica;
  await until(() => mirror.running && host.match.lawn.ready, 'Beach begin');
  for (let i = 0; i < 5; i++) host.game.add('plant', 'wallnut', i, i + 1);
  host.game.interval();
  const card = tables.world('beach').items.find(item => item.id === 'octopus_party');
  assert.ok((await guest.match.place(card, null, null)).ok);
  const waitFor = (fn, label) => until(() => { guest.game.tick(.1); return fn(); }, label);
  await waitFor(() => mirror.octopusShots?.length === 4, 'same four flights');
  const lanes = mirror.octopusShots.map(s => s.lane);
  assert.equal(new Set(lanes).size, 4);
  host.game.tick(1.3);
  await until(() => host.match.lawn.items.octopusParty.shots.every(s => s.squid), 'four bindings');
  host.game.interval();
  await waitFor(() => guest.game.find('tomb').length === 4, 'four mirrored bindings');
  const [first, second] = host.match.lawn.items.octopusParty.shots;
  first.squid.damage(400);
  second.squid.damage(117);
  host.game.tick(6);
  host.game.interval();
  await waitFor(() => guest.game.find('tomb').length === 3 && guest.game.find('tomb').some(t => t.hp === 283), 'damage');
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'octopus baseline');
  assert.deepEqual(mirror.octopusShots.filter(s => s.end == null).map(s => s.lane), lanes.slice(1));
  assert.ok(mirror.octopusShots.every(s => Math.abs(mirror.playTime - s.bound - 6) < 1e-8));
  assert.ok(guest.game.find('tomb').some(t => t.hp === 283));
  host.game.tick(14);
  host.game.interval();
  await waitFor(() => !guest.game.find('tomb').length && mirror.octopusShots.every(s => s.end != null), 'timed release');
  assert.equal(guest.game.find('plant').length, 5);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'Beach verdict');
  assert.equal(guest.match.state.result.stats.plantsKilled, 0);
});

test('Sky City resumes wind and transport after the first pair without replaying lightning or drops', async t => {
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
  let transport;
  host.match.engine.spawnSkyTransport = lane => {
    transport = host.game.add('zombie', 'sky_dropship', lane, 6, 2000);
    return {
      id: transport.id, move() {}, open() {},
      health: () => transport.isAlive() ? transport.snapshot().health.totalCurrent : 0,
      drop: col => host.game.add('zombie', 'sky_imp', lane, col).id,
      close: () => transport.eliminate(),
    };
  };
  host.match.engine.startTurbulence = () => ({
    update(active) { boosted = active; return cells; }, close() { boosted = false; },
  });
  guest.match.engine.playThunder = event => { bolts.push([event.cells, event.sign]); return true; };
  let mirrored;
  guest.match.engine.mirrorSkyCharges = () => ({ sync(value) { mirrored = value; }, close() {} });
  host.game.setState({ running: true });
  const mirror = guest.match.replica;
  await until(() => mirror.running && host.match.lawn.ready, 'Sky City begin');
  const [thunder, wind, raid] = tables.world('sky').items;
  assert.ok((await guest.match.place(thunder, null, null)).ok);
  assert.ok((await guest.match.place(wind, null, null)).ok);
  assert.ok((await guest.match.place(raid, 2, null)).ok);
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
  assert.equal(mirror.skyRaids[0].lane, 2);
  assert.ok(Math.abs(mirror.playTime - mirror.skyRaids[0].start - 3.5) < 1e-8);
  const passengers = () => guest.game.find('zombie', 'sky_imp');
  await until(() => passengers().length === 2, 'first pair survives reconnect');
  assert.equal(bolts.length, 1);
  host.game.tick(.5);
  host.game.interval();
  await until(() => { guest.game.tick(.1); return !mirror.wind; }, 'recovered plants');
  host.game.tick(1);
  host.game.interval();
  await until(() => { guest.game.tick(.1); return passengers().length === 4; }, 'second pair');
  transport.damage(2000);
  host.game.tick(.1);
  host.game.interval();
  await until(() => { guest.game.tick(.1); return mirror.skyRaids[0]?.hp === 0; }, 'crash');
  host.game.tick(5);
  host.game.interval();
  await until(() => { guest.game.tick(.1); return !mirror.skyRaids.length; }, 'cleared transport');
  assert.equal(passengers().length, 4);
  assert.equal(host.game.find('zombie', 'sky_imp').length, 4);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'Sky City verdict');
  assert.equal(host.match.state.result.stats.itemsUsed, 3);
});

test('Iceage peers retain plant ice, snowstorm entrances, frost armor and polar domain time across reconnect', async t => {
  let referee;
  const startClock = Referee.prototype.startClock;
  t.mock.method(Referee.prototype, 'startClock', function () {
    referee = this;
    return startClock.call(this);
  });
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  host.session.hostRoom('iceage');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('iceage');
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'Iceage levels');
  const [card, armor, polar] = tables.world('iceage').items;
  let domainActive = false;
  host.match.engine.startPolarDomain = () => {
    domainActive = true;
    return { close() { domainActive = false; } };
  };
  const poses = new Map();
  const units = [];
  host.match.engine.createFrostArmor = () => createFrostArmor({
    ZombiePool: { cm: {}, pool: () => units }, ZombieDamageType: { fire: 1 },
  });
  let spawn, warnings = 0, pose = 'snowstorm';
  guest.match.engine.spawnIceBlock = (lane, col) => {
    if (guest.game.ctx.entities.listInCell(lane, col, { kind: 'plant' }).length) {
      return guest.game.add('tomb', ICEBLOCK_TYPE, lane, col, 600);
    }
  };
  const ice = () => guest.game.find('tomb').filter(e => e.codename === ICEBLOCK_TYPE);
  host.match.engine.castSnowstorm = (type, signal, announce) => {
    spawn = () => {
      for (const lane of [0, 3]) {
        const uuid = host.game.add('zombie', 'iceage', lane, 8).id;
        units.push({ uuid, health: 100, isAlive: () => true, damageScale: () => 1,
          defaultDealDamage() {}, characterOnDisable() {} });
        announce(uuid);
      }
    };
    return true;
  };
  host.match.engine.zombieFrame = () => ({ boardX: pose === 'snowstorm' ? 6 : 4, pose });
  guest.match.engine.playSnowstormWarning = () => { warnings++; return true; };
  guest.match.engine.trackReplicaZombie = id => ({
    position(x, lane, value) { poses.set(id, value); }, applyHealth(update) { update(); }, close() {},
  });
  host.game.setState({ running: true });
  const mirror = guest.match.replica;
  const waitFor = (predicate, name) => until(() => { guest.game.tick(.1); return predicate(); }, name);
  await until(() => mirror.running && host.match.lawn.ready, 'Iceage begin');
  host.game.add('plant', 'wallnut', 4, 5);
  referee.econ.t = 25;
  assert.ok((await guest.match.place(card)).ok);
  await waitFor(() => warnings === 1, 'warning');
  assert.equal(guest.match.state.econ.energy, 0);
  assert.equal((await guest.match.place(card)).reason, 'cooldown');
  host.game.tick(3);
  const block = host.game.add('tomb', ICEBLOCK_TYPE, 4, 5, 600);
  spawn();
  host.game.interval();
  await waitFor(() => poses.size === 2 && ice().length === 1, 'snowstorm spawns and freezes');
  assert.equal(ice()[0].hp, 600);
  for (const lane of [1, 2]) host.game.kill(host.game.add('plant', 'wallnut', lane, 2).id);
  host.game.interval();
  await waitFor(() => guest.match.state.econ.energy === 2, 'armor energy');
  assert.ok((await guest.match.place(armor)).ok);
  const durability = () => [...poses.keys()].map(id => mirror.frostArmorHp(id)).sort((a, b) => a - b);
  await waitFor(() => durability().every(hp => hp === 300), 'armor on both cones');
  assert.equal(guest.match.state.econ.energy, 0);
  units[0].defaultDealDamage({ damage: 100, damageType: 1 });
  block.damage(257);
  referee.econ.addEnergy(2);
  assert.ok((await guest.match.place(polar)).ok);
  await waitFor(() => mirror.polarUntil > mirror.playTime, 'both players see the domain');
  assert.equal(domainActive, true);
  host.game.tick(4.5);
  host.game.interval();
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'snowstorm baseline');
  assert.deepEqual([...poses.values()], ['snowstorm', 'snowstorm']);
  assert.deepEqual(durability(), [100, 300]);
  assert.deepEqual(ice().map(e => e.hp), [343]);
  assert.ok(Math.abs(mirror.polarUntil - mirror.playTime - 10.5) < 1e-8, 'resume remaining time');
  block.eliminate();
  units[0].defaultDealDamage({ damage: 100, damageType: 0 });
  pose = 'walk';
  host.game.tick(4);
  host.game.interval();
  await waitFor(() => !ice().length && [...poses.values()].every(value => value === 'walk'), 'ice thawed and snowstorm landed');
  assert.equal(guest.game.ctx.entities.listInCell(4, 5, { kind: 'plant' }).length, 1);
  assert.deepEqual(durability(), [0, 300]);
  assert.equal(warnings, 1);
  assert.deepEqual(guest.game.spawned.filter(type => type !== 'wallnut'), [card.type, card.type]);
  host.game.tick(6.5);
  host.game.interval();
  await waitFor(() => mirror.polarUntil === null, 'domain expired');
  assert.equal(domainActive, false);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'Iceage verdict');
  assert.equal(guest.match.state.result.stats.itemsUsed, 3);
});

test('Lost City zombie host can place zombies in darkness and sees the same four drops as the guest', async t => {
  let referee;
  const startClock = Referee.prototype.startClock;
  t.mock.method(Referee.prototype, 'startClock', function () {
    referee = this;
    return startClock.call(this);
  });
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  host.session.hostRoom('lostcity');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.swapSides();
  await until(() => guest.session.mySide === 'plant', 'side swap');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('lostcity');
  host.session.confirmWorld();
  await until(() => guest.match.lawn && host.match.replica, 'Lost City levels');
  const effects = [];
  for (const { match } of [host, guest]) {
    match.engine.blackoutLawn = () => effects.push(match.state.side + ':render');
    match.engine.playThunderSound = () => effects.push(match.state.side + ':sound');
  }
  guest.game.setState({ running: true });
  await until(() => host.match.replica.running && guest.match.lawn.ready, 'Lost City begin');
  const { items: [card, airdrop], zombies: [zombie] } = tables.world('lostcity');
  assert.equal((await host.match.place(card)).reason, 'locked');
  guest.game.kill(guest.game.add('plant', 'wallnut', 2, 1).id);
  guest.game.interval();
  await until(() => host.match.state.econ.energy === 2, 'energy from a kill');
  referee.econ.t = 25;
  host.match.useItem(card);
  await until(() => host.match.state.econ.energy === 0, 'storm paid');
  assert.equal(guest.match.lawn.items.nightStorm.frame.flash, 0);
  assert.deepEqual(effects, []);
  assert.equal((await host.match.place(zombie, 2, 8)).ok, true);
  await until(() => { host.game.tick(.2); return host.game.find('zombie').length === 1; }, 'spawn in darkness');
  for (const flash of [0, 0, 1, 1, 0, 0, 2, 2, 0, null]) {
    guest.game.tick(1);
    guest.game.interval();
    assert.equal(guest.match.lawn.items.nightStorm?.frame.flash ?? null, flash);
  }
  assert.deepEqual(effects, ['plant:sound', 'plant:sound']);
  guest.game.kill(guest.game.add('plant', 'wallnut', 1, 1).id);
  guest.game.interval();
  await until(() => host.match.state.econ.energy === 1, 'one energy for the flight');
  assert.equal((await host.match.place(airdrop)).ok, true);
  const mirror = host.match.replica;
  await until(() => { host.game.tick(.1); return mirror.flights?.length === 1; }, 'mirrored plane');
  const cells = drops => drops.map(({ lane, col }) => [lane, col]).sort();
  const planned = cells(guest.match.lawn.items.airdrop.flights[0].drops);
  assert.deepEqual(cells(mirror.flights[0].drops), planned);
  assert.equal(host.match.state.econ.energy, 0);
  guest.game.tick(3.5);
  await until(() => { host.game.tick(.1); return host.game.find('zombie').length === 5; }, 'four landings');
  guest.game.interval();
  await until(() => { host.game.tick(.1); return !mirror.flights.length; }, 'plane gone');
  for (const game of [host.game, guest.game]) {
    assert.deepEqual(cells(game.find('zombie', 'lostcity').filter(z => z.col < 8)), planned);
  }
  host.match.surrender();
  await until(() => host.match.state.resultConfirmed, 'Lost City verdict');
  assert.equal(host.match.state.result.stats.itemsUsed, 2);
});

test('Lost City traps preserve an active bombardment through reconnect and trigger only on the lawn', async t => {
  let referee;
  const startClock = Referee.prototype.startClock;
  t.mock.method(Referee.prototype, 'startClock', function () {
    referee = this;
    return startClock.call(this);
  });
  const host = await player(t, 47960, 47962);
  const guest = await player(t, 47970, 47972);
  const previous = globalThis.System;
  globalThis.System = { get: path => path.endsWith('/GroundFire.ts') && {
    GroundFireColorEnum: { green: 1 }, GroundFireSpreadStyleEnum: { split: 0 },
  } };
  t.after(() => { globalThis.System = previous; });
  const displays = [];
  const fire = { recoverCD: 0 }, rock = { recoverCD: 0 };
  const damage = () => assert.fail('trap damage must stay on the plant lawn');
  const mirrorFire = { trigger: damage, specialTileUpdate: damage, objdataOwn: { FlameDuration: 3 },
    inLnC: { addLaneFire: seconds => displays.push(seconds) } };
  const mirrorRock = { trigger: damage, specialTileUpdate: damage };
  const board = (flame, boulder) => ({ getLnC(row, col) {
    if (row === 4 && col === 8) return { TrapTiles: [flame] };
    if (row === 0 && col === 0) return { TrapTiles: [boulder] };
  } });
  host.match.engine.lostCityTrapCooldowns = () => lostCityTrapCooldowns(board(fire, rock));
  const launches = [];
  host.match.engine.prepareSandbag = (lane, col) => () => {
    launches.push([lane, col]);
    return {};
  };
  guest.match.engine.prepareSandbag = damage;
  guest.match.engine.mirrorLostCityTraps = () => mirrorLostCityTraps(board(mirrorFire, mirrorRock));
  host.session.hostRoom('lostcity');
  await until(() => host.session.room.hosting, 'room');
  guest.session.joinRoom({ address: '127.0.0.1', port: 47962 });
  await until(() => host.session.room.hello && guest.session.room?.hello, 'hello');
  host.session.setReady(true);
  guest.session.setReady(true);
  await until(() => host.session.canChooseWorld, 'world selection');
  host.session.selectWorld('lostcity');
  host.session.confirmWorld();
  await until(() => guest.match.replica && host.match.lawn, 'Lost City levels');
  host.game.setState({ running: true });
  const mirror = guest.match.replica;
  await until(() => mirror.running && host.match.lawn.ready, 'match begin');
  const waitFor = (condition, name) => until(() => { guest.game.tick(.1); return condition(); }, name);
  function sendCooldowns(flame, boulder) {
    fire.recoverCD = flame;
    rock.recoverCD = boulder;
    host.game.tick(.1);
    host.game.interval();
  }
  mirrorFire.specialTileUpdate(.1);
  mirrorRock.trigger();
  sendCooldowns(7.5, 30);
  await waitFor(() => mirrorRock.recoverCD === 30, 'both trap hits');
  assert.deepEqual(displays, [3]);
  sendCooldowns(6, 28.5);
  await waitFor(() => mirrorFire.recoverCD === 6, 'cooldown before disconnect');
  const bomb = tables.world('lostcity').items.find(c => c.handler === 'trapBombardment');
  referee.econ.t = 45;
  referee.econ.energy = 3;
  assert.equal((await guest.match.place(bomb, 4, 4)).reason, 'trap-cell');
  assert.equal(referee.econ.energy, 3);
  const pending = guest.match.place(bomb, 4, 8);
  await until(() => host.match.lawn.items.trapBombardment.drop, 'drop accepted');
  host.game.tick(.5);
  host.game.interval();
  await waitFor(() => mirror.trapDrop?.lane === 4 && mirror.trapDrop.col === 8, 'bombardment warning');
  const resets = mirror.stats.resets;
  guest.helper.lan.peer.terminate();
  await until(() => mirror.stats.resets > resets && !mirror.waitingForBaseline, 'trap baseline');
  assert.equal(mirrorRock.recoverCD, 28.5);
  assert.equal(mirrorFire.recoverCD, 6);
  assert.deepEqual(displays, [3]);
  assert.equal(mirror.trapDrop.col, 8);
  assert.deepEqual(launches, []);
  host.game.tick(1);
  assert.equal((await pending).ok, true);
  assert.deepEqual(launches, [[4, 8]]);
  assert.equal(referee.econ.energy, 0);
  sendCooldowns(7.375, 28.375);
  await waitFor(() => mirrorFire.recoverCD === 7.375, 'sandbag during cooldown');
  assert.deepEqual(displays, [3, 2.875]);
  host.game.tick(1);
  sendCooldowns(0, 0);
  await waitFor(() => !mirror.trapDrop && mirrorRock.recoverCD === 0, 'trap recovery');
  assert.deepEqual(launches, [[4, 8]]);
  assert.deepEqual(mirrorFire.IdleAnmList, ['Idle']);
  assert.deepEqual(mirrorRock.IdleAnmList, ['Idle']);
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'verdict');
  assert.equal(mirrorFire.specialTileUpdate, damage);
  assert.equal(mirrorRock.trigger, damage);
});

test('Kongfu helper peers share racks, throws, a single hole and three bronze waves', async t => {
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
        reportDefeat(plant.id, 'throwAway', undefined, undefined, undefined, -1);
      }
      return host.game.add('tomb', type, lane, col);
    },
    placeChiHole(replica = false) { casts.push(replica); return true; },
  });
  Object.assign(guest.match.engine, {
    playPlantDefeat(id, effect, source, direction) {
      throws.push([guest.game.ents.get(id).col, effect, direction]);
      guest.game.kill(id);
      return true;
    },
    placeChiHole(replica) { casts.push(replica); return true; },
    moveChiPlant(id, e) { guest.game.ents.get(id).col = e.col; },
  });
  host.game.setState({ running: true });
  await until(() => guest.match.replica.running && host.match.lawn.ready, 'Kongfu begin');
  const [hole, rack, formation] = tables.world('kongfu').items;
  const plant = host.game.add('plant', 'sunflower', 2, 1);
  const pushed = host.game.add('plant', 'sunflower', 0, 3);
  host.game.add('plant', 'wallnut', 0, 5);
  await until(() => { guest.game.tick(.2); return guest.game.find('plant').length === 3; }, 'plants before racks');
  host.match.lawn.items.random = () => 0;
  guest.match.useItem(rack);
  await until(() => { guest.game.tick(.2); return guest.game.find('tomb').length === 4; }, 'rack placements');
  assert.deepEqual(throws, [[5, 'throwAway', -1]]);
  assert.equal(guest.game.find('plant').length, 2);
  assert.deepEqual(guest.game.find('tomb').map(e => [e.codename, e.col]),
    [4, 5, 6, 7].map(col => ['kongfu_rack_torch', col]));
  guest.match.useItem(hole);
  await until(() => { guest.game.tick(.2); return casts.length === 2; }, 'both hole effects');
  host.game.kill(pushed.id);
  reportDefeat(pushed.id, 'throwAway', undefined, undefined, undefined, 1);
  await until(() => { guest.game.tick(.2); return throws.length === 2; }, 'rightward rack collision');
  assert.equal(guest.game.find('tomb').length, 4);
  host.game.kill(host.game.find('tomb')[0].id);
  plant.moveToCell(2, 3);
  host.game.interval();
  await until(() => { guest.game.tick(.2); return guest.game.find('plant')[0]?.col === 3; }, 'pull');
  assert.equal(guest.game.find('tomb').length, 3);
  assert.deepEqual(throws, [[5, 'throwAway', -1], [3, 'throwAway', 1]]);
  assert.deepEqual(casts, [false, true]);
  let draw = 0;
  host.match.lawn.items.random = () => (draw++ % 3) / 3;
  guest.match.useItem(formation);
  const lineup = game => game.find('zombie').map(z => [z.lane, z.codename]).sort();
  for (const count of [6, 12, 18]) {
    if (count > 6) host.game.tick(5);
    await until(() => { guest.game.tick(.2); return guest.game.find('zombie').length === count; }, 'bronze wave ' + count);
    assert.deepEqual(lineup(guest.game), lineup(host.game));
  }
  guest.match.surrender();
  await until(() => host.match.state.resultConfirmed && guest.match.state.resultConfirmed, 'Kongfu verdict');
  assert.equal(host.match.state.result.stats.itemsUsed, 3);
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
