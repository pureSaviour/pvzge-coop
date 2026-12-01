// A tiny stand-in for the GP-Next ctx surface used by Authority / Replica.
// armour: { nativeType: baseCodename } — like the game, an armoured type spawns [armour entity, zombie entity]
// and the zombie reports its base codename with core + armour health.
// noHealth: snapshots carry no health (the bot's simulated lawn has no real hit points, so a replica
// must not "correct" the real game's zombies towards made-up numbers).
export function fakeGame({ knownTypes = null, maxCol = 10, armour = {}, noHealth = false } = {}) {
  const spawned = [];
  let seq = 0;
  const ents = new Map();
  const watchers = [];
  const deathWatchers = [];
  const ticks = [];
  const intervals = [];
  const stateWatchers = [];
  const log = [];

  function handle(e) {
    return {
      id: e.id, kind: e.kind, codename: e.codename,
      snapshot: () => ({ id: e.id, kind: e.kind, codename: e.codename, laneIndex: e.lane, columnIndex: e.col,
        position: { x: e.x, y: 0, z: 0 }, alive: e.alive, health: noHealth ? null : { current: e.hp, totalCurrent: e.hp, totalMax: e.max }, team: e.kind }),
      isAlive: () => e.alive,
      getHealth: () => ({ current: e.hp, totalCurrent: e.hp, totalMax: e.max }),
      eliminate: () => { kill(e.id); return { ok: true }; },
      damage: n => { e.hp = Math.max(0, e.hp - n); if (e.hp === 0) kill(e.id); return { ok: true }; },
      heal: n => { e.hp = Math.min(e.max, e.hp + n); return { ok: true }; },
      supports: () => true,
      moveToCell: (lane, col) => { e.lane = lane; e.col = col; e.x = col * 80; return true; },
    };
  }

  function add(kind, codename, lane, col, hp = 100) {
    const e = { id: 'e' + ++seq, kind, codename, lane, col, x: col * 80, hp, max: hp, alive: true };
    ents.set(e.id, e);
    const h = handle(e);
    for (const w of watchers) w({ type: 'added', handle: h, previous: null, current: h.snapshot() });
    return h;
  }

  function kill(id, source = null) {
    const e = ents.get(id);
    if (!e || !e.alive) return;
    const h = handle(e);
    const before = h.snapshot();
    e.alive = false;
    ents.delete(id);
    for (const w of deathWatchers) w({ type: 'death', target: h, source, before, after: h.snapshot() });
    for (const w of watchers) w({ type: 'removed', handle: h, previous: before, current: null });
  }

  const matches = (e, q = {}) => {
    const kinds = q.kinds || (q.kind ? [q.kind] : null);
    if (kinds && !kinds.includes(e.kind)) return false;
    if (q.alive !== undefined && e.alive !== q.alive) return false;
    return true;
  };

  const ctx = {
    spawns: {
      spawn: async ({ kind, type, at }) => {
        if ((knownTypes && !knownTypes.has(type)) || at.columnIndex > maxCol) return { ok: false, reason: 'refused', entities: [] };
        spawned.push(type);
        if (kind === 'zombie' && armour[type]) {
          const plate = add('armor', type + '_armour', at.laneIndex, at.columnIndex, 370);
          return { ok: true, entities: [plate, add('zombie', armour[type], at.laneIndex, at.columnIndex, 560)] };
        }
        return { ok: true, entities: [add(kind, type, at.laneIndex, at.columnIndex)] };
      },
    },
    entities: {
      list: q => [...ents.values()].filter(e => matches(e, q)).map(handle),
      listInCell: (lane, col, q) => [...ents.values()].filter(e => e.lane === lane && e.col === col && matches(e, q)).map(handle),
      watch: (q, fn) => { const w = ev => { const e = ents.get(ev.handle.id) || { kind: ev.handle.kind, alive: false }; if (matches({ ...e, alive: e.alive }, { kinds: q?.kinds || q?.kind })) fn(ev); }; watchers.push(w); return () => watchers.splice(watchers.indexOf(w), 1); },
      watchDeath: fn => { deathWatchers.push(fn); return () => {}; },
    },
    clock: { onTick: fn => { ticks.push(fn); return () => ticks.splice(ticks.indexOf(fn), 1); } },
    runtime: { setInterval: fn => { intervals.push(fn); return () => intervals.splice(intervals.indexOf(fn), 1); } },
    game: { watchState: fn => { stateWatchers.push(fn); return () => {}; } },
    player: { setSun: v => log.push(['sun', v]) },
    plants: { getProps: () => ({ objdata: { SunCost: 100 } }) },
    status: { layers: { apply: () => ({ ok: true }) } },
  };

  return {
    ctx, ents, add, kill, log, spawned,
    tick: dt => ticks.forEach(fn => fn({ deltaSeconds: dt, paused: false })),
    interval: () => intervals.forEach(fn => fn()),
    setState: s => stateWatchers.forEach(fn => fn({ current: s })),
    find: (kind, codename) => [...ents.values()].filter(e => e.kind === kind && (!codename || e.codename === codename)),
  };
}

export const fakeEngine = () => ({ forceWin: () => true, forceLose: () => true, spawnDinosaur: () => false });
export const flush = () => new Promise(r => setTimeout(r, 0));
