import { parseCsv } from './csv.js';
import { sceneResource } from '../match/economy.js';

export const DATA_FILES = {
  rules: 'data/rules.csv',
  zombies: 'data/zombies.csv',
  resources: 'data/scene_resources.csv',
  items: 'data/scene_items.csv',
  itemOptions: 'data/scene_item_options.csv',
};

const RULE_NUMBERS = ['sun_start', 'brain_start', 'match_s', 'zombie_cooldown_rate',
  'plant_max_col', 'zombie_min_col', 'lawnmower', 'night', 'enabled'];

const num = (v, fallback = 0) => {
  if (v === undefined || v === null || String(v).trim() === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

// texts: { rules, zombies, resources, items } -> normalised tables
export function buildTables(texts) {
  const warnings = [];
  const ruleRows = parseCsv(texts.rules || '');
  const defaults = ruleRows.find(r => r.world === '*') || {};
  const worlds = [];
  for (const row of ruleRows) {
    if (!row.world || row.world === '*') continue;
    const merged = {};
    for (const [key, value] of Object.entries(defaults)) merged[key] = value;
    for (const [key, value] of Object.entries(row)) if (value !== '') merged[key] = value;
    const rules = {};
    for (const [key, value] of Object.entries(merged)) rules[key] = RULE_NUMBERS.includes(key) ? num(value) : value;
    rules.world = row.world;
    worlds.push({
      id: row.world,
      name: rules.name_zh || row.world,
      nameEn: rules.name_en || row.world,
      enabled: rules.enabled !== 0,
      rules,
      zombies: [],
      resource: null,
      items: [],
    });
  }
  const byId = new Map(worlds.map(w => [w.id, w]));

  for (const row of parseCsv(texts.zombies || '')) {
    const world = byId.get(row.world);
    if (!world) { warnings.push(`zombies.csv: 未知世界 ${row.world}`); continue; }
    if (!row.zombie_id) continue;
    // Resolve once so the referee, native card bar and HUD use the same duration.
    const rate = world.rules.zombie_cooldown_rate;
    world.zombies.push({
      kind: 'zombie', id: row.zombie_id, type: row.zombie_id, name: row.name_zh || row.zombie_id,
      cost: num(row.brain_cost, 50), cooldown: num(row.cooldown_s, 5) / (rate > 0 ? rate : 1), unlock: num(row.unlock_s, 0),
      order: num(row.order, 99), enabled: num(row.enabled, 1) !== 0, currency: 'brain',
    });
  }

  for (const row of parseCsv(texts.resources || '')) {
    const world = byId.get(row.world);
    if (!world) { warnings.push(`scene_resources.csv: 未知世界 ${row.world}`); continue; }
    world.resource = sceneResource({
      id: row.resource_id || 'scene_energy', name: row.name_zh || '场景资源', nameEn: row.name_en || 'Energy', icon: row.icon || '✨',
      start: num(row.start), passive: num(row.passive_per_30s), killRatio: num(row.kill_plant_ratio, 0.2),
      mowerBonus: num(row.mower_bonus), texture: row.texture || null,
    });
  }

  for (const row of parseCsv(texts.items || '')) {
    const world = byId.get(row.world);
    if (!world) { warnings.push(`scene_items.csv: 未知世界 ${row.world}`); continue; }
    if (!row.item_id) continue;
    world.items.push({
      kind: 'item', id: row.item_id, name: row.name_zh || row.item_id, icon: row.icon || '✨',
      cost: num(row.cost, 50), cooldown: num(row.cooldown_s, 20), unlock: num(row.unlock_s, 0),
      target: ['cell', 'none'].includes(row.target) ? row.target : 'lane', minCol: num(row.min_col, 0),
      handler: row.handler, type: row.entity_type, param: num(row.param, NaN), texture: row.texture || null, order: num(row.order, 99), enabled: true, currency: 'energy',
      options: [], placements: Math.max(1, Math.floor(num(row.placements, 1))), optionCooldowns: num(row.option_cooldowns) === 1,
    });
  }

  for (const row of parseCsv(texts.itemOptions || '')) {
    const item = byId.get(row.world)?.items.find(i => i.id === row.item_id);
    if (!item || !row.option_id || item.options.some(o => o.id === row.option_id)) {
      warnings.push(`scene_item_options.csv: 无效选项 ${row.world}/${row.item_id}/${row.option_id}`);
      continue;
    }
    item.options.push({
      id: row.option_id, name: row.name_zh || row.option_id,
      cost: num(row.cost, item.cost), cooldown: num(row.cooldown_s, item.cooldown), unlock: num(row.unlock_s, item.unlock),
      type: row.entity_type || item.type, param: num(row.param, item.param),
    });
  }

  for (const world of worlds) {
    world.zombies.sort((a, b) => a.order - b.order);
    world.items.sort((a, b) => a.order - b.order);
    if (world.items.some(i => i.handler === 'rift')) {
      // Keep references so validateAgainstGame can still disable unknown types.
      // The host helper only needs this world's own cards in its serialized rules.
      Object.defineProperty(world, 'riftPool', { value: worlds.filter(w => w.enabled).flatMap(w => w.zombies) });
    }
    if (world.items.length && !world.resource) warnings.push(`${world.id}: 配置了场景道具但没有场景资源`);
  }
  return { worlds, byId, warnings, world: id => byId.get(id) || null };
}

// Disable zombie rows whose type the running game does not know.
export function validateAgainstGame(tables, knownZombieIds) {
  if (!knownZombieIds || !knownZombieIds.size) return [];
  const warnings = [];
  for (const world of tables.worlds) {
    for (const z of world.zombies) {
      if (z.enabled && !knownZombieIds.has(z.id)) {
        z.enabled = false;
        warnings.push(`${world.id}: 游戏中没有僵尸类型 ${z.id}，已禁用`);
      }
    }
  }
  return warnings;
}

// FNV-1a over the raw CSV texts: both players must run the same data.
export function dataHash(texts) {
  let h = 0x811c9dc5;
  for (const key of Object.keys(DATA_FILES)) {
    const s = (texts[key] || '').replace(/\r/g, '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(16).padStart(8, '0');
}
