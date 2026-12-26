import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildTables, DATA_FILES } from '../mod/src/data/tables.js';
import { createEngine } from '../mod/src/game/engine.js';
import { OCTOPUS_TYPE, readOctopusParty } from '../mod/src/game/octopus.js';
import { Replica } from '../mod/src/game/replica.js';
import { M } from '../shared/protocol.js';
import { createBotLawn } from '../tools/bot-lawn.js';
import { fakeGame, flush } from './fakeGame.js';
import { LocalMatch } from './localMatch.js';

const world = buildTables(Object.fromEntries(Object.entries(DATA_FILES).map(([key, file]) =>
  [key, fs.readFileSync(new URL('../mod/' + file, import.meta.url), 'utf8')]))).world('beach');

function party(t) {
  const game = fakeGame(), packets = [], errors = [];
  const plants = (lane, col) => game.ctx.entities.listInCell(lane, col, { kind: 'plant' });
  const engine = {
    canBindOctopus: (lane, col) => !!plants(lane, col).length,
    spawnOctopus(lane, col) {
      if (!plants(lane, col).length) return;
      const h = game.add('tomb', OCTOPUS_TYPE, lane, col, 400);
      h.hasPlants = () => !!plants(lane, col).length;
      return h;
    },
  };
  const lawn = new LocalMatch({ world, ctx: game.ctx, engine, loadout: { zombies: [] },
    send: msg => packets.push(structuredClone(msg)), log: message => errors.push(message) });
  lawn.begin();
  lawn.items.random = () => .5;
  t.after(() => { lawn.stop(); assert.deepEqual(errors, []); });
  const cast = async (seq, id = 'octopus_party') => {
    await lawn.onCommand({ id, seq });
    const ack = packets.at(-1);
    assert.equal(ack.k, M.ACK);
    return ack.reason;
  };
  const advance = async dt => { game.tick(dt); await flush(); };
  return { game, engine, lawn, packets, cast, advance, shots: lawn.items.octopusParty };
}

test('beach card has an RGBA icon, requires two energy and refunds an empty cast', async t => {
  const card = world.items.find(item => item.id === 'octopus_party');
  const png = fs.readFileSync(new URL('../mod/' + card.texture, import.meta.url));
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20), png[25]], [256, 256, 6]);
  const { cast, lawn, shots } = party(t);
  assert.equal(await cast(1), 'energy');
  lawn.econ.addEnergy(1);
  assert.equal(await cast(2), 'no-target');
  assert.equal(lawn.econ.energy, 2);
  assert.equal(lawn.econ.stats.itemsUsed, 0);
  assert.equal(shots.shots.length, 0);
});

test('four different cells per cast, no duplicated commands, reservations or stacked targets', async t => {
  const { game, lawn, shots, cast, advance } = party(t);
  for (let col = 0; col < 6; col++) game.add('plant', 'wallnut', 1, col);
  game.add('plant', 'lilypad', 1, 2);
  lawn.econ.addEnergy(3);
  assert.equal(await cast(1), null);
  assert.equal(await cast(1), null);
  assert.equal(lawn.econ.energy, 2);
  assert.equal(shots.shots.length, 4);
  assert.deepEqual(shots.shots.map(s => s.col), [3, 2, 4, 1]);
  assert.equal(await cast(2), null);
  assert.equal(lawn.econ.energy, 0);
  assert.equal(shots.shots.length, 8);
  assert.equal(shots.shots.filter(s => s.col === 9).length, 2);
  await advance(1.3);
  assert.equal(game.find('tomb').length, 6);
  assert.equal(new Set(game.find('tomb').map(s => s.col)).size, 6);
  await advance(.6);
  assert.equal(shots.shots.length, 6);
  lawn.stop();
  assert.equal(game.find('tomb').length, 0);
  assert.equal(game.find('plant').length, 7);
});

test('landings start 20 independent lawn seconds, with pause, early lethal damage and no plant kills', async t => {
  const { game, lawn, shots, cast, advance } = party(t);
  for (let i = 0; i < 4; i++) game.add('plant', 'sunflower', i, 0);
  lawn.econ.addEnergy(1);
  await cast(1);
  await advance(.83);
  assert.equal(game.find('tomb').length, 0);
  await advance(.01);
  assert.equal(game.find('tomb').length, 1);
  await advance(.14);
  assert.equal(game.find('tomb').length, 2);
  const second = shots.shots[1].squid;
  second.damage(399);
  assert.equal(second.snapshot().health.totalCurrent, 1);
  second.damage(1);
  await advance(.28);
  assert.equal(game.find('tomb').length, 3);
  assert.ok(shots.shots[1].end);
  lawn.onMessage({ k: M.PAUSE, paused: true });
  await advance(35);
  assert.equal(game.find('tomb').length, 3);
  lawn.onMessage({ k: M.PAUSE, paused: false });
  await advance(19.57);
  assert.equal(game.find('tomb').length, 3);
  await advance(.01);
  assert.equal(game.find('tomb').length, 2);
  await advance(.42);
  assert.equal(game.find('tomb').length, 0);
  assert.equal(game.find('plant').length, 4);
  assert.equal(lawn.econ.stats.plantsKilled, 0);
  await advance(.56);
  assert.equal(lawn.items.snapshot().octopusParty, undefined);
});

test('a target lost during flight splashes, and tsunami washes away the last plant under a binding', async t => {
  const { game, lawn, cast, advance } = party(t);
  const a = game.add('plant', 'wallnut', 1, 8);
  game.add('plant', 'wallnut', 2, 8);
  lawn.econ.addEnergy(3);
  await cast(1);
  a.eliminate();
  await advance(1.3);
  assert.equal(game.find('tomb').length, 1);
  await cast(2, 'tsunami');
  await advance(.3);
  assert.equal(game.find('plant').length, 0);
  assert.equal(game.find('tomb').length, 0);
});

test('a pending native load is cleaned up when the match ends before arrival', async t => {
  const { game, engine, lawn, cast } = party(t);
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const create = engine.spawnOctopus;
  engine.spawnOctopus = () => pending;
  game.add('plant', 'wallnut', 0, 1);
  lawn.econ.addEnergy(1);
  await cast(1);
  game.tick(1);
  lawn.stop();
  const squid = create(0, 1);
  resolve(squid);
  await flush();
  assert.equal(squid.isAlive(), false);
});

test('native adapter respects all layers, umbrella and native HP, never times out a pooled replacement', async t => {
  const original = globalThis.System;
  t.after(() => { globalThis.System = original; });
  const plants = [{ isAlive: () => true }, { isAlive: () => true, invincible: true }];
  let intercepted = 0, guarded = true, dead = 0;
  const cell = {
    isInLawn: () => true, tombable: (t, e) => t && !e, getAllPlants: () => plants, plantPoint: {},
    async octopusSpawn() { this.octopus = native; return native; },
  };
  const native = {
    uuid: 'native', health: 401, isAlive: () => cell.octopus === native,
    onDamaged(old, hp) { if (!hp) this.die(); },
    die() { cell.octopus = null; dead++; },
  };
  const characters = {
    wizard: { getPlantCanbeSheepened: (p, allowPad) => allowPad && !p.invincible },
    Umbrellas: { umbrellas: [{
      owner: { umbrellable: () => guarded, umbrella: () => { intercepted++; } },
      detector: { judgeInRecNode: point => point === cell.plantPoint },
    }] },
  };
  globalThis.System = { get: id => id.endsWith('/CharacterManager.ts') ? characters : null };
  const square = { getLnC: (lane, col) => lane === 3 && col === 5 ? cell : null };
  const cc = { director: {}, js: { getClassByName: name => name === 'Square' ? square : null } };
  const engine = createEngine({ unsafe: { engine: { getCc: () => cc } } });
  await engine.init();
  assert.equal(engine.canBindOctopus(3, 5), false);
  plants[1].invincible = false;
  assert.equal(engine.canBindOctopus(3, 5), true);
  assert.equal(await engine.spawnOctopus(3, 5), undefined);
  assert.equal(intercepted, 1);
  guarded = false;
  const handle = await engine.spawnOctopus(3, 5);
  assert.equal(engine.canBindOctopus(3, 5), false);
  assert.equal(handle.snapshot().health.totalCurrent, 401);
  handle.damage(1);
  assert.deepEqual(engine.listTombs(OCTOPUS_TYPE), [{ id: 'native', kind: 'tomb', codename: OCTOPUS_TYPE,
    laneIndex: 3, columnIndex: 5, hp: 400 }]);
  native.die();
  await cell.octopusSpawn();
  assert.equal(handle.isAlive(), false);
  handle.eliminate();
  assert.equal(dead, 1);
  assert.equal(cell.octopus, native);
  native.die();
  guarded = true;
  const replica = await engine.spawnOctopus(3, 5, true);
  assert.equal(intercepted, 1);
  replica.eliminate();
  assert.equal(cell.octopus, null);
});

test('native octopus scan fills missing GP-Next health without duplicating the grid item or losing the event ID', t => {
  const { game, engine, lawn, packets } = party(t);
  const tomb = game.add('tomb', 'grid', 3, 2);
  engine.listTombs = type => type === OCTOPUS_TYPE && [
    { id: 'component', laneIndex: 3, columnIndex: 2, hp: 294 },
    { id: 'other', laneIndex: 4, columnIndex: 0, hp: 400 },
  ];
  lawn.sendSnapshot(true);
  assert.deepEqual(packets.at(-1).ents, [
    [tomb.id, 'tomb', OCTOPUS_TYPE, 3, 2, null, 294],
    ['other', 'tomb', OCTOPUS_TYPE, 4, 0, null, 400],
  ]);
});

test('mirror retries after plants load, restores timer and exact health, and clears on first missing snapshot', async t => {
  const { game, lawn, packets, cast, advance } = party(t);
  game.add('plant', 'wallnut', 0, 8);
  lawn.econ.addEnergy(1);
  await cast(1);
  await advance(.84);
  await advance(3);
  const peer = fakeGame();
  let ready = false;
  const engine = { spawnOctopus(lane, col, replica) {
    if (ready && replica) return peer.add('tomb', OCTOPUS_TYPE, lane, col, 400);
  } };
  const mirror = new Replica({ ctx: peer.ctx, world, engine, send() {} });
  mirror.begin();
  t.after(() => mirror.stop());
  const sync = async at => {
    lawn.sendSnapshot(true);
    mirror.onMessage({ ...packets.at(-1), at });
    await flush();
  };
  await sync(50);
  assert.equal(peer.find('tomb').length, 0);
  assert.equal(mirror.octopusShots[0].bound, 47);
  ready = true;
  game.ctx.entities.list({ kind: 'tomb' })[0].damage(1);
  await sync(51);
  assert.equal(peer.find('tomb')[0].hp, 399);
  await advance(17);
  await sync(68);
  assert.equal(peer.find('tomb').length, 0);
  assert.equal(mirror.octopusShots[0].end, 68);
  assert.deepEqual(readOctopusParty([null, [1, 10, 2, 0], [0, 1, 4, 0], [0, 9, 1, 1, 1],
    [0, 0, 1, 1, 2], [0, 0, 2, 1, 0, Infinity], [0, 1, 2, NaN]], 15), []);
});

test('CLI lawn stops a bound shooter, lets peas break 400 HP, then resumes it', async () => {
  const { ctx, engine, step } = createBotLawn(world);
  const plant = async (col, type = 'peashooter') => (await ctx.spawns.spawn({ kind: 'plant', type,
    at: { laneIndex: 1, columnIndex: col } })).entities[0];
  await plant(0);
  await plant(3, 'lilypad');
  const victim = await plant(3);
  const squid = engine.spawnOctopus(1, 3);
  assert.equal(squid.snapshot().health.totalCurrent, 400);
  assert.equal(engine.plantAnimation(victim.id).at(-1), 0);
  for (let i = 0; i < 55; i++) step(.1);
  assert.ok(squid.snapshot().health.totalCurrent < 400);
  squid.damage(squid.snapshot().health.totalCurrent - 1);
  for (let i = 0; i < 20; i++) step(.1);
  assert.equal(squid.isAlive(), false);
  assert.equal(engine.plantAnimation(victim.id).at(-1), 1);
});
