import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseCsv } from '../mod/src/data/csv.js';
import { buildTables, validateAgainstGame, dataHash, DATA_FILES } from '../mod/src/data/tables.js';
import { MatchEconomy } from '../mod/src/match/economy.js';
import { zombieCardMap } from '../mod/src/game/placeholders.js';

const texts = Object.fromEntries(Object.entries(DATA_FILES).map(([k, p]) => [k, fs.readFileSync(new URL('../mod/' + p, import.meta.url), 'utf8')]));

test('csv: quotes, comments, CRLF, BOM', () => {
  const rows = parseCsv('﻿# note\r\na,b,c\r\n1,"x, ""y""",3\r\n\r\n# tail\n4,5,\n');
  assert.deepEqual(rows, [{ a: '1', b: 'x, "y"', c: '3' }, { a: '4', b: '5', c: '' }]);
});

test('tables: shipped CSVs load without warnings', () => {
  const t = buildTables(texts);
  assert.deepEqual(t.warnings, []);
  assert.equal(t.worlds.length, 13);
  const dark = t.world('dark');
  assert.equal(dark.rules.night, 1);
  assert.equal(dark.enabled, true);
  assert.equal(dark.rules.match_s, 480);          // inherited from *
  assert.equal(dark.resource.name, '魔力');
  assert.equal(t.world('dino').resource.name, '野性');
  assert.equal(t.world('dino').enabled, true);
  assert.equal(t.world('dino').resource.id, t.world('dark').resource.id);  // shared id
  assert.deepEqual(t.world('dino').items.map(i => i.handler), ['dino']);
  assert.deepEqual(dark.items.map(i => i.handler), ['fog', 'potion']);
  assert.equal(t.world('egypt').resource.name, '绷带');
  assert.equal(t.world('pirate').resource.name, '火药');
  assert.equal(t.world('modern').resource, null);
  for (const w of t.worlds) assert.ok(w.zombies.length >= 5, w.id + ' has zombies');
  // every shipped zombie id must exist in the game (list exported by the probe)
  const game = JSON.parse(fs.readFileSync(new URL('../docs/game-ids.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateAgainstGame(t, new Set(game.zombies)), []);
  // scene items reference real dinosaurs and potion plants; stages and mower modules exist
  for (const w of t.worlds) {
    const bossId = w.id === 'kongfu' ? 'kongfu_boss_chi' : `zombossmech_${w.id === 'modern' ? 'modern1' : w.id}`;
    const boss = w.zombies.find(card => card.id === bossId);
    assert.ok(boss?.enabled, `${w.id} has its native boss`);
    assert.ok(zombieCardMap(w).some(entry => entry.card === boss), `${bossId} is offered in the chooser`);
    assert.equal(new MatchEconomy(w, { zombies: [bossId] }, { testMode: true }).validate(bossId, 2, 8).ok, true);
    for (const i of w.items) {
      if (i.handler === 'dino') assert.deepEqual(i.options.map(o => o.type).sort(), [...game.dinosaurs].sort());
      else if (i.handler === 'potion') assert.deepEqual(i.options.map(o => o.type).sort(), game.plants.filter(p => p.startsWith('zombiepotion_')).sort());
      else if (i.handler === 'fog') assert.deepEqual(i.options.map(o => [o.param, o.cost]), [1, 2, 3, 4, 5].map(n => [n, n]));
      else assert.ok(['sandstorm', 'necromancy', 'bombardment'].includes(i.handler), i.handler);
      for (const choice of [i, ...i.options]) assert.ok(choice.cost >= 1 && choice.cost <= w.resource.max, i.id);
    }
    if (w.resource) assert.ok(w.resource.max <= 5, w.id);
    // every texture the tables name is shipped in mod/assets
    for (const tex of [w.resource?.texture, ...w.items.map(i => i.texture)].filter(Boolean)) {
      assert.ok(fs.existsSync(new URL('../mod/' + tex, import.meta.url)), tex);
    }
    assert.ok(game.lawns.includes(w.rules.stage), w.rules.stage);
    if (w.rules.mowers) assert.ok(game.levelModules.includes(w.rules.mowers), w.rules.mowers);
  }
});

test('tables: unknown zombie ids get disabled', () => {
  const t = buildTables(texts);
  const warnings = validateAgainstGame(t, new Set(['mummy']));
  assert.ok(warnings.length > 0);
  assert.equal(t.world('egypt').zombies.find(z => z.id === 'mummy').enabled, true);
  assert.equal(t.world('egypt').zombies.find(z => z.id === 'pharaoh').enabled, false);
});

test('dataHash changes with content and ignores CR', () => {
  const a = dataHash(texts);
  assert.equal(dataHash({ ...texts, rules: texts.rules.replace(/\n/g, '\r\n') }), a);
  assert.notEqual(dataHash({ ...texts, zombies: texts.zombies + 'egypt,x,x,1,1,1,1,1\n' }), a);
});

test('economy: new rates start at 1, 2, 3, 5 and 7 minutes, including ticks across a boundary', () => {
  const e = new MatchEconomy(buildTables(texts).world('egypt'));
  const steps = [[60, 3, 4], [120, 4, 5.5], [180, 5.5, 7], [300, 7, 8.5], [420, 8.5, 10]];
  for (const [at, before, after] of steps) {
    assert.equal(e.rate(at - .01), before);
    assert.equal(e.rate(at), after);
    assert.equal(e.brainsBetween(at - .25, at + .75), .25 * before + .75 * after);
  }
  assert.equal(e.brainsBetween(0, 480), 3210);
  for (let i = 0; i < 480 * 10; i++) e.tick(0.1);
  assert.equal(e.t, 480);
  assert.ok(Math.abs(e.brains - 3360) < 1e-6);
});

test('economy: validation of zone, unlock, cooldown, cost', () => {
  const world = buildTables(texts).world('egypt');
  const e = new MatchEconomy(world, { zombies: ['mummy', 'mummy_armor2', 'egypt_gargantuar'] });
  assert.equal(e.validate('mummy', 2, 5).reason, 'outside-zone');
  assert.equal(e.validate('mummy', 5, 8).reason, 'bad-lane');
  assert.equal(e.validate('pharaoh', 2, 8).reason, 'unknown-card');
  assert.equal(e.validate('mummy_armor2', 2, 8).reason, 'locked');
  const ok = e.validate('mummy', 2, 9);
  assert.equal(ok.ok, true);
  e.commit(ok.card);
  assert.equal(e.brains, 100);
  assert.equal(e.validate('mummy', 1, 8).reason, 'cooldown');
  e.tick(1); e.tick(1); e.tick(1); e.tick(1); e.tick(1.01);
  assert.equal(e.validate('mummy', 1, 8).ok, true);
  e.brains = 10;
  assert.equal(e.validate('mummy', 1, 8).reason, 'brains');
  e.refund(ok.card);
  assert.equal(e.stats.zombiesPlaced, 0);
});

test('economy: scene energy from kills, passive, mower, capped', () => {
  // 0-5 scale shown in the native plant-food dots
  const e = new MatchEconomy(buildTables(texts).world('dino'));
  assert.equal(e.energy, 1);
  e.onPlantKilled(100);              // 100 sun × 0.01
  assert.equal(e.energy, 2);
  e.onPlantKilled(25);               // rounds to 0
  assert.equal(e.energy, 2);
  for (let i = 0; i < 31; i++) e.tick(1);
  assert.equal(e.energy, 3);         // +1 per 30s
  e.onMowerTriggered();
  assert.equal(e.energy, 4);
  for (let i = 0; i < 5; i++) e.onPlantKilled(500);
  assert.equal(e.energy, 5);         // capped
  assert.equal(e.validate('dinosaur', 0, null, 'raptor').ok, true);
  assert.equal(e.validate('dinosaur', 0, null, 'tyranno').reason, 'locked');
  e.commit(e.validate('dinosaur', 0, null, 'raptor').card);
  assert.equal(e.validate('dinosaur', 0, null, 'raptor').reason, 'cooldown');
  assert.equal(e.validate('dinosaur', 0, null, 'stego').ok, true);
  const fresh = new MatchEconomy(buildTables(texts).world('dino'));
  fresh.energy = 5;
  assert.equal(fresh.validate('dinosaur', 0, null, 'raptor').reason, 'locked');
  assert.equal(fresh.validate('dinosaur', 7, null, 'raptor').reason, 'bad-lane');
  assert.equal(fresh.validate('dinosaur', 0, null, 'bogus').reason, 'bad-option');
});
