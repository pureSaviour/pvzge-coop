import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildTables, DATA_FILES } from '../mod/src/data/tables.js';
import { createMechCrisis, isMechanicalType } from '../mod/src/game/future.js';
import { createEngine } from '../mod/src/game/engine.js';
import { Replica } from '../mod/src/game/replica.js';
import { Hud } from '../mod/src/ui/hud.js';
import { M, packEntity, unpackEntity } from '../shared/protocol.js';
import { createBotLawn } from '../tools/bot-lawn.js';
import { fakeGame } from './fakeGame.js';
import { LocalMatch } from './localMatch.js';

const tables = buildTables(Object.fromEntries(Object.entries(DATA_FILES).map(([key, file]) =>
  [key, fs.readFileSync(new URL('../mod/' + file, import.meta.url), 'utf8')])));
const world = tables.world('future');
const [card] = world.items;

test('Future mechanical roster and transparent skill texture', () => {
  assert.deepEqual(world.zombies.filter(z => isMechanicalType(z.type)).map(z => z.type), [
    'future_protector', 'future_imp', 'mech_cone', 'disco_mech', 'football_mech', 'future_gargantuar', 'zombossmech_future',
  ]);
  const png = fs.readFileSync(new URL('../mod/' + card.texture, import.meta.url));
  assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a');
  assert.equal(png[25], 6);
  assert.equal(png.readUInt32BE(16), 256);
  assert.equal(png.readUInt32BE(20), 256);
});

class Zombie {
  health = 1000;
  get toughness() { return 1000; }
  characterOnDisable() {}
  body = { db: {}, playAnimation: name => { this.animation = name; } };
  shouldSpeedScale() { return this.rate ?? 1; }
  damageScale() { return this.incoming ?? 1; }
  characterUpdate() { this.body.db.timeScale = 1.2; }
  whenPlantDetected(target, details, dt) { target.hp -= details.damage; this.biteTime = dt; }
  whenZombieDetected(target, details) { target.hp -= details.damage; }
  whenGumDetected() {}
  whenTombDetected() {}
  bite(target, dt) {
    const elapsed = this.shouldSpeedScale() * dt;
    this.whenPlantDetected(target, { damage: 100 * elapsed, replaceDamage: damage => ({ damage }) }, elapsed);
  }
}
class MechZombie extends Zombie {
  empStun(seconds) { this.empCD = seconds; }
}
class FutureImpZombie extends Zombie {
  empStun(seconds) { this.empCD = seconds; }
}
class FutureGargantuarZombie extends MechZombie {
  _objdataOwn = Object.freeze({ EyeLaserTotalDamage: 1000, SmashDamage: 1500 });
  specialMechUpdate(scaled, dt) { return [scaled * this._objdataOwn.EyeLaserTotalDamage, dt]; }
  _smash() { return this._objdataOwn.SmashDamage; }
}
class FutureMechFootballZombie extends MechZombie {
  _objdataOwn = { PushFailDamage: 100 };
  objdata = Object.freeze({ PushFailDamage: 80 });
  _pushPlants(fail) {
    if (fail) throw new Error('push failed');
    return [this._objdataOwn.PushFailDamage, this.objdata.PushFailDamage];
  }
}
class ZombossMechZombie extends Zombie {
  _objdataOwn = { StompDamageToZombies: 200 };
  stabOnLnC() { return this._objdataOwn.StompDamageToZombies; }
  empStun() { this.stunAction(3); }
  stunAction(seconds) { this.mechStunningCD = seconds; }
  stunEnd() { this.mechStunningCD = 0; }
}
const tween = speed => ({
  getTimeScale: () => speed, timeScale: value => { speed = value; },
});

function match(t, units, overrides = {}) {
  const modules = { MechZombie, FutureImpZombie, ZombossMechZombie, FutureGargantuarZombie, FutureMechFootballZombie,
    CharacterManager: { ZombiePool: { cm: {}, pool: () => units } }, ...overrides };
  const original = globalThis.System;
  globalThis.System = { get: path => {
    const name = path.split('/').pop().slice(0, -3);
    return name === 'CharacterManager' ? modules[name] : { [name]: modules[name] };
  } };
  const game = fakeGame(), packets = [];
  const lawn = new LocalMatch({ world, ctx: game.ctx, engine: { createMechCrisis: () => createMechCrisis(Zombie) },
    loadout: { zombies: ['future_imp'] }, send: msg => packets.push(structuredClone(msg)) });
  lawn.begin();
  t.after(() => { lawn.stop(); globalThis.System = original; });
  let seq = 0;
  async function cast(n = ++seq) {
    await lawn.onCommand({ id: card.id, seq: n, lane: null, col: null });
    assert.equal(packets.at(-1).k, M.ACK);
    return packets.at(-1).reason;
  }
  return { lawn, game, packets, cast };
}

test('two energy buys five playing seconds for current and later machines, excluding hypnosis and ordinary zombies', async t => {
  const mech = new MechZombie(), imp = new FutureImpZombie(), walker = new Zombie();
  const shield = Object.assign(new Zombie(), { master: mech });
  const units = [mech, imp, walker, shield];
  const { lawn, game, cast, packets } = match(t, units);
  const speed = mech.shouldSpeedScale, damage = mech.damageScale;
  assert.equal(await cast(), 'energy');
  assert.equal(mech.shouldSpeedScale, speed);
  for (let i = 0; i < 30; i++) game.tick(1);
  mech.empStun(10);
  imp.empStun(6);
  assert.equal(await cast(), null);
  assert.equal(lawn.econ.energy, 0);
  assert.deepEqual(packets.findLast(p => p.k === M.SNAP).sceneItems.mechCrisis, { left: 5 });
  assert.deepEqual(units.map(z => z.health), [1500, 1500, 1000, 1500]);
  const late = new MechZombie();
  units.push(late);
  assert.deepEqual(units.map(z => z.shouldSpeedScale()), [1.5, 1.5, 1, 1.5, 1.5]);
  for (const z of [mech, imp, late]) {
    z.empStun(10);
    assert.ok(!z.empCD);
    assert.equal(150 * z.damageScale(), 100);
  }
  assert.equal(mech.animation, 'StunEnd');
  assert.equal(imp.animation, 'StunEnd');
  const target = { hp: 500 };
  mech.bite(target, 1);
  assert.equal(mech.biteTime, 1.5);
  assert.equal(target.hp, 275);
  walker.bite(target, 1);
  assert.equal(target.hp, 175);
  mech.rate = .5;
  mech.incoming = .75;
  assert.equal(mech.shouldSpeedScale(), .75);
  assert.equal(mech.damageScale(), .5);
  mech.hypnotized = true;
  assert.equal(mech.shouldSpeedScale(), .5);
  assert.equal(mech.damageScale(), .75);
  assert.equal(shield.damageScale(), 1);
  mech.empStun(8);
  assert.equal(mech.empCD, 8);
  lawn.onMessage({ k: M.PAUSE, paused: true });
  game.tick(10);
  assert.equal(lawn.items.snapshot().mechCrisis.left, 5);
  lawn.onMessage({ k: M.PAUSE, paused: false });
  game.tick(4.99);
  assert.deepEqual(units.map(z => z.health), [1000, 1500, 1000, 1000, 1500]);
  assert.equal(imp.shouldSpeedScale(), 1.5);
  game.tick(.01);
  assert.equal(imp.shouldSpeedScale, speed);
  assert.equal(imp.damageScale, damage);
  assert.equal(lawn.items.snapshot().mechCrisis, undefined);
  assert.ok(units.every(z => z.health === 1000 && z.toughness === 1000 && !Object.hasOwn(z, 'toughness')));
  imp.empStun(12);
  assert.equal(imp.empCD, 12);
});

test('recasts add five seconds without compounding stats, moving boss stage boundaries or changing unrelated stuns', async t => {
  const boss = new ZombossMechZombie(), stage = new ZombossMechZombie(), charge = new ZombossMechZombie();
  const stages = boss.hitPointHealths = Object.freeze([250, 600, 1000]);
  boss.health = 800;
  const original = boss.empStun;
  const { lawn, game, cast } = match(t, [boss, stage, charge]);
  lawn.econ.energy = 5;
  boss.empStun();
  stage.stunAction(7);
  stage.empStun();
  charge.empStun();
  charge.stunAction(4);
  assert.equal(await cast(), null);
  assert.equal(boss.mechStunningCD, 0);
  assert.equal(stage.mechStunningCD, 3);
  assert.equal(charge.mechStunningCD, 4);
  boss.empStun();
  assert.equal(boss.mechStunningCD, 0);
  assert.equal(boss.stabOnLnC(), 300);
  assert.equal(boss.shouldSpeedScale(), 1.5);
  assert.equal(boss.damageScale(), 2 / 3);
  const first = boss.moveTween = tween(2);
  boss.jumpHeightTween = tween(.5);
  game.tick(2);
  assert.equal(first.getTimeScale(), 3);
  assert.equal(boss.jumpHeightTween.getTimeScale(), .75);
  assert.equal(await cast(), null);
  assert.equal(await cast(2), null); // Retransmission
  assert.equal(lawn.econ.energy, 1);
  assert.deepEqual(boss.hitPointHealths, [375, 900, 1500]);
  assert.equal(boss.health, 1200);
  assert.equal(lawn.items.snapshot().mechCrisis.left, 8);
  assert.equal(await cast(), 'energy');
  assert.equal(lawn.items.snapshot().mechCrisis.left, 8);
  boss.characterUpdate();
  boss.characterUpdate();
  assert.ok(Math.abs(boss.body.db.timeScale - 1.8) < 1e-8);
  assert.equal(first.getTimeScale(), 3);
  boss.moveTween = tween(1);
  game.tick(3);
  assert.equal(first.getTimeScale(), 2);
  assert.equal(boss.moveTween.getTimeScale(), 1.5);
  assert.equal(lawn.items.snapshot().mechCrisis.left, 5);
  boss.health -= 150;
  boss.hypnotized = true;
  game.tick(.1);
  assert.equal(boss.moveTween.getTimeScale(), 1);
  assert.equal(boss.health, 700);
  assert.equal(boss.hitPointHealths, stages);
  boss.hypnotized = false;
  game.tick(1.9);
  assert.equal(boss.health, 1050);
  assert.equal(boss.jumpHeightTween.getTimeScale(), .75);
  game.tick(3);
  assert.equal(boss.health, 700);
  assert.equal(boss.toughness, 1000);
  assert.equal(boss.hitPointHealths, stages);
  assert.equal(boss.jumpHeightTween.getTimeScale(), .5);
  boss.empStun();
  assert.equal(boss.mechStunningCD, 3);
  lawn.stop();
  assert.equal(boss.empStun, original);
  assert.equal(boss.stabOnLnC(), 200);
});

test('health and armor retain the damaged fraction on extension, death, pooling and early cleanup', async t => {
  const mech = new MechZombie(), imp = new FutureImpZombie();
  const armor = { health: 30, toughness: 100 };
  mech.armors = [armor];
  mech.health = 400;
  const { lawn, game, cast } = match(t, [mech, imp]);
  const hud = Object.assign(Object.create(Hud.prototype), { tables, match: { lawn,
    state: { world: 'future', phase: 'running', side: 'plant' } } });
  lawn.econ.energy = 5;
  await cast();
  assert.match(hud.hudHtml(), /智械危机 · 5 秒/);
  assert.equal(lawn.items.crisis.boosted(mech), true);
  assert.deepEqual([mech.health, mech.toughness, armor.health, armor.toughness], [600, 1500, 45, 150]);
  game.tick(1.25);
  armor.health -= 15;
  mech.health += 150;
  await cast();
  assert.equal(lawn.items.snapshot().mechCrisis.left, 8.75);
  assert.match(hud.hudHtml(), /智械危机 · 9 秒/);
  assert.deepEqual([mech.health, armor.health], [750, 30]);
  lawn.onMessage({ k: M.PAUSE, paused: true });
  game.tick(12);
  assert.equal(lawn.items.snapshot().mechCrisis.left, 8.75);
  lawn.onMessage({ k: M.PAUSE, paused: false });
  mech.characterOnDisable();
  assert.equal(lawn.items.crisis.boosted(mech), false);
  assert.deepEqual([mech.health, mech.toughness, armor.health, armor.toughness], [500, 1000, 20, 100]);
  mech.health = mech.toughness;
  imp.health = 0;
  imp.dead = true;
  game.tick(.1);
  assert.deepEqual([mech.health, imp.health], [1500, 0]);
  assert.equal(lawn.items.crisis.boosted(mech), true);
  mech.health -= 300;
  lawn.stop();
  assert.deepEqual([mech.health, mech.toughness, armor.health, armor.toughness, imp.health], [800, 1000, 20, 100, 0]);
  assert.doesNotMatch(hud.hudHtml(), /智械危机/);
});

test('laser delay, smash and push scale independently of shared props and restore even on throw or early stop', async t => {
  const garg = new FutureGargantuarZombie(), football = new FutureMechFootballZombie();
  const own = football._objdataOwn, shared = football.objdata, smash = garg._smash;
  const { lawn, cast } = match(t, [garg, football]);
  lawn.econ.energy = 2;
  assert.equal(await cast(), null);
  assert.deepEqual(garg.specialMechUpdate(.5, 1), [750, 1.5]);
  assert.equal(garg._smash(), 2250);
  assert.deepEqual(football._pushPlants(), [150, 120]);
  assert.throws(() => football._pushPlants(true), /push failed/);
  assert.equal(football._objdataOwn, own);
  assert.equal(football.objdata, shared);
  garg.hypnotized = true;
  assert.deepEqual(garg.specialMechUpdate(.5, 1), [500, 1]);
  lawn.stop();
  assert.equal(garg._smash, smash);
  assert.deepEqual(football._pushPlants(), [100, 80]);
  assert.equal(football.shouldSpeedScale(), 1);
});

test('an unsupported native attack rolls back partial hooks and the referee refunds the cast', async t => {
  const imp = new FutureImpZombie(), emp = imp.empStun;
  const { lawn, cast } = match(t, [imp], { FutureMechFootballZombie: null });
  lawn.econ.energy = 2;
  assert.equal(await cast(), 'unsupported');
  assert.equal(lawn.econ.energy, 2);
  assert.equal(imp.empStun, emp);
  assert.equal(imp.shouldSpeedScale(), 1);
  assert.deepEqual(lawn.items.snapshot(), {});
});

test('the replica resumes the countdown on its playback clock without installing combat hooks', t => {
  const replica = new Replica({ world, ctx: fakeGame().ctx, send() {},
    engine: { createMechCrisis() { assert.fail('replica must never boost'); } } });
  const hud = Object.assign(Object.create(Hud.prototype), { tables, match: { replica,
    state: { world: 'future', phase: 'running', side: 'zombie', loadout: { zombies: [], items: [card.id] } } } });
  replica.begin();
  t.after(() => replica.stop());
  const frame = { k: M.SNAP, baseline: true, ents: [], at: 70 };
  replica.onMessage({ ...frame, frame: 1, sceneItems: { mechCrisis: { age: 3.5 } } });
  assert.equal(replica.crisisUntil, 71.5);
  assert.match(hud.hudHtml(), /智械危机 · 2 秒/);
  assert.match(hud.barHtml({ energy: 2, t: 0, cd: {} }), /免疫脉冲黄桃/);
  replica.onMessage({ ...frame, frame: 2, sceneItems: { mechCrisis: { left: 12.25 } } });
  assert.equal(replica.crisisUntil, 82.25);
  const econ = { energy: 2, t: 0, cd: {} };
  assert.match(hud.hudHtml(), /智械危机 · 13 秒/);
  hud.state.nativeCards = true;
  assert.match(hud.barHtml(econ), /class="crisis-time">13 秒/);
  assert.doesNotMatch(hud.barHtml(econ), / disabled/);
  replica.playTime = 82;
  assert.match(hud.barHtml(econ), /class="crisis-time">1 秒/);
  replica.playTime = 82.25;
  assert.doesNotMatch(hud.barHtml(econ), /crisis-time/);
  for (const [i, left] of [0, -1, NaN, '2', undefined, Infinity].entries()) {
    replica.onMessage({ ...frame, frame: i + 3, sceneItems: { mechCrisis: { left } } });
    assert.equal(replica.crisisUntil, null);
    assert.doesNotMatch(hud.hudHtml(), /智械危机/);
  }
});

test('replica applies the authoritative health cap before HP correction and restores it without a hit', async t => {
  const z = Object.assign(new MechZombie(), { uuid: 'local', node: { isValid: true }, lIndex: 1,
    isAlive: () => true, playDie() {}, playIdle() {}, armors: [{ health: 40, toughness: 60 }] });
  const square = { SquareWidth: 80, getSquareWorldPosition: () => ({ x: 0 }), getLane: () => ({ zombiePool: () => [z] }) };
  const cc = { director: {}, js: { getClassByName: name => name === 'Square' ? square : null } };
  const engine = createEngine({ unsafe: { engine: { getCc: () => cc } } });
  await engine.init();
  const replica = new Replica({ world, ctx: fakeGame().ctx, send() {}, engine });
  const corrections = [];
  const entry = { kind: 'zombie', handle: { id: z.uuid,
    snapshot: () => ({ laneIndex: 1, health: { totalCurrent: z.health + z.armors[0].health } }),
    damage: n => corrections.push(-n), heal: n => corrections.push(n),
  } };
  t.after(() => entry.motion?.close());
  const frame = active => unpackEntity(packEntity({ id: 'z:1', kind: 'zombie', type: 'mech_cone',
    lane: 1, col: 8, hp: active ? 1560 : 1040, ...engine.zombieFrame(z.uuid, 1, 640, { boosted: unit => active && unit === z }) }));
  replica.correct(entry, frame(true));
  replica.correct(entry, frame(true));
  assert.deepEqual([z.health, z.toughness, z.armors[0].health], [1500, 1500, 60]);
  replica.correct(entry, frame(false));
  assert.deepEqual([z.health, z.toughness, z.armors[0].health], [1000, 1000, 40]);
  assert.deepEqual(corrections, []);
});

test('CLI lawn boosts mechanical health, movement, bite power, attack rate and damage resistance', async t => {
  const game = createBotLawn(world);
  const lawn = new LocalMatch({ world, ctx: game.ctx, engine: game.engine, testMode: true,
    loadout: { zombies: ['future', 'future_imp'] }, send() {} });
  lawn.begin();
  t.after(() => lawn.stop());
  await lawn.onCommand({ id: 'future_imp', lane: 2, col: 8, seq: 1 });
  await lawn.onCommand({ id: 'future', lane: 3, col: 8, seq: 2 });
  await lawn.onCommand({ id: card.id, seq: 3 });
  game.step(1);
  const [imp, walker] = game.ctx.entities.list({ kind: 'zombie' });
  assert.equal(imp.snapshot().position.x, 8 - .38 * 1.5);
  assert.equal(walker.snapshot().position.x, 8 - .26);
  const [shooter] = game.ctx.entities.list({ kind: 'plant' });
  imp.moveToCell(2, shooter.snapshot().columnIndex);
  imp.damage(315);
  assert.equal(imp.isAlive(), true);
  game.step(1);
  assert.equal(shooter.snapshot().health.totalCurrent, 300 - 90 * 1.5 * 1.5);
  imp.moveToCell(2, 8);
  game.step(3);
  imp.damage(49);
  assert.equal(imp.isAlive(), true);
  imp.damage(1);
  assert.equal(imp.isAlive(), false);
});
