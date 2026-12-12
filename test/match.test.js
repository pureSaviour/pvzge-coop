import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildTables, DATA_FILES } from '../mod/src/data/tables.js';
import { MatchController } from '../mod/src/game/match.js';
import { PvpApp } from '../mod/src/ui/app.js';
import { Hud } from '../mod/src/ui/hud.js';
import { buildLevelObjects } from '../mod/src/game/level.js';
import { Emitter } from '../mod/src/util/emitter.js';
import { M, packEntity } from '../shared/protocol.js';
import { fakeGame, flush } from './fakeGame.js';

const texts = Object.fromEntries(Object.entries(DATA_FILES).map(([k, p]) => [k, fs.readFileSync(new URL('../mod/' + p, import.meta.url), 'utf8')]));
const tables = buildTables(texts);
const game = JSON.parse(fs.readFileSync(new URL('../docs/game-ids.json', import.meta.url), 'utf8'));

test('native seed bank uses an independent visible scene item bar in each world', () => {
  const expected = { dark: ['fog', 'potions'], dino: ['dinosaur'], egypt: ['sandstorm', 'raise_dead'], pirate: ['pirate_cannon'] };
  for (const [id, items] of Object.entries(expected)) {
    const world = tables.world(id);
    const html = Hud.prototype.barHtml.call({
      world,
      state: { nativeCards: true, testMode: true },
      match: { textures: { items: Object.fromEntries(items.map(item => [item, {}])) } },
      cards: () => [...world.zombies, ...world.items],
    }, { testMode: true });
    assert.match(html, /class="scene-items"/);
    assert.deepEqual([...html.matchAll(/data-arg="([^"]+)"/g)].map(m => m[1]), items);
    assert.deepEqual([...html.matchAll(/data-item-icon="([^"]+)"/g)].map(m => m[1]), items);
  }
});

test('HUD timer and economy changes preserve the fog button and mounted option', () => {
  const hud = Object.create(Hud.prototype);
  const label = {};
  const option = { dataset: { arg: '2' }, querySelector: () => label };
  const writes = { hud: 0, hudCards: 0, itemMenu: 0 };
  const layer = name => ({
    set innerHTML(value) { writes[name]++; },
    querySelectorAll: () => name === 'itemMenu' ? [option] : [],
    querySelector: () => ({}),
  });
  hud.overlay = { layers: Object.fromEntries(Object.keys(writes).map(name => [name, layer(name)])) };
  hud.tables = tables;
  const item = tables.world('dark').items[0];
  hud.match = { itemMenu: { item }, state: {
    phase: 'running', side: 'zombie', world: 'dark', nativeCards: true,
    loadout: { zombies: [], items: ['fog'] }, econ: { t: 1, timeLeft: 479, energy: 1 },
  } };
  hud.itemMenuHtml = () => 'open menu';
  hud.update();
  assert.equal(option.disabled, true);
  hud.match.state.econ = { t: 2, timeLeft: 478, energy: 2 };
  hud.update();
  assert.equal(option.disabled, false);
  assert.equal(label.textContent, '🧪 2');
  assert.deepEqual(writes, { hud: 2, hudCards: 1, itemMenu: 1 });
  hud.match.state.nativeCards = false;
  hud.update();
  hud.match.state.econ = { t: 3, timeLeft: 477, energy: 2, brains: 123, rate: 2.5 };
  hud.update();
  assert.deepEqual(writes, { hud: 3, hudCards: 2, itemMenu: 1 });
  hud.match.state.fogColumns = 4;
  hud.update();
  assert.equal(option.disabled, true);
  assert.equal(label.textContent, '最多再加 1 列');
  assert.equal(writes.itemMenu, 1);
});

test('a selected scene item leaves the native pause dialog clickable', async () => {
  const hud = Object.create(Hud.prototype);
  const board = { innerHTML: 'placement catcher' };
  hud.overlay = { layers: { board } };
  hud.tables = tables;
  hud.engine = { isPaused: () => true };
  hud.match = {
    state: { phase: 'running', side: 'zombie', world: 'dark', loadout: { zombies: [], items: ['potions'] } },
    selectedId: 'potions',
    place: () => assert.fail('pause dialog click reached the placement command'),
  };
  hud.lastBoard = board.innerHTML;
  hud.hoverCell = { laneIndex: 2, columnIndex: 3 };
  hud.tickBoard();
  assert.equal(board.innerHTML, '');
  assert.equal(hud.hoverCell, null);
  await hud.click(0, 0, []);
});

function setup({ startOk = true } = {}) {
  const g = fakeGame();
  const loaded = [];
  const started = [];
  const ctx = {
    ...g.ctx,
    levels: { onLevelLoaded: fn => { loaded.push(fn); return () => loaded.splice(loaded.indexOf(fn), 1); } },
    game: { watchState: () => () => {} },
  };
  const session = new Emitter();
  session.sent = [];
  session.sendMatch = m => session.sent.push(m);
  session.finishMatch = r => { session.result = r; };
  const engine = {
    startCustomLevel: async objects => { started.push(objects); return startOk ? { ok: true } : { ok: false, reason: 'no-level-holder' }; },
    forceWin: () => true, forceLose: () => true, spawnDinosaur: async () => false, mowerCount: () => null,
  };
  const match = new MatchController({ ctx, engine, session, tables, log: () => {} });
  return { g, ctx, started, session, match, loadLevel: () => loaded.slice().forEach(fn => fn({ levelName: 'x' })) };
}

test('replica: BEGIN and snapshot that arrive while the level loads are replayed', async () => {
  const s = setup();
  s.session.emit('start', { world: 'egypt', loadout: { zombies: ['mummy'], items: [] }, side: 'zombie' });
  await flush();
  assert.equal(s.match.state.phase, 'waitingLevel');
  assert.equal(s.started.length, 1);
  assert.equal(s.started[0][0].objdata.Name, 'PvP · 神秘埃及');
  // the authority is already running
  s.session.emit('match', { k: M.BEGIN, econ: { t: 1, brains: 150 } });
  s.session.emit('match', { k: M.SNAP, econ: { t: 2, brains: 155 }, ents: [packEntity({ id: 'a1', kind: 'plant', type: 'peashooter', lane: 1, col: 0, x: 0, hp: 300 })] });
  s.loadLevel();
  await flush(); await flush();
  assert.equal(s.match.state.phase, 'running');
  assert.equal(s.g.find('plant', 'peashooter').length, 1);
  s.session.emit('match', { k: M.END, winner: 'plant', reason: 'timer', t: 480, stats: {} });
  assert.equal(s.match.state.phase, 'ended');
  assert.equal(s.match.state.won, false);
  assert.equal(s.session.result.winner, 'plant');
});

test('loading keeps the latest board and replays subsequent spawn, action and removal in order', async t => {
  const s = setup();
  t.after(() => s.match.dispose());
  const actions = [];
  s.match.engine.trackReplicaZombie = () => ({
    position: (_x, _lane, _pose, visual) => actions.push(visual.animation?.[0]),
    applyHealth: update => update(), close() {},
  });
  s.session.emit('start', { world: 'egypt', side: 'zombie' });
  await flush();
  const plant = packEntity({ id: 'p', kind: 'plant', type: 'wallnut', lane: 1, col: 3 });
  const zombie = packEntity({ id: 'z:1', kind: 'zombie', type: 'mummy', lane: 1, col: 4 });
  const send = msg => s.session.emit('match', msg);
  send({ k: M.BEGIN });
  send({ k: M.SNAP, frame: 1, at: 0, ents: [] });
  send({ k: M.SPAWNED, frame: 2, at: .1, e: zombie });
  send({ k: M.SNAP, frame: 3, at: .25, ents: [plant] });
  send({ k: M.SPAWNED, frame: 4, at: .25, e: zombie });
  send({ k: M.ANIMATION, frame: 5, at: .3, id: 'z:1', animation: ['Eat', 1, 0, 0] });
  send({ k: M.REMOVED, frame: 6, at: .35, id: 'p' });
  s.loadLevel();
  await flush(); await flush();
  assert.deepEqual(s.g.spawned, ['wallnut', 'mummy']);
  s.g.tick(.31);
  assert.ok(actions.includes('Eat'));
  assert.equal(s.g.find('plant').length, 1);
  s.g.tick(.05);
  assert.equal(s.g.find('plant').length, 0);
});

test('a board received before BEGIN survives the wait for local card selection', async t => {
  const s = setup();
  t.after(() => s.match.dispose());
  // Delay the harness's automatic selection just like the native chooser.
  const select = s.match.sendLoadout.bind(s.match);
  s.match.sendLoadout = () => {};
  s.session.emit('start', { world: 'egypt', side: 'zombie' });
  await flush();
  s.loadLevel();
  await flush();
  const plant = packEntity({ id: 'p', kind: 'plant', type: 'wallnut', lane: 0, col: 3 });
  s.session.emit('match', { k: M.SNAP, ready: false, ents: [plant], econ: { brains: 100 } });
  s.session.emit('match', { k: M.BEGIN, econ: { brains: 150 } });
  assert.equal(s.match.state.phase, 'choosing');
  assert.equal(s.g.spawned.length, 0);
  select(tables.world('egypt'), ['mummy']);
  await flush();
  assert.equal(s.match.state.phase, 'running');
  assert.deepEqual(s.g.spawned, ['wallnut']);
  assert.equal(s.match.state.econ.brains, 150);
});

test('plant authority keeps the zombie loadout received during native level loading', async () => {
  const s = setup();
  s.session.emit('start', { world: 'egypt', side: 'plant' });
  await flush();
  s.session.emit('match', { k: M.LOADOUT, zombies: ['mummy_armor1'], items: [] });
  s.loadLevel();
  await flush();
  assert.equal(s.match.authority.ready, true);
  assert.deepEqual([...s.match.authority.econ.cards.keys()], ['mummy_armor1']);
  s.match.dispose();
});

test('replica without native chooser reports the default loadout; only a ready snapshot starts it', async () => {
  const s = setup();
  s.session.emit('start', { world: 'dark', side: 'zombie' });
  await flush();
  s.loadLevel();
  await flush();
  assert.equal(s.match.state.phase, 'choosing');
  const loadout = s.session.sent.find(m => m.k === M.LOADOUT);
  assert.deepEqual(loadout.zombies, tables.world('dark').zombies.filter(z => z.enabled).slice(0, 8).map(z => z.id));
  assert.deepEqual(loadout.items, tables.world('dark').items.map(i => i.id));
  s.session.emit('peerLost');
  s.session.emit('peerBack');
  assert.equal(s.match.state.peerLost, false);
  assert.deepEqual(s.session.sent.filter(m => m.k === M.LOADOUT), [loadout, loadout]);
  // the plant side is still choosing: its snapshots are not "ready"
  s.session.emit('match', { k: M.SNAP, ready: false, econ: { t: 0, brains: 150 }, ents: [] });
  assert.equal(s.match.state.phase, 'choosing');
  s.session.emit('match', { k: M.SNAP, ready: true, econ: { t: 5, brains: 160 }, ents: [] });
  assert.equal(s.match.state.phase, 'running');
  const [fog, potions] = tables.world('dark').items;
  s.match.useItem(fog, { x: 40, y: 700 });
  assert.equal(s.match.itemMenu.item, fog);
  s.match.chooseItemOption('4');
  const fogCommand = s.session.sent.at(-1);
  assert.deepEqual([fogCommand.id, fogCommand.option, fogCommand.lane, fogCommand.col], ['fog', '4', null, null]);
  assert.equal(s.match.itemMenu, null);
  s.match.useItem(potions);
  s.match.chooseItemOption('invisibility');
  assert.equal(s.match.selectedId, potions.id);
  const placing = s.match.place(potions, 3, 1, s.match.selectedOption);
  const potionCommand = s.session.sent.at(-1);
  assert.deepEqual([potionCommand.id, potionCommand.option, potionCommand.lane, potionCommand.col], ['potions', 'invisibility', 3, 1]);
  s.session.emit('match', { k: M.ACK, seq: potionCommand.seq, ok: true, econ: { t: 5, energy: 0, remaining: { potions: 2 } } });
  assert.equal((await placing).ok, true);
  assert.equal(s.match.state.econ.remaining.potions, 2);
  s.match.dispose();
});

test('leaving the level ends the match: the zombie side surrenders, the plant side loses', async () => {
  for (const side of ['zombie', 'plant']) {
    const s = setup();
    let scene = 'inGameScene';
    const engine = { cc: {}, sceneName: () => scene, startCustomLevel: async () => ({ ok: true }), forceWin: () => true, forceLose: () => true, mowerCount: () => null };
    s.match.dispose();
    const match = new MatchController({ ctx: s.ctx, engine, session: s.session, tables, log: () => {} });
    s.session.emit('start', { world: 'egypt', side });
    await flush();
    s.loadLevel();
    await flush();
    assert.equal(match.state.phase, 'choosing');
    scene = 'worldMapScene';                     // pause menu → quit
    await new Promise(r => setTimeout(r, 600));
    assert.equal(match.state.phase, 'ended', side);
    assert.equal(match.state.result.reason, 'left');
    assert.equal(match.state.result.winner, side === 'zombie' ? 'plant' : 'zombie');
    assert.equal(match.state.won, false);
    if (side === 'zombie') assert.ok(s.session.sent.some(m => m.k === M.CMD && m.op === 'surrender'));
    else assert.ok(s.session.sent.some(m => m.k === M.END && m.reason === 'left'));
    match.dispose();
  }
});

test('authority accepts a surrender before the clock runs', async () => {
  const { Authority } = await import('../mod/src/game/authority.js');
  const g = fakeGame();
  const sent = [];
  let ended = null;
  const a = new Authority({ ctx: g.ctx, engine: { forceWin: () => { throw new Error('must not touch the level'); }, mowerCount: () => null },
    world: tables.world('egypt'), loadout: null, send: m => sent.push(m), onEnd: r => { ended = r; } });
  await a.onCommand({ k: M.CMD, seq: 0, op: 'surrender' });
  assert.equal(ended.winner, 'plant');
  assert.equal(ended.reason, 'surrender');
});

test('leaving from the result screen dismisses the finished match and opens the lobby', () => {
  const app = Object.create(PvpApp.prototype);
  let left = false, exited = false;
  Object.assign(app, {
    session: { leave: () => { left = true; } },
    match: { state: { phase: 'ended' }, dismiss() { this.state = null; } },
    exitLevel: () => { exited = true; },
    render() {},
  });
  app.act('leave');
  assert.equal(left, true);
  assert.equal(exited, true);
  assert.equal(app.match.state, null);
  assert.equal(app.open, true);
  assert.equal(app.screen, 'lobby');
});

test('authority waits for the zombie loadout before the clock runs', async () => {
  const { Authority } = await import('../mod/src/game/authority.js');
  const g = fakeGame();
  const sent = [];
  let held = false;
  const holdPlantStart = () => {
    held = true;
    return () => { held = false; };
  };
  const a = new Authority({ ctx: g.ctx, engine: { forceWin: () => true, mowerCount: () => null, holdPlantStart }, world: tables.world('egypt'), loadout: null, send: m => sent.push(m) });
  a.begin();
  assert.equal(held, true);
  assert.equal(sent.some(m => m.k === M.BEGIN), false);
  g.tick(5);
  assert.equal(a.econ.t, 0);
  await a.onCommand({ k: M.CMD, seq: 1, op: 'placeZombie', id: 'mummy', lane: 0, col: 8 });
  assert.equal(sent.find(m => m.k === M.ACK).reason, 'not-running');
  g.interval();
  assert.equal(sent.find(m => m.k === M.SNAP).ready, false);
  a.onLoadout({ k: M.LOADOUT, zombies: ['mummy', 'pharaoh', 'not_a_zombie'], items: [] });
  assert.equal(held, false);
  assert.deepEqual([...a.econ.cards.keys()], ['mummy', 'pharaoh']);
  assert.equal(sent.filter(m => m.k === M.BEGIN).length, 1);
  g.tick(1); g.tick(1);   // a single tick is capped at 1s
  assert.equal(a.econ.t, 2);
  a.stop();
});

test('GoToGame throwing inside GP-Next does not abort a level that loads anyway', async () => {
  const { createEngine } = await import('../mod/src/game/engine.js');
  const holder = { levelData: null, thisLevelsID: [], nextLevelsID: [] };
  let scene = { name: 'worldMapScene' };
  const KeyListener = {
    darken: async () => {},
    GoToGame: async () => {
      scene = { name: 'inGameScene' };            // the level does load …
      throw new TypeError('t._managedRebuildGuard?.has is not a function');   // … but the promise rejects
    },
  };
  const cc = {
    director: { getScene: () => scene }, isValid: () => true, find: () => null,
    js: { getClassByName: n => (n === 'KeyListener' ? KeyListener : null), _registeredClassNames: { Holder: holder } },
  };
  const s = setup();
  s.match.dispose();   // only the controller below handles this start
  const engine = createEngine({ unsafe: { engine: { getCc: () => cc } }, game: { getState: () => ({}) } }, () => {});
  await engine.init();
  const match = new MatchController({ ctx: s.ctx, engine, session: s.session, tables, log: () => {} });
  s.session.emit('start', { world: 'egypt', loadout: { zombies: ['mummy'], items: [] }, side: 'zombie' });
  await new Promise(r => setTimeout(r, 700));   // scene poll runs every 300ms
  assert.equal(match.state.phase, 'choosing');
  assert.match(match.state.warning, /_managedRebuildGuard/);
  assert.equal(holder.levelData[0].objdata.Name, 'PvP · 神秘埃及');
  assert.deepEqual(engine.diagnostics.holders, ['class Holder']);
  assert.match(engine.diagnostics.launches[0].error, /_managedRebuildGuard/);
  match.dispose();
});

test('a level the game refuses to start ends the match with a readable error', async () => {
  const s = setup({ startOk: false });
  s.session.emit('start', { world: 'egypt', loadout: { zombies: ['mummy'], items: [] }, side: 'plant' });
  await flush(); await flush();
  assert.equal(s.match.state.phase, 'ended');
  assert.match(s.match.state.error, /no-level-holder/);
  s.match.dispose();
});

test('generated levels only reference modules and stages that exist in the game', () => {
  for (const world of tables.worlds) {
    for (const role of ['authority', 'replica']) {
      const objects = buildLevelObjects(world, role);
      const def = objects[0].objdata;
      assert.ok(!def.Modules.some(module => /Mower/i.test(module)), `${world.id} ${role}`);
      const refs = [def.StageModule, def.Loot, ...def.Modules];
      for (const ref of refs) {
        const m = /^RTID\((.+)@(LevelModules|CurrentLevel)\)$/.exec(ref);
        assert.ok(m, ref);
        if (m[2] === 'LevelModules') assert.ok(game.levelModules.includes(m[1]) || game.lawns.includes(m[1]), `${world.id}: ${ref}`);
        else assert.ok(objects.some(o => o.aliases?.includes(m[1])), `${world.id}: ${ref} has a local object`);
      }
      assert.equal(def.Modules.includes('RTID(DefaultZombieWinCondition@LevelModules)'), role === 'authority');
      assert.equal(def.Modules.includes('RTID(DefaultSunDropper@LevelModules)'), role === 'authority' && !world.rules.night);
    }
  }
});
