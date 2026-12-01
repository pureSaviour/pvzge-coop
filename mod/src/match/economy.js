// Authority-side match economy: brains, scene energy, cooldowns, unlocks, timer. Pure logic, no game calls.

export const LANES = 5;
export const MAX_SPAWN_COL = 10;
export const MAX_LOADOUT = 8;

export function itemChoice(card, optionId) {
  if (!card.options?.length) return optionId == null ? card : null;
  const option = card.options.find(o => o.id === optionId);
  if (!option) return null;
  const { id, name, ...values } = option;
  return {
    ...card, ...values, option: id, optionName: name,
    cooldownId: card.optionCooldowns ? `${card.id}:${id}` : card.id,
  };
}

export function cardStatus(card, econ) {
  if (!econ) return { locked: true, label: '…' };
  if (econ.testMode || econ.remaining?.[card.id] > 0) return { locked: false, cd: 0, poor: false };
  if (econ.t < card.unlock) return { locked: true, label: `${Math.ceil(card.unlock - econ.t)}s` };
  const cd = econ.cd?.[card.cooldownId ?? card.id] || 0;
  const poor = card.currency === 'brain' ? econ.brains < card.cost : econ.energy < card.cost;
  return { locked: false, cd, poor };
}

export function itemSlotStatus(item, econ) {
  const choices = item.options?.length ? item.options.map(o => itemChoice(item, o.id)) : [item];
  const available = choices.map(choice => cardStatus(choice, econ));
  const costs = choices.map(c => c.cost);
  const min = Math.min(...costs), max = Math.max(...costs);
  return {
    usable: available.some(s => !s.locked && !s.cd && !s.poor),
    cost: min === max ? String(min) : `${min}–${max}`,
    status: available.find(s => !s.locked && !s.cd) || available.find(s => !s.locked) || available[0],
    remaining: econ?.remaining?.[item.id] || 0,
  };
}

export class MatchEconomy {
  constructor(world, loadout = {}, { testMode = false } = {}) {
    this.world = world;
    this.rules = world.rules;
    this.testMode = testMode;
    this.t = 0;
    this.brains = this.rules.brain_start;
    this.resource = world.resource || null;
    this.energy = this.resource ? this.resource.start : 0;
    this.passiveClock = 0;
    this.readyAt = new Map();   // card id -> match time when usable again
    this.remaining = new Map(); // item id -> unused placements in a paid activation
    this.stats = { zombiesPlaced: 0, itemsUsed: 0, plantsKilled: 0, brainsSpent: 0 };
    this.setLoadout(loadout);
  }

  // Cards the zombie side may use. Unknown or disabled ids are ignored; missing lists mean "defaults".
  setLoadout(loadout = {}) {
    const world = this.world;
    const list = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string') : null);
    const zombieIds = new Set((list(loadout?.zombies) || world.zombies.filter(z => z.enabled).map(z => z.id)).slice(0, MAX_LOADOUT));
    const itemIds = new Set(list(loadout?.items) || world.items.map(i => i.id));
    this.cards = new Map();
    for (const z of world.zombies) if (z.enabled && zombieIds.has(z.id)) this.cards.set(z.id, z);
    for (const i of world.items) if (this.resource && itemIds.has(i.id)) this.cards.set(i.id, i);
  }

  // brains per second at match time t (seconds)
  rate(t = this.t) {
    const { brain_r0: r0, brain_accel: a, brain_rmax: max } = this.rules;
    return Math.min(max, r0 + a * (t / 60));
  }

  // exact integral of rate() over [t0, t1], respecting the cap
  brainsBetween(t0, t1) {
    const { brain_r0: r0, brain_accel: a, brain_rmax: max } = this.rules;
    if (t1 <= t0) return 0;
    const k = a / 60;
    const capAt = k > 0 ? Math.max(0, (max - r0) / k) : Infinity;
    let total = 0;
    const linearEnd = Math.min(t1, capAt);
    if (linearEnd > t0) total += r0 * (linearEnd - t0) + (k / 2) * (linearEnd * linearEnd - t0 * t0);
    const flatStart = Math.max(t0, capAt);
    if (t1 > flatStart) total += Math.min(max, r0 + k * flatStart) * (t1 - flatStart);
    return total;
  }

  get timeLeft() {
    return Math.max(0, this.rules.match_s - this.t);
  }

  tick(dt) {
    if (!(dt > 0)) return;
    dt = Math.min(dt, 1);  // a long frame hitch must not dump a burst of brains
    this.brains += this.brainsBetween(this.t, this.t + dt);
    this.t += dt;
    if (this.resource && this.resource.passive > 0) {
      this.passiveClock += dt;
      while (this.passiveClock >= 30) { this.passiveClock -= 30; this.addEnergy(this.resource.passive); }
    }
  }

  addEnergy(amount) {
    if (!this.resource || !(amount > 0)) return;
    this.energy = Math.min(this.resource.max, this.energy + amount);
  }

  onPlantKilled(sunCost) {
    this.stats.plantsKilled++;
    if (this.resource) this.addEnergy(Math.round((sunCost || 0) * this.resource.killRatio));
  }

  onMowerTriggered() {
    if (this.resource) this.addEnergy(this.resource.mowerBonus);
  }

  cooldownLeft(id) {
    return Math.max(0, (this.readyAt.get(id) || 0) - this.t);
  }

  // Check a zombie-side command. Returns { ok, reason, card }.
  validate(id, lane, col, option) {
    const base = this.cards.get(id);
    if (!base) return { ok: false, reason: 'unknown-card' };
    const choice = itemChoice(base, option);
    if (!choice) return { ok: false, reason: 'bad-option' };
    const left = this.remaining.get(id) || 0;
    const card = left ? { ...choice, continuation: true } : choice;
    if (card.target !== 'none' && (!Number.isInteger(lane) || lane < 0 || lane >= LANES)) return { ok: false, reason: 'bad-lane', card };
    if (card.kind === 'zombie' || card.target === 'cell') {   // 'lane' items need only the lane, 'none' items nothing
      if (!Number.isInteger(col)) return { ok: false, reason: 'bad-column', card };
      const min = card.kind === 'zombie' ? this.rules.zombie_min_col : card.minCol;
      const max = card.kind === 'zombie' ? MAX_SPAWN_COL : 8;
      if (col < min || col > max) return { ok: false, reason: 'outside-zone', card };
    }
    if (this.timeLeft <= 0) return { ok: false, reason: 'match-over', card };
    if (this.testMode || card.continuation) return { ok: true, reason: null, card };
    if (this.t < card.unlock) return { ok: false, reason: 'locked', card };
    if (this.cooldownLeft(card.cooldownId ?? id) > 0) return { ok: false, reason: 'cooldown', card };
    if (card.currency === 'brain' ? this.brains < card.cost : this.energy < card.cost) {
      return { ok: false, reason: card.currency === 'brain' ? 'brains' : 'energy', card };
    }
    return { ok: true, reason: null, card };
  }

  commit(card) {
    if (card.continuation) {
      const left = this.remaining.get(card.id) - 1;
      if (left > 0) this.remaining.set(card.id, left);
      else this.remaining.delete(card.id);
      return;
    }
    if (card.placements > 1) this.remaining.set(card.id, card.placements - 1);
    this.stats[card.currency === 'brain' ? 'zombiesPlaced' : 'itemsUsed']++;
    if (this.testMode) return;
    if (card.currency === 'brain') { this.brains -= card.cost; this.stats.brainsSpent += card.cost; }
    else this.energy -= card.cost;
    if (card.cooldown > 0) this.readyAt.set(card.cooldownId ?? card.id, this.t + card.cooldown);
  }

  // Refund when the native spawn failed after commit.
  refund(card) {
    if (card.continuation) {
      this.remaining.set(card.id, (this.remaining.get(card.id) || 0) + 1);
      return;
    }
    if (card.placements > 1) this.remaining.delete(card.id);
    this.stats[card.currency === 'brain' ? 'zombiesPlaced' : 'itemsUsed']--;
    if (this.testMode) return;
    if (card.currency === 'brain') { this.brains += card.cost; this.stats.brainsSpent -= card.cost; }
    else this.energy = Math.min(this.resource.max, this.energy + card.cost);
    this.readyAt.delete(card.cooldownId ?? card.id);
  }

  state() {
    const cd = {};
    for (const id of this.readyAt.keys()) {
      const left = this.cooldownLeft(id);
      if (left > 0) cd[id] = Math.round(left * 10) / 10;
    }
    return {
      testMode: this.testMode,
      t: Math.round(this.t * 10) / 10,
      brains: Math.floor(this.brains),
      rate: Math.round(this.rate() * 100) / 100,
      energy: Math.floor(this.energy),
      timeLeft: Math.ceil(this.timeLeft),
      cd,
      ...(this.remaining.size ? { remaining: Object.fromEntries(this.remaining) } : {}),
    };
  }
}

export const REASON_TEXT = {
  'unknown-card': '这张卡不在卡组里',
  'bad-lane': '无效的行',
  'bad-column': '无效的列',
  'outside-zone': '只能放在底线及以后',
  'match-over': '对局已结束',
  disconnected: '连接已中断，重连后可继续操作',
  unconfirmed: '操作结果待确认，重连后会核对',
  locked: '尚未解锁',
  cooldown: '冷却中',
  brains: '脑子不足',
  energy: '场景资源不足',
  'spawn-failed': '游戏拒绝了这次放置',
  unsupported: '当前游戏版本暂不支持这个道具',
  'native-zombie-required': '本局植物方是简化机器人，此僵尸的能力需在真实游戏对局中测试',
  'fog-limit': '施放后会超过迷雾覆盖上限，请减少列数',
  'not-running': '对局尚未开始',
  'no-target': '没有可以作用的目标',
  'bad-option': '请选择这个道具的一个选项',
  'occupied': '请选一个没有植物的格子',
  'busy': '正在放置，请稍候',
};
