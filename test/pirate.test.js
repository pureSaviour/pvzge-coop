import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildTables, DATA_FILES } from '../mod/src/data/tables.js';
import { M } from '../shared/protocol.js';
import { createBotLawn } from '../tools/bot-lawn.js';
import { fakeGame, fakeEngine } from './fakeGame.js';
import { LocalMatch } from './localMatch.js';

const world = buildTables(Object.fromEntries(Object.entries(DATA_FILES).map(([key, file]) =>
  [key, fs.readFileSync(new URL('../mod/' + file, import.meta.url), 'utf8')]))).world('pirate');
const row = ['swashbuckler', 'swashbuckler', 'seagull', 'cannon', 'pirate_captain'].sort();

function landing(t, game, engine = game.engine || fakeEngine()) {
  const packets = [];
  const lawn = new LocalMatch({ world, ctx: game.ctx, engine, loadout: { zombies: [] },
    send: msg => packets.push(msg) });
  lawn.begin();
  t.after(() => lawn.stop());
  const cast = async seq => {
    await lawn.onCommand({ op: 'useItem', id: 'pirate_landing', seq });
    assert.equal(packets.at(-1).k, M.ACK);
    return packets.at(-1).reason;
  };
  return { cast, packets, econ: lawn.econ };
}

test('pirate landing charges two at time zero, spawns five per lane and can be repeated immediately', async t => {
  const knownTypes = new Set(JSON.parse(fs.readFileSync(new URL('../docs/game-ids.json', import.meta.url), 'utf8')).zombies);
  const game = fakeGame({ knownTypes });
  const { cast, packets, econ } = landing(t, game);
  assert.equal(await cast(1), 'energy');
  assert.equal(game.spawned.length, 0);
  econ.addEnergy(3);
  assert.equal(await cast(2), null);
  assert.equal(await cast(2), null); // Retransmission of the same command.
  assert.equal(econ.energy, 2);
  assert.equal(econ.cooldownLeft('pirate_landing'), 0);
  assert.equal(game.spawned.length, 25);
  const zombies = game.find('zombie');
  assert.ok(zombies.every(z => z.col === 8));
  for (let lane = 0; lane < 5; lane++) {
    assert.deepEqual(zombies.filter(z => z.lane === lane).map(z => z.codename).sort(), row);
  }
  assert.equal(await cast(3), null);
  assert.equal(econ.energy, 0);
  assert.equal(await cast(4), 'energy');
  assert.equal(econ.stats.itemsUsed, 2);
  assert.equal(econ.stats.brainsSpent, 0);
  assert.equal(econ.stats.zombiesPlaced, 0);
  game.tick(10);
  assert.equal(game.spawned.length, 50);
  assert.equal(packets.filter(p => p.k === M.SPAWNED).length, 50);
});

test('a failed landing refunds the cast and a refused type does not block the rest of the wave', async t => {
  const game = fakeGame();
  const engine = { spawnZombieAt: async () => [] };
  const { cast, econ } = landing(t, game, engine);
  econ.addEnergy(1);
  assert.equal(await cast(1), 'spawn-failed');
  assert.equal(econ.energy, 2);
  assert.equal(econ.stats.itemsUsed, 0);
  engine.spawnZombieAt = async (type, lane, col) => {
    if (type === 'seagull') throw new Error('unavailable');
    return [{ uuid: game.add('zombie', type, lane, col).id }];
  };
  assert.equal(await cast(2), null);
  assert.equal(game.find('zombie').length, 20);
  assert.equal(econ.energy, 0);
  assert.equal(econ.stats.itemsUsed, 1);
});

test('the plant bot supports the landing without enabling unsupported individual cards', async t => {
  const game = createBotLawn(world);
  const { cast, packets, econ } = landing(t, game);
  assert.equal(game.engine.supportsZombie('swashbuckler'), false);
  econ.addEnergy(1);
  assert.equal(await cast(1), null);
  const types = packets.filter(p => p.k === M.SPAWNED && p.e[1] === 'zombie').map(p => p.e[2]);
  assert.deepEqual(types.sort(), Array(5).fill(row).flat().sort());
});
