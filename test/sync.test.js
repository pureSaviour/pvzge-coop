import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { buildTables, DATA_FILES } from '../mod/src/data/tables.js';
import { Authority } from '../mod/src/game/authority.js';
import { Replica } from '../mod/src/game/replica.js';
import { createEngine } from '../mod/src/game/engine.js';
import { knightHelmetHealth, mirrorKnightHelmet } from '../mod/src/game/nativeArmor.js';
import { playItemVisual, SceneItems } from '../mod/src/game/items.js';
import { M, packEntity, unpackEntity } from '../shared/protocol.js';
import { createBotLawn } from '../tools/bot-lawn.js';
import { fakeGame, fakeEngine, flush } from './fakeGame.js';

const texts = Object.fromEntries(Object.entries(DATA_FILES).map(([k, p]) => [k, fs.readFileSync(new URL('../mod/' + p, import.meta.url), 'utf8')]));
const tables = buildTables(texts);
const enableMowers = world => ({ ...world, rules: { ...world.rules, lawnmower: 1 } });

function setup(worldId = 'egypt', loadout = { zombies: ['mummy', 'mummy_armor1'] }, opts = {}) {
  const A = fakeGame(opts.authority), R = fakeGame(opts.replica);
  let clock = 0;
  const toReplica = [], toAuthority = [];
  let ended = null;
  const authority = new Authority({ ctx: A.ctx, engine: fakeEngine(), world: tables.world(worldId), loadout,
    send: m => toReplica.push(JSON.parse(JSON.stringify(m))), onEnd: r => { ended = r; } });
  const replica = new Replica({ ctx: R.ctx, send: m => toAuthority.push(JSON.parse(JSON.stringify(m))), now: () => clock });
  const pump = async () => {
    await Promise.resolve();
    for (let i = 0; i < 10 && (toReplica.length || toAuthority.length); i++) {
      for (const m of toReplica.splice(0)) replica.onMessage(m);
      for (const m of toAuthority.splice(0)) if (m.k === M.CMD) await authority.onCommand(m);
      await flush();
    }
  };
  return { A, R, authority, replica, pump, toReplica, advance: ms => { clock += ms; }, ended: () => ended };
}

test('native plant and commanded zombie are mirrored; deaths propagate', async () => {
  const s = setup();
  s.authority.begin();
  s.replica.begin();
  assert.deepEqual(s.A.log[0], ['sun', 150]);
  s.A.add('plant', 'peashooter', 2, 1);
  await s.pump();
  assert.equal(s.R.find('plant', 'peashooter').length, 1);

  const placed = s.replica.command('placeZombie', 'mummy', 2, 9);
  await s.pump();
  assert.deepEqual(await placed, { ok: true, reason: null });
  assert.equal(s.A.find('zombie', 'mummy').length, 1);
  assert.equal(s.R.find('zombie', 'mummy').length, 1);
  assert.equal(s.replica.econ.brains, 100);

  // zone and cooldown are enforced on the authority
  const bad = s.replica.command('placeZombie', 'mummy', 2, 4);
  await s.pump();
  assert.equal((await bad).reason, 'outside-zone');
  const cd = s.replica.command('placeZombie', 'mummy', 1, 8);
  await s.pump();
  assert.equal((await cd).reason, 'cooldown');

  // health drift is corrected by the snapshot
  const az = s.A.find('zombie', 'mummy')[0];
  az.hp = 40;
  s.A.interval();
  await s.pump();
  assert.equal(s.R.find('zombie', 'mummy')[0].hp, 40);

  // zombie eats the plant on the authority: plant removed on the replica
  s.A.kill(s.A.find('plant')[0].id, { team: 'zombie' });
  await s.pump();
  assert.equal(s.R.find('plant').length, 0);
  assert.equal(s.authority.econ.stats.plantsKilled, 1);
});

test('a repeated command in flight and a replay after a lost ACK spawn only once', async t => {
  const game = fakeGame();
  const requests = [];
  const acks = [];
  const authority = new Authority({ ctx: game.ctx, engine: fakeEngine(), world: tables.world('egypt'),
    loadout: { zombies: ['mummy'] }, testMode: true, send: msg => { if (msg.k === M.ACK) acks.push(msg); } });
  const replica = new Replica({ ctx: fakeGame().ctx, send: msg => requests.push(msg) });
  t.after(() => { authority.stop(); replica.stop(); });
  authority.begin();
  replica.begin();
  const result = replica.command('placeZombie', 'mummy', 2, 8);
  const command = requests[0];
  await Promise.all([authority.onCommand(command), authority.onCommand(command)]);
  assert.equal(game.find('zombie', 'mummy').length, 1);
  assert.equal(acks.length, 2);
  // Neither ACK reached the replica. Reopening the link must reuse the original sequence.
  replica.resume();
  assert.deepEqual(requests, [command, command]);
  await authority.onCommand(requests.at(-1));
  replica.onMessage(acks.at(-1));
  assert.deepEqual(await result, { ok: true, reason: null });
  assert.equal(game.find('zombie', 'mummy').length, 1);
  assert.equal(authority.econ.stats.zombiesPlaced, 1);
});

test('buffered frames preserve motion between irregular arrivals and play short actions and hits in time', async t => {
  const game = fakeGame();
  let position, animation, removed;
  const engine = { trackReplicaZombie: () => ({
    position: (x, lane, pose, entity) => { position = x; animation = entity.animation; },
    applyHealth: update => update(),
    close: packet => { removed = packet; },
  }) };
  const replica = new Replica({ ctx: game.ctx, engine, send() {} });
  t.after(() => replica.stop());
  replica.begin();
  const entity = x => packEntity({ id: 'z:1', kind: 'zombie', type: 'mummy', lane: 1, col: Math.round(x), boardX: x, pose: 'walk' });
  replica.onMessage({ k: M.SNAP, frame: 1, at: 0, ents: [entity(8)] });
  await flush();
  game.tick(.11);
  const attack = ['Attack', 15, 1, 0, 1];
  replica.onMessage({ k: M.ANIMATION, frame: 2, at: .18, id: 'z:1', animation: attack });
  game.tick(.1);
  replica.onMessage({ k: M.SNAP, frame: 3, at: .25, ents: [entity(7.5)] });
  game.tick(.165);
  assert.equal(position, 7.75);
  assert.equal(animation, undefined);
  game.tick(.06);
  assert.deepEqual(animation, attack);
  replica.onMessage({ k: M.REMOVED, frame: 4, at: .31, id: 'z:1', effect: 'mower', position: [1, 7.37] });
  replica.onMessage({ k: M.SNAP, frame: 5, at: .5, ents: [] });
  replica.onMessage({ k: M.SNAP, frame: 3, at: .25, ents: [entity(9)] });
  game.tick(.095); // .28, halfway from the last snapshot to contact
  assert.equal(removed, undefined);
  assert.ok(Math.abs(position - 7.435) < 1e-6, 'walk up to the collision instead of teleporting on death');
  game.tick(.035);
  assert.equal(removed.effect, 'mower');
  assert.equal(position, 7.37);
});

test('a sandstorm position step stays discrete and a resume snapshot restores an in-progress effect once', async t => {
  const game = fakeGame();
  const played = [];
  let x;
  const engine = { trackReplicaZombie: () => ({ position: value => { x = value; }, close() {}, applyHealth() {} }) };
  const replica = new Replica({ ctx: game.ctx, engine, send() {}, onVisual: msg => played.push([msg.frame, replica.playTime]) });
  t.after(() => replica.stop());
  replica.begin();
  const entity = boardX => packEntity({ id: 'z:1', kind: 'zombie', type: 'mummy', lane: 1, col: boardX, boardX });
  replica.onMessage({ k: M.SNAP, at: 0, frame: 1, ents: [entity(8)] });
  await flush();
  const storm = { k: M.ITEM, handler: 'sandstorm', frame: 2, at: .1, seconds: .75, lane: 1, from: 8, to: 3 };
  // The ITEM was lost during disconnect. The next baseline describes its progress.
  replica.resume();
  replica.onMessage({ k: M.SNAP, at: .25, frame: 4, baseline: true, ents: [entity(7)], sceneItems: { storms: [storm] } });
  replica.onMessage({ k: M.MOVED, at: .4, frame: 5, ents: [entity(6)] });
  replica.onMessage({ k: M.SNAP, at: .5, frame: 6, ents: [entity(6)], sceneItems: { storms: [storm] } });
  game.tick(.39);
  assert.equal(x, 7);
  game.tick(.02);
  assert.equal(x, 6);
  game.tick(.15);
  assert.deepEqual(played, [[2, .25]]);
});

test('motion can approach a projectile hit without applying damage early or sliding across a sandstorm step', async t => {
  const game = fakeGame();
  let x;
  const engine = { trackReplicaZombie: () => ({
    position: value => { x = value; }, applyHealth: update => update(), close() {},
  }) };
  const replica = new Replica({ ctx: game.ctx, engine, send() {} });
  t.after(() => replica.stop());
  replica.begin();
  const zombie = (boardX, hp) => packEntity({ id: 'z:1', kind: 'zombie', type: 'mummy', lane: 1, col: Math.round(boardX), boardX, hp });
  replica.onMessage({ k: M.SNAP, frame: 1, at: 0, ents: [zombie(8, 100)] });
  await flush();
  replica.onMessage({ k: M.IMPACT, frame: 2, at: .1, e: zombie(7.8, 75) });
  replica.onMessage({ k: M.MOVED, frame: 3, at: .2, ents: [zombie(5, 75)] });
  replica.onMessage({ k: M.SNAP, frame: 4, at: .25, ents: [zombie(5, 75)] });
  game.tick(.3);
  assert.ok(Math.abs(x - 7.9) < 1e-6);
  assert.equal(game.find('zombie')[0].hp, 100);
  game.tick(.1);
  assert.equal(x, 7.8);
  assert.equal(game.find('zombie')[0].hp, 75);
  game.tick(.05);
  assert.equal(x, 5);
});

test('a short action reaches the renderer before a later snapshot in the same tick', async t => {
  const game = fakeGame();
  const actions = [];
  const engine = { trackReplicaZombie: () => ({
    position: (_x, _lane, _pose, visual) => actions.push(visual.animation[0]),
    applyHealth: update => update(), close() {},
  }) };
  const replica = new Replica({ ctx: game.ctx, engine, send() {} });
  t.after(() => replica.stop());
  replica.begin();
  const walk = id => packEntity({ id: 'z:1', kind: 'zombie', type: 'mummy', lane: 1, col: 5,
    boardX: 5, animation: ['Walk', id, 0, 0] });
  replica.onMessage({ k: M.SNAP, frame: 1, at: 0, ents: [walk(1)] });
  await flush();
  replica.onMessage({ k: M.ANIMATION, frame: 2, at: .2, id: 'z:1', animation: ['Attack', 2, 1, 0] });
  replica.onMessage({ k: M.SNAP, frame: 3, at: .25, ents: [walk(3)] });
  game.tick(.5);
  assert.deepEqual(actions, ['Walk', 'Attack', 'Walk']);
});

test('a mower hit during spawn uses the impact position and direction exactly once', async t => {
  const game = fakeGame();
  const events = [];
  const engine = {
    replicaMowers: () => ({ sync() {}, impact: lane => events.push(['mower', lane]), close() {} }),
    trackReplicaZombie: id => ({
      position: (x, lane) => events.push(['position', x, lane]),
      close: msg => { events.push([msg?.effect, msg?.direction]); game.kill(id); },
    }),
  };
  const replica = new Replica({ ctx: game.ctx, engine, send() {} });
  t.after(() => replica.stop());
  replica.begin();
  const e = packEntity({ id: 'z:1', kind: 'zombie', type: 'mummy', lane: 1, col: 3 });
  replica.onMessage({ k: M.SPAWNED, e });
  replica.onMessage({ k: M.REMOVED, id: 'z:1', effect: 'mower', position: [1, 2.8], direction: false });
  await flush();
  replica.onSnapshot({ ents: [e] });
  await flush();
  assert.deepEqual(events, [['mower', 1], ['position', 2.8, 1], ['mower', false]]);
  assert.equal(game.find('zombie').length, 0);
  assert.equal(game.spawned.length, 1);
  assert.equal(replica.pendingRemovals.size, 0);
});

test('a corrected zombie type received during spawn replaces the provisional copy without another snapshot', async t => {
  const game = fakeGame();
  const replica = new Replica({ ctx: game.ctx, send() {} });
  t.after(() => replica.stop());
  replica.begin();
  const entity = (type, hp) => packEntity({ id: 'z:1', kind: 'zombie', type, lane: 1, col: 8, hp });
  replica.onSnapshot({ ents: [entity('mummy', 100)] });
  replica.onMessage({ k: M.SPAWNED, e: entity('mummy_armor1', 55) });
  await flush();
  assert.deepEqual(game.find('zombie').map(z => [z.codename, z.hp]), [['mummy_armor1', 55]]);
  assert.equal(replica.byLocal.size, 1);
});

test('an observed projectile hit applies damage flash on the replica playback clock', async t => {
  const A = fakeGame(), R = fakeGame();
  const damage = [];
  const originalSpawn = R.ctx.spawns.spawn;
  R.ctx.spawns.spawn = async descriptor => {
    const result = await originalSpawn(descriptor);
    for (const handle of result.entities) {
      const originalDamage = handle.damage;
      handle.damage = (amount, options) => { damage.push([amount, options.flash]); return originalDamage(amount, options); };
    }
    return result;
  };
  let emitHit;
  A.ctx.impacts = {
    supports: (target, kind) => target === 'zombie' && kind === 'direct',
    watch: callback => { emitHit = callback; return () => { emitHit = null; }; },
  };
  const replica = new Replica({ ctx: R.ctx, send() {} });
  const authority = new Authority({ ctx: A.ctx, engine: fakeEngine(), world: tables.world('egypt'),
    loadout: { zombies: ['mummy'] }, send: msg => replica.onMessage(msg) });
  t.after(() => { authority.stop(); replica.stop(); });
  replica.begin();
  const target = A.add('zombie', 'mummy', 1, 8);
  authority.begin();
  await flush();
  A.tick(.18);
  const targetBefore = target.snapshot();
  target.damage(15);
  emitHit({ accepted: true, target, targetBefore, targetAfter: target.snapshot() });
  R.tick(.35);
  assert.deepEqual(damage, []);
  R.tick(.1);
  assert.deepEqual(damage, [[15, true]]);
});

test('replica orphans are removed and missing entities respawned', async () => {
  const s = setup();
  s.authority.begin();
  s.replica.begin();
  s.A.add('zombie', 'mummy', 0, 8);   // not spawned through a command: announced after a delay, or by a snapshot
  s.A.interval();
  await s.pump();
  // the replica simulation kills its copy early: the next snapshot brings it back
  s.R.kill(s.R.find('zombie')[0].id);
  s.A.interval();
  await s.pump();
  assert.equal(s.R.find('zombie').length, 1);
  // a local-only summon disappears after the grace period
  s.R.add('zombie', 'egypt_imp', 1, 5);
  s.A.interval(); await s.pump();
  assert.equal(s.R.find('zombie', 'egypt_imp').length, 1);
  s.advance(2000);
  s.A.interval(); await s.pump();
  assert.equal(s.R.find('zombie', 'egypt_imp').length, 0);
  assert.equal(s.R.find('zombie', 'mummy').length, 1);
});

test('zombie replica blends exact positions, ignores its own mower, and never respawns an authoritative death', async () => {
  const game = fakeGame();
  const animations = [];
  const events = [];
  const zombie = {
    uuid: 'e1', node: { isValid: true }, worldPositionX: 640, lIndex: 2, health: 100,
    visible: false, bodyRecHiddenCD: .06,
    isAlive: () => true, characterUpdate() { this.worldPositionX -= 20; },
    setBodyRec() {}, dealDamage(n) { this.health -= n; },
    shouldColor() { this.visible = true; },
    playIdle() {}, playWalk() {}, playDie() { this.deaths = (this.deaths || 0) + 1; },
    animationListener() { throw new Error('replica must not run native attack callbacks'); },
    body: {
      db: {
        armature: () => ({ animation: { animationNames: ['Smash'] } }),
        removeEventListener: name => events.push(['detach', name]),
        addEventListener: name => events.push(['restore', name]),
      },
      playAnimation: (...args) => animations.push(args),
    },
    meetMower() { this.playDie(); },
  };
  const row = { zombiePool: () => [zombie], floorY: 0 };
  let launches = 0, collisions = 0;
  const mower = { detectEnemy: () => { collisions++; zombie.meetMower(); }, launch() { launches++; row.mower = null; } };
  row.mower = mower;
  const square = {
    getLane: lane => lane === 2 ? row : null,
    getSquareWorldPosition: (_lane, col) => ({ x: col * 80 }),
    SquareWidth: 80,
  };
  const engine = createEngine({ unsafe: { engine: {
    getCc: () => ({ director: {}, js: { getClassByName: name => name === 'Square' ? square : null } }),
  } } });
  await engine.init();
  const replica = new Replica({ ctx: game.ctx, engine, send() {} });
  const frame = (x, animation, potions) => packEntity({ id: 'z:1', kind: 'zombie', type: 'mummy', lane: 2, col: Math.round(x), boardX: x, pose: 'walk', animation, potions });
  replica.begin();
  replica.onMessage({ k: M.SPAWNED, e: frame(8) });
  await flush();
  zombie.characterUpdate(.1);
  mower.detectEnemy();
  zombie.meetMower();
  zombie.dealDamage(100);
  assert.equal(collisions, 0);
  assert.equal(zombie.deaths, undefined);
  assert.equal(zombie.health, 100);
  assert.equal(zombie.visible, true);
  assert.ok(zombie.bodyRecHiddenCD <= 0);
  assert.equal(zombie.worldPositionX, 640);
  replica.onSnapshot({ ents: [frame(7.2)] });
  game.tick(.125);
  assert.equal(zombie.worldPositionX, 608);
  game.tick(.125);
  assert.equal(zombie.worldPositionX, 576);
  replica.onSnapshot({ ents: [frame(7.2, ['Smash', 9, 1, .2, .8], [2, 1, true])] });
  game.tick(.05);
  game.tick(.05);
  assert.deepEqual(animations, [['Smash', 1, 0, .2]]);
  assert.equal(zombie.body.db.timeScale, .8);
  assert.deepEqual([zombie.potionSpeedLevel, zombie.potionToughnessLevel, zombie.potionInvisible], [2, 1, true]);
  replica.onSnapshot({ ents: [frame(7.2)], mowers: [true, true, false, true, true] });
  replica.onMessage({ k: M.REMOVED, id: 'z:1' });
  replica.onSnapshot({ ents: [frame(7.2)], mowers: [true, true, false, true, true] });
  await flush();
  assert.equal(launches, 1);
  assert.equal(zombie.deaths, 1);
  assert.equal(game.spawned.length, 1);
  assert.equal(replica.byRemote.size, 0);
  assert.deepEqual(events, [['detach', 'frameEvent'], ['restore', 'frameEvent']]);
  replica.stop();
});

test('fresh animation samples correct drift without restarting or rewinding every render tick', async t => {
  const plays = [];
  const state = { name: 'Walk', currentTime: 0, totalTime: 2 };
  const controller = { animationNames: ['Walk'], lastAnimationState: state };
  const zombie = {
    uuid: 'local', node: { isValid: true }, lIndex: 1, isAlive: () => true, playDie() {},
    body: {
      db: { armature: () => ({ animation: controller }) },
      playAnimation: (name, times, fade, progress) => { plays.push([name, times, progress]); state.currentTime = progress * 2; },
    },
  };
  const square = { SquareWidth: 80, getSquareWorldPosition: () => ({ x: 0 }), getLane: () => ({ zombiePool: () => [zombie] }) };
  const cc = { director: {}, js: { getClassByName: name => name === 'Square' ? square : null } };
  const engine = createEngine({ unsafe: { engine: { getCc: () => cc } } });
  await engine.init();
  const motion = engine.trackReplicaZombie('local', 1);
  t.after(() => motion.close());
  const render = animation => motion.position(5, 1, 'walk', { animation });
  render(['Walk', 1, 0, .1, 1]);
  const resumed = ['Walk', 1, 0, .65, .5];
  render(resumed);
  assert.equal(state.currentTime, 1.3);
  assert.equal(zombie.body.db.timeScale, .5);
  state.currentTime = 1.5;
  render(resumed);
  assert.equal(state.currentTime, 1.5);
  state.currentTime = 1.98;
  render(['Walk', 1, 0, .01, 1]);
  assert.equal(state.currentTime, 1.98, 'small loop wrap jitter should not seek');
  render(['Walk', 2, 1, 0, 1]);
  state.currentTime = 1.98;
  render(['Walk', 2, 1, .01, 1]);
  assert.equal(state.currentTime, .02, 'one-shot actions do not wrap');
  assert.deepEqual(plays, [['Walk', 0, .1], ['Walk', 1, 0]]);
});

test('native zombie animation and elevation follow the buffered clock, with correlated diagnostics', async t => {
  const plant = fakeGame(), replicaGame = fakeGame();
  const remoteHandle = plant.add('zombie', 'mummy', 1, 8);
  const original = { uuid: remoteHandle.id, worldPositionX: 640, height: 0, depth: 0, scale: -1 };
  const state = { name: 'Leap', currentTime: .2, totalTime: 2, playTimes: 1, timeScale: .5 };
  original.body = { db: { timeScale: 1.5, armature: () => ({ animation: { lastAnimationState: state } }) } };
  const local = { uuid: 'e1', node: { isValid: true }, height: 0, depth: 0, scale: 1, lIndex: 1,
    isAlive: () => true, playDie() {} };
  const localState = { name: 'Leap', currentTime: 0, totalTime: 2, timeScale: 2 };
  const controller = { animationNames: ['Leap'], lastAnimationState: localState };
  const display = { timeScale: 1, armature: () => ({ animation: controller }) };
  local.body = { db: display, playAnimation: (_name, _times, _fade, progress) => { localState.currentTime = progress * 2; } };
  const nativeEngine = async zombie => {
    const square = { SquareWidth: 80, SquareHeight: 64, getSquareWorldPosition: () => ({ x: 0 }),
      getLane: () => ({ zombiePool: () => [zombie] }) };
    const cc = { director: {}, js: { getClassByName: name => name === 'Square' ? square : null } };
    const engine = createEngine({ unsafe: { engine: { getCc: () => cc } } });
    await engine.init();
    return engine;
  };
  const sent = [], received = [];
  const replica = new Replica({ ctx: replicaGame.ctx, engine: await nativeEngine(local), send() {},
    trace: (event, details) => received.push({ event, ...details }) });
  const authority = new Authority({ ctx: plant.ctx, engine: await nativeEngine(original), world: tables.world('egypt'),
    loadout: { zombies: ['mummy'] }, send: msg => replica.onMessage(JSON.parse(JSON.stringify(msg))),
    trace: (event, details) => sent.push({ event, ...details }) });
  t.after(() => { authority.stop(); replica.stop(); });
  replica.begin();
  authority.begin();
  await flush();
  assert.equal(local.scale, -1);
  assert.equal(display.timeScale, 0, 'startup buffering freezes the first pose');
  plant.tick(.25);
  original.height = 64;
  original.worldPositionX = 600;
  state.currentTime = .4;
  authority.sendSnapshot();
  replicaGame.tick(.25);
  assert.equal(local.height, 0);
  replicaGame.tick(.125);
  assert.equal(local.height, 32);
  assert.equal(local.worldPositionX, 620);
  assert.equal(display.timeScale, .75, 'wire speed includes both native speed multipliers');
  assert.equal(localState.timeScale, 1);
  replicaGame.tick(.125);
  assert.equal(local.height, 64);
  replicaGame.tick(.35);
  assert.equal(display.timeScale, 0, 'a starved playback clock also freezes the bones');
  assert.equal(replica.diagnostics().stalls, 1);
  assert.ok(received.some(x => x.event === 'playback-stalled' && x.latestFrame === 2));
  const outgoing = sent.find(x => x.event === 'snapshot');
  const incoming = received.find(x => x.event === 'animation-play');
  assert.deepEqual([incoming.frame, incoming.id, incoming.animation], [outgoing.frame, outgoing.sample[0].id, outgoing.sample[0].animation]);

  replica.resume();
  replicaGame.tick(.1);
  assert.equal(display.timeScale, 0, 'reconnect waits for a replacement baseline');
  original.height = 0;
  original.depth = 16;
  original.scale = 1;
  state.currentTime = 1.4;
  plant.tick(.25);
  authority.sendSnapshot(true);
  replicaGame.tick(.25);
  assert.deepEqual([local.height, local.depth, local.scale], [0, 16, 1]);
  assert.equal(localState.currentTime, 1.4);
  assert.ok(received.some(x => x.event === 'animation-seek' && x.frame === 3 && x.id === incoming.id));
});

test('test mode starts locked cards at zero cost without reserving cooldowns and still enforces the zone', async () => {
  const game = fakeGame();
  const sent = [];
  const authority = new Authority({
    ctx: game.ctx, engine: fakeEngine(), world: tables.world('egypt'), testMode: true,
    loadout: { zombies: ['egypt_gargantuar'], items: ['raise_dead'] }, send: msg => sent.push(msg),
  });
  authority.begin();
  authority.econ.brains = authority.econ.energy = 0;
  await authority.onCommand({ seq: 1, id: 'egypt_gargantuar', lane: 1, col: 7 });
  await authority.onCommand({ seq: 2, id: 'egypt_gargantuar', lane: 1, col: 8 });
  await authority.onCommand({ seq: 3, id: 'egypt_gargantuar', lane: 2, col: 8 });
  await authority.onCommand({ seq: 4, id: 'raise_dead', lane: 0 });
  const acks = sent.filter(msg => msg.k === M.ACK);
  assert.deepEqual(acks.map(msg => msg.reason), ['outside-zone', null, null, null]);
  assert.ok(acks.every(msg => msg.econ.testMode && msg.econ.brains === 0 && msg.econ.energy === 0));
  assert.deepEqual(acks.at(-1).econ.cd, {});
  assert.equal(authority.econ.stats.zombiesPlaced, 2);
  assert.equal(authority.econ.stats.itemsUsed, 1);
  authority.stop();
});

test('plant bot collects sun, plants in an attacked lane, and kills the approaching zombie', async () => {
  const world = tables.world('egypt');
  const lawn = createBotLawn(world);
  const sent = [];
  const authority = new Authority({ ctx: lawn.ctx, engine: lawn.engine, world,
    loadout: { zombies: ['mummy'] }, send: msg => sent.push(msg) });
  authority.begin();
  await authority.onCommand({ seq: 1, id: 'mummy', lane: 2, col: 8 });
  for (let i = 0; i < 300; i++) lawn.step(.05);
  const plants = lawn.ctx.entities.list({ kind: 'plant' }).map(p => p.snapshot());
  assert.ok(plants.some(p => p.codename === 'peashooter' && p.laneIndex === 2));
  assert.ok(plants.some(p => p.codename === 'sunflower'));
  assert.ok(lawn.sunCollected >= 50);
  const drops = sent.filter(msg => msg.k === M.SNAP).flatMap(msg => msg.sunDrops || []);
  assert.ok(drops.some(([, , , height]) => height > 4));
  assert.ok(drops.some(([, col, , height]) => col <= 1 && height < 1));
  assert.ok(sent.some(msg => msg.k === M.SNAP && msg.ents.some(e => e[1] === 'zombie' && e[7] > 7 && e[7] < 8)));
  assert.deepEqual(sent.filter(msg => msg.k === M.REMOVED).map(msg => msg.id), ['z:1']);
  authority.stop();
});

test('sun snapshots mirror native drops including airborne suns, and only the authority can collect them', async () => {
  class Dropping {
    collectable() { return true; }
    characterUpdate() {}
  }
  class Sun extends Dropping {
    switchMode(mode) { this.mode = mode; }
    get worldPositionX() { return this.worldPosition.x; }
    get worldPositionY() { return this.worldPosition.y; }
  }
  const layer = Object.assign(new EventEmitter(), { isValid: true, children: [],
    getComponentsInChildren: () => layer.children.map(node => node.getComponent(Sun)),
  });
  const makeSun = prefab => {
    const drop = Object.assign(new Sun(), { mode: 'Normal', value: prefab, height: 0 });
    const node = { isValid: true, activeInHierarchy: true, getComponent: () => drop,
      scale: { x: 1, y: 1, z: 1 }, setScale(x, y, z) { this.scale = { x, y, z }; },
      set parent(parent) { parent.children.push(node); },
    };
    drop.node = node;
    return node;
  };
  const destroy = node => {
    layer.children.splice(layer.children.indexOf(node), 1);
    layer.emit('child-removed', node);
  };
  const cc = { director: new EventEmitter(), Director: { EVENT_AFTER_UPDATE: 'update' },
    js: { getClassByName: name => ({ Square: { Square00: {}, SquareWidth: 60, SquareHeight: 80,
      getSquareWorldPosition: () => ({ x: 100, y: 500 }),
    }, sun: Sun })[name] },
  };
  const previousSystem = globalThis.System;
  globalThis.System = { get: path => ({
    'chunks:///_virtual/Droppings.ts': { droppings: { layer, SunSmall: 25, SunMid: 50 } },
    'chunks:///_virtual/NodePools.ts': { instantiatePooly: makeSun, NodePools: { destroyPooly: destroy } },
  })[path] };
  try {
    const engine = createEngine({ unsafe: { engine: { getCc: () => cc } } });
    await engine.init();
    const game = fakeGame();
    const sent = [];
    const authority = new Authority({ ctx: game.ctx, engine, world: tables.world('egypt'), send: m => sent.push(m) });
    const drop = makeSun(50).getComponent(Sun);
    drop.worldPosition = { x: 280, y: 340 }; drop.height = 480;
    drop.node.setScale(.45, .5, 1);
    drop.node.parent = layer;
    authority.begin();
    const airborne = sent.at(-1);
    assert.deepEqual(airborne.sunDrops, [[1, 3, 2, 6, 50, 'Normal', [.45, .5]]]);
    assert.equal(drop.collectable(), true);
    drop.collected = true;
    authority.sendSnapshot();
    assert.deepEqual(sent.at(-1).sunDrops, []);
    destroy(drop.node);
    drop.collected = false; drop.node.parent = layer;
    drop.height = 160; drop.switchMode('Blue');
    authority.sendSnapshot();
    assert.deepEqual(sent.at(-1).sunDrops, [[2, 3, 2, 2, 50, 'Blue', [.45, .5]]]);
    authority.stop();
    assert.equal(layer.listenerCount('child-removed'), 0);

    const replica = new Replica({ ctx: game.ctx, engine, send() {} });
    replica.begin();
    replica.onSnapshot({ ents: [] });
    assert.equal(drop.collectable(), true);
    replica.onSnapshot(airborne);
    cc.director.emit('update');
    assert.equal(layer.children.length, 1);
    const mirror = layer.children[0].getComponent(Sun);
    assert.notEqual(drop, mirror);
    assert.equal(mirror.collectable(), false);
    assert.deepEqual(mirror.node.scale, { x: .45, y: .5, z: 1 });
    replica.onSnapshot({ ents: [], sunDrops: [[1, 4, 2, 4, 50, 'Blue', [.6, .65]]] });
    game.tick(.125);
    assert.deepEqual(mirror.worldPosition, { x: 310, y: 340 });
    assert.equal(mirror.height, 400);
    assert.equal(mirror.mode, 'Blue');
    assert.deepEqual(mirror.node.scale, { x: .6, y: .65, z: 1 });
    replica.onSnapshot({ ents: [], sunDrops: [] });
    assert.deepEqual(layer.children, []);
    replica.stop();
    assert.equal(drop.collectable(), true);
    assert.equal(cc.director.listenerCount('update'), 0);
  } finally {
    globalThis.System = previousSystem;
  }
});

test('native zombie commands use the custom-level cell spawn with the exact card type', async () => {
  const game = fakeGame();
  const sent = [], placed = [];
  const previousSystem = globalThis.System;
  globalThis.System = { get: path => path.endsWith('/LnC.ts') ? { LnCSpawnZombieStyleEnum: { appear: 0 } } : null };
  try {
    const square = { getLnC: (lane, col) => ({
      isInLawn: () => true,
      async SpawnZombieByZombieType(type, style) {
        placed.push([type, lane, col, style]);
        const h = game.add('zombie', 'mummy', lane, col);
        return [{ uuid: h.id, node: { isValid: true } }];
      },
    }) };
    const engine = createEngine({ unsafe: { engine: {
      getCc: () => ({ director: {}, js: { getClassByName: name => name === 'Square' ? square : null } }),
    } } });
    await engine.init();
    for (const [world, zombies] of [['egypt', ['egypt_gargantuar', 'explorer']], ['dark', ['dark_king', 'dark_juggler']]]) {
      const authority = new Authority({ ctx: game.ctx, engine, world: tables.world(world), testMode: true,
        loadout: { zombies }, send: msg => sent.push(msg) });
      authority.begin();
      await authority.onCommand({ seq: 1, id: zombies[0], lane: 1, col: 9 });
      await authority.onCommand({ seq: 2, id: zombies[1], lane: 3, col: 8 });
      authority.stop();
    }
    assert.deepEqual(placed, [['egypt_gargantuar', 1, 8, 0], ['explorer', 3, 8, 0], ['dark_king', 1, 8, 0], ['dark_juggler', 3, 8, 0]]);
    assert.deepEqual(game.spawned, []);
    assert.deepEqual(sent.filter(m => m.k === M.SPAWNED).map(m => m.e[2]), ['egypt_gargantuar', 'explorer', 'dark_king', 'dark_juggler']);
    const display = fakeGame();
    const replica = new Replica({ ctx: display.ctx, engine, send() {} });
    replica.begin();
    for (const msg of sent.filter(m => m.k === M.SPAWNED).slice(-2)) replica.onMessage(msg);
    await flush();
    assert.deepEqual(display.spawned, ['dark_king', 'dark_juggler']);
    replica.stop();
  } finally {
    globalThis.System = previousSystem;
  }
});

test('world bosses reach native placement and replica spawning with their full type', async t => {
  for (const world of tables.worlds) {
    const game = fakeGame();
    const display = fakeGame();
    const replica = new Replica({ ctx: display.ctx, send() {} });
    const placements = [];
    const boss = world.zombies.find(card => /^(zombossmech_|kongfu_boss_)/.test(card.type));
    const sent = [];
    const authority = new Authority({ ctx: game.ctx, world, testMode: true,
      loadout: { zombies: [boss.id] },
      send: msg => { sent.push(msg); replica.onMessage(msg); },
      engine: {
        ...fakeEngine(),
        async spawnZombieAt(type, lane, col) {
          placements.push([type, lane, col]);
          const handle = game.add('zombie', type, lane, col);
          return [{ uuid: handle.id }];
        },
      },
    });
    t.after(() => { authority.stop(); replica.stop(); });
    replica.begin();
    authority.begin();
    await authority.onCommand({ k: M.CMD, op: 'placeZombie', seq: 1, id: boss.id, lane: 2, col: 9 });
    assert.equal(sent.at(-1).ok, true);
    await flush();
    assert.deepEqual(placements, [[boss.id, 2, 8]]);
    assert.deepEqual(display.spawned, [boss.id]);
  }
});

test('native smash and fire report defeated plants and the attacker location', async () => {
  class Plant {
    constructor(uuid) { this.uuid = uuid; }
    isAlive() { return !this.dead; }
    smash(source) { for (const plant of this.inLnC.getAllPlants()) plant.normalSmash(source); }
    normalSmash() { this.dead = true; }
    defaultBurn() { this.dead = true; }
  }
  class WallNut extends Plant {
    normalSmash() { if (this.armor) this.armor = 0; else this.dead = true; }
  }
  class Explorer {
    detectPlantWithTorch(plant) { plant.defaultBurn(); }
  }
  const Square = { SquareWidth: 80, getSquareWorldPosition: () => ({ x: 100 }) };
  const wallnut = new WallNut('nut'), pot = new Plant('pot'), sunflower = new Plant('flower');
  const plantBeforeBurn = { id: sunflower.uuid, kind: 'plant', codename: 'sunflower', alive: true };
  const engine = createEngine({
    unsafe: { engine: {
      getCc: () => ({ director: {}, js: { getClassByName: name => ({ Plant, Square, EgyptExplorerZombie: Explorer })[name] } }),
    } },
    entities: { list: () => sunflower.isAlive() ? [{ id: sunflower.uuid, snapshot: () => plantBeforeBurn }] : [] },
  });
  await engine.init();
  wallnut.armor = 1;
  wallnut.inLnC = { getAllPlants: () => [wallnut, pot] };
  const effects = [];
  const stop = engine.watchPlantDefeats((...effect) => effects.push(effect), id => id === sunflower.uuid);
  const giant = { uuid: 'giant', lIndex: 1, worldPositionX: 660 };
  wallnut.smash(giant);
  wallnut.smash(giant);
  const explorer = Object.assign(new Explorer(), { uuid: 'explorer', lIndex: 2, worldPositionX: 720 });
  explorer.detectPlantWithTorch(sunflower);
  stop();
  new Plant('unwatched').defaultBurn();
  assert.deepEqual(effects, [
    ['pot', 'smash', 'giant', [1, 7], undefined],
    ['nut', 'smash', 'giant', [1, 7], undefined],
    ['flower', 'burn', 'explorer', [2, 7.75], plantBeforeBurn],
  ]);
});

test('a plant burned between samples is mirrored long enough to show its defeat effect', async t => {
  const world = tables.world('egypt');
  const authorityGame = fakeGame();
  const replicaGame = fakeGame();
  const packets = [];
  const effects = [];
  let reportDefeat;
  let needsSnapshot;
  const replica = new Replica({
    ctx: replicaGame.ctx, send() {},
    engine: { playPlantDefeat(id, effect) { effects.push(effect); replicaGame.kill(id); return true; } },
  });
  const authority = new Authority({
    ctx: authorityGame.ctx, world, loadout: { zombies: ['explorer'] },
    engine: { watchPlantDefeats(callback, shouldCapture) { reportDefeat = callback; needsSnapshot = shouldCapture; } },
    send: msg => { packets.push(msg); replica.onMessage(msg); },
  });
  replica.begin();
  authority.begin();
  t.after(() => { authority.stop(); replica.stop(); });
  const plant = {
    id: 'fresh-plant', kind: 'plant', codename: 'peashooter', laneIndex: 3, columnIndex: 5,
    health: { totalCurrent: 300 }, position: { x: 400, y: 0 }, alive: true,
  };
  assert.equal(needsSnapshot(plant.id), true);
  reportDefeat(plant.id, 'burn', null, undefined, plant);
  await flush();
  assert.deepEqual(packets.slice(-2).map(p => p.k), [M.SPAWNED, M.REMOVED]);
  assert.deepEqual(effects, ['burn']);
  assert.deepEqual(replicaGame.find('plant', 'peashooter'), []);
});

test('bot authority smashes and burns plants and the replica receives the corresponding native effect', async () => {
  const world = tables.world('egypt');
  const lawn = createBotLawn(world);
  const display = fakeGame();
  const effects = [], sent = [];
  const positions = new Map();
  const replica = new Replica({ ctx: display.ctx, send() {}, engine: {
    trackReplicaZombie(id) { return { position: x => positions.set(id, x), close() {}, applyHealth() {} }; },
    playPlantDefeat(id, effect, source) {
      effects.push({ effect, x: positions.get(source) });
      display.kill(id);
      return true;
    },
  } });
  replica.begin();
  const authority = new Authority({ ctx: lawn.ctx, engine: lawn.engine, world, testMode: true,
    loadout: { zombies: ['egypt_gargantuar', 'explorer'] },
    send: msg => { sent.push(msg); replica.onMessage(msg); } });
  authority.begin();
  for (const lane of [1, 2]) {
    await lawn.ctx.spawns.spawn({ kind: 'plant', type: 'wallnut', at: { laneIndex: lane, columnIndex: lane === 1 ? 7 : 6 } });
  }
  await authority.onCommand({ seq: 1, id: 'egypt_gargantuar', lane: 1, col: 8 });
  await authority.onCommand({ seq: 2, id: 'explorer', lane: 2, col: 8 });
  for (let i = 0; i < 85; i++) { lawn.step(.05); display.tick(.05); }
  display.tick(.25);
  assert.ok(sent.some(m => m.k === M.SNAP && m.ents.some(e => e[9]?.[0] === 'Smash')));
  assert.ok(sent.some(m => m.k === M.SNAP && m.ents.some(e => e[2] === 'explorer' && e[10] === true)));
  assert.deepEqual(effects.map(e => e.effect), ['burn', 'smash']);
  assert.ok(effects[0].x > 7.6 && effects[0].x < 7.7, 'fire is played at the authoritative contact position');
  assert.equal(authority.econ.stats.plantsKilled, 2);
  replica.stop();
  authority.stop();
});

test('a zombie can reach the house without a mower on the default bot lawn', async t => {
  const world = tables.world('egypt');
  const lawn = createBotLawn(world);
  const sent = [];
  const authority = new Authority({ ctx: lawn.ctx, engine: lawn.engine, world,
    loadout: { zombies: ['mummy'] }, send: msg => sent.push(msg) });
  t.after(() => authority.stop());
  authority.begin();
  lawn.ctx.player.setSun(0);
  await lawn.ctx.spawns.spawn({ kind: 'zombie', type: 'mummy', at: { laneIndex: 2, columnIndex: 0 } });
  for (let i = 0; i < 100 && !authority.ended; i++) lawn.step(.1);
  assert.deepEqual(lawn.engine.mowerLanes(), [false, false, false, false, false]);
  assert.ok(!sent.some(msg => msg.effect === 'mower' || msg.mowers || msg.mowerFrames));
  const end = sent.find(msg => msg.k === M.END);
  assert.deepEqual([end?.winner, end?.reason], ['zombie', 'house']);
});

test('a bot mower only removes zombies when they reach its moving collision edge', async () => {
  const world = enableMowers(tables.world('egypt'));
  const lawn = createBotLawn(world);
  const display = fakeGame();
  const impacts = [], removed = [], sent = [];
  const replica = new Replica({ ctx: display.ctx, send() {}, engine: {
    replicaMowers: () => ({ sync() {}, close() {}, impact: (lane, frame) => impacts.push([lane, frame]) }),
    trackReplicaZombie(id) {
      let x;
      return {
        position: next => { x = next; },
        close: msg => { if (msg?.effect === 'mower') removed.push({ id, x, mower: impacts.at(-1) }); },
        applyHealth() {},
      };
    },
  } });
  replica.begin();
  const authority = new Authority({ ctx: lawn.ctx, engine: lawn.engine, world,
    loadout: { zombies: ['mummy'] }, send: msg => { sent.push(msg); replica.onMessage(msg); } });
  authority.begin();
  lawn.ctx.player.setSun(0);
  const spawn = at => lawn.ctx.spawns.spawn({ kind: 'zombie', type: 'mummy', at });
  await spawn({ laneIndex: 2, columnIndex: 7 });
  await spawn({ laneIndex: 2, columnIndex: 0 });
  await spawn({ laneIndex: 3, columnIndex: 7 });
  authority.sendSnapshot();
  await flush();
  const step = () => { lawn.step(.05); display.tick(.05); };
  for (let i = 0; i < 75 && lawn.engine.mowerLanes()[2]; i++) step();
  display.tick(.25);
  assert.equal(removed.length, 1);
  assert.ok(lawn.ctx.entities.listInCell(2, 6, { kind: 'zombie' }).length > 0);
  authority.sendSnapshot();
  assert.equal(sent.at(-1).mowerFrames[2][1], false);
  for (let i = 0; i < 10; i++) step();
  assert.equal(removed.length, 1, 'the trailing zombie is still out of reach');
  for (let i = 0; i < 100; i++) step();
  display.tick(.25);
  assert.equal(removed.length, 2);
  for (const hit of removed) {
    assert.equal(hit.mower[0], 2);
    assert.ok(Math.abs(hit.x - hit.mower[1][0]) <= .421);
  }
  assert.ok(lawn.ctx.entities.list({ kind: 'zombie' }).some(h => h.snapshot().laneIndex === 3));
  assert.equal(new Set(removed.map(r => r.id)).size, 2);
  replica.stop();
  authority.stop();
});

test('native mower contact sends its moving frame on the same death event', async () => {
  const game = fakeGame();
  const row = {};
  class LawnMower {
    constructor() {
      this.lIndex = 1;
      this.worldPositionX = 220;
      this.linearVelocity = { x: 3.5 };
    }
    launch() { row.mower = null; }
    detectEnemy(zombie) {
      if (Math.abs(zombie.worldPositionX - this.worldPositionX) <= 35) {
        if (row.mower) this.launch();
        zombie.meetMower(true);
      }
    }
  }
  class Zombie {
    constructor(handle, worldPositionX) {
      this.handle = handle;
      this.uuid = handle.id;
      this.worldPositionX = worldPositionX;
    }
    isAlive() { return this.handle.isAlive(); }
    meetMower() { game.kill(this.uuid); }
  }
  const near = new Zombie(game.add('zombie', 'mummy', 1, 2), 250);
  const far = new Zombie(game.add('zombie', 'mummy', 1, 4), 420);
  const Square = { SquareWidth: 80, getLane: lane => lane === 1 ? row : null, getSquareWorldPosition: () => ({ x: 100 }) };
  const engine = createEngine({ unsafe: { engine: {
    getCc: () => ({ director: {}, js: { getClassByName: name => ({ Square, LawnMower, 'Zombie Features': Zombie })[name] } }),
  } } });
  await engine.init();
  const mower = row.mower = new LawnMower();
  const messages = [];
  const a = new Authority({ ctx: game.ctx, engine, world: enableMowers(tables.world('egypt')), send: m => messages.push(m) });
  a.begin();
  mower.detectEnemy(near);
  mower.detectEnemy(far);
  await flush();
  const removed = messages.filter(m => m.k === M.REMOVED);
  assert.equal(removed.length, 1);
  assert.deepEqual([removed[0].effect, removed[0].position, removed[0].mower], ['mower', [1, 1.875], [1.5, true]]);
  assert.equal(far.isAlive(), true);
  a.sendSnapshot();
  assert.deepEqual(messages.at(-1).mowerFrames[1], [1.5, true]);
  a.stop();

  const local = row.mower = new LawnMower();
  const visuals = engine.replicaMowers();
  visuals.sync();
  visuals.impact(1, removed[0].mower);
  assert.equal(row.mower, null);
  assert.equal(local.worldPositionX, 220);
  visuals.sync([true, false], [null, [2.5, true]]);
  visuals.tick(.125);
  assert.equal(local.worldPositionX, 260);
  visuals.tick(.125);
  assert.equal(local.worldPositionX, 300);
  local.worldPositionX = far.worldPositionX;
  local.detectEnemy(far);
  assert.equal(far.isAlive(), true);
  visuals.close();
});

test('one energy buys three native potions of any kind, occupied cells do not spend a placement', async () => {
  const s = setup('dark', { zombies: ['dark'], items: ['potions'] });
  s.authority.begin();
  s.replica.begin();
  s.A.add('plant', 'sunflower', 1, 1);
  const place = async (option, col) => {
    const r = s.replica.command('useItem', 'potions', 1, col, option);
    await s.pump();
    return r;
  };
  assert.equal((await place('speed', 1)).reason, 'occupied');
  assert.equal(s.authority.econ.energy, 1);
  assert.equal((await place('speed', 0)).ok, true);
  assert.equal(s.authority.econ.energy, 0);
  assert.equal(s.replica.econ.remaining.potions, 2);
  assert.equal((await place('toughness', 0)).reason, 'occupied');
  assert.equal(s.replica.econ.remaining.potions, 2);
  assert.equal((await place('toughness', 2)).ok, true);
  assert.equal((await place('invisibility', 8)).ok, true);
  assert.equal(s.replica.econ.remaining, undefined);
  assert.equal((await place('speed', 3)).reason, 'cooldown');
  assert.equal(s.authority.econ.stats.itemsUsed, 1);
  await s.pump();
  for (const type of ['speed', 'toughness', 'invisibility']) {
    assert.equal(s.A.find('plant', 'zombiepotion_' + type).length, 1);
    assert.equal(s.R.find('plant', 'zombiepotion_' + type).length, 1);
  }
  s.A.kill(s.A.find('plant', 'zombiepotion_speed')[0].id, { team: 'zombie' });
  assert.equal(s.authority.econ.stats.plantsKilled, 0);
});

test('dinosaur summon: energy spent, replica gets a visual copy; no mower reward in shipped rules', async () => {
  const A = fakeGame(), R = fakeGame();
  let mowers = 5;
  const summoned = [];
  const engine = { forceWin: () => true, forceLose: () => true, mowerCount: () => mowers,
    spawnDinosaur: async (type, lane) => { summoned.push([type, lane]); return true; } };
  const toReplica = [];
  const authority = new Authority({ ctx: A.ctx, engine, world: tables.world('dino'), loadout: { zombies: ['dino'], items: ['dinosaur'] },
    send: m => toReplica.push(m) });
  const visuals = [];
  const replica = new Replica({ ctx: R.ctx, engine, send: m => authority.onCommand(m), onVisual: v => visuals.push(v) });
  authority.begin();
  replica.begin();
  for (let i = 0; i < 31; i++) A.tick(1);       // unlock the raptor (30s)
  authority.econ.energy = 3;
  await authority.onCommand({ k: M.CMD, seq: 1, op: 'useItem', id: 'dinosaur', option: 'raptor', lane: 3, col: null });
  assert.equal(authority.econ.energy, 2);
  const item = toReplica.find(m => m.k === M.ITEM);
  assert.deepEqual({ handler: item.handler, type: item.type, lane: item.lane }, { handler: 'dino', type: 'raptor', lane: 3 });
  replica.onMessage(item);
  await flush();
  assert.deepEqual(summoned, [['raptor', 3]]);                    // the real dinosaur, on the authority
  assert.deepEqual(visuals.map(v => [v.handler, v.type, v.lane]), [['dino', 'raptor', 3]]);   // the replica's copy goes to playVisual
  mowers = 4;
  A.tick(0.1);
  assert.equal(authority.econ.energy, 2);
  assert.ok(toReplica.filter(msg => msg.k === M.SNAP).every(msg => !('mowers' in msg)));
});

test('pirate cannon charges once and both players see the same five deck squares', async t => {
  const card = 'pirate_cannon';
  assert.deepEqual(tables.worlds.filter(w => w.items.some(i => i.id === card)).map(w => w.id), ['pirate']);

  const host = fakeGame(), client = fakeGame();
  const spawnClient = client.ctx.spawns.spawn;
  client.ctx.spawns.spawn = async request => {
    if (request.kind !== 'plant') return spawnClient(request);
    const { laneIndex, columnIndex } = request.at;
    return { ok: true, entities: [client.add(request.kind, request.type, laneIndex, columnIndex, 800)] };
  };
  const deck = [[0, 0], [1, 3], [2, 1], [3, 2], [4, 0]];
  const sent = [], hostImpacts = [], clientImpacts = [];
  const hostEngine = {
    ...fakeEngine(),
    cannonTargetAvailable: (lane, col) => col >= 4 || deck.some(([l, c]) => l === lane && c === col),
    playCannonImpact: (lane, col) => hostImpacts.push([lane, col]),
  };
  const clientEngine = { ...fakeEngine(), playCannonImpact: (lane, col) => clientImpacts.push([lane, col]) };
  const authority = new Authority({ ctx: host.ctx, engine: hostEngine, world: tables.world('pirate'),
    loadout: { zombies: ['pirate'] }, onVisual: msg => playItemVisual(hostEngine, msg),
    send: msg => sent.push(JSON.parse(JSON.stringify(msg))) });
  const replica = new Replica({ ctx: client.ctx, engine: clientEngine, send() {},
    onVisual: msg => playItemVisual(clientEngine, msg) });
  t.after(() => { authority.stop(); replica.stop(); });
  authority.begin();
  replica.begin();

  // Two plants share an eligible square. Other valid squares can be empty.
  const plants = ['peashooter', 'pumpkin'].map(type => host.add('plant', type, 1, 3, 800));
  const clientPlant = client.add('plant', 'peashooter', 1, 3, 800);
  const unaffected = [
    host.add('zombie', 'pirate', 1, 3, 800), host.add('armor', 'helmet', 1, 3, 800),
    host.add('plant', 'peashooter', 1, 2, 800), host.add('plant', 'peashooter', 1, 4, 800),
  ];
  const command = { k: M.CMD, op: 'useItem', id: card, lane: null, col: null };
  await authority.onCommand({ ...command, seq: 1 });
  assert.equal(sent.at(-1).reason, 'locked');
  for (let i = 0; i < 60; i++) host.tick(1);
  authority.econ.energy = 3;
  await authority.onCommand({ ...command, seq: 2 });
  assert.equal(sent.at(-1).ok, true);
  await authority.onCommand({ ...command, seq: 2 });  // retry after a missing ACK
  await authority.onCommand({ ...command, seq: 3 });
  assert.equal(sent.at(-1).reason, 'cooldown');
  assert.equal(authority.econ.cooldownLeft(card), 45);
  assert.equal(authority.econ.energy, 0);
  assert.equal(authority.econ.stats.itemsUsed, 1);

  const events = sent.filter(msg => msg.k === M.ITEM);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.handler, 'bombardment');
  assert.deepEqual([...event.cells].sort(), deck);
  assert.deepEqual(hostImpacts, event.cells);
  assert.deepEqual(plants.map(p => p.getHealth().current), [500, 500]);
  assert.ok(unaffected.every(h => h.getHealth().current === 800));
  replica.onMessage(event);
  replica.onMessage(event);
  await flush();
  assert.deepEqual(clientImpacts, event.cells);
  assert.equal(clientPlant.getHealth().current, 800);
  const snapshot = sent.find(msg => msg.k === M.SNAP && msg.frame > event.frame);
  assert.ok(snapshot);
  replica.onMessage(snapshot);
  await flush();
  for (const plant of plants) {
    assert.equal(replica.byRemote.get(plant.id).handle.getHealth().current, 500);
  }
});

test('pirate cannon samples without replacement and refunds if five tiles are unavailable', async t => {
  const game = fakeGame();
  const world = tables.world('pirate');
  const sent = [];
  const engine = { ...fakeEngine(), cannonTargetAvailable: lane => lane === 0 };
  const authority = new Authority({ ctx: game.ctx, engine, world, loadout: { zombies: ['pirate'] },
    send: msg => sent.push(msg) });
  t.after(() => authority.stop());
  authority.begin();
  for (let i = 0; i < 60; i++) game.tick(1);
  authority.econ.energy = 3;
  await authority.onCommand({ seq: 1, op: 'useItem', id: 'pirate_cannon' });
  assert.equal(sent.at(-1).reason, 'no-target');
  assert.equal(authority.econ.energy, 3);
  assert.ok(!sent.some(msg => msg.k === M.ITEM));
  assert.equal(authority.econ.cooldownLeft('pirate_cannon'), 0);

  engine.cannonTargetAvailable = () => true;
  authority.items.random = () => .99;
  await authority.onCommand({ seq: 2, op: 'useItem', id: 'pirate_cannon' });
  assert.equal(sent.at(-1).ok, true);
  assert.deepEqual(sent.find(msg => msg.k === M.ITEM).cells, [[4, 3], [4, 2], [4, 1], [4, 0], [3, 3]]);
});

test('repeat fog purchases add rightmost columns without charging above the limit', async t => {
  async function fogEngine(game) {
    const fogs = [];
    const square = {
      component: {}, getFogs: () => [...fogs],
      getFog: (l, c) => fogs.find(f => f.lIndex === l && f.cIndex === c),
      setFog(lIndex, cIndex, lifeCD, FogName) {
        const fog = { lIndex, cIndex, lifeCD, FogName };
        fogs.push(fog);
      },
    };
    const engine = createEngine({ ...game.ctx, unsafe: { engine: { getCc: () => ({ director: {},
      js: { getClassByName: name => name === 'Square' ? square : null } }) } } });
    await engine.init();
    return { engine, fogs };
  }

  const A = fakeGame(), R = fakeGame(), sent = [];
  const authoritySide = await fogEngine(A), mirrorSide = await fogEngine(R);
  const a = new Authority({ ctx: A.ctx, engine: authoritySide.engine, world: tables.world('dark'),
    loadout: { zombies: ['dark'] }, send: m => sent.push(JSON.parse(JSON.stringify(m))) });
  const replica = new Replica({ ctx: R.ctx, engine: mirrorSide.engine, send() {} });
  t.after(() => { a.stop(); replica.stop(); });
  a.begin();
  replica.begin();
  await a.onCommand({ seq: 1, id: 'fog', option: '6' });
  assert.equal(sent.at(-1).reason, 'bad-option');
  await a.onCommand({ seq: 2, id: 'fog', option: '5' });
  assert.equal(sent.at(-1).reason, 'energy');
  a.econ.energy = 5;
  let width = 0;
  for (const [index, added] of [1, 1, 2, 1].entries()) {
    await a.onCommand({ seq: index + 3, id: 'fog', option: String(added) });
    width += added;
    assert.equal(sent.at(-1).ok, true);
    assert.equal(a.econ.energy, 5 - width);
    const snapshot = sent.at(-2);
    const rows = snapshot.sceneItems.fog;
    assert.equal(rows.length, 5 * width);
    for (let lane = 0; lane < 5; lane++) {
      assert.deepEqual(rows.filter(row => row[0] === lane).map(row => row[1]).sort(),
        Array.from({ length: width }, (_, i) => 9 - width + i));
    }
    replica.onMessage(snapshot);
    assert.equal(replica.fogColumns, width);
    assert.deepEqual(mirrorSide.engine.fogSnapshot(), rows);
    assert.ok(mirrorSide.fogs.filter(f => f.lifeCD > 0).every(f => f.lifeCD === Infinity));
  }
  a.econ.energy = 5;
  await a.onCommand({ seq: 7, id: 'fog', option: '1' });
  assert.equal(sent.at(-1).reason, 'fog-limit');
  assert.equal(a.econ.energy, 5);
  assert.equal(a.econ.stats.itemsUsed, 4);
  a.sendSnapshot(true);
  replica.resume();
  replica.onMessage(sent.at(-1));
  assert.equal(replica.fogColumns, 5);
  assert.equal(mirrorSide.engine.fogSnapshot().length, 25);
});

test('the CLI plant bot sends fog coverage but refuses zombies whose native ability it cannot simulate', async t => {
  const world = tables.world('dark');
  const lawn = createBotLawn(world);
  const sent = [];
  const authority = new Authority({ ctx: lawn.ctx, engine: lawn.engine, world, botLawn: true,
    loadout: { zombies: ['dark_king', 'dark_juggler', 'dark'] }, send: msg => sent.push(msg) });
  authority.begin();
  t.after(() => authority.stop());
  for (let i = 0; i < 120; i++) lawn.step(1);
  const energy = authority.econ.energy;
  const brains = authority.econ.brains;
  for (const [seq, id] of ['dark_king', 'dark_juggler'].entries()) {
    await authority.onCommand({ seq: seq + 1, id, lane: 0, col: 8 });
    assert.equal(sent.at(-1).reason, 'native-zombie-required');
  }
  assert.equal(lawn.ctx.entities.list({ kind: 'zombie' }).length, 0);
  assert.equal(authority.econ.brains, brains);
  await authority.onCommand({ seq: 3, id: 'fog', option: '1' });
  await authority.onCommand({ seq: 4, id: 'fog', option: '1' });
  assert.equal(sent.at(-1).ok, true);
  assert.equal(authority.econ.energy, energy - 2);
  const snapshot = sent.at(-2);
  assert.equal(snapshot.botLawn, true);
  assert.equal(snapshot.sceneItems.fog.length, 10);
  assert.deepEqual(snapshot.sceneItems.fog.slice(0, 2), [[0, 7, null], [0, 8, null]]);
});

test('armoured zombie: replica spawns the native type, maps the zombie (not the armour), never dies from corrections', async () => {
  const armour = { mummy_armor1: 'mummy' };
  const s = setup('egypt', { zombies: ['mummy_armor1'] }, { authority: { armour }, replica: { armour } });
  s.authority.begin();
  s.replica.begin();
  const r = s.replica.command('placeZombie', 'mummy_armor1', 2, 8);
  await s.pump();
  assert.equal((await r).ok, true);
  assert.deepEqual(s.R.spawned, ['mummy_armor1']);                 // same native type, not the base 'mummy'
  const remote = s.A.find('zombie')[0];
  // the armour wears down a little faster on the authority than on the replica, many snapshots in a row
  for (let i = 0; i < 8; i++) {
    remote.hp -= 40;
    s.A.interval();
    s.advance(250);
    await s.pump();
  }
  const local = s.R.find('zombie');
  assert.equal(local.length, 1);
  assert.equal(local[0].hp, remote.hp);                              // corrected, still alive
  assert.deepEqual(s.R.spawned, ['mummy_armor1']);                 // no death/respawn loop
});

test('a knight helmet replaces old armor and keeps its own health on the replica', async t => {
  const disposed = [];
  const added = [];
  let loadHelmet;
  let loads = 0;
  const factory = {
    armorEnum: { dark_armor3: 39 },
    armors: { getArmor(type) {
      assert.equal(type, 'dark_armor3');
      loads++;
      return new Promise(resolve => { loadHelmet = resolve; });
    } },
  };
  const previousSystem = globalThis.System;
  globalThis.System = { get(name) {
    if (name.endsWith('/Armors.ts')) return factory;
    if (name.endsWith('/NodePools.ts')) return { destroyPooly: node => disposed.push(node) };
  } };
  t.after(() => { globalThis.System = previousSystem; });

  const cap = { ID: 38, health: 150 };
  const makeHelmet = () => ({
    node: {}, health: 1600, initialize(id, owner) { this.ID = id; this.owner = owner; },
    setDisplay() { this.refreshed = true; },
  });
  const socket = {};
  const zombie = {
    armors: [cap], node: { isValid: true }, isAlive: () => true,
    throwAllArmors() { this.armors.length = 0; },
    throwArmor(armor) { this.armors.splice(this.armors.indexOf(armor), 1); },
    armorParent: () => socket, onArmorAdded: id => added.push(id),
  };
  const mirror = mirrorKnightHelmet(zombie, assert.fail);
  const replica = new Replica({ ctx: {}, send() {} });
  let bodyHp = 190;
  const damage = [];
  const handle = {
    snapshot: () => ({ health: { totalCurrent: bodyHp + zombie.armors.reduce((sum, armor) => sum + armor.health, 0) } }),
    damage: (amount, opts) => { damage.push(opts); bodyHp -= amount; },
    heal: amount => { bodyHp += amount; },
  };
  const entry = { handle, motion: { syncKnightHelmet: mirror.sync, applyHealth: update => update() } };
  const publish = (hp, knightHp) => {
    const tuple = packEntity({ id: 'z:1', kind: 'zombie', type: 'dark_armor2', lane: 2, hp, boardX: 8, knightHp });
    replica.correct(entry, unpackEntity(tuple));
  };

  assert.equal(knightHelmetHealth(zombie), 0);
  publish(1790, 1600);
  publish(1000, 850);
  assert.equal(loads, 1);
  assert.equal(bodyHp, 190);  // Aggregate health is meaningless until the new armor is attached.
  const helmet = makeHelmet();
  loadHelmet({ id: 39, armor: helmet });
  await flush();
  assert.deepEqual(zombie.armors, [helmet]);
  assert.equal(helmet.node.parent, socket);
  assert.equal(helmet.owner, zombie);
  assert.equal(helmet.refreshed, true);
  assert.equal(helmet.hurting, 25);
  assert.deepEqual(added, [39]);
  assert.equal(knightHelmetHealth(zombie), 850);

  publish(970, 850);
  assert.equal(bodyHp, 120);
  assert.equal(damage[0].armorProtection, false);
  publish(120, 0);
  assert.equal(knightHelmetHealth(zombie), 0);
  assert.deepEqual(disposed, [helmet.node]);

  publish(1720, 1600);
  const late = makeHelmet();
  mirror.close();
  loadHelmet({ id: 39, armor: late });
  await flush();
  assert.deepEqual(disposed, [helmet.node, late.node]);
  assert.deepEqual(zombie.armors, []);
});

test('an authority without health data (the bot) never changes the replica zombies health', async () => {
  const armour = { mummy_armor1: 'mummy' };
  const s = setup('egypt', { zombies: ['mummy_armor1'] }, { authority: { noHealth: true }, replica: { armour } });
  s.authority.begin();
  s.replica.begin();
  const r = s.replica.command('placeZombie', 'mummy_armor1', 1, 8);
  await s.pump();
  assert.equal((await r).ok, true);
  for (let i = 0; i < 5; i++) { s.A.interval(); s.advance(250); await s.pump(); }
  const local = s.R.find('zombie');
  assert.equal(local.length, 1);
  assert.equal(local[0].hp, 560);                                     // armour intact
});

test('egypt sandstorm: up to 3 rightmost zombies of the lane go to column 3, health kept; empty lane refunds', async () => {
  const s = setup('egypt', { zombies: ['mummy'], items: ['sandstorm'] });
  const visuals = [];
  s.authority.onVisual = v => visuals.push(v);
  s.authority.begin();
  s.replica.begin();
  for (let i = 0; i < 31; i++) s.A.tick(1);         // unlock (30s)
  s.authority.econ.energy = 5;
  const ids = [8, 7, 6, 5, 2].map(col => s.A.add('zombie', 'mummy', 2, col, 100).id);
  s.A.ents.get(ids[0]).hp = 40;                     // damaged zombie keeps its health
  s.A.add('zombie', 'mummy', 1, 8);                 // other lane: untouched
  const r = s.replica.command('useItem', 'sandstorm', 2, null);
  await s.pump();
  assert.equal((await r).ok, true);
  assert.deepEqual(ids.map(id => s.A.ents.get(id).col), [3, 3, 3, 5, 2]);
  assert.equal(s.A.ents.get(ids[0]).hp, 40);
  assert.equal(s.A.find('zombie').find(z => z.lane === 1).col, 8);
  assert.equal(s.authority.econ.energy, 3);
  assert.deepEqual(visuals.map(v => [v.handler, v.lane, v.to]), [['sandstorm', 2, 3]]);
  // a lane without zombies right of column 3: refused, nothing spent
  s.authority.econ.readyAt.clear();
  const empty = s.replica.command('useItem', 'sandstorm', 4, null);
  await s.pump();
  assert.equal((await empty).reason, 'no-target');
  assert.equal(s.authority.econ.energy, 3);
});

test('sandstorm moves a generic GP-Next entity by its native component ID and rejects a failed move', async () => {
  const zombie = {
    uuid: 'Comp.80', worldPositionX: 640, health: 190,
    isAlive: () => true,
    judgeInLnC() { this.col = this.worldPositionX / 80; },
    col: 8,
  };
  const square = {
    getLane: lane => ({ zombiePool: () => lane === 2 ? [zombie] : [] }),
    getSquareWorldPosition: (_lane, col) => ({ x: col * 80 }),
  };
  const engine = createEngine({ unsafe: { engine: {
    getCc: () => ({ director: {}, js: { getClassByName: name => name === 'Square' ? square : null } }),
  } } });
  await engine.init();
  let id = zombie.uuid;
  const handle = {
    isAlive: zombie.isAlive,
    snapshot: () => ({ id, kind: 'entity', laneIndex: 2, columnIndex: zombie.col }),
    moveToCell: () => false,
  };
  const ctx = { entities: { list: () => [handle] } };
  const items = new SceneItems({ ctx, engine, stepMs: 0 });
  const result = await items.sandstorm({ param: 3 }, 2);
  assert.deepEqual(result, { ok: true, moved: 1 });
  assert.equal(zombie.col, 3);
  assert.equal(zombie.health, 190);
  zombie.worldPositionX = 640;
  zombie.judgeInLnC();
  id = 'Comp.missing';
  assert.deepEqual(await items.sandstorm({ param: 3 }, 2), { ok: false, reason: 'spawn-failed' });
});

test('egypt raise dead: 3 tombs right of column 3 then a zombie from each (fallback path), tombs mirrored', async () => {
  const s = setup('egypt', { zombies: ['mummy'], items: ['raise_dead'] });
  s.authority.begin();
  s.replica.begin();
  for (let i = 0; i < 61; i++) s.A.tick(1);         // unlock (60s)
  s.authority.econ.energy = 5;
  s.A.add('plant', 'peashooter', 0, 4);             // occupied cell is avoided
  const r = s.replica.command('useItem', 'raise_dead', 0, null);
  await s.pump();
  assert.equal((await r).ok, true);
  const tombs = s.A.find('tomb', 'gravestone_egypt');
  assert.equal(tombs.length, 3);
  for (const t of tombs) { assert.ok(t.col >= 4 && t.col <= 8); assert.ok(!(t.lane === 0 && t.col === 4)); }
  const raised = s.A.find('zombie');
  assert.equal(raised.length, 3);
  for (const z of raised) assert.ok(tombs.some(t => t.lane === z.lane && t.col === z.col));
  assert.equal(s.authority.econ.energy, 2);
  s.A.interval();
  await s.pump();
  assert.equal(s.R.find('tomb', 'gravestone_egypt').length, 3);
});

test('egypt raise dead fills only missing native spawns and raises existing Egyptian tombs', async () => {
  const s = setup('egypt', { zombies: ['mummy'], items: ['raise_dead'] });
  const sceneItems = s.authority.items;
  s.A.add('tomb', 'gravestone_egypt', 0, 1);
  s.A.add('tomb', 'gravestone_dark', 1, 1);
  sceneItems.engine.spawnGravestones = async ([cell], type) => s.A.add('tomb', type, cell.lane, cell.col);
  sceneItems.engine.raiseDead = async (type, zombies) => {
    assert.equal(type, 'gravestone_egypt');
    assert.equal(zombies.length, 4);
    s.A.add('zombie', zombies[0], 0, 1);
  };
  const result = await sceneItems.use(s.authority.world.items.find(item => item.id === 'raise_dead'), 0, null, 60);
  assert.equal(result.ok, true);
  assert.equal(s.A.find('tomb', 'gravestone_egypt').length, 4);
  assert.equal(s.A.find('zombie').length, 4);
  assert.equal(s.A.find('zombie').filter(z => z.lane === 0 && z.col === 1).length, 1);
  assert.ok(!s.A.find('zombie').some(z => z.lane === 1 && z.col === 1));
});

test('authority publishes queried entity kinds and mirrors native graves missing from the GP-Next tomb query', async () => {
  const s = setup('egypt', { zombies: ['mummy'], items: ['raise_dead'] });
  const entities = s.A.ctx.entities;
  const list = entities.list;
  const listWithGenericSnapshots = query => list(query).map(handle => ({
    ...handle,
    snapshot: () => ({ ...handle.snapshot(), kind: 'entity' }),
  }));
  entities.list = listWithGenericSnapshots;
  s.authority.engine.listTombs = () => [{ id: 'native-tomb', laneIndex: 2, columnIndex: 5 }];
  s.A.add('plant', 'peashooter', 1, 2);
  s.A.add('zombie', 'mummy', 2, 6);
  s.replica.begin();
  s.authority.begin();
  await s.pump();
  assert.equal(s.R.find('plant', 'peashooter').length, 1);
  assert.equal(s.R.find('zombie', 'mummy').length, 1);
  assert.equal(s.R.find('tomb', 'gravestone_egypt').length, 1);
});

test('off-board column falls back when the game refuses it', async () => {
  const s = setup('egypt', undefined, { authority: { maxCol: 8 } });
  s.authority.begin();
  s.replica.begin();
  const r = s.replica.command('placeZombie', 'mummy', 3, 10);
  await s.pump();
  assert.equal((await r).ok, true);
  assert.equal(s.A.find('zombie')[0].col, 8);
});

test('refused spawn refunds brains', async () => {
  const s = setup('egypt', undefined, { authority: { knownTypes: new Set() } });
  s.authority.begin();
  s.replica.begin();
  const r = s.replica.command('placeZombie', 'mummy', 3, 9);
  await s.pump();
  assert.equal((await r).reason, 'spawn-failed');
  assert.equal(s.authority.econ.brains, 150);
  assert.equal(s.authority.econ.cooldownLeft('mummy'), 0);
});

test('plant side wins when the timer runs out; zombie side wins on house', async () => {
  const s = setup();
  s.authority.begin();
  s.A.add('zombie', 'mummy', 0, 6);
  for (let i = 0; i < 481; i++) s.A.tick(1);
  assert.equal(s.ended().winner, 'plant');
  assert.equal(s.ended().reason, 'timer');
  assert.ok(s.toReplica.some(m => m.k === M.END && m.winner === 'plant'));
  assert.equal(s.A.find('zombie').length, 0);   // leftover zombies cleared

  const t = setup();
  t.authority.begin();
  t.A.setState({ phase: 'lost', outcome: 'lost' });
  assert.equal(t.ended().winner, 'zombie');
  assert.equal(t.ended().reason, 'house');
});

test('failed native potion and dinosaur effects refund the cost', async () => {
  const s = setup('dark', { zombies: ['dark'], items: ['potions'] }, { authority: { knownTypes: new Set(['dark']) } });
  s.authority.begin();
  s.replica.begin();
  s.authority.econ.energy = 5;
  const r = s.replica.command('useItem', 'potions', 1, 5, 'speed');
  await s.pump();
  assert.equal((await r).reason, 'spawn-failed');
  assert.equal(s.authority.econ.energy, 5);
  assert.equal(s.authority.econ.state().remaining, undefined);

  const d = setup('dino', { zombies: ['dino'], items: ['dinosaur'] });
  d.authority.begin();
  d.replica.begin();
  d.authority.econ.energy = 3;
  for (let i = 0; i < 31; i++) d.A.tick(1);
  const res = d.replica.command('useItem', 'dinosaur', 2, null, 'raptor');
  await d.pump();
  assert.equal((await res).reason, 'unsupported');
  assert.ok(d.authority.econ.energy >= 3);     // refunded (plus passive)
});
