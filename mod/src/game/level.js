// Builds the PvP level (PvZ2 RTID level format) and gets both players into it.
// Authority (plant side) plays the real level. The replica (zombie side) mirrors its sun drops and mowers,
// and its native seed chooser offers placeholder plants that nativeCards.js
// shows as zombie cards (its sun counter shows brains).
import { zombieCardMap, MAX_ZOMBIE_SLOTS } from './placeholders.js';

export const ROLE_AUTHORITY = 'authority';
export const ROLE_REPLICA = 'replica';

export function buildLevelObjects(world, role) {
  const r = world.rules;
  const authority = role === ROLE_AUTHORITY;
  const modules = ['RTID(StandardIntro@LevelModules)', 'RTID(SeedBank@CurrentLevel)'];
  if (authority && !r.night) modules.push('RTID(DefaultSunDropper@LevelModules)');
  if (r.lawnmower && r.mowers) modules.push(`RTID(${r.mowers}@LevelModules)`);
  // Only the authority can lose to a zombie reaching the house; the replica never ends on its own.
  if (authority) modules.push('RTID(DefaultZombieWinCondition@LevelModules)');
  return [
    {
      objclass: 'LevelDefinition',
      objdata: {
        Name: `PvP · ${world.name}`,
        Description: authority ? '守住草坪直到倒计时结束！' : '用脑子召唤僵尸攻进房子！',
        WrittenBy: 'pvzge-pvp',
        StageModule: `RTID(${r.stage}@LevelModules)`,
        Loot: 'RTID(NoLoot@LevelModules)',
        StartingSun: authority ? r.sun_start : r.brain_start,
        Modules: modules,
      },
    },
    {
      objclass: 'SeedBankProperties',
      aliases: ['SeedBank'],
      objdata: authority
        ? { SelectionMethod: 'chooser', UnlockAll: true, PlantExcludeList: ['imitater'] }
        : { SelectionMethod: 'chooser', UnlockAll: true, OverrideSeedSlotsCount: MAX_ZOMBIE_SLOTS,
          PlantIncludeList: zombieCardMap(world).map(m => m.placeholder) },
    },
  ];
}

// Starts the PvP level the way the game's own "play local level" does (engine.startCustomLevel) and
// resolves once the level scene is up. The level is never written into the game's level data, so nothing
// has to be restored afterwards.
export class LevelLauncher {
  constructor({ ctx, engine, log = () => {} }) {
    this.ctx = ctx;
    this.engine = engine;
    this.log = log;
    this.objects = null;
    this.unsub = null;
  }

  prepare(world, role) {
    this.objects = buildLevelObjects(world, role);
    this.log(`PvP level built for ${world.id} (${role})`);
    return this.objects[0].objdata.Name;
  }

  // Resolves once the level has loaded; rejects if the game refuses to start it or after timeoutMs.
  async launch({ timeoutMs = 60000 } = {}) {
    this.cancel();
    let warning = null;
    const sceneBefore = this.currentScene();
    const loaded = new Promise((resolve, reject) => {
      const offs = [];
      const done = fn => { clearTimeout(timer); clearInterval(poll); offs.forEach(off => { try { off(); } catch {} }); this.unsub = null; fn(); };
      const timer = setTimeout(() => done(() => reject(new Error('等待进入关卡超时' + (warning ? '（' + warning + '）' : '')))), timeoutMs);
      offs.push(this.ctx.levels.onLevelLoaded(() => done(resolve)));
      if (this.ctx.game?.watchState) {
        offs.push(this.ctx.game.watchState(ev => { if (ev.current?.available && ev.current.sceneName === 'inGameScene') done(resolve); }, { intervalMs: 200 }));
      }
      // Independent of GP-Next's hooks: a new Cocos scene named inGameScene.
      const poll = setInterval(() => {
        const scene = this.currentScene();
        if (scene && scene !== sceneBefore && scene.name === 'inGameScene') done(resolve);
      }, 300);
      this.unsub = () => done(() => reject(new Error('cancelled')));
    });
    loaded.catch(() => {});
    let started;
    try { started = await this.engine.startCustomLevel(this.objects); }
    catch (e) { started = { ok: false, reason: e.message }; }
    if (!started.ok) {
      this.cancel();
      throw new Error('无法启动 PvP 关卡（' + started.reason + '），请把这条提示发给模组作者');
    }
    warning = started.warning || null;
    await loaded;
    return { direct: true, warning };
  }

  currentScene() {
    try { return this.engine.cc?.director?.getScene() || null; } catch { return null; }
  }

  cancel() {
    if (this.unsub) this.unsub();
  }

  // kept for MatchController: nothing was modified, so only pending waits are cancelled
  restore() {
    this.cancel();
  }
}
