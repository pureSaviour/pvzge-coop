import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseCsv } from '../mod/src/data/csv.js';
import { buildTables, validateAgainstGame, dataHash, DATA_FILES } from '../mod/src/data/tables.js';
import { MatchEconomy } from '../mod/src/match/economy.js';
import { zombieCardMap, PLACEHOLDER_PLANTS } from '../mod/src/game/placeholders.js';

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
  const idol = t.world('egypt').items[2];
  assert.deepEqual([idol.id, idol.handler, idol.target, idol.minCol, idol.cost, idol.unlock, idol.cooldown],
    ['sun_plunder', 'sunPlunder', 'cell', 4, 2, 75, 40]);
  assert.equal(t.world('pirate').resource.name, '火药');
  assert.deepEqual(t.world('pirate').items.map(i => [i.id, i.handler, i.target, i.cost, i.unlock, i.cooldown]), [
    ['pirate_cannon', 'bombardment', 'none', 2, 40, 20],
    ['pirate_landing', 'pirateLanding', 'none', 2, 45, 35],
    ['powder_keg', 'powderKeg', 'cell', 1, 0, 0],
  ]);
  assert.equal(t.world('kongfu').resource.name, '能量');
  assert.deepEqual(t.world('kongfu').items.map(i => [i.id, i.handler, i.target, i.cost, i.minCol, i.unlock, i.cooldown]), [
    ['black_hole', 'chiHole', 'none', 1, 0, 20, 20], ['weapon_rack', 'weaponRack', 'none', 1, 4, 20, 20],
    ['bronze_formation', 'bronzeFormation', 'none', 4, 0, 60, 45],
  ]);
  assert.equal(t.world('modern').resource.name, '时空能量');
  assert.deepEqual(t.world('modern').items.map(i => [i.handler, i.cost, i.placements, i.unlock, i.cooldown]), [
    ['rift', 1, 1, 20, 15], ['portal', 1, 2, 15, 12],
  ]);
  assert.equal(t.world('cowboy').resource.name, '能量');
  assert.deepEqual(t.world('cowboy').items.map(i => [i.id, i.handler, i.target, i.cost, i.unlock, i.cooldown]), [
    ['gold_rush', 'goldRush', 'none', 3, 40, 45],
    ['desert_travel', 'desertTravel', 'none', 2, 15, 20],
    ['minecart_heist', 'minecartHeist', 'lane', 2, 30, 20],
  ]);
  assert.equal(t.world('iceage').resource.name, '能量');
  assert.deepEqual(t.world('iceage').items.map(i => [i.id, i.handler, i.type, i.target, i.cost, i.unlock, i.cooldown]), [
    ['snowstorm', 'snowstorm', 'iceage_armor1', 'none', 1, 25, 20],
    ['frost_armor', 'frostArmor', '', 'none', 2, 20, 25],
    ['polar_domain', 'polarDomain', '', 'none', 2, 20, 25],
  ]);
  assert.equal(t.world('lostcity').resource.name, '能量');
  assert.deepEqual(t.world('lostcity').items.map(i => [i.id, i.handler, i.target, i.cost, i.unlock, i.cooldown]), [
    ['night_storm', 'nightStorm', 'none', 2, 20, 20],
    ['rainforest_drop', 'rainforestDrop', 'none', 1, 25, 20],
    ['trap_bombardment', 'trapBombardment', 'cell', 3, 45, 35],
  ]);
  assert.equal(t.world('beach').resource.name, '能量');
  assert.deepEqual(t.world('beach').items.map(i => [i.id, i.handler, i.target, i.cost, i.unlock, i.cooldown]), [
    ['tsunami', 'tsunami', 'none', 2, 0, 15],
    ['octopus_party', 'octopusParty', 'none', 2, 0, 15],
    ['shark_attack', 'sharkAttack', 'lane', 2, 30, 25],
  ]);
  assert.equal(t.world('future').resource.name, '能量');
  assert.deepEqual(t.world('future').items.map(i => [i.id, i.handler, i.target, i.cost, i.unlock, i.cooldown]), [
    ['mech_crisis', 'mechCrisis', 'none', 2, 20, 0],
    ['decay_sun', 'decaySun', 'none', 2, 30, 25],
  ]);
  assert.equal(t.world('sky').resource.name, '能量');
  assert.equal(t.world('eighties').resource.name, '能量');
  assert.deepEqual(t.world('eighties').items.map(i => [i.id, i.handler, i.target, i.cost, i.unlock, i.cooldown]), [
    ['music_party', 'musicParty', 'none', 2, 20, 40],
    ['hologram_choir', 'hologramChoir', 'none', 1, 0, 15],
  ]);
  assert.deepEqual(t.world('sky').items.map(i => [i.handler, i.target, i.cost, i.unlock, i.cooldown]), [
    ['thunder', 'none', 1, 15, 12], ['turbulence', 'none', 2, 15, 20],
    ['skyRaid', 'lane', 2, 15, 30],
  ]);
  assert.equal(dark.items[0].cooldown, 10);
  assert.equal(dark.items[0].unlock, 0);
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
      else if (i.handler === 'musicParty') assert.deepEqual(i.options.map(o => o.id), ['jam_punk', 'jam_pop', 'jam_rap', 'jam_8bit', 'jam_metal']);
      else assert.ok(['sandstorm', 'necromancy', 'sunPlunder', 'bombardment', 'pirateLanding', 'powderKeg', 'rift', 'portal', 'chiHole', 'weaponRack', 'bronzeFormation', 'goldRush', 'desertTravel', 'minecartHeist', 'snowstorm', 'frostArmor', 'polarDomain', 'nightStorm', 'rainforestDrop', 'trapBombardment', 'mechCrisis', 'decaySun', 'tsunami', 'octopusParty', 'sharkAttack', 'hologramChoir', 'thunder', 'turbulence', 'skyRaid'].includes(i.handler), i.handler);
      for (const choice of [i, ...i.options]) assert.ok(choice.cost >= 1 && choice.cost <= w.resource.max, i.id);
    }
    assert.equal(w.resource?.max, 5, w.id);
    // every texture the tables name is shipped in mod/assets
    for (const tex of [w.resource?.texture, ...w.items.map(i => i.texture)].filter(Boolean)) {
      assert.ok(fs.existsSync(new URL('../mod/' + tex, import.meta.url)), tex);
    }
    assert.ok(game.lawns.includes(w.rules.stage), w.rules.stage);
    if (w.rules.mowers) assert.ok(game.levelModules.includes(w.rules.mowers), w.rules.mowers);
  }
});

test('all 236 numbered almanac entries are selectable alongside the original modern lawn cards', () => {
  const game = JSON.parse(fs.readFileSync(new URL('../docs/game-ids.json', import.meta.url), 'utf8'));
  const counts = { egypt: 15, pirate: 16, cowboy: 16, kongfu: 42, iceage: 17, lostcity: 17, future: 16,
    dark: 16, beach: 18, sky: 12, eighties: 18, dino: 12, modern: 29 };
  const ids = new Set();
  assert.equal(new Set(PLACEHOLDER_PLANTS).size, PLACEHOLDER_PLANTS.length);
  for (const { id, zombies } of buildTables(texts).worlds) {
    const cards = zombieCardMap({ id, zombies });
    assert.equal(cards.length, counts[id], id);
    for (const { placeholder, card } of cards) {
      assert.ok(game.plants.includes(placeholder), placeholder);
      assert.ok(!ids.has(card.id) && game.zombies.includes(card.id), card.id);
      ids.add(card.id);
    }
  }
  assert.equal(ids.size, 236 + 8);
});

test('Kongfu boss cards show and charge their individual brain costs', () => {
  const world = buildTables(texts).world('kongfu');
  const cards = zombieCardMap(world).map(entry => entry.card);
  for (const [id, cost] of [['kongfu_boss_explode', 600], ['kongfu_boss_blade', 800], ['kongfu_boss_chi', 1000]]) {
    assert.equal(cards.find(card => card.id === id)?.cost, cost, id);
    const economy = new MatchEconomy(world, { zombies: [id] });
    economy.brains = cost - 1;
    assert.equal(economy.validate(id, 2, 8).reason, 'brains', id);
    economy.brains = cost;
    const result = economy.validate(id, 2, 8);
    assert.ok(result.ok, id);
    economy.commit(result.card);
    assert.equal(economy.brains, 0, id);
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
  const steps = [[60, 9, 12], [120, 12, 16.5], [180, 16.5, 21], [300, 21, 25.5], [420, 25.5, 30]];
  for (const [at, before, after] of steps) {
    assert.equal(e.rate(at - .01), before);
    assert.equal(e.rate(at), after);
    assert.equal(e.brainsBetween(at - .25, at + .75), .25 * before + .75 * after);
  }
  assert.equal(e.brainsBetween(0, 480), 9630);
  for (let i = 0; i < 480 * 10; i++) e.tick(0.1);
  assert.equal(e.t, 480);
  assert.ok(Math.abs(e.brains - 9780) < 1e-6);
});

test('all zombie cards recover 30% faster without changing item or option cooldowns', () => {
  const current = buildTables(texts);
  const base = buildTables({ ...texts, rules: texts.rules.replace(/,1\.3$/m, ',1') });
  for (const world of current.worlds) {
    const original = base.world(world.id);
    assert.equal(world.rules.zombie_cooldown_rate, 1.3);
    assert.deepEqual(world.items, original.items);
    for (const [index, card] of world.zombies.entries()) {
      assert.equal(card.cooldown, original.zombies[index].cooldown / 1.3, card.id);
    }
  }
  const economy = new MatchEconomy(current.world('egypt'), { zombies: ['mummy'] });
  economy.commit(economy.validate('mummy', 1, 8).card);
  assert.equal(economy.cooldownLeft('mummy'), 5 / 1.3);
  for (let i = 0; i < 3; i++) economy.tick(1);
  economy.tick(.84);
  assert.equal(economy.validate('mummy', 1, 8).reason, 'cooldown');
  assert.ok(economy.state().cd.mummy > 0);
  economy.tick(.01);
  assert.equal(economy.validate('mummy', 1, 8).ok, true);
  assert.equal(economy.state().cd.mummy, undefined);
});

test('all zombie cards are unlocked at time zero, including bosses', () => {
  for (const world of buildTables(texts).worlds) {
    for (const card of world.zombies.filter(z => z.enabled)) {
      const econ = new MatchEconomy(world, { zombies: [card.id] });
      assert.equal(card.unlock, 0, card.id);
      econ.brains = card.cost;
      assert.equal(econ.validate(card.id, 2, 8).ok, true, card.id);
    }
  }
});

test('economy: validation of zone, cooldown, cost', () => {
  const world = buildTables(texts).world('egypt');
  const e = new MatchEconomy(world, { zombies: ['mummy', 'mummy_armor2', 'egypt_gargantuar'] });
  assert.equal(e.validate('mummy', 2, 5).reason, 'outside-zone');
  assert.equal(e.validate('mummy', 5, 8).reason, 'bad-lane');
  assert.equal(e.validate('pharaoh', 2, 8).reason, 'unknown-card');
  assert.equal(e.validate('mummy_armor2', 2, 8).ok, true);
  assert.equal(e.validate('egypt_gargantuar', 2, 8).reason, 'brains');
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

test('all worlds cap zombie energy at five through gains, spending and refunds', () => {
  for (const world of buildTables(texts).worlds) {
    const econ = new MatchEconomy(world);
    assert.equal(econ.state().energy, 1, world.id);
    for (let i = 0; i < 150; i++) econ.tick(1);
    assert.equal(econ.state().energy, 5, world.id);
    const brains = econ.brains;
    econ.onPlantKilled(500);
    econ.onMowerTriggered();
    assert.equal(econ.energy, 5, world.id);
    const skill = { id: 'skill', currency: 'energy', cost: 2 };
    econ.commit(skill);
    assert.equal(econ.energy, 3, world.id);
    econ.onMowerTriggered();
    assert.equal(econ.energy, 4, world.id);
    econ.refund(skill);
    assert.equal(econ.energy, 5, world.id);
    assert.equal(econ.brains, brains, world.id);
  }
});

test('old resource tables and serialized worlds cannot override the five-slot cap', () => {
  for (const max of ['3', '9', '']) {
    const resources = 'world,resource_id,start,max\negypt,scene_energy,8,' + max;
    const world = buildTables({ ...texts, resources }).world('egypt');
    assert.equal(world.resource.max, 5);
    assert.equal(world.resource.start, 5);
    const resource = { ...world.resource, max: Number(max), start: 8 };
    const econ = new MatchEconomy({ ...world, resource });
    assert.equal(econ.energy, 5);
    econ.addEnergy(1);
    assert.equal(econ.energy, 5);
    assert.equal(resource.start, 8);
  }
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
