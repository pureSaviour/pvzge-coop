// Shared by the mod, the helper and the bot peer. Keep it dependency-free.

export const PROTOCOL_VERSION = 7;
export const APP_ID = 'pvzge-pvp';

export const HELPER_PORT = 47800;        // 127.0.0.1, mod <-> helper (HTTP + WebSocket)
export const DISCOVERY_PORT = 47801;     // UDP, LAN room announcements
export const PEER_PORT = 47802;          // TCP WebSocket, helper <-> helper
export const MULTICAST_GROUP = '239.255.80.86';
export const ANNOUNCE_INTERVAL_MS = 1000;
export const ROOM_EXPIRE_MS = 3500;
export const PEER_HEARTBEAT_MS = 2000;
export const PEER_TIMEOUT_MS = 6000;
export const SNAPSHOT_MS = 100;
export const RECONNECT_WINDOW_MS = 30000;
export const PAUSE_REFRESH_MS = 2000;
export const zombieLifeId = sequence => `z:${sequence}`;
export const isZombieLife = id => typeof id === 'string' && id.startsWith('z:');
export const plantLifeId = sequence => `p:${sequence}`;
export const isPlantLife = id => typeof id === 'string' && id.startsWith('p:');
export const isForfeit = msg => msg?.k === M.CMD && (msg.op === 'left' || msg.op === 'surrender');

// Control messages between the mod and its local helper ({ t: <type>, ... }).
export const C = Object.freeze({
  // mod -> helper
  HELLO: 'hello',            // { name, protocol }
  HOST: 'host',              // { transport, room: { name, meta } }
  UNHOST: 'unhost',
  DISCOVER: 'discover',      // { transport, on }
  JOIN: 'join',              // { transport, address, port, roomId? }
  SEND: 'send',              // { data }
  LEAVE: 'leave',
  // helper -> mod
  WELCOME: 'welcome',        // { helperVersion, protocol, transports, addresses }
  HOSTING: 'hosting',        // { port, addresses, roomId }
  FALLBACK: 'fallback',      // TCP failed, trying the LAN datagram path
  ROOMS: 'rooms',            // { rooms: [{ id, name, hostName, address, port, players, meta }] }
  PEER_OPEN: 'peerOpen',     // { role: 'host'|'guest', remote, via }
  PEER: 'peer',              // { data }
  PEER_CLOSE: 'peerClose',   // { reason }
  ERROR: 'error',            // { code, message }
});

// Game messages between the two mods, carried inside C.SEND / C.PEER ({ k: <kind>, ... }).
export const M = Object.freeze({
  HELLO: 'hello',            // { name, modVersion, protocol, dataHash }
  ROOM: 'room',              // room host -> guest: full room state
  READY: 'ready',            // guest -> host: { ready }
  WORLD: 'world',            // delegated guest -> host: { world?, testMode?, start? }
  SWAP: 'swap',              // guest -> host: request side swap
  BACK: 'back',              // guest -> host: back to the room from the result screen
  START: 'start',            // room host -> guest: { matchId, world, hostSide }
  NATIVE: 'native',          // both clients -> host helper: native lifecycle observations
  LOADOUT: 'loadout',        // zombie chooser -> referee: { zombies: [id], items: [id] }
  BEGIN: 'begin',            // referee -> both: shared clock, private zombie economy
  CMD: 'cmd',                // player -> referee: { seq, op, id, lane, col, option? }, detonateSun uses the drop id only
  EXECUTE: 'execute',        // referee -> native lawn: approved command
  EXECUTED: 'executed',      // native lawn -> referee: { seq, ok, reason, sunUnspent? } (failed pre-damage scan only)
  RESYNC: 'resync',          // referee -> native lawn: request a fresh baseline
  PAUSE: 'pause',            // referee -> peer: { paused }
  ACK: 'ack',                // referee -> zombie only: { seq, ok, reason, econ }
  // The native lawn reports observations. The referee sequences and sends them to both clients.
  SPAWNED: 'spawned',        // { e: EntityTuple }
  ANIMATION: 'animation',    // { id, animation }
  MOVED: 'moved',            // { ents: EntityTuple[] } (discontinuous movement)
  IMPACT: 'impact',          // { e: EntityTuple } (observed projectile damage)
  REMOVED: 'removed',        // referee only: { id, effect?, source?, position?, mower?, flags?, animation? }
  ITEM: 'item',              // { handler, type, lane, col, replayUntil? }
  SNAP: 'snap',              // { ready, econ, ents, deaths, botLawn, scannedZombies, scannedPlants, projectiles?, sounds?, sceneItems?, mowerFrames? }
  END: 'end',                // referee -> both: { winner, reason, stats }
  LEAVE: 'leave',            // either -> other
  PING: 'ping',
  PONG: 'pong',
});

export const MATCH_KINDS = new Set([M.NATIVE, M.LOADOUT, M.BEGIN, M.CMD, M.EXECUTE, M.EXECUTED, M.RESYNC, M.PAUSE,
  M.ACK, M.SPAWNED, M.ANIMATION, M.MOVED, M.IMPACT, M.REMOVED, M.ITEM, M.SNAP, M.END]);

export const SIDES = Object.freeze({ PLANT: 'plant', ZOMBIE: 'zombie' });
export const otherSide = side => (side === SIDES.PLANT ? SIDES.ZOMBIE : SIDES.PLANT);

// The plant player needs the match clock, never the zombie player's wallet.
export const matchClock = ({ t, timeLeft, testMode }) => ({ t, timeLeft, testMode });
export function plantResult(result) {
  if (!result?.stats) return result;
  const { zombiesPlaced, itemsUsed, plantsKilled } = result.stats;
  return { ...result, stats: { zombiesPlaced, itemsUsed, plantsKilled } };
}

// SNAP may include sunDrops: [id, column, lane, height in lane units, value, native mode, [scaleX, scaleY]?][].
// Compact entity encoding used in SPAWNED / SNAP:
// Trailing zombie fields are optional. boardX is measured in cells from the first cell center.
export function packEntity(e) {
  const tuple = [e.id, e.kind, e.type, e.lane, e.col, round1(e.x), round1(e.hp)];
  if (Number.isFinite(e.boardX)) {
    tuple.push(Math.round(e.boardX * 1000) / 1000, e.pose ?? null);
    if (e.animation || e.ignited != null || e.haveImp != null || e.potions || e.knightHp != null) {
      tuple.push(e.animation ?? null, e.ignited ?? null, e.haveImp ?? null);
      if (e.potions || e.knightHp != null) tuple.push(e.potions ?? null);
      if (e.knightHp != null) tuple.push(round1(e.knightHp));
    }
    if (e.elevation != null || e.facing != null) {
      while (tuple.length < 14) tuple.push(null);
      tuple.push(Number.isFinite(e.elevation) ? Math.round(e.elevation * 1000) / 1000 : null, e.facing ?? null);
    }
    if (e.crisisHp) {
      while (tuple.length < 16) tuple.push(null);
      tuple.push(true);
    }
  }
  return tuple;
}
export function unpackEntity(a) {
  if (!Array.isArray(a) || a.length < 7) return null;
  const [id, kind, type, lane, col, x, hp, boardX, pose, animation, ignited, haveImp, potions, knightHp, elevation, facing] = a;
  return { id: String(id), kind, type, lane, col, x, hp, boardX, pose, animation, ignited, haveImp, potions, knightHp, elevation, facing,
    crisisHp: a[16] === true };
}
const round1 = v => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

export function encode(msg) {
  return JSON.stringify(msg);
}

export function decode(raw) {
  if (typeof raw !== 'string') {
    if (raw && typeof raw.toString === 'function') raw = raw.toString();
    else return null;
  }
  if (raw.length > 1 << 20) return null;
  try {
    const msg = JSON.parse(raw);
    return msg && typeof msg === 'object' && !Array.isArray(msg) ? msg : null;
  } catch {
    return null;
  }
}

const PEER_KINDS = new Set(Object.values(M));
export function isPeerMessage(msg) {
  return !!msg && typeof msg.k === 'string' && PEER_KINDS.has(msg.k);
}

export function isAnnouncement(msg) {
  return !!msg && msg.app === APP_ID && typeof msg.id === 'string' && Number.isInteger(msg.port);
}
