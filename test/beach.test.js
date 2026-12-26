import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildTables, DATA_FILES } from '../mod/src/data/tables.js';
import { readTsunamis, SWEEP_SECONDS, TSUNAMI_SECONDS } from '../mod/src/game/beach.js';
import { createEngine } from '../mod/src/game/engine.js';
import { buildLevelObjects } from '../mod/src/game/level.js';
import { Replica } from '../mod/src/game/replica.js';
import { M, isPlantLife, isZombieLife } from '../shared/protocol.js';
import { createBotLawn } from '../tools/bot-lawn.js';
import { fakeGame, flush } from './fakeGame.js';
import { LocalMatch } from './localMatch.js';

const world = buildTables(Object.fromEntries(Object.entries(DATA_FILES).map(([key, file]) =>
  [key, fs.readFileSync(new URL('../mod/' + file, import.meta.url), 'utf8')]))).world('beach');

function beach(t, game = fakeGame(), engine = game.engine || {}) {
  const packets = [], errors = [];
  const lawn = new LocalMatch({ world, ctx: game.ctx, engine, loadout: { zombies: ['beach', 'beach_snorkel'] },
    send: msg => packets.push(structuredClone(msg)), log: message => errors.push(message) });
  lawn.begin();
  t.after(() => { lawn.stop(); assert.deepEqual(errors, []); });
  lawn.econ.addEnergy(1);
  const cast = async seq => {
    await lawn.onCommand({ id: 'tsunami', seq });
    assert.equal(packets.at(-1).k, M.ACK);
    return packets.at(-1).reason;
  };
  return { game, lawn, packets, cast };
}

test('beach skill ships a square RGBA icon', () => {
  const png = fs.readFileSync(new URL('../mod/' + world.items[0].texture, import.meta.url));
  assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a');
  assert.equal(png[25], 6);
  assert.equal(png.readUInt32BE(16), 256);
  assert.equal(png.readUInt32BE(20), 256);
});

test('Beach leaves only the first column dry for both players and keeps lily pads in the plant chooser', () => {
  for (const role of ['lawn', 'replica']) {
    const objects = buildLevelObjects(world, role);
    const { StageModule, Modules } = objects[0].objdata;
    assert.equal(StageModule, 'RTID(BeachStage@LevelModules)');
    assert.equal(Modules.filter(ref => ref === 'RTID(Tide@CurrentLevel)').length, 1);
    assert.ok(Modules.indexOf('RTID(Tide@CurrentLevel)') < Modules.indexOf('RTID(SeedBank@CurrentLevel)'));
    const tide = objects.find(o => o.aliases?.includes('Tide'));
    assert.equal(tide.objclass, 'TideProperties');
    assert.equal(tide.objdata.StartingWaveLocation, 8);
    const bank = objects.find(o => o.objclass === 'SeedBankProperties').objdata;
    if (role === 'lawn') {
      assert.equal(bank.UnlockAll, true);
      assert.equal(bank.PlantIncludeList, undefined);
      assert.ok(!bank.PlantExcludeList.includes('lilypad'));
    } else assert.equal(bank.PlantIncludeList.length, world.zombies.filter(z => z.enabled).length);
    const other = buildLevelObjects({ ...world, id: 'pirate' }, role);
    assert.ok(!other[0].objdata.Modules.some(ref => ref.includes('Tide')));
    assert.ok(!other.some(o => o.objclass === 'TideProperties'));
  }
});

test('native lily pad terrain tracks the tide limit, ignoring occupied cells and temporary blocks', async t => {
  const original = globalThis.System;
  t.after(() => { globalThis.System = original; });
  const level = { component: { waveEventsStatisticed: true }, maxTideDistance: 8 };
  globalThis.System = { get: id => id.endsWith('/levelController.ts') ? { LevelPlay: level } : null };
  const square = { getLnC: (lane, col) => ({
    lilyCooling: true, haveTomb: true, isDeepWater: () => col >= 6, shallowwater: lane === 1 && col === 0,
  }) };
  const cc = { director: {}, js: { getClassByName: name => name === 'Square' ? square : null } };
  const engine = createEngine({ unsafe: { engine: { getCc: () => cc } } });
  await engine.init();
  assert.equal(engine.lilyPadColumn(0, 0), false);
  assert.equal(engine.lilyPadColumn(0, 1), true);
  assert.equal(engine.lilyPadColumn(1, 0), true);
  level.maxTideDistance = 1;
  assert.equal(engine.lilyPadColumn(0, 4), false);
  assert.equal(engine.lilyPadColumn(0, 6), true);
  level.component.freeLilyPad = true;
  assert.equal(engine.lilyPadColumn(0, 0), true);
});

test('two energy buys one right-to-left sweep of all 45 tiles, including across a paused or long frame', async t => {
  const { game, lawn, packets, cast } = beach(t);
  let rolls = 0;
  lawn.items.random = () => { rolls++; return .5; };
  for (let lane = 0; lane < 5; lane++) {
    for (let col = 0; col < 9; col++) game.add('plant', 'wallnut', lane, col, 8000);
    game.add('zombie', 'beach_armor2', lane, 8, 8000);
  }
  assert.equal(await cast(1), null);
  assert.equal(await cast(1), null);
  assert.equal(await cast(2), 'energy');
  assert.equal(lawn.econ.energy, 0);
  assert.equal(lawn.econ.stats.itemsUsed, 1);
  assert.deepEqual(lawn.items.snapshot().tsunami, [{ age: 0, hits: [] }]);
  game.tick(.24);
  assert.equal(game.find('plant').length, 45);
  assert.equal(game.find('zombie').length, 5);
  lawn.onMessage({ k: M.PAUSE, paused: true });
  game.tick(2);
  assert.equal(lawn.items.snapshot().tsunami[0].age, .24);
  lawn.onMessage({ k: M.PAUSE, paused: false });
  game.tick(.01);
  assert.equal(game.find('plant').length, 40);
  assert.equal(game.find('zombie').length, 0);
  assert.equal(lawn.items.snapshot().tsunami[0].hits.length, 10);
  const behind = game.add('plant', 'sunflower', 1, 8);
  const late = game.add('plant', 'peashooter', 3, 0);
  game.tick(1.75);
  assert.equal(game.find('plant', 'wallnut').length, 5);
  assert.equal(rolls, 0);
  game.tick(.25);
  assert.equal(behind.isAlive(), true);
  assert.equal(late.isAlive(), true);
  assert.equal(rolls, 6);
  assert.equal(game.find('plant', 'wallnut').length, 5);
  assert.ok(game.find('plant', 'wallnut').every(p => p.col === 0));
  assert.equal(lawn.econ.stats.plantsKilled, 40);
  assert.equal(lawn.econ.energy, 0);
  await flush();
  game.interval();
  const deaths = packets.filter(m => m.k === M.REMOVED);
  assert.equal(deaths.length, 45);
  assert.equal(new Set(deaths.map(m => m.id)).size, 45);
  assert.ok(deaths.every(m => m.effect === 'tsunami'));
  game.tick(TSUNAMI_SECONDS - 2.25);
  assert.equal(lawn.items.snapshot().tsunami, undefined);
});

test('shore and pad protection never stack, eligible bare columns remain lethal, and only actual kills splash', async t => {
  const game = fakeGame();
  const { lawn, cast } = beach(t, game, { lilyPadColumn: (_lane, col) => col >= 5 });
  const a = game.add('plant', 'wallnut', 0, 4);
  const b = game.add('plant', 'peashooter', 0, 3);
  const c = game.add('plant', 'sunflower', 1, 5);
  const d = game.add('plant', 'pumpkin', 2, 3);
  const pad = game.add('plant', 'lilypad', 2, 3);
  const rolls = [.09999, .1, .5];
  lawn.items.random = () => rolls.shift();
  await cast(1);
  game.tick(1.5);
  assert.deepEqual([a, b, c, d, pad].map(p => p.isAlive()), [false, true, false, true, true]);
  assert.deepEqual(rolls, []);
  assert.deepEqual(lawn.items.snapshot().tsunami[0].hits, [[1.5, 0, 4, 'plant'], [1.5, 1, 5, 'plant']]);
  assert.equal(lawn.econ.stats.plantsKilled, 2);
  assert.equal(lawn.econ.energy, 0);
});

for (const mode of ['multi-kind query', 'snapshot', 'handle and snapshot']) {
  test(`tsunami removes each kind once when GP-Next returns entity for the ${mode}`, async t => {
    const game = fakeGame();
    const list = game.ctx.entities.list;
    game.ctx.entities.list = query => list(query).map(h => {
      if (mode === 'multi-kind query') return query.kinds ? { ...h, kind: 'entity' } : h;
      return { ...h, kind: mode === 'snapshot' ? h.kind : 'entity',
        snapshot: () => ({ ...h.snapshot(), kind: 'entity' }) };
    });
    const { lawn, cast, packets } = beach(t, game);
    const plant = game.add('plant', 'peashooter', 0, 8);
    const zombie = game.add('zombie', 'beach', 1, 8);
    assert.equal(await cast(1), null);
    game.tick(.25);
    await flush();
    game.interval();
    assert.equal(plant.isAlive(), false);
    assert.equal(zombie.isAlive(), false);
    const removed = packets.filter(m => m.k === M.REMOVED);
    assert.equal(removed.length, 2);
    assert.ok(removed.every(m => m.effect === 'tsunami'));
    assert.deepEqual(removed.find(m => isPlantLife(m.id))?.position, [0, 8]);
    assert.deepEqual(removed.find(m => isZombieLife(m.id))?.position, [1, 8]);
    assert.deepEqual(lawn.items.snapshot().tsunami[0].hits, [[.25, 1, 8, 'zombie'], [.25, 0, 8, 'plant']]);
    assert.equal(lawn.econ.stats.plantsKilled, 1);
    assert.equal(lawn.econ.energy, 0);
  });
}

test('deep water traits, native flags and spawn aliases protect divers, giants and bosses only', async t => {
  const game = fakeGame(), natives = new Map();
  const { lawn, cast } = beach(t, game, { tsunamiTarget: (_, id) => ({ unit: natives.get(id) }) });
  for (const card of world.zombies) game.add('zombie', card.type, 2, 4);
  for (const flags of [{ isBoss: true }, { isGargantuar: true }, { objdataOwn: { LivesInDeepWater: true } },
    { Zombie_Type: 'RTID(beach_snorkel@ZombieTypes)' }]) {
    natives.set(game.add('zombie', 'unknown', 0, 0).id, flags);
  }
  const disguised = game.add('zombie', 'beach', 0, 8);
  lawn.announceZombie(disguised.id, 'RTID(zombossmech_beach@ZombieTypes)', disguised);
  const wet = game.add('zombie', 'beach_imp', 3, 0);
  natives.set(wet.id, { inWater: true, chomp: () => game.kill(wet.id) });
  const outside = game.add('zombie', 'beach', 4, 9);
  assert.equal(await cast(1), null);
  game.tick(SWEEP_SECONDS);
  assert.deepEqual(game.find('zombie').filter(z => z.lane === 2).map(z => z.codename),
    ['beach_snorkel', 'beach_gargantuar', 'beach_octopus', 'beach_fisherman', 'zombossmech_beach']);
  assert.equal(game.find('zombie', 'unknown').length, 4);
  assert.equal(disguised.isAlive(), true);
  assert.equal(wet.isAlive(), false);
  assert.equal(outside.isAlive(), true);
});

test('each pad occupant rolls once per wave at contact, including supported layers before the pad in the pool', async t => {
  const game = fakeGame(), natives = new Map();
  const { lawn, cast } = beach(t, game, { tsunamiTarget: (_, id) => ({ unit: natives.get(id) }) });
  const a = game.add('plant', 'peashooter', 0, 4);
  const b = game.add('plant', 'pumpkin', 0, 4);
  const c = game.add('plant', 'sunflower', 1, 4);
  natives.set(c.id, { plantInLnC: { hasLilyPad: true } });
  const pad = game.add('plant', 'lilypad', 0, 4);
  const rolls = [.09999, .1, .8, .09, .9];
  lawn.items.random = () => rolls.shift();
  const original = game.ctx.entities.list;
  game.ctx.entities.list = q => original(q).flatMap(h => [h, h]);
  lawn.econ.addEnergy(2);
  await cast(1);
  game.tick(.5);
  await cast(2);
  game.tick(.75);
  assert.equal(a.isAlive(), false);
  assert.equal(b.isAlive(), true);
  assert.equal(c.isAlive(), true);
  for (let i = 0; i < 49; i++) game.tick(.01);
  assert.deepEqual(rolls, [.09, .9]);
  game.tick(.01);
  assert.equal(b.isAlive(), false);
  assert.equal(c.isAlive(), true);
  assert.equal(pad.isAlive(), true);
  assert.deepEqual(rolls, []);
  assert.equal(lawn.econ.stats.itemsUsed, 2);
  assert.equal(lawn.econ.stats.plantsKilled, 2);
});

test('native water placement and flight tags, neutral tiles and potions survive, failed removals never splash', async t => {
  const game = fakeGame(), natives = new Map();
  const { lawn, cast } = beach(t, game, { tsunamiTarget: (_, id) => ({ unit: natives.get(id) }), lilyPadColumn: () => true });
  lawn.items.random = () => assert.fail('independently water-safe plants do not roll');
  game.ctx.plants.getFeature = type => ({ objdata: { TAGS: [type] } });
  for (const tag of ['fly', 'aquatic', 'deepAquatic', 'amphibious', 'aquavine', 'lilypad', 'tanglekelp', 'zombiepotion_speed']) {
    game.add('plant', tag, 2, 2);
  }
  game.add('plant', 'neutral', 3, 2, 100, 'neutral');
  for (const flag of ['flyingPlant', 'aquaticPlant', 'amphibiousPlant']) {
    natives.set(game.add('plant', 'alias', 1, 2).id, { [flag]: true });
  }
  const dead = game.add('plant', 'wallnut', 0, 2);
  natives.set(dead.id, { drown: () => game.kill(dead.id) });
  const refused = game.add('plant', 'alias', 4, 2);
  natives.set(refused.id, { drown() {} });
  await cast(1);
  game.tick(1.75);
  assert.equal(game.find('plant').length, 13);
  assert.equal(dead.isAlive(), false);
  assert.equal(refused.isAlive(), true);
  assert.deepEqual(lawn.items.snapshot().tsunami[0].hits, [[1.75, 0, 2, 'plant']]);
});

test('a newly planted unit can drown before the first observation without missing or duplicating credit', async t => {
  const game = fakeGame();
  game.ctx.entities.watch = () => () => {};
  const { lawn, cast, packets } = beach(t, game);
  await cast(1);
  const late = game.add('plant', 'peashooter', 1, 8);
  game.tick(.25);
  game.interval();
  await flush();
  assert.equal(late.isAlive(), false);
  assert.equal(lawn.econ.stats.plantsKilled, 1);
  assert.equal(lawn.econ.energy, 0);
  assert.equal(packets.filter(m => m.k === M.REMOVED && m.effect === 'tsunami').length, 1);
});

test('the moving front follows sub-tile positions and detects a crossing without killing later spawns behind it', async t => {
  const game = fakeGame(), positions = new Map();
  const { lawn, cast } = beach(t, game, { zombieFrame: id => ({ boardX: positions.get(id) }) });
  const jumping = game.add('zombie', 'beach_surfer', 4, 6);
  const walking = game.add('zombie', 'beach', 2, 7);
  positions.set(jumping.id, 6);
  positions.set(walking.id, 6.7);
  await cast(1);
  game.tick(.5);
  assert.equal(walking.isAlive(), true);
  const late = game.add('zombie', 'beach', 0, 8);
  positions.set(jumping.id, 7.5);
  game.tick(.1);
  assert.equal(jumping.isAlive(), false);
  assert.equal(walking.isAlive(), false);
  assert.equal(late.isAlive(), true);
  assert.deepEqual(lawn.items.snapshot().tsunami[0].hits, [[.6, 4, 7.5, 'zombie'], [.6, 2, 6.7, 'zombie']]);
  game.tick(2);
  assert.equal(late.isAlive(), true);
});

test('a baseline restores the current crest and confirmed splashes on the replica clock, without a second roll', async t => {
  const { lawn, game, cast, packets } = beach(t);
  const peer = fakeGame();
  const replica = new Replica({ ctx: peer.ctx, world, send() {} });
  replica.begin();
  t.after(() => replica.stop());
  game.add('plant', 'peashooter', 4, 8);
  game.add('plant', 'wallnut', 1, 0);
  await cast(1);
  game.tick(.5);
  lawn.sendSnapshot(true);
  replica.onMessage({ ...packets.at(-1), at: 99 });
  await flush();
  assert.equal(peer.find('plant').length, 1);
  assert.deepEqual(replica.tsunamis, [{ start: 98.5, hits: [[.5, 4, 8, 'plant']] }]);
  replica.resume();
  assert.equal(replica.frozenTime, 99);
  game.tick(1);
  lawn.sendSnapshot(true);
  replica.onMessage({ ...packets.at(-1), at: 100 });
  assert.deepEqual(replica.tsunamis, [{ start: 98.5, hits: [] }]);
  game.tick(2);
  lawn.sendSnapshot(true);
  replica.onMessage({ ...packets.at(-1), at: 102 });
  assert.deepEqual(replica.tsunamis, []);
  assert.deepEqual(readTsunamis([null, { age: -1 }, { age: Infinity }, { age: 0, hits: [
    null, [0, 6, 4, 'plant'], [0, 0, NaN, 'zombie'], [1, 2, 4, 'plant'], [0, 0, 0, 'tomb'],
  ] }], 25), [{ start: 25, hits: [] }]);
});

test('a reconnect restores the pad before its occupant even in reverse snapshot order, and cancels stale occupants', async t => {
  const peer = fakeGame();
  const spawn = peer.ctx.spawns.spawn;
  let finish;
  const loading = new Promise(resolve => { finish = resolve; });
  peer.ctx.spawns.spawn = async request => {
    if (request.type === 'lilypad') await loading;
    return spawn(request);
  };
  const mirror = new Replica({ ctx: peer.ctx, world, send() {} });
  mirror.begin();
  t.after(() => mirror.stop());
  const snapshot = ents => mirror.onMessage({ k: M.SNAP, baseline: true, ents });
  const ents = [
    ['p:1', 'plant', 'wallnut', 2, 1, null, 100],
    ['p:2', 'plant', 'sunflower', 2, 5, null, 100],
    ['p:3', 'plant', 'lilypad', 2, 1, null, 100],
    ['p:4', 'plant', 'lilypad', 2, 5, null, 100],
    ['p:5', 'plant', 'peashooter', 0, 0, null, 100],
  ];
  snapshot(ents);
  await flush();
  assert.deepEqual(peer.spawned, ['peashooter']);
  snapshot(ents.filter(([id]) => id !== 'p:2'));
  finish();
  await flush();
  assert.deepEqual(peer.spawned, ['peashooter', 'lilypad', 'lilypad', 'wallnut']);
  assert.equal(mirror.pending.size, 0);
  assert.equal(mirror.loadingPads.size, 0);
});

test('all five lanes allow bare planting only in column one and accept lily pads across columns two to nine', async () => {
  const { ctx } = createBotLawn(world);
  for (let laneIndex = 0; laneIndex < 5; laneIndex++) {
    for (let columnIndex = 0; columnIndex < 9; columnIndex++) {
      const plant = type => ctx.spawns.spawn({ kind: 'plant', type, at: { laneIndex, columnIndex } });
      if (columnIndex === 0) {
        assert.equal((await plant('lilypad')).ok, false);
      } else {
        assert.equal((await plant('wallnut')).ok, false);
        assert.equal((await plant('lilypad')).ok, true);
      }
      assert.equal((await plant('wallnut')).ok, true);
    }
  }
});

test('the CLI lawn can plant on pads in water and a lethal roll leaves a reusable pad', async t => {
  const game = createBotLawn(world);
  const { lawn, cast } = beach(t, game);
  const plant = (type, col) => game.ctx.spawns.spawn({ kind: 'plant', type, at: { laneIndex: 2, columnIndex: col } });
  const [pad] = (await plant('lilypad', 1)).entities;
  assert.equal((await plant('lilypad', 1)).ok, false);
  const [top] = (await plant('wallnut', 1)).entities;
  lawn.items.random = () => .09;
  await cast(1);
  game.step(2);
  assert.equal(top.isAlive(), false);
  assert.equal(pad.isAlive(), true);
  assert.equal((await plant('peashooter', 1)).ok, true);
  assert.equal(lawn.econ.stats.plantsKilled, 1);
});

test('Beach bot buys a pad before placing a wall-nut in water', async () => {
  const game = createBotLawn(world);
  game.ctx.player.setSun(200);
  const spawn = (kind, type, col) => game.ctx.spawns.spawn({ kind, type, at: { laneIndex: 2, columnIndex: col } });
  await spawn('plant', 'peashooter', 0);
  await spawn('zombie', 'beach', 5);
  game.step(.1); // Plant a sunflower. The walker enters column 4.
  game.step(.75);
  const stack = game.ctx.entities.listInCell(2, 4, { kind: 'plant' });
  assert.deepEqual(stack.map(p => p.codename), ['lilypad', 'wallnut']);
  assert.equal(game.sun, 75);
});

test('the CLI lawn can field the full beach roster and simulate the wave', async t => {
  const game = createBotLawn(world);
  const { cast, lawn } = beach(t, game);
  for (const card of world.zombies) {
    assert.equal(game.engine.supportsZombie(card.type), true);
    assert.ok((await lawn.spawnZombie(card.type, 2, 8)).ok);
  }
  await cast(1);
  for (let i = 0; i < 10; i++) game.step(.05);
  assert.equal(game.ctx.entities.list({ kind: 'zombie' }).length, 5);
  lawn.stop();
  assert.equal(lawn.items.snapshot().tsunami, undefined);
});
