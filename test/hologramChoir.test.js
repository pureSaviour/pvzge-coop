import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildTables, DATA_FILES } from '../mod/src/data/tables.js';
import { HOLOGRAM, choirTypes, readChoir, interpolateChoir } from '../mod/src/game/hologramChoir.js';
import { hologramSources, prepareHologram, loadHologramModel } from '../mod/src/game/nativeChoir.js';
import { ChoirOverlay } from '../mod/src/ui/choirOverlay.js';
import { M } from '../shared/protocol.js';
import { createBotLawn } from '../tools/bot-lawn.js';
import { LocalMatch } from './localMatch.js';

const world = buildTables(Object.fromEntries(Object.entries(DATA_FILES).map(([key, path]) =>
  [key, fs.readFileSync(new URL('../mod/' + path, import.meta.url), 'utf8')]))).world('eighties');
const id = 'hologram_choir';

function game(t, testMode = true) {
  const bot = createBotLawn(world);
  const packets = [];
  const lawn = new LocalMatch({ world, ctx: bot.ctx, engine: bot.engine, testMode, loadout: { zombies: [] },
    send: msg => packets.push(structuredClone(msg)) });
  lawn.begin();
  t.after(() => lawn.stop());
  let seq = 0;
  async function cast(n = ++seq) {
    await lawn.onCommand({ id, seq: n });
    return packets.findLast(p => p.k === M.ACK).reason;
  }
  async function add(type, columnIndex, laneIndex = 2) {
    const kind = ['wallnut', 'peashooter'].includes(type) ? 'plant' : 'zombie';
    const result = await bot.ctx.spawns.spawn({ kind, type, at: { laneIndex, columnIndex } });
    assert.ok(result.ok, type);
    return result.entities[0];
  }
  const choir = lawn.items.choir;
  return { lawn, bot, choir, packets, add, cast,
    tick: deltaSeconds => lawn.tick({ deltaSeconds, paused: false }),
    bodies: () => bot.ctx.entities.list({ kind: 'zombie' }).filter(z => choir.ids.has(z.id)) };
}

test('one energy, unique cast, six lawn seconds including pause, fifteen second cooldown and empty-lawn refund', async t => {
  const { lawn, tick, cast, add, choir, bodies } = game(t, false);
  lawn.econ.energy = 0;
  assert.equal(await cast(), 'energy');
  lawn.econ.energy = 2;
  assert.equal(await cast(), 'no-target');
  assert.equal(lawn.econ.energy, 2);
  assert.equal(lawn.econ.cooldownLeft(id), 0);
  const original = await add('eighties', 5);
  assert.equal(await cast(), null);
  assert.equal(await cast(3), null);
  assert.equal(await cast(), 'cooldown');
  assert.equal(lawn.econ.energy, 1);
  assert.equal(lawn.econ.cooldownLeft(id), 15);
  assert.equal(lawn.econ.stats.itemsUsed, 1);
  const [copy] = bodies();
  original.eliminate();
  await add('eighties_imp', 6);
  tick(3);
  lawn.pause.setPeer(true);
  tick(10);
  lawn.pause.setPeer(false);
  assert.equal(choir.frames.length, 1);
  assert.equal(copy.isAlive(), true);
  tick(3);
  assert.equal(copy.isAlive(), false);
  assert.equal(lawn.items.snapshot().hologramChoir, undefined);
});

test('one decoy per current zombie, including giant and boss, without mirroring hitboxes or duplicating decoys', async t => {
  const { bot, lawn, add, cast, packets, bodies, choir } = game(t);
  const z = await add('eighties', 4, 0);
  z.damage(180);
  await add('eighties_gargantuar', 6, 1);
  await add('zombossmech_eighties', 8, 4);
  bot.step(.5);
  assert.equal(await cast(), null);
  assert.deepEqual(choir.frames.map(f => [f.type, f.lane, f.x]), [
    ['eighties', 0, 2.87], ['eighties_gargantuar', 1, 4.87], ['zombossmech_eighties', 4, 6.87],
  ]);
  const snap = packets.findLast(p => p.k === M.SNAP);
  assert.equal(snap.ents.filter(e => e[1] === 'zombie').length, 3);
  assert.equal(snap.sceneItems.hologramChoir.length, 3);
  assert.equal(lawn.zombies.size, 3);
  const copies = bodies();
  assert.equal(await cast(), null);
  assert.equal(bodies().length, 6);
  for (const [i, copy] of copies.entries()) {
    copy.damage(i ? 329 : 56);
    assert.ok(copy.isAlive());
    copy.damage(1);
    assert.ok(!copy.isAlive());
  }
  bot.step(.05);
  assert.equal(choir.frames.filter(f => f.broken != null).length, 3);
  assert.equal(packets.filter(p => p.k === M.REMOVED).length, 0);
  bot.step(.76);
  assert.equal(choir.frames.length, 3);
  lawn.stop();
  assert.equal(choir.ids.size, 0);
  assert.equal(bot.ctx.entities.list({ kind: 'zombie' }).length, 3);
});

test('a decoy walks, eats a wall-nut for zero damage and cannot cross the house boundary', async t => {
  const { add, cast, choir, bot } = game(t);
  const nut = await add('wallnut', 4);
  const source = await add('eighties_gargantuar', 6);
  const front = await add('eighties_imp', 0, 4);
  await cast();
  source.eliminate();
  front.eliminate();
  bot.step(.5);
  assert.equal(choir.frames[0].x, 4.87);
  for (let i = 0; i < 50; i++) bot.step(.1);
  assert.ok(choir.frames[0].eating);
  assert.equal(choir.frames[1].x, 0);
  assert.equal(nut.snapshot().health.totalCurrent, 1200);
});

test('the plant selects and breaks a projection before its source, with a timed note burst', async t => {
  const { add, cast, choir, bot, bodies } = game(t);
  await add('peashooter', 2);
  const original = await add('eighties', 7);
  for (let i = 0; i < 37; i++) bot.step(.1);
  await cast();
  const [copy] = bodies();
  copy.damage(35);
  for (let i = 0; i < 10; i++) bot.step(.1);
  assert.equal(copy.isAlive(), false);
  assert.ok(choir.frames[0].broken > 0);
  original.damage(189);
  assert.equal(original.isAlive(), true);
  bot.step(.8);
  assert.deepEqual(choir.frames, []);
});

test('source maximum includes active music exactly once and remains fixed through song changes', async t => {
  const { bot, add, cast, bodies } = game(t);
  const party = bot.engine.createMusicParty();
  await add('eighties_armor1', 7);
  party.start('jam_8bit');
  await cast();
  const [copy] = bodies();
  copy.damage(100);
  party.heal(.4);
  party.close();
  party.start('jam_pop');
  copy.damage(61);
  assert.ok(copy.isAlive());
  copy.damage(1);
  assert.ok(!copy.isAlive());
  party.close();
});

test('failed or interrupted batch destroys all detached and already registered hitboxes', async t => {
  const { add, cast, bot, lawn, choir } = game(t, false);
  await add('eighties', 5);
  await add('eighties', 6);
  lawn.econ.energy = 1;
  let prepared = 0, closed = 0;
  bot.engine.prepareHologram = () => {
    const n = ++prepared;
    return { id: n, mount() { if (n === 2) throw new Error('missing layer'); }, close() { closed++; } };
  };
  assert.equal(await cast(), 'spawn-failed');
  assert.equal(choir.ids.size, 0);
  assert.equal(closed, 2);
  assert.equal(lawn.econ.energy, 1);
  const pending = choir.cast();
  lawn.stop();
  assert.equal((await pending).reason, 'match-over');
  assert.equal(closed, 4);
});

test('snapshot validation accepts only known models and valid active or broken lifetimes', () => {
  const good = [4, 'eighties_8bit_armor1', 1, 4.2, true, 3, null];
  const broken = [5, 'zombossmech_eighties', 4, 5.2, false, 6.1, .2];
  const invalid = [[0, 0], [1, '../cowboy'], [2, 5], [3, Infinity], [4, 1], [5, -1], [5, 6], [6, .8], [6, NaN]]
    .map(([i, v]) => good.with(i, v));
  const results = [...readChoir([undefined, good, good, ...invalid, broken], 15, choirTypes(world)).values()];
  assert.deepEqual(results.map(r => [r.id, r.start, r.broken]), [[4, 12, null], [5, 8.9, 14.8]]);
  const next = readChoir([good.with(3, 4).with(4, false).with(5, 3.2)], 15.2, choirTypes(world));
  for (let i = 0; i < 2; i++) interpolateChoir(results, next, 15.1);
  assert.equal(results[0].x, 4.1);
  assert.equal(results[0].eating, true);
  assert.equal(results[1].x, 5.2);
});

const square = {
  SquareWidth: 100, getSquareWorldPosition: () => ({ x: 20 }),
  getLane: lane => ({ floorY: 500 - lane * 90, zombieLayer: { layer: 3 } }),
};

function native(t, create) {
  const previous = globalThis.System;
  globalThis.System = { get: () => ({ zombies: { getZombieCompByType(type, fresh) {
    assert.equal(fresh, true);
    return create(type);
  } } }) };
  t.after(() => { globalThis.System = previous; });
}

test('native scan reads maximum body and armor HP, excludes dead, hypnotized and copy targets, deduplicates boss', () => {
  const z = { uuid: 'a', node: { isValid: true }, lIndex: 3, worldPositionX: 445, isAlive: () => true,
    health: 25, toughness: 300, armors: [{ health: 1, toughness: 400 }], Zombie_Type: 'RTID(eighties_armor2@ZombieTypes)' };
  const boss = { ...z, uuid: 'b', isBoss: true, lIndex: -2, armors: [], Zombie_Type: 'zombossmech_eighties' };
  const pool = [z, boss, boss, { ...z, dead: true }, { ...z, hypnotized: true }, { ...z, [HOLOGRAM]: true }];
  assert.deepEqual(hologramSources(square, pool), [
    { id: 'a', type: 'eighties_armor2', lane: 3, x: 4.25, maxHp: 700 },
    { id: 'b', type: 'zombossmech_eighties', lane: 2, x: 4.25, maxHp: 300 },
  ]);
});

test('native target is harmless even during activation and preserves normal plant hit handling until death', async t => {
  let destroyed = 0, hits = 0;
  const opacity = { opacity: 255 };
  const z = {
    node: { isValid: true, destroy() { destroyed++; }, getComponent: () => opacity,
      set parent(layer) {
        assert.ok(z[HOLOGRAM]);
        assert.equal(z.dps, 0);
        assert.equal(z.isBrainEater, false);
        assert.equal(opacity.opacity, 0);
        z.whenPlantDetected({ dealDamage: () => assert.fail() }, {}, .1);
      } },
    playEat() { this.isEating = true; }, isAlive() { return !this.dead; },
    dealDamage(n) { hits++; this.health -= n; if (this.health <= 0) this.onDamagedToHealth0(); },
    correctDepth() {}, judgeInLnC() {}, setBodyRec() {}, uuid: 'private',
  };
  native(t, type => { assert.equal(type, 'eighties'); return z; });
  const target = await prepareHologram({}, square, 99);
  target.mount(3, 4.25);
  assert.deepEqual([z.worldPositionX, z.worldPositionY, z.health, z.toughness], [445, 230, 99, 99]);
  for (const cb of ['whenZombieDetected', 'whenTombDetected', 'whenGumDetected']) {
    z[cb]({ dealDamage: () => assert.fail() }, {}, .1);
  }
  assert.deepEqual(target.read(), { lane: 3, x: 4.25, eating: true });
  z.worldPositionX = -50;
  z.dealDamage(98);
  assert.equal(target.read().x, 0);
  z.dealDamage(1);
  assert.equal(target.read(), null);
  assert.equal(hits, 2);
  target.close();
  target.close();
  assert.equal(destroyed, 1);
  assert.equal(z.node.active, false);
});

test('the visible boss remains inert and animated on both peers, including a paused clock', async t => {
  const clips = [], positions = [];
  const state = { totalTime: 1 };
  const db = { armature: () => ({ animation: { animationNames: ['Idle_Punk', 'Attack'] } }),
    playAnimation(name) { clips.push(name); return state; } };
  const z = { body: { node: { getComponent: () => db }, showArm() {}, showHead() {} },
    node: { isValid: true, setLayerWithAllChildren() {}, getComponentsInChildren: () => [db],
      set parent(layer) { assert.ok(z.disabled && !z.enabled && z.displayed); },
      setWorldPosition(...args) { positions.push(args); }, destroy() { this.isValid = false; } } };
  native(t, type => { assert.equal(type, 'zombossmech_eighties'); return z; });
  const cc = { Color: class { constructor(...rgba) { this.rgba = rgba; } } };
  const view = await loadHologramModel(cc, square, 'zombossmech_eighties');
  for (const age of [0, .2, .5, .75, .75]) view.update({ lane: 2, x: 6.5, eating: age >= .5 }, age, [71, 248, 255]);
  assert.deepEqual(clips, ['Idle_Punk', 'Attack']);
  assert.equal(db.color.rgba.length, 4);
  assert.ok(db.color.rgba[3] < 255);
  assert.equal(state.timeScale, 0);
  assert.equal(state.currentTime, .25);
  assert.deepEqual(positions.at(-1), [670, 320, 0]);
  view.close();
  assert.equal(z.node.isValid, false);
});

test('closing a match while the model loads releases it without activating its node', async () => {
  let resolve, closed = 0;
  const model = new Promise(done => { resolve = done; });
  const view = new ChoirOverlay({ loadHologramModel: () => model });
  assert.equal(view.show({ id: 1, type: 'eighties' }, 0, []), false);
  view.close();
  resolve({ close() { closed++; }, update() { assert.fail(); } });
  await new Promise(done => setImmediate(done));
  assert.equal(closed, 1);
  assert.equal(view.models.size, 0);
});
