// Builds the PvP level (PvZ2 RTID level format) and gets both players into it.
// The plant side reports events from the native lawn. The replica (zombie side) mirrors its sun drops and mowers,
// and its native seed chooser offers placeholder plants that nativeCards.js
// shows as zombie cards (its sun counter shows brains).
import { zombieCardMap, MAX_ZOMBIE_SLOTS } from './placeholders.js';
import { BEACH_TIDE_COLUMNS } from './beach.js';
import { lostCityTrapTiles } from './lostCity.js';
import { prepareZombieEnergySlots } from './nativeHud.js';

export const ROLE_LAWN = 'lawn';
export const ROLE_REPLICA = 'replica';

export function buildLevelObjects(world, role) {
  const r = world.rules;
  const lawn = role === ROLE_LAWN;
  const beach = world.id === 'beach';
  const lostCity = world.id === 'lostcity';
  const modules = ['RTID(StandardIntro@LevelModules)'];
  // BeachStage supplies the scenery. TideProperties sets the native water
  // cells and enables aquatic plants (including lily pads) in the chooser.
  if (beach) modules.push('RTID(Tide@CurrentLevel)');
  if (lostCity) modules.push('RTID(LostCityTraps@CurrentLevel)');
  modules.push('RTID(SeedBank@CurrentLevel)');
  if (lawn && !r.night) modules.push('RTID(DefaultSunDropper@LevelModules)');
  if (r.lawnmower && r.mowers) modules.push(`RTID(${r.mowers}@LevelModules)`);
  // The native loss condition supplies the house observation to the referee.
  if (lawn) modules.push('RTID(DefaultZombieWinCondition@LevelModules)');
  const objects = [
    {
      objclass: 'LevelDefinition',
      objdata: {
        Name: `PvP · ${world.name}`,
        Description: lawn ? '守住草坪直到倒计时结束！' : '用脑子召唤僵尸攻进房子！',
        WrittenBy: 'pvzge-pvp',
        StageModule: `RTID(${r.stage}@LevelModules)`,
        Loot: 'RTID(NoLoot@LevelModules)',
        StartingSun: lawn ? r.sun_start : r.brain_start,
        Modules: modules,
      },
    },
    {
      objclass: 'SeedBankProperties',
      aliases: ['SeedBank'],
      objdata: lawn
        ? { SelectionMethod: 'chooser', UnlockAll: true, PlantExcludeList: ['imitater'] }
        : { SelectionMethod: 'chooser', UnlockAll: true, OverrideSeedSlotsCount: MAX_ZOMBIE_SLOTS,
          PlantIncludeList: zombieCardMap(world).map(m => m.placeholder) },
    },
  ];
  if (beach) objects.push({
    objclass: 'TideProperties',
    aliases: ['Tide'],
    objdata: { StartingWaveLocation: BEACH_TIDE_COLUMNS },
  });
  if (lostCity) objects.push({
    objclass: 'TrapTileProperties',
    aliases: ['LostCityTraps'],
    objdata: { TrapTiles: lostCityTrapTiles() },
  });
  return objects;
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
    this.zombieEnergy = role === ROLE_REPLICA && !!world.resource;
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
    if (this.zombieEnergy) {
      try { this.restoreSlots = prepareZombieEnergySlots(this.engine); }
      catch (e) { this.log('zombie energy slots: ' + e.message); }
    }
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
    this.restoreSlots?.();
    this.restoreSlots = null;
    if (this.unsub) this.unsub();
  }

  // Also remove an unused meter hook if the level never finished loading.
  restore() {
    this.cancel();
  }
}
