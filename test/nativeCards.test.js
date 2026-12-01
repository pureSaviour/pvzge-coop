import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildTables, DATA_FILES } from '../mod/src/data/tables.js';
import { NativeZombieCards } from '../mod/src/game/nativeCards.js';
import { zombieCardMap, PLACEHOLDER_PLANTS } from '../mod/src/game/placeholders.js';
import { buildLevelObjects } from '../mod/src/game/level.js';

const texts = Object.fromEntries(Object.entries(DATA_FILES).map(([k, p]) => [k, fs.readFileSync(new URL('../mod/' + p, import.meta.url), 'utf8')]));
const tables = buildTables(texts);
const game = JSON.parse(fs.readFileSync(new URL('../docs/game-ids.json', import.meta.url), 'utf8'));

// Fake Cocos card: CardFeature (Type, pID, _SUNCOST, ca) + CardSelectAlmanac (ca) with the fields nativeCards touches.
function fakeCard(type, plantId) {
  const listeners = {};
  const node = { isValid: true, on: (t, fn) => { (listeners[t] ||= []).push(fn); }, off: t => { delete listeners[t]; }, listeners };
  const ca = {
    _plantDB: { animationName: 'plant_' + type, dragonAsset: 'plantCards', dragonAtlasAsset: 'plantAtlas', armatureName: 'cards' },
    _bgDB: { dragonAsset: 'plantBg', dragonAtlasAsset: 'plantBgAtlas', armatureName: 'bg' },
    _priceLB: { string: '100' },
    Chosen: 0, suncostShown: true, _disallowed: 0,
    get disallowed() { return this._disallowed; },
    set disallowed(v) { this._disallowed = v; this.suncostShown = !v; },
  };
  return { Type: type, pID: plantId, ID: plantId, _SUNCOST: 100, ca, node };
}

function fakeEngine() {
  // Same call chain as the game (probe v3): cardGrouperByTypeZombie(type) resolves the enum and calls
  // this.cardGrouperZombie(id), which only exists on CardFeatureZombie, never on the plain cards we convert.
  const Z = function () {};
  Z.prototype.cardGrouperByTypeZombie = function (type) {
    this.cardGrouperZombie(1000 + type.length, true, { type });
  };
  Z.prototype.cardGrouperZombie = function (id, shown, prop) {
    this.ID = id;
    this.pID = id;                                       // the real setter overwrites the plant id
    this.thisZombie = { _CARDSPRITENAME: 'card_' + prop.type };
    this.ca._plantDB.animationName = 'card_' + prop.type;
    this.ca._priceLB.string = '';
    this.converted = (this.converted || 0) + 1;
  };
  const chooser = { node: { isValid: true }, CFs: [], current_card_index: 0, plantNameLabel: { string: '' }, briefIntroLabel: { string: '' },
    boostButton: { node: { isValid: true, active: true } }, plantDisplayed: { isValid: true, active: true } };
  const bank = { node: { isValid: true }, CFs: [], cardsUIUpper: [], gameStarted: false, cardSelect: () => 'native' };
  const ui = { index: -1, tryChangingIndex(i) { this.index = i; } };
  const classes = { CardFeatureZombie: Z, Cards: { component: bank }, SeedChooser: { component: chooser }, UIInGame: { component: ui } };
  const cc = { director: { on() {}, off() {} }, Director: { EVENT_AFTER_UPDATE: 'after' },
    Node: { EventType: { MOUSE_DOWN: 'mousedown' } }, EventMouse: { BUTTON_RIGHT: 2 } };
  return { engine: { cc, findClass: n => classes[n] || null }, chooser, bank, ui };
}

test('replica level offers one existing placeholder plant per zombie', () => {
  for (const world of tables.worlds) {
    const map = zombieCardMap(world);
    assert.equal(map.length, world.zombies.filter(z => z.enabled).length, world.id);
    assert.equal(new Set(map.map(m => m.placeholder)).size, map.length);
    for (const m of map) assert.ok(game.plants.includes(m.placeholder), m.placeholder);
    const bank = buildLevelObjects(world, 'replica')[1].objdata;
    assert.deepEqual(bank.PlantIncludeList, map.map(m => m.placeholder));
    assert.equal(bank.SelectionMethod, 'chooser');
  }
  assert.ok(PLACEHOLDER_PLANTS.length >= Math.max(...tables.worlds.map(w => w.zombies.length)));
});

test('chooser and bank cards become zombie cards; loadout, clicks, lock, cooldown, selection', () => {
  const world = tables.world('egypt');
  const map = zombieCardMap(world);
  const { engine, chooser, bank, ui } = fakeEngine();
  let loadout = null, picked = [], selected = null, econ = null;
  const native = new NativeZombieCards({ engine, world, onStart: l => { loadout = l; }, onPick: c => picked.push(c && c.id),
    getSelectedId: () => selected, getEcon: () => econ });
  assert.equal(native.available(), true);

  // chooser lists every placeholder
  chooser.CFs = map.map((m, i) => fakeCard(m.placeholder, i));
  native.frame();
  const first = chooser.CFs[0];
  assert.equal(first.ca._plantDB.animationName, 'card_' + map[0].card.type);
  assert.equal(first.ca._priceLB.string, String(map[0].card.cost));
  assert.equal(first._SUNCOST, map[0].card.cost);
  assert.equal(first.pID, 0);                                   // plant id restored
  assert.equal(Object.prototype.hasOwnProperty.call(first, 'cardGrouperZombie'), false);   // borrowed method removed
  assert.equal(chooser.plantNameLabel.string, map[0].card.name);
  assert.match(chooser.briefIntroLabel.string, /脑子/);
  assert.equal(chooser.boostButton.node.active, false);
  native.frame();
  assert.equal(first.converted, 1);                             // not re-converted every frame
  first.ca._plantDB.animationName = 'plant_' + first.Type;      // native code re-grouped it as the plant …
  native.frame();
  assert.equal(first.converted, 2);                             // … so it is converted again

  // the zombie-card art arrives (loaded from the almanac scene): cards get the zombie armature and are re-grouped
  assert.equal(first.ca._plantDB.dragonAsset, 'plantCards');
  native.setArt({ plant: { dragonAsset: 'zombieCards', dragonAtlasAsset: 'zombieAtlas', armatureName: 'zcards' },
    background: { dragonAsset: 'zombieBg', dragonAtlasAsset: 'zombieBgAtlas', armatureName: 'zbg' } });
  native.frame();
  assert.deepEqual([first.ca._plantDB.dragonAsset, first.ca._plantDB.dragonAtlasAsset, first.ca._plantDB.armatureName], ['zombieCards', 'zombieAtlas', 'zcards']);
  assert.equal(first.ca._bgDB.dragonAsset, 'zombieBg');
  assert.equal(first.converted, 3);
  assert.equal(chooser.CFs[5].ca._plantDB.dragonAsset, 'zombieCards');

  // the player picks cards 3, 0, 9 into the bank and presses start
  bank.CFs = [3, 0, 9].map(i => fakeCard(map[i].placeholder, i));
  bank.cardsUIUpper = bank.CFs.map(() => ({ Cooldown: 0, CD: 1 }));
  native.frame();
  assert.equal(loadout, null);
  bank.gameStarted = true;
  native.frame();
  assert.deepEqual(loadout, [3, 0, 9].map(i => map[i].card.id));
  assert.equal(bank.cardSelect(), undefined);                   // native highlight replaced

  // native clicks / hotkeys set UIInGame.index; it becomes the PvP pick of that bank slot and is cleared
  assert.equal(bank.CFs[1].node.listeners.mousedown, undefined);   // no node listeners of our own
  ui.index = 1;
  native.frame();
  assert.equal(ui.index, -1);
  ui.index = 2;
  native.frame();
  assert.equal(ui.index, -1);
  assert.deepEqual(picked, [map[0].card.id, map[9].card.id]);      // slot 1 = card 0, slot 2 = card 9

  // economy drives locks, cooldown and the highlight
  selected = map[0].card.id;
  econ = { t: 10, cd: { [map[0].card.id]: 3 } };
  native.frame();
  const [c3, c0, c9] = bank.CFs;
  assert.equal(c0.ca.Chosen, 1);
  assert.equal(c3.ca.Chosen, 0);
  assert.equal(c0.ca.disallowed, map[0].card.unlock > 10 ? 2 : 0);
  assert.equal(c9.ca.disallowed, map[9].card.unlock > 10 ? 2 : 0);
  assert.equal(bank.cardsUIUpper[1].Cooldown, map[0].card.cooldown);
  assert.equal(bank.cardsUIUpper[1].CD, 3);
  assert.equal(bank.cardsUIUpper[0].CD, 0);
  bank.cardsUIUpper[1].CD = 1.5;                                // native countdown between snapshots …
  native.frame();
  assert.equal(bank.cardsUIUpper[1].CD, 1.5);                   // … is not reset by the same snapshot
});

test('chooser uses the native armoured variant and discards previews that finish loading late', async t => {
  const previousSystem = globalThis.System;
  t.after(() => { globalThis.System = previousSystem; });
  const loaded = new Map();
  globalThis.System = { get: path => {
    assert.equal(path, 'chunks:///_virtual/Zombies.ts');
    return { zombies: { getZombieCompByType: (type, fresh) => {
      assert.equal(fresh, true);
      return new Promise(resolve => loaded.set(type, resolve));
    } } };
  } };
  const world = tables.world('egypt');
  const map = zombieCardMap(world).filter(m => ['mummy_armor1', 'mummy_armor2'].includes(m.card.type));
  assert.equal(map.length, 2);
  const { engine, chooser } = fakeEngine();
  const display = { playAnimation(name, loops) { this.played = [name, loops]; } };
  chooser.CFs = map.map((m, i) => fakeCard(m.placeholder, i));
  chooser.plantDisplayer = {
    isValid: true, layer: 32, getComponent: () => null,
    addChild(node) {
      assert.equal(node.zombie.enabled, false);
      assert.equal(node.zombie.displayed, true);
      node.parent = this;
    },
  };
  const makeZombie = () => {
    const zombie = { armors: [{}], body: { node: { getComponent: () => display }, IdleAnm: 'Idle', showArm() {}, showHead() {} } };
    zombie.node = {
      zombie, isValid: true, setLayerWithAllChildren() {}, setScale() {}, setPosition() {},
      destroy() { this.isValid = false; },
    };
    return zombie;
  };
  const native = new NativeZombieCards({ engine, world });
  native.frame();
  chooser.current_card_index = 1;
  native.frame();
  const stale = makeZombie(), current = makeZombie();
  loaded.get(map[1].card.type)(current);
  loaded.get(map[0].card.type)(stale);
  await Promise.resolve();
  assert.equal(stale.node.isValid, false);
  assert.equal(native.previewNode, current.node);
  assert.equal(current.armors.length, 1);
  assert.deepEqual(display.played, ['Idle', 0]);
  native.detach();
  assert.equal(current.node.isValid, false);
});
