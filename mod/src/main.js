// PvZGE PvP 对战模组 —— GP-Next JS 模组入口
import { buildTables, validateAgainstGame, dataHash, DATA_FILES } from './data/tables.js';
import { createEngine } from './game/engine.js';
import { HelperClient } from './net/helperClient.js';
import { tauriFs, createFileBridgeSocketClass, BRIDGE_DIR } from './net/fileBridge.js';
import { LobbySession } from './net/session.js';
import { MatchController } from './game/match.js';
import { cardArt } from './game/nativeCards.js';
import { createOverlay } from './ui/overlay.js';
import { PvpApp } from './ui/app.js';
import { Hud } from './ui/hud.js';
import { MenuEntry } from './ui/menuEntry.js';
import pack from '../pack.json' with { type: 'json' };

export const VERSION = pack.version;

export async function setup(ctx) {
  // Keep the last log lines so a player can copy them into a bug report ("复制诊断信息").
  const recent = [];
  const syncLog = [];
  const trace = entry => {
    syncLog.push({ loggedAt: new Date().toISOString(), ...entry });
    if (syncLog.length > 400) syncLog.shift();
  };
  const remember = (level, msg) => {
    recent.push(`${new Date().toISOString().slice(11, 19)} ${level} ${msg}`);
    if (recent.length > 200) recent.shift();
  };
  const log = msg => { remember('info', msg); ctx.log.info('[pvp] ' + msg); };
  const warn = msg => { remember('warn', msg); ctx.log.warn('[pvp] ' + msg); };

  // ---------- data ----------
  const own = ctx.files.own();
  const texts = {};
  for (const [key, path] of Object.entries(DATA_FILES)) texts[key] = (await own.readText(path)) || '';
  const tables = buildTables(texts);
  tables.warnings.forEach(warn);
  try {
    const known = new Set();
    for (const e of ctx.zombies.listTypeEntries() || []) {
      if (e?.id) known.add(e.id);
      for (const a of e?.aliases || []) known.add(a);
    }
    validateAgainstGame(tables, known).forEach(warn);
  } catch (e) { warn('无法读取游戏僵尸列表：' + e.message); }
  const hash = dataHash(texts);

  // ---------- player name ----------
  let name = '';
  try {
    await ctx.settings.defineSchema({
      title: 'PvP 对战',
      fields: [{ key: 'playerName', type: 'text', label: '玩家昵称', default: '' }],
    });
    name = String((await ctx.settings.get('playerName')) || '').trim();
  } catch {}
  if (!name) name = '玩家' + Math.floor(100 + Math.random() * 900);

  // ---------- services ----------
  const engine = createEngine(ctx, log);
  engine.init();
  // The desktop game's CSP blocks 127.0.0.1 (probe v2), so use the file mailbox when Tauri FS is there.
  const fs = tauriFs();
  const link = fs
    ? new HelperClient({ name, url: 'file-bridge', WebSocketImpl: createFileBridgeSocketClass(fs) })
    : new HelperClient({ name, ...(globalThis.__PVP_HELPER_URL__ ? { url: globalThis.__PVP_HELPER_URL__ } : {}) });   // override: dev harness only
  log('helper link: ' + (fs ? 'file bridge (' + BRIDGE_DIR + ')' : 'websocket'));
  const session = new LobbySession(link, { name, modVersion: VERSION, dataHash: hash,
    defaultWorld: tables.worlds.find(w => w.enabled)?.id, isWorldEnabled: id => !!tables.world(id)?.enabled });
  const match = new MatchController({ ctx, engine, session, tables, log, trace });
  const overlay = createOverlay();
  const app = new PvpApp({ overlay, session, link, match, tables, log, exitLevel: () => engine.isInGame() && engine.exitLevel() });
  const hud = new Hud({ overlay, match, engine, tables, log });
  const entry = new MenuEntry({ overlay, engine, onOpen: () => app.show(), isBusy: () => app.open || hud.active, log });

  ctx.controls.definePanel({
    title: 'PvP 对战',
    description: '主菜单左上角也有「PvP 对战」入口。联机需要先运行 pvp-helper。',
    groups: [{
      title: '入口',
      items: [
        { type: 'action', key: 'open', label: '打开 PvP 大厅', onClick: () => app.show() },
        { type: 'readonly', key: 'helper', label: '联机助手', getValue: () => ({ online: '已连接', connecting: '连接中', offline: '未连接' }[link.status]) },
        { type: 'readonly', key: 'name', label: '玩家昵称（在模组设置里修改）', getValue: () => name },
        { type: 'readonly', key: 'data', label: '数据表校验码', getValue: () => hash },
        { type: 'action', key: 'diag', label: '复制诊断信息（反馈问题时用）', onClick: async () => {
          const report = JSON.stringify({
            version: VERSION, dataHash: hash, at: new Date().toISOString(), platform: (() => { try { return ctx.compat.getPlatformVersion(); } catch { return null; } })(),
            scene: engine.sceneName(), helper: { status: link.status, transports: link.transports, peerRole: link.peerRole },
            room: session.room && { phase: session.room.phase, isHost: session.room.isHost, side: session.mySide, world: session.room.world, peer: session.room.peer },
            match: match.state && { phase: match.state.phase, side: match.state.side, error: match.state.error, warning: match.state.warning, result: match.state.result,
              nativeCards: match.state.nativeCards, loadoutSent: match.state.loadoutSent, loadout: match.state.loadout, selected: match.selectedId,
              econ: match.state.econ && { t: match.state.econ.t, brains: match.state.econ.brains, cd: match.state.econ.cd } },
            cardArt: { status: cardArt.status, seen: cardArt.seen || null },
            engine: engine.diagnostics, log: recent, sync: { playback: match.replica?.diagnostics(), log: syncLog },
          }, null, 1);
          let copied = false;
          try { await navigator.clipboard.writeText(report); copied = true; } catch {}
          ctx.ui.toast(copied ? '诊断信息已复制，粘贴发给作者即可' : '复制失败，请查看 F9 日志', copied ? 'success' : 'warning');
        } },
      ],
    }],
  });

  log(`v${VERSION} loaded: ${tables.worlds.length} worlds, data ${hash}`);

  const cleanup = () => {
    try { session.room && session.leave(); } catch {}
    entry.dispose();
    hud.dispose();
    app.dispose();
    match.dispose();
    session.dispose();
    link.close();
    overlay.destroy();
  };
  ctx.runtime.onDispose(cleanup, 'pvp');
  if (typeof window !== 'undefined') window.__pvzgePvp = { version: VERSION, session, match, link, tables, engine };
}

export default { setup };
