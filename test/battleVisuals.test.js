import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { NativeHud } from '../mod/src/game/nativeHud.js';
import { LevelLauncher, ROLE_LAWN, ROLE_REPLICA } from '../mod/src/game/level.js';
import { NativeLawn } from '../mod/src/game/nativeLawn.js';
import { createEngine } from '../mod/src/game/engine.js';
import { PVP_FOG, watchFogTargets, lightenReplicaFog } from '../mod/src/game/nativeFog.js';
import { watchProjectiles, mirrorProjectiles } from '../mod/src/game/nativeProjectiles.js';
import { Replica } from '../mod/src/game/replica.js';
import { M } from '../shared/protocol.js';
import { fakeGame, flush } from './fakeGame.js';

function useModules(t, modules) {
  const previous = globalThis.System;
  globalThis.System = { get: path => modules[path.split('/').at(-1)] };
  t.after(() => { globalThis.System = previous; });
}

test('only zombie levels get five native energy slots regardless of plant-food upgrades', async t => {
  const LevelPlay = {};
  class PlantFoodCount {
    onLoad() { this.maxCount = LevelPlay.BasePFSlotcount; }
    setPlantFoodNum(n) { this.count = Math.min(n, this.maxCount); }
  }
  useModules(t, { 'PlantFoodCount.ts': { PlantFoodCount }, 'levelController.ts': { LevelPlay } });
  const original = PlantFoodCount.prototype.onLoad;
  const world = { id: 'egypt', rules: {}, zombies: [], resource: { max: 5 } };
  let loaded, meter;
  const ctx = { levels: { onLevelLoaded(cb) { loaded = cb; return () => {}; } } };
  const engine = {
    async startCustomLevel() {
      meter = new PlantFoodCount();
      meter.onLoad();
      loaded();
      return { ok: true };
    },
  };
  const launcher = new LevelLauncher({ ctx, engine });
  for (const unlocked of [3, 4, 5]) {
    LevelPlay.BasePFSlotcount = unlocked;
    for (const role of [ROLE_REPLICA, ROLE_LAWN]) {
      launcher.prepare(world, role);
      await launcher.launch();
      meter.setPlantFoodNum(5);
      assert.equal(meter.count, role === ROLE_REPLICA ? 5 : unlocked);
      assert.equal(LevelPlay.BasePFSlotcount, unlocked);
      assert.equal(PlantFoodCount.prototype.onLoad, original);
      launcher.restore();
    }
  }
});

test('a failed level or meter load restores the native slot count and constructor hook', async t => {
  const LevelPlay = { BasePFSlotcount: 3 };
  class PlantFoodCount {
    onLoad() { throw new Error('meter failed'); }
  }
  useModules(t, { 'PlantFoodCount.ts': { PlantFoodCount }, 'levelController.ts': { LevelPlay } });
  const original = PlantFoodCount.prototype.onLoad;
  const ctx = { levels: { onLevelLoaded() { return () => {}; } } };
  for (const loadMeter of [false, true]) {
    const engine = { startCustomLevel() {
      if (loadMeter) new PlantFoodCount().onLoad();
      return { ok: false, reason: 'level failed' };
    } };
    const launcher = new LevelLauncher({ ctx, engine });
    launcher.prepare({ id: 'pirate', rules: {}, zombies: [], resource: { max: 5 } }, ROLE_REPLICA);
    await assert.rejects(launcher.launch(), loadMeter ? /meter failed/ : /level failed/);
    assert.equal(LevelPlay.BasePFSlotcount, 3);
    assert.equal(PlantFoodCount.prototype.onLoad, original);
  }
});

test('PvP hides the speed button on both sides and the native shortcut cannot toggle speed', t => {
  const speed = { gamingSpeed: 1.5 };
  useModules(t, { 'UI.ts': speed });
  const cc = { director: new EventEmitter(), Director: { EVENT_AFTER_UPDATE: 'frame' }, find() {} };
  for (const side of ['plant', 'zombie']) {
    const node = { active: true, isValid: true };
    const toggle = () => { speed.gamingSpeed = speed.gamingSpeed === 1 ? 1.5 : 1; };
    const ui = Object.assign(Object.create({ speedUp: toggle }), { s2xButton: { node } });
    const engine = { cc, findClass: () => ({ component: ui }), gamingSpeed: createEngine({}).gamingSpeed };
    const hud = new NativeHud({ engine, side });
    hud.attach();
    assert.equal(node.active, false);
    ui.speedUp();
    node.active = true;
    cc.director.emit('frame');
    assert.equal(node.active, false);
    assert.equal(speed.gamingSpeed, 1);
    hud.detach();
    assert.equal(ui.speedUp, toggle);
    assert.equal(Object.hasOwn(ui, 'speedUp'), false);
    assert.equal(cc.director.listenerCount('frame'), 0);
    ui.speedUp();
  }
});

test('dark fog filters ordinary lane and global searches without changing the combat pool', () => {
  const hidden = { inLnC: { lIndex: 2, cIndex: 7 } }, revealed = { lIndex: 3, cIndex: 7 };
  const zombies = [hidden, revealed];
  const fog = { FogName: PVP_FOG, lifeCD: Infinity };
  const square = { getFog: (l, c) => l === 2 && c === 7 ? fog : null };
  const pool = { pool: () => zombies, deleteZombie(z) { this.pool().splice(this.pool().indexOf(z), 1); } };
  class Lane { zombiePool() { return zombies.slice(); } }
  class Plant {}
  class Shooter extends Plant {
    detectEnemy() { return new Lane().zombiePool(); }
    getLobTarget() { return pool.pool()[0]; }
    detectEnemies() { throw new Error('interrupted'); }
    detectFoodEnemy() { return pool.pool(); }
  }
  const p = new Shooter(), original = p.detectEnemy;
  const restore = watchFogTargets(square, Plant, Lane, pool, [['Shooter.ts', { Shooter }]]);
  assert.deepEqual(p.detectEnemy(), [revealed]);
  assert.equal(p.getLobTarget(), revealed);
  assert.equal(p.detectFoodEnemy(), zombies);
  p.fooding = true;
  assert.equal(p.getLobTarget(), hidden);
  p.fooding = false;
  assert.throws(() => p.detectEnemies(), /interrupted/);
  assert.equal(pool.pool(), zombies);
  assert.equal(new Lane().zombiePool().length, 2);
  hidden.inLnC.cIndex = 6;
  assert.equal(p.getLobTarget(), hidden);
  hidden.inLnC.cIndex = 7;
  fog.lifeCD = 0;
  assert.equal(p.getLobTarget(), hidden);
  restore();
  assert.equal(p.detectEnemy, original);
});

test('a fog gap behind a covered tile and the off-board spawn area stay hidden on that lane', () => {
  const fog = { FogName: PVP_FOG, lifeCD: Infinity };
  const front = { lIndex: 1, cIndex: 5 }, inside = { lIndex: 1, cIndex: 6 };
  const gap = { lIndex: 1, cIndex: 8 }, spawning = { lIndex: 1, cIndex: 9 };
  const outside = { lIndex: 1, cIndexReal: 10 }, neighbor = { lIndex: 2, cIndex: 9 };
  const zombies = [front, inside, gap, spawning, outside, neighbor];
  const square = { ColumnCount: 9, getFog: (l, c) => l === 1 && c === 6 ? fog : null };
  const pool = { pool: () => zombies };
  class Lane { zombiePool() { return zombies; } }
  class Plant {
    detectEnemy() { return new Lane().zombiePool(); }
    getTargets() { return pool.pool(); }
  }
  const shooter = new Plant();
  const off = watchFogTargets(square, Plant, Lane, pool);
  assert.deepEqual(shooter.detectEnemy(), [front, neighbor]);
  assert.deepEqual(shooter.getTargets(), [front, neighbor]);
  assert.equal(pool.pool(), zombies);
  shooter.fooding = true;
  assert.equal(shooter.getTargets(), zombies);
  shooter.fooding = false;
  fog.lifeCD = 0;
  assert.deepEqual(shooter.detectEnemy(), zombies);
  off();
});

test('the shared LnCRight cell uses each spawning zombie’s own lane for fog', t => {
  const right = { lIndex: -2, cIndex: 9 };
  const hidden = { inLnC: right, lIndex: 0, lIndexReal: 1 };
  const visible = { inLnC: right, lIndex: 1, lIndexReal: 0 };
  const fallback = { inLnC: right, lIndex: -2, lIndexReal: 5 };
  const pastEnd = { inLnC: { lIndex: 6, cIndex: 9 }, lIndex: 5 };
  const onBoard = { inLnC: { lIndex: 1, cIndex: 8 }, lIndex: 0 };
  const zombies = [hidden, visible, fallback, pastEnd, onBoard];
  const fog = { FogName: PVP_FOG, lifeCD: Infinity };
  const square = { LaneCount: 6, ColumnCount: 9, getFog(lane, col) {
    assert.ok(lane >= 0 && lane < this.LaneCount);
    return (lane === 0 || lane === 5) && col === 7 ? fog : null;
  } };
  const pool = { pool: () => zombies };
  class Lane { zombiePool() { return zombies; } }
  class Plant {
    detectEnemy() { return new Lane().zombiePool(); }
    getTargets() { return pool.pool(); }
  }
  t.after(watchFogTargets(square, Plant, Lane, pool));
  const shooter = new Plant();
  assert.deepEqual(shooter.detectEnemy(), [visible, onBoard]);
  assert.deepEqual(shooter.getTargets(), [visible, onBoard]);
  fog.lifeCD = 0;
  assert.deepEqual(shooter.getTargets(), zombies);
});

test('native Blover light reveals only the covered fog tiles and restores concealment as it shrinks', async t => {
  class Fog { shouldAlpha() { return 1; } }
  class Plant { detectEnemy() { return new Lane().zombiePool(); } }
  const near = { lIndex: 2, cIndex: 7 }, far = { lIndex: 2, cIndex: 8 };
  const behind = { inLnC: { lIndex: -2, cIndex: 9 }, lIndex: 2 };
  class Lane { zombiePool() { return [near, far, behind]; } }
  const light = { x: -5 * 68, y: 0, currentRadius: 0, radius: 1000, currentAlpha: 1, lifeCD: 15 };
  const node = { activeInHierarchy: true, getComponent: name => name === 'FogLight' ? light : null };
  async function lawn(children) {
    const tiles = [];
    const Square = {
      component: { fogLightLayer: { children } },
      getFogs: () => tiles,
      getFog: (l, c) => tiles.find(f => f.lIndex === l && f.cIndex === c),
      setFog(lIndex, cIndex) {
        const fog = Object.assign(new Fog(), { lIndex, cIndex, node: { worldPosition: { x: cIndex * 68, y: 0 } } });
        tiles.push(fog);
        return fog;
      },
    };
    const cc = { director: {}, js: { getClassByName: name => ({ Square, Fog, Plant, Lane })[name] } };
    const engine = createEngine({ unsafe: { engine: { getCc: () => cc } } });
    await engine.init();
    return { engine, tiles };
  }
  const stale = { getComponent() { throw new Error('light recycled'); } };
  const source = await lawn([stale, node]), mirror = await lawn([]);
  const off = source.engine.watchFogTargets();
  const replica = new Replica({ ctx: fakeGame().ctx, engine: mirror.engine, send() {} });
  t.after(() => { replica.stop(); off(); });
  replica.begin();
  source.engine.syncFog([[2, 7, null], [2, 8, null]]);
  const shooter = new Plant();
  function check(targets, alphas) {
    assert.deepEqual(shooter.detectEnemy(), targets);
    replica.onMessage({ k: M.SNAP, ents: [], sceneItems: { fog: source.engine.fogSnapshot() } });
    assert.equal(replica.fogColumns, 2);
    assert.deepEqual(mirror.tiles.map(fog => fog.shouldAlpha()), alphas);
    assert.ok(source.tiles.every(fog => fog.lifeCD === Infinity));
  }
  check([], [.25, .25]);
  light.currentRadius = 850;
  check([near], [0, .25]);
  light.currentRadius = 1000;
  check([near, far, behind], [0, 0]);
  // A local light on the far tile doesn't grant sight through fog in front.
  light.x = 8 * 68;
  light.currentRadius = 40;
  check([], [.25, 0]);
  light.x = -5 * 68;
  light.currentRadius = 500;
  check([], [.25, .25]);
  light.currentRadius = 1000;
  node.activeInHierarchy = false;
  check([], [.25, .25]);
  node.activeInHierarchy = true;
  light.lifeCD = 0;
  check([], [.25, .25]);
});

test('fog covers base plant selectors even with incomplete SystemJS exports', () => {
  const zombies = [{ lIndex: 0, cIndex: 8 }];
  const square = { getFog: () => ({ FogName: PVP_FOG, lifeCD: 2 }) };
  class Lane { zombiePool() { return zombies; } }
  class Plant { haveEnemy() { return new Lane().zombiePool().length > 0; } }
  class Shooter extends Plant { getTarget() { return new Lane().zombiePool()[0]; } }
  const modules = [
    ['missing.ts', null], ['bad.ts', new Proxy({}, { ownKeys() { throw Error('bad module'); } })],
    ['plant.ts', { get loading() { throw Error('not ready'); }, Shooter }],
  ];
  const restore = watchFogTargets(square, Plant, Lane, null, modules);
  const shooter = new Shooter();
  assert.equal(new Plant().haveEnemy(), false);
  assert.equal(shooter.haveEnemy(), false);
  assert.equal(shooter.getTarget(), undefined);
  restore();
  assert.equal(shooter.haveEnemy(), true);
  assert.equal(shooter.getTarget(), zombies[0]);
});

test('partial fog setup rolls back global hooks and a failing projectile cleanup cannot stop lawn teardown', () => {
  const { ctx } = fakeGame();
  const messages = [], logs = [];
  const pool = { pool() { return []; } };
  class Lane { zombiePool() { return []; } }
  class Plant { haveEnemy() { return false; } }
  const original = [pool.pool, Lane.prototype.zombiePool, Plant.prototype.haveEnemy];
  const broken = new Proxy(Object.create(Plant.prototype), { ownKeys() { throw Error('broken prototype'); } });
  const engine = {
    watchFogTargets: () => watchFogTargets({ getFog() {} }, Plant, Lane, pool, [['bad.ts', { Bad: { prototype: broken } }]]),
    watchProjectiles: () => ({ snapshot: () => [], close() { throw Error('broken close'); } }),
  };
  const lawn = new NativeLawn({ ctx, engine, world: { id: 'dark', items: [], rules: {} },
    send: m => messages.push(m), log: message => logs.push(message) });
  lawn.begin();
  assert.ok(messages.some(m => m.event === 'ready'));
  assert.ok(messages.some(m => m.k === M.SNAP));
  assert.deepEqual([pool.pool, Lane.prototype.zombiePool, Plant.prototype.haveEnemy], original);
  let released = false;
  lawn.offs.push(() => { released = true; });
  lawn.stop();
  assert.ok(released);
  assert.equal(lawn.projectiles, null);
  assert.ok(logs.some(message => message.includes('broken prototype')));
  assert.ok(logs.some(message => message.includes('broken close')));
});

test('replica retries missing or failed fog patches and cleans up independent adapters after errors', () => {
  const { ctx } = fakeGame();
  const logs = [];
  let attempts = 0, synced = 0, cleaned = 0;
  class Fog {}
  const engine = {
    lightenReplicaFog() {
      attempts++;
      if (attempts === 1) throw Error('not loaded');
      return lightenReplicaFog(attempts === 2 ? undefined : Fog);
    },
    syncFog() { synced++; },
    mirrorProjectiles: () => ({ sync() {}, close() { cleaned++; throw Error('projectiles'); } }),
  };
  const replica = new Replica({ ctx, engine, send() {}, log: s => logs.push(s) });
  replica.begin();
  const snapshot = { sceneItems: { fog: [[1, 8, null]] }, projectiles: [], ents: [] };
  for (let i = 0; i < 3; i++) replica.onSnapshot(snapshot);
  Fog.prototype.shouldAlpha = () => 1;
  replica.onSnapshot(snapshot);
  replica.onSnapshot(snapshot);
  assert.equal(synced, 5);
  assert.equal(attempts, 4);
  const fog = Object.assign(new Fog(), { FogName: PVP_FOG });
  assert.equal(fog.shouldAlpha(), .25);
  const restore = replica.restoreFog;
  replica.restoreFog = () => { restore(); throw Error('restore'); };
  const command = replica.command('place', 'mummy', 0, 8);
  replica.stop();
  assert.equal(fog.shouldAlpha(), 1);
  assert.equal(cleaned, 1);
  assert.equal(replica.restoreFog, null);
  assert.equal(replica.projectiles, null);
  assert.equal(replica.waiting.size, 0);
  assert.ok(logs.some(message => message.includes('restore')));
  assert.ok(logs.some(message => message.includes('projectiles')));
  return command.then(result => assert.equal(result.reason, 'match-over'));
});

test('only replica PvP fog is lightened and its lifetime is untouched', () => {
  class Fog { shouldAlpha() { return Math.min(1, this.lifeCD / 10); } }
  const tile = Object.assign(new Fog(), { FogName: PVP_FOG, lifeCD: Infinity });
  const other = Object.assign(new Fog(), { FogName: 'LevelFog', lifeCD: Infinity });
  const restore = lightenReplicaFog(Fog);
  assert.equal(tile.shouldAlpha(), .25);
  assert.equal(other.shouldAlpha(), 1);
  assert.equal(tile.lifeCD, Infinity);
  tile.lifeCD = 1;
  assert.equal(tile.shouldAlpha(), .1);
  restore();
  tile.lifeCD = 50;
  assert.equal(tile.shouldAlpha(), 1);
});

test('SPAWNED suppresses plant logic before SNAP without animation, controller or projectile support', async t => {
  const game = fakeGame();
  let shots = 0;
  class Plant {
    specialPlantUpdate() { shots++; }
    specialPlantUpdateForce() { shots++; }
    specialPlantUpdateIgnoredLogic() { shots++; }
    animationListener() { shots++; }
  }
  const plant = Object.assign(new Plant(), { uuid: 'e1', node: { isValid: true } });
  useModules(t, { 'CharacterManager.ts': { PlantPool: { cm: {}, pool: () => [plant] } } });
  const replica = new Replica({ ctx: game.ctx, engine: createEngine({}), send() {} });
  t.after(() => replica.stop());
  replica.begin();
  replica.onMessage({ k: M.SPAWNED, e: ['p:1', 'plant', 'peashooter', 2, 3, 0, 100] });
  await flush();
  plant.specialPlantUpdate();
  plant.specialPlantUpdateIgnoredLogic();
  plant.specialPlantUpdateForce();
  plant.animationListener();
  assert.equal(shots, 0);
  plant.anmControl = { timeScale: .75 };
  game.tick(.1);
  plant.animationListener();
  assert.equal(shots, 0);
  plant.anmControl.db = {};
  game.tick(.1);
  assert.equal(plant.anmControl.timeScale, 1);
  replica.onMessage({ k: M.REMOVED, id: 'p:1' });
  assert.equal(plant.anmControl.timeScale, .75);
  assert.equal(Object.hasOwn(plant, 'animationListener'), false);
  plant.animationListener();
  plant.specialPlantUpdate();
  assert.equal(shots, 2);
});

test('a late native plant is guarded before the first attack event even if the handle snapshot failed', async t => {
  const game = fakeGame();
  let available = false, shots = 0, played = false;
  const plant = { uuid: 'e1', animationListener() { shots++; } };
  useModules(t, { 'CharacterManager.ts': { PlantPool: { cm: {}, pool: () => available ? [plant] : [] } } });
  const engine = createEngine({});
  engine.syncPlantAnimation = () => { played = true; plant.animationListener(); };
  const replica = new Replica({ ctx: game.ctx, engine, send() {} });
  t.after(() => replica.stop());
  const spawn = game.ctx.spawns.spawn;
  game.ctx.spawns.spawn = async options => {
    const result = await spawn(options);
    result.entities[0].snapshot = () => { throw Error('not ready'); };
    return result;
  };
  replica.begin();
  await replica.ensure({ id: 'p:2', kind: 'plant', type: 'peashooter', lane: 2, col: 3 });
  available = true;
  replica.onMessage({ k: M.ANIMATION, id: 'p:2', animation: ['Shoot', 4, 1, 0, 1] });
  assert.ok(played);
  assert.equal(shots, 0);
});

test('native plant snapshots, attack events and replay use the plant controller and suppress duplicate shots', async t => {
  const animation = { animationNames: ['Idle', 'Shoot'], lastAnimationState: { name: 'Idle', currentTime: 0, totalTime: 1 } };
  const db = Object.assign(new EventEmitter(), {
    armature: () => ({ animation }), timeScale: 1,
    addEventListener: EventEmitter.prototype.on, removeEventListener: EventEmitter.prototype.off,
  });
  let shots = 0;
  const plant = {
    uuid: 'e1', body: {}, db, node: { isValid: true }, animationListener() { shots++; }, specialPlantUpdate() { shots++; },
    anmControl: {
      db, bodyPartsDB: [db], timeScale: 1,
      fixTimeScale() { db.timeScale = this.timeScale; },
      playAnimation(name, playTimes, fade, speed) {
        animation.lastAnimationState = { name, playTimes, currentTime: 0, totalTime: 2 };
        this.timeScale = db.timeScale = speed;
      },
    },
  };
  useModules(t, { 'CharacterManager.ts': { PlantPool: { cm: {}, pool: () => [plant] } } });
  const engine = createEngine({});
  assert.equal(engine.plantAnimation('e1')[0], 'Idle');
  const actions = [];
  const off = engine.watchPlantAnimation('e1', a => actions.push(a));
  plant.anmControl.playAnimation('Shoot', 1, 0, .8);
  db.emit('start', { animationState: animation.lastAnimationState });
  assert.equal(actions[0][0], 'Shoot');
  assert.equal(actions[0][4], .8);
  off();
  assert.equal(db.listenerCount('start'), 0);
  const tracking = engine.trackReplicaPlant('e1');
  engine.syncPlantAnimation('e1', ['Shoot', 42, 1, .6, .8], .5);
  assert.equal(animation.lastAnimationState.currentTime, 1.2);
  assert.equal(db.timeScale, .4);
  tracking.speed(0);
  assert.equal(db.timeScale, 0);
  plant.specialPlantUpdate();
  plant.animationListener();
  assert.equal(shots, 0);
  tracking.close();
  plant.animationListener();
  assert.equal(shots, 1);
});

test('the desktop cc registry renders pea snapshots without cc.dragonBones and retries an unavailable prefab', async t => {
  const children = [], logs = [];
  class Display { playAnimation(name) { this.animation = name; } }
  class Node {
    isValid = true;
    addComponent(type) {
      if (type === 'cc.UITransform') return {};
      assert.equal(type, Display);
      return this.display = new Display();
    }
    setWorldPosition(x, y) { this.position = [x, y]; }
    setScale() {}
    destroy() { this.isValid = false; }
  }
  const layer = { isValid: true, layer: 42, addChild(node) { node.parent = this; children.push(node); } };
  const Square = { SquareWidth: 68, SquareHeight: 78, getLane: () => ({ prjLayer: layer }),
    getSquareWorldPosition: () => ({ x: 0, y: 0 }) };
  const classes = { Square, 'dragonBones.ArmatureDisplay': Display };
  const cc = { director: {}, Node, js: { getClassByName: name => classes[name] } };
  let loads = 0;
  const prefab = { name: 'Pea0PRJ', data: { getComponent: type => type === Display &&
    { dragonAsset: {}, dragonAtlasAsset: {}, armatureName: 'pea0' } } };
  const projectileRes = { res: { PrjFeatures: [{ RES: 'Pea0', CODENAME: 'pea' }] },
    loadProjectile: async () => ++loads === 1 ? undefined : prefab };
  useModules(t, { 'Projectiles.ts': { projectileRes } });
  const game = fakeGame();
  const engine = createEngine({ unsafe: { engine: { getCc: () => cc } } }, line => logs.push(line));
  await engine.init();
  const replica = new Replica({ ctx: game.ctx, engine, send() {} });
  t.after(() => replica.stop());
  replica.begin();
  const packet = { k: M.SNAP, ents: [], projectiles: [[85, 'pea', 2, 3.358, -.018, 0, .42, .42, 'Idle']] };
  replica.onMessage(packet);
  await flush();
  assert.equal(logs.length, 1);
  replica.onMessage(packet);
  await flush();
  assert.equal(loads, 2);
  assert.equal(children.length, 1);
  assert.equal(children[0].layer, layer.layer);
  assert.deepEqual(children[0].position, [3.358 * 68, -.018 * 78]);
  assert.equal(children[0].display.animation, 'Idle');
  replica.onMessage({ ...packet, projectiles: [] });
  assert.equal(children[0].isValid, false);
});

test('Lost City boulders and sandbags are mirrored alongside plant shots, excluding other neutral shots', t => {
  const features = [
    { RES: 'Boulder', CODENAME: 'trap_boulder' },
    { RES: 'LostcityZombossSandbag', CODENAME: 'zomboss_lostcity_sandbag' },
    { RES: 'Other', CODENAME: 'other' },
  ];
  const shots = features.map(f => ({ enemyType: 4, lIndex: 0, realWorldPosition: { x: 150, y: 200 },
    node: { name: f.RES + 'PRJ', activeInHierarchy: true, scale: { x: 1, y: 1 } } }));
  useModules(t, { 'Projectiles.ts': { projectile: { pool: () => shots }, projectileRes: { res: { PrjFeatures: features } } } });
  const watch = watchProjectiles({ SquareWidth: 60, SquareHeight: 80, getSquareWorldPosition: () => ({ x: 0, y: 0 }) });
  t.after(() => watch.close());
  assert.deepEqual(watch.snapshot().map(frame => frame[1]), ['trap_boulder', 'zomboss_lostcity_sandbag']);
});

test('a projectile is interpolated as a display only, including its pop between snapshots and pool reuse', async t => {
  const displays = [], pops = [];
  class Display { playAnimation(name) { this.name = name; } }
  class BaseShot { playParticle() { this.popped = true; } }
  class Shot extends BaseShot {}
  class Node {
    isValid = true;
    constructor(name) { this.name = name; }
    addComponent(type) {
      if (type === 'cc.UITransform') return {};
      assert.equal(type, Display);
      displays.push(this);
      return this.display = new Display();
    }
    setWorldPosition(x, y) { this.pos = [x, y]; }
    setScale(x, y) { this.scale = [x, y]; }
    destroy() { this.isValid = false; }
  }
  const layer = { isValid: true, addChild(node) { node.parent = this; } };
  const square = { SquareWidth: 70, SquareHeight: 80, getLane: i => i === 2 && { prjLayer: layer },
    getSquareWorldPosition: () => ({ x: 100, y: 200 }) };
  const shot = Object.assign(new Shot(), { enemyType: 0, lIndex: -2, realWorldPosition: { x: 170, y: 220 },
    node: { name: 'Pea0PRJ', parent: layer, activeInHierarchy: true, angle: 30, scale: { x: .42, y: .42 } } });
  const prefab = { name: 'Pea0PRJ', data: { getComponent: type => type === Display
    ? { dragonAsset: {}, dragonAtlasAsset: {}, armatureName: 'pea' } : { PopParticle: ['peaPop'] } } };
  const projectileRes = { res: { PrjFeatures: [{ RES: 'Pea0', CODENAME: 'pea' }] }, loadProjectile: async () => prefab };
  useModules(t, {
    'Projectiles.ts': { projectile: { pool: () => [shot, { ...shot, enemyType: 1 }] }, projectileRes },
    'commonShot.ts': { commonShot: Shot },
    'NodePools.ts': { instantiatePooly(name) { const node = new Node(name); pops.push(node); return node; } },
  });
  const original = Shot.prototype.playParticle;
  const watch = watchProjectiles(square, assert.fail);
  const mirror = mirrorProjectiles({ Node, dragonBones: { ArmatureDisplay: Display } }, square, assert.fail);
  const first = watch.snapshot();
  assert.deepEqual(first, [[1, 'pea', 2, 1, .25, 30, .42, .42, 'Idle']]);
  mirror.sync(first, 0);
  await flush();
  assert.equal(displays.length, 1);
  assert.deepEqual(displays[0].pos, [170, 220]);
  assert.deepEqual(displays[0].scale, [.42, .42]);
  shot.realWorldPosition.x = 240;
  shot.playParticle();
  shot.dead = true;
  const end = watch.snapshot();
  assert.equal(shot.popped, true);
  mirror.interpolate(end, .1, .05);
  assert.deepEqual(displays[0].pos, [205, 220]);
  mirror.sync(end, .1);
  await flush();
  assert.equal(displays[0].isValid, false);
  assert.deepEqual(pops[0].pos, [240, 220]);
  assert.deepEqual(watch.snapshot(), []);
  shot.dead = false;
  assert.equal(watch.snapshot()[0][0], 2);
  mirror.sync(watch.snapshot(), .2);
  mirror.close();
  await flush();
  assert.equal(displays.length, 1, 'late load after cleanup cannot recreate an old projectile');
  watch.close();
  assert.equal(Shot.prototype.playParticle, original);
  assert.equal(Object.hasOwn(Shot.prototype, 'playParticle'), false);
});

test('a complete plant scan replaces a pending old layer while preserving other plants on the tile', async t => {
  const game = fakeGame();
  const replica = new Replica({ ctx: game.ctx, send() {} });
  t.after(() => replica.stop());
  replica.begin();
  const plant = (id, type) => [id, 'plant', type, 2, 3, 0, 100];
  const pumpkin = plant('p:1', 'pumpkin'), old = plant('p:2', 'sunflower'), fresh = plant('p:3', 'peashooter');
  replica.onSnapshot({ ents: [pumpkin, old] });
  replica.onSnapshot({ ents: [pumpkin, fresh] });
  await flush();
  assert.deepEqual(game.find('plant').map(p => p.codename), ['pumpkin', 'peashooter']);
  replica.onSnapshot({ ents: [], scannedPlants: false, baseline: true });
  assert.equal(game.find('plant').length, 2);
  replica.onSnapshot({ ents: [pumpkin, plant('p:4', 'wallnut')] });
  assert.equal(game.find('plant', 'peashooter').length, 0, 'no one-second grace for a dead layer');
  await flush();
  replica.onMessage({ k: M.REMOVED, id: 'p:3' });
  replica.onMessage({ k: M.SPAWNED, e: fresh });
  await flush();
  assert.deepEqual(game.find('plant').map(p => p.codename), ['pumpkin', 'wallnut']);
});
