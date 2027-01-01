// Access to Cocos internals that GP-Next does not expose publicly.
// Everything here is best effort and guarded: a missing class or method returns null/false instead of throwing.
// Names marked PROBE are still unconfirmed; the rest were checked against the probe dumps in log/.
import { mirrorSunDrops, watchSunDrops } from './nativeSun.js';
import { spawnSunIdol } from './nativeSunIdol.js';
import { interceptFlatShots, mirrorProjectiles, watchProjectiles } from './nativeProjectiles.js';
import { mirrorBattleSounds, playThunderSound, watchBattleSounds } from './nativeSounds.js';
import { createPlantReplica } from './nativePlants.js';
import { mirrorMowers, watchMowers } from './nativeMowers.js';
import { knightHelmetHealth, mirrorKnightHelmet } from './nativeArmor.js';
import { cannonPlacement, playCannonFlight } from './nativeCannon.js';
import { showRift } from './nativeRift.js';
import { createMechCrisis } from './future.js';
import { BoostHealth } from './nativeBoost.js';
import { createMusicParty, nativeJamPlayer } from './eighties.js';
import { hologramSources, prepareHologram, loadHologramModel } from './nativeChoir.js';
import { ICEBLOCK_TYPE, mirrorFrostWind, mirrorIceBlock, mirrorSnowstorm, plantIceBlock,
  snowstormPrefab, snowstormWave, startSnowstorm, supportsFrostWind } from './iceage.js';
import { startPolarDomain } from './polarDomain.js';
import { createFrostArmor } from './frostArmor.js';
import { castThunder, mirrorSkyCharges, playThunder, skyCharges, startTurbulence } from './sky.js';
import { spawnSkyTransport } from './nativeSkyRaid.js';
import { spawnMinecart, boardMinecart } from './nativeMinecart.js';
import { placeChiHole, chiPlantFrame, moveChiPlant, absorbChiPlant, isRackThrow, isKongfuSkillKill, watchRackCollisions,
  rackCell, spawnWeaponRack } from './kongfu.js';
import { canBindOctopus, spawnOctopus, OCTOPUS_TYPE } from './octopus.js';
import { loadSharkModel } from './nativeShark.js';
import { PVP_FOG, isFogLit, watchFogTargets, lightenReplicaFog } from './nativeFog.js';
import { isBoulderHit, watchBossFriendlyFire } from './nativeBoss.js';
import { stormBehindHud } from './nativeNightStorm.js';
import { prepareSandbag } from './trapBombardment.js';
import { lostCityTrapCooldowns, mirrorLostCityTraps } from './lostCity.js';
import { ZOMBIE_ENTRANCE } from './zombieEntrance.js';
import { fogTiles, SANDSTORM_TAIL_SECONDS } from './items.js';

const LANES = 5;
const COLS = 9;
const ANIMATION_DRIFT_SECONDS = .08;

// Seek once per incoming sample. Reusing its progress on every render tick would freeze the pose.
function alignAnimation(state, progress, looping) {
  if (!(state?.totalTime > 0) || !Number.isFinite(state.currentTime) || !Number.isFinite(progress)) return;
  const duration = state.totalTime;
  const target = Math.max(0, Math.min(1, progress)) * duration;
  const difference = Math.abs(target - state.currentTime);
  // A looping walk just before and just after its boundary is nearly in phase.
  const drift = looping ? Math.min(difference, Math.abs(duration - difference)) : difference;
  if (drift > ANIMATION_DRIFT_SECONDS) {
    const from = state.currentTime / duration;
    state.currentTime = target;
    return { from, to: target / duration, driftMs: Math.round(drift * 1000) };
  }
}

export function createEngine(ctx, log = () => {}) {
  let cc = null;
  let loading = null;
  const characterAnimations = new WeakMap();
  // The native tween field is also used by sandstorms. Track the actual
  // entrance, not a pooled zombie component that may be reused later.
  const snowstormTweens = new WeakSet();
  let animationSequence = 0;

  async function init() {
    if (cc) return cc;
    if (loading) return loading;
    loading = (async () => {
      try {
        let value = ctx.unsafe?.engine?.getCc?.();
        if (value && typeof value.then === 'function') value = await value;
        if (value?.director) cc = value;
      } catch (e) { log('getCc failed: ' + e.message); }
      if (!cc && globalThis.System?.import) {
        try { cc = await globalThis.System.import('cc'); } catch (e) { log('System.import(cc) failed: ' + e.message); }
      }
      return cc;
    })();
    return loading;
  }

  const findClass = name => { try { return cc?.js?.getClassByName(name) || null; } catch { return null; } };
  const zombieClass = () => globalThis.System?.get?.('chunks:///_virtual/Zombie.ts')?.Zombie ?? findClass('Zombie Features');
  const valid = obj => !!obj && (!cc?.isValid || cc.isValid(obj, true));

  function sceneName() {
    try { return cc?.director?.getScene()?.name || null; } catch { return null; }
  }

  function isInGame() {
    const keyListener = findClass('KeyListener');
    if (keyListener && typeof keyListener.isInGame === 'boolean') return keyListener.isInGame;
    if (sceneName() === 'inGameScene') return true;
    try { const s = ctx.game.getState(); return !!s.available && s.phase !== 'outside'; } catch { return false; }
  }

  function canvas() {
    return document.getElementById('GameCanvas') || document.querySelector('canvas');
  }

  function cameraSprite(camera, key) {
    if (!camera?.targetTexture) return;
    const matches = sprite => valid(sprite) && sprite.node?.activeInHierarchy &&
      sprite.spriteFrame?.texture === camera.targetTexture;
    const cls = findClass('levelController');
    const controller = cls && cc?.find?.('LevelController')?.getComponent?.(cls);
    if (matches(controller?.[key])) return controller[key];
    if (!cc?.Sprite) return;
    return cc?.director?.getScene?.()?.getComponentsInChildren?.(cc.Sprite)?.find(matches);
  }

  function blackoutLawn(light) {
    const ui = findClass('UIInGame')?.component;
    if (!ui || typeof cc?.Color !== 'function') return;
    const weather = stormBehindHud(cc, ui, light);
    if (weather) return weather;
    // A texture-only fallback must hide the ground and characters together.
    if ((light && !light.black) || !ui.CameraLawn?.targetTexture) return;
    const originals = [];
    const black = c => c?.r === 0 && c.g === 0 && c.b === 0;
    function restore() {
      for (const { sprite, r, g, b } of originals) {
        try {
          const color = valid(sprite) && sprite.color;
          if (black(color)) sprite.color = new cc.Color(r, g, b, color.a);
        } catch (e) { log('restore night storm tint: ' + e.message); }
      }
    }
    try {
      const lawn = cameraSprite(ui.CameraLawn, 'LawnRTSprite');
      const characters = cameraSprite(ui.CameraCharacter, 'CharacterRTSprite');
      if (!lawn || !characters || lawn === characters) return;
      for (const sprite of [lawn, characters]) {
        const color = sprite.color;
        if (!sprite.enabled || !color || ![color.r, color.g, color.b, color.a].every(Number.isFinite)) return;
        originals.push({ sprite, r: color.r, g: color.g, b: color.b, a: color.a });
      }
      for (const { sprite, a } of originals) sprite.color = new cc.Color(0, 0, 0, a);
      if (black(lawn.color) && black(characters.color)) return restore;
    } catch (e) { log('night storm tint: ' + e.message); }
    restore();
  }

  // World <-> client-pixel projection for the lawn camera (same approach as natural-light).
  function projection() {
    if (!cc?.Vec3) return null;
    const el = canvas();
    const rect = el?.getBoundingClientRect?.();
    if (!rect || !(rect.width > 0 && rect.height > 0)) return null;
    const camera = findClass('UIInGame')?.component?.CameraLawn;   // PROBE
    const renderCamera = camera?.camera;
    if (!valid(camera) || !renderCamera || !(renderCamera.width > 0)) return null;
    let spriteTransform = null, outputCamera = renderCamera;
    if (camera.targetTexture) {
      const sprite = cameraSprite(camera, 'LawnRTSprite');
      if (!valid(sprite)) return null;
      spriteTransform = sprite.getComponent?.(cc.UITransform);
      outputCamera = cc?.director?.root?.batcher2D?.getFirstRenderCamera?.(sprite.node);
      if (!spriteTransform || !outputCamera || !(outputCamera.width > 0)) return null;
    }
    const project = (x, y) => {
      const point = camera.worldToScreen(new cc.Vec3(x, y, 0));
      let screen = point;
      if (spriteTransform) {
        const local = new cc.Vec3(
          (point.x / renderCamera.width - spriteTransform.anchorX) * spriteTransform.width,
          (point.y / renderCamera.height - spriteTransform.anchorY) * spriteTransform.height, 0);
        const world = spriteTransform.convertToWorldSpaceAR(local);
        screen = new cc.Vec3();
        outputCamera.worldToScreen(screen, world);
      }
      return { x: rect.left + screen.x / outputCamera.width * rect.width, y: rect.top + (1 - screen.y / outputCamera.height) * rect.height };
    };
    return { project, rect };
  }

  // Project attachments after interpolation, using the actual model's chest height.
  function zombieBodyView(read) {
    const markers = [];
    let camera;
    try {
      const width = findClass('Square')?.SquareWidth;
      if (!(width > 0)) return;
      for (const z of characterPool('zombie')) {
        if (z.dead || z.node?.isValid === false) continue;
        const data = read(z.uuid);
        if (!data) continue;
        camera ??= projection();
        if (!camera) return;
        const { project, rect } = camera;
        const body = z.bodyRecReal;
        const xs = body?.prjX?.(), ys = body?.prjY?.();
        const hasBody = xs?.y > xs?.x && ys?.y > ys?.x;
        const x = hasBody ? (xs.x + xs.y) / 2 : z.worldPositionX;
        const y = hasBody ? ys.x + (ys.y - ys.x) * .4 :
          z.worldPositionY + (z.height || 0) - (z.depth || 0) + width * .5;
        const size = hasBody ? Math.max(width * .4, Math.min(width * .9, (ys.y - ys.x) * .54)) : width * .6;
        const point = project(x, y);
        const pixels = Math.abs(project(x + size, y).x - point.x);
        if (![point.x, point.y, pixels].every(Number.isFinite) || !pixels) continue;
        markers.push({ id: z.uuid, ...data, size: pixels, x: point.x - rect.left, y: point.y - rect.top });
      }
    } catch (e) { log('zombie projection: ' + e.message); }
    return { markers, rect: camera?.rect };
  }

  function frostArmorView(readHp) {
    const view = zombieBodyView(id => {
      const hp = readHp(id);
      return hp > 0 && { hp };
    });
    if (view) return { rect: view.rect, shields: view.markers.map(m => ({ ...m, x: m.x - m.size * .35 })) };
  }

  // Client-pixel rectangles of the 5x9 grid. Columns 9 and 10 are extrapolated beyond the right edge.
  function gridRects() {
    const Square = findClass('Square');   // PROBE: Square.getSquareWorldPosition(lane, col, fx, fy)
    const proj = projection();
    if (!proj || typeof Square?.getSquareWorldPosition !== 'function') return null;
    const cells = [];
    try {
      for (let lane = 0; lane < LANES; lane++) {
        const row = [];
        for (let col = 0; col < COLS; col++) {
          const a = Square.getSquareWorldPosition(lane, col, 0, 1);
          const b = Square.getSquareWorldPosition(lane, col, 1, 0);
          const pa = proj.project(a.x, a.y), pb = proj.project(b.x, b.y);
          row.push({ lane, col, left: Math.min(pa.x, pb.x), right: Math.max(pa.x, pb.x), top: Math.min(pa.y, pb.y), bottom: Math.max(pa.y, pb.y) });
        }
        const last = row[COLS - 1], width = last.right - last.left;
        for (let col = COLS; col <= COLS + 1; col++) {
          const left = last.right + (col - COLS) * width;
          row.push({ lane, col, left, right: left + width, top: last.top, bottom: last.bottom, offBoard: true });
        }
        cells.push(row);
      }
    } catch (e) { return null; }
    return cells.every(row => row.every(c => [c.left, c.right, c.top, c.bottom].every(Number.isFinite))) ? cells : null;
  }

  function screenToCell(clientX, clientY, rects = gridRects()) {
    if (!rects) return null;
    for (const row of rects) {
      const first = row[0];
      if (clientY < first.top || clientY > first.bottom) continue;
      for (const cell of row) if (clientX >= cell.left && clientX < cell.right) return { laneIndex: cell.lane, columnIndex: cell.col };
      const last = row[row.length - 1];
      if (clientX >= last.right) return { laneIndex: last.lane, columnIndex: last.col };
    }
    return null;
  }

  // ---------- level flow ----------
  // Same lookup gpNext.cheats.winLevel uses.
  function levelController() {
    const cls = findClass('levelController');
    if (!cls) return null;
    try { return cc.director.getScene()?.getComponentInChildren(cls) || null; } catch { return null; }
  }

  // Only calls a method whose exact name exists; never guesses arguments beyond none.
  function callFirst(target, names) {
    if (!target) return false;
    for (const name of names) {
      if (typeof target[name] === 'function') {
        try { target[name](); log('called ' + name); return true; } catch (e) { log(name + ' threw: ' + e.message); }
      }
    }
    return false;
  }

  // Confirmed by the probe (2026-11-26): gpNext.cheats.winLevel(), levelController#victory(),
  // KeyListener.GoToWorldmap(). There is no direct "lose" method: a zombie side win leaves the level instead.
  function forceWin() {
    const cheats = globalThis.gpNext?.cheats;
    if (typeof cheats?.winLevel === 'function') {
      try { cheats.winLevel(); log('gpNext.cheats.winLevel()'); return true; } catch (e) { log('winLevel threw: ' + e.message); }
    }
    return callFirst(levelController(), ['victory']);
  }
  function forceLose() {
    return exitLevel();
  }
  function exitLevel() {
    return callFirst(findClass('KeyListener'), ['GoToWorldmap']);
  }

  // The game's "play local level" (fanmadeLevelsWindow#pushLevels, probe v2) does:
  //   m.levelData = json.objects; m.thisLevelsID = []; m.nextLevelsID = [];
  //   await KeyListener.darken(); m.thisLevelsID = []; await KeyListener.GoToGame([m.levelData]);
  // `m` is a minified module object, so find it by its shape instead of by name.
  let levelHolder = null;
  const diagnostics = { holders: [], launches: [] };
  const isLevelHolder = o => {
    try { return !!o && (typeof o === 'object' || typeof o === 'function') && 'levelData' in o && 'thisLevelsID' in o && 'nextLevelsID' in o; }
    catch { return false; }
  };
  // Collects every object with the holder's shape (with where it came from) and uses the first one.
  function findLevelHolder() {
    if (levelHolder) return levelHolder;
    const found = [];
    const table = cc?.js?._registeredClassNames || cc?.js?._nameToClass || {};
    for (const [name, C] of Object.entries(table)) if (isLevelHolder(C)) found.push({ value: C, from: 'class ' + name });
    const System = globalThis.System;
    if (typeof System?.entries === 'function') {
      for (const [id, ns] of System.entries()) {
        if (!ns) continue;
        let entries = [];
        try { entries = Object.entries(ns); } catch { continue; }
        for (const [key, v] of entries) {
          if (isLevelHolder(v) && !found.some(f => f.value === v)) found.push({ value: v, from: `module ${String(id).slice(-80)} → ${key}` });
        }
      }
    }
    diagnostics.holders = found.map(f => f.from);
    if (found.length) log(`level holder: ${found[0].from}${found.length > 1 ? ` (+${found.length - 1} more: ${diagnostics.holders.slice(1).join('; ')})` : ''}`);
    levelHolder = found[0]?.value || null;
    return levelHolder;
  }

  // An exception from GoToGame does not mean the level failed to load: in 0.16.27 + GP-Next 1.6.0 the
  // PvP level loaded fine while GoToGame rejected with "t._managedRebuildGuard?.has is not a function"
  // (thrown inside GP-Next's own level-load hook). Record it and let the caller wait for the scene.
  async function startCustomLevel(objects) {
    const K = findClass('KeyListener');
    if (typeof K?.GoToGame !== 'function') return { ok: false, reason: 'no-GoToGame' };
    const holder = findLevelHolder();
    if (!holder) return { ok: false, reason: 'no-level-holder' };
    holder.levelData = objects;
    holder.thisLevelsID = [];
    holder.nextLevelsID = [];
    if (typeof K.darken === 'function') { try { await K.darken(); } catch (e) { log('darken threw: ' + e.message); } }
    holder.thisLevelsID = [];
    const record = { at: new Date().toISOString(), holder: diagnostics.holders[0] || null, error: null };
    diagnostics.launches.push(record);
    try {
      await K.GoToGame([objects]);
    } catch (e) {
      record.error = String(e?.message || e);
      record.stack = String(e?.stack || '').split('\n').slice(0, 8).join('\n');
      log('GoToGame threw (continuing, waiting for the level): ' + record.error + '\n' + record.stack);
      return { ok: true, warning: record.error };
    }
    return { ok: true };
  }

  // The native wave action delegates to this factory. It returns the dinosaur directly,
  // so concurrent summons do not affect success detection.
  async function spawnDinosaur(type, lane) {
    const natives = globalThis.System?.get?.('chunks:///_virtual/Dinosaurs.ts');
    const id = natives?.DinosaurEnum?.[type];
    if (!Number.isInteger(id) || id >= natives.DinosaurEnum.amount || !levelController()) return false;
    const dino = await natives.dinosaurs.createDinosaurByID(lane, id);
    return !!dino?.node?.isValid;
  }

  function hasPlantInCell(lane, col) {
    const cell = findClass('Square')?.getLnC?.(lane, col);
    return !!(cell?.plantSpawning || cell?.getAllPlants?.().some(plant => plant.isAlive()));
  }

  // Only the terrain part of LnC.lilypadable matters. Asking whether a
  // pad can be planted *now* would count cooldowns, pots and tombs as shore.
  function lilyPadColumn(lane, col) {
    try {
      const cell = findClass('Square')?.getLnC?.(lane, col);
      if (cell?.isDeepWater?.() || cell?.shallowwater) return true;
      const level = globalThis.System?.get?.('chunks:///_virtual/levelController.ts')?.LevelPlay;
      if (!level?.component) return;
      if (level.component.freeLilyPad || level.sandBoxModeOn || level.component.waveEventsStatisticed === false) return true;
      const distance = level.maxTideDistance;
      if (Number.isInteger(distance) && distance >= 0 && distance <= COLS) return col >= COLS - distance;
    } catch { /* Use the configured starting tide if the native lawn is unavailable. */ }
  }

  let litFogs = new WeakSet();

  function fogSnapshot() {
    const Square = findClass('Square');
    return Square?.getFogs?.()?.filter(fog => fog.FogName === PVP_FOG && fog.lifeCD > 0)
      .map(fog => {
        const tile = [fog.lIndex, fog.cIndex, Number.isFinite(fog.lifeCD) ? fog.lifeCD : null];
        // A temporary light clears vision without freeing a purchased column.
        if (isFogLit(Square, fog)) tile.push(true);
        return tile;
      });
  }

  function syncFog(tiles) {
    const Square = findClass('Square');
    if (!Square?.component || typeof Square.setFog !== 'function' || typeof Square.getFogs !== 'function' || !Array.isArray(tiles)) return false;
    const next = new Set();
    const lit = new WeakSet();
    const changed = new Map();
    try {
      const previous = Square.getFogs().filter(fog => fog.FogName === PVP_FOG);
      for (const tile of tiles) {
        if (!Array.isArray(tile)) continue;
        const [lane, col, seconds, revealed] = tile;
        if (!Number.isInteger(lane) || lane < 0 || lane >= LANES || !Number.isInteger(col) || col < 0 || col >= COLS) continue;
        const life = seconds == null ? Infinity : seconds;
        const existing = Square.getFog(lane, col);
        const fog = existing || Square.setFog(lane, col, life, PVP_FOG) || Square.getFog(lane, col);
        if (!fog) throw new Error(`fog tile ${lane},${col} did not appear`);
        if (!changed.has(fog)) changed.set(fog, existing ? [fog.FogName, fog.lifeCD] : [PVP_FOG, 0]);
        fog.FogName = PVP_FOG;
        fog.lifeCD = life;
        if (revealed === true) lit.add(fog);
        next.add(fog);
      }
      if (next.size !== tiles.length) throw new Error('incomplete fog coverage');
      for (const fog of previous) if (!next.has(fog)) fog.lifeCD = 0;
      litFogs = lit;
    } catch (e) {
      for (const [fog, [name, life]] of changed) {
        fog.FogName = name;
        fog.lifeCD = life;
      }
      log('native fog: ' + e.message);
      return false;
    }
    return true;
  }

  // LevelFogProperties uses an infinite lifetime; native lights and fog actions still affect these tiles.
  function setFogColumns(columns) {
    return syncFog(fogTiles(columns, LANES, COLS));
  }

  async function runWaveAction(method, data) {
    const lc = levelController();
    if (typeof lc?.[method] !== 'function') return false;
    try {
      await lc[method](data);
      return true;
    } catch (e) {
      log(method + ' threw: ' + e.message);
      return false;
    }
  }

  function spawnGravestones(cells, type) {
    return runWaveAction('readWave_SpawnGravestonesWaveActionProps', {
      GravestonePool: [{ Count: cells.length, Type: `RTID(${type}@GridItemTypes)` }],
      SpawnPositionsPool: cells.map(c => ({ mX: c.col, mY: c.lane })),
      DisplacePlants: false,
    });
  }

  function raiseDead(gridType, zombieTypes) {
    return runWaveAction('readWave_SpawnZombiesFromGridItemSpawner', {
      AdditionalPlantfood: 0,
      GridTypes: [`RTID(${gridType}@GridItemTypes)`],
      ZombieSpawnWaitTime: 0.2,
      Zombies: zombieTypes.map(t => ({ Type: `RTID(${t}@ZombieTypes)` })),
    });
  }

  async function prepareTombs(types) {
    const tombs = globalThis.System?.get?.('chunks:///_virtual/Tombs.ts')?.tombs;
    if (typeof tombs?.loadTombByID !== 'function' || typeof tombs.getTombEnumByCodename !== 'function') return;
    for (const type of new Set(types)) {
      if (!await tombs.loadTombByID(tombs.getTombEnumByCodename(type))) throw new Error('Cannot load ' + type);
    }
  }

  function listTombs(type) {
    // Bindings created by LnC can be absent from GridItemPool.
    if (type === OCTOPUS_TYPE || type === ICEBLOCK_TYPE) {
      const square = findClass('Square'), bindings = [];
      for (let lane = 0; lane < LANES; lane++) {
        for (let col = 0; col < COLS; col++) {
          const cell = square?.getLnC?.(lane, col);
          const tomb = type === OCTOPUS_TYPE ? cell?.octopus : plantIceBlock(cell);
          if (tomb?.isAlive()) bindings.push({ id: tomb.uuid, kind: 'tomb', codename: type,
            laneIndex: lane, columnIndex: col, hp: tomb.health });
        }
      }
      return bindings;
    }
    const pool = globalThis.System?.get?.('chunks:///_virtual/GridItem.ts')?.GridItemPool;
    if (!pool) return null;
    return pool.PoolByType(`RTID(${type}@GridItemTypes)`).flatMap(grid => {
      const tomb = grid._component;
      const cell = tomb?.tombInLnC;
      if (!cell?.isInLawn() || !tomb.node?.activeInHierarchy || !tomb.isAlive()) return [];
      return [{
        id: 'tomb:' + tomb.node.uuid, kind: 'tomb', codename: type,
        laneIndex: cell.lIndex, columnIndex: cell.cIndex, hp: tomb.health,
      }];
    });
  }

  function holdPlantStart() {
    const ui = findClass('UIInGame')?.component;
    if (!ui || ui.paused || typeof ui.paused !== 'boolean') return;
    const pauseMenu = ui.pauseMenu;
    const pausedByMatch = () => {};
    ui.pauseMenu = pausedByMatch;
    ui.paused = true;
    return () => {
      if (ui.pauseMenu === pausedByMatch) ui.pauseMenu = pauseMenu;
      if (ui.node?.isValid) ui.paused = false;
    };
  }

  // A sprite of the mod's own sandstorm texture (assets/egypt/sandstorm.png), used when the native
  // particle prefab is not available. Components are added by class name (error 3804 otherwise).
  function stormSprite(canvas, cellW) {
    const node = new cc.Node('PvpSandstorm');
    const ui = node.addComponent('cc.UITransform');
    const w = cellW * 1.7, h = w * canvas.height / canvas.width;
    ui.setContentSize(w, h);
    ui.setAnchorPoint(0.5, 0.15);
    const sprite = node.addComponent('cc.Sprite');
    sprite.sizeMode = cc.Sprite.SizeMode.CUSTOM;
    const image = new cc.ImageAsset(canvas);
    const texture = new cc.Texture2D();
    texture.image = image;
    const frame = new cc.SpriteFrame();
    frame.texture = texture;
    sprite.spriteFrame = frame;
    return node;
  }

  // GP-Next can list zombies it classifies as generic entities, but refuses to move them.
  function moveZombieInLane(id, lane, col) {
    const Square = findClass('Square');
    const zombie = findLaneZombie(Square, lane, id);
    if (!zombie?.isAlive?.()) return false;
    const x = Square.getSquareWorldPosition(lane, col).x;
    if (!Number.isFinite(x)) return false;
    zombie.worldPositionX = x;
    zombie.judgeInLnC();
    return true;
  }

  function zombieBoardX(id, lane, x) {
    const square = findClass('Square');
    if (!square?.SquareWidth || !Number.isInteger(lane) || lane < 0 || lane >= LANES) return;
    const zombie = findLaneZombie(square, lane, id);
    return ((zombie?.worldPositionX ?? x) - square.getSquareWorldPosition(lane, 0).x) / square.SquareWidth;
  }

  // Preserve the fractional offset within the cell, armor and current action.
  function pushZombieLeft(id, lane, distance) {
    const square = findClass('Square');
    const zombie = findLaneZombie(square, lane, id) || characterPool('zombie').find(z => z.uuid === id);
    if (!zombie?.isAlive?.() || !Number.isFinite(zombie.worldPositionX) || !(square?.SquareWidth > 0)) return false;
    zombie.worldPositionX -= distance * square.SquareWidth;
    zombie.judgeInLnC?.();
    return true;
  }

  function teleportZombie(id, fromLane, lane, col) {
    const square = findClass('Square');
    const zombie = findLaneZombie(square, fromLane, id);
    if (!zombie?.isAlive?.() || !zombie.judgeInLnC) return false;
    const x = square.getSquareWorldPosition(lane, col).x;
    const y = square.getLane(lane)?.floorY;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    // Moving the existing component keeps armor, elevation, health and effect timers.
    zombie.changeLaneTween?.stop?.();
    zombie.worldPositionX = x;
    zombie.worldPositionY = y;
    zombie.judgeInLnC();
    return true;
  }

  // The native custom-level SpawnZombies action calls this same cell method.
  async function spawnZombieAt(type, lane, col, entrance = ZOMBIE_ENTRANCE.APPEAR) {
    const square = findClass('Square');
    const styles = globalThis.System?.get?.('chunks:///_virtual/LnC.ts')?.LnCSpawnZombieStyleEnum;
    // Direct placement overrides the swashbuckler's native LandingColumns with the cell index.
    const fromLane = entrance === ZOMBIE_ENTRANCE.FROM_LANE && Number.isInteger(styles?.fromlane);
    const style = fromLane ? styles.fromlane : styles?.appear;
    if (typeof square?.getLnC !== 'function' || !Number.isInteger(style)) return null;
    const cell = square.getLnC(lane, col);
    if (!cell?.isInLawn?.() || typeof cell.SpawnZombieByZombieType !== 'function') return [];
    const zombies = (await cell.SpawnZombieByZombieType(type, style)).filter(z => z?.node?.isValid);
    // Refresh the cell after the native swing picks its anchor, before publishing the spawn.
    if (fromLane) for (const z of zombies) z.judgeInLnC?.();
    if (entrance === ZOMBIE_ENTRANCE.RIFT) for (const z of zombies) {
      try { z.playTeleportSpawn?.(cell.node.worldPosition.x); }
      catch (e) { log('rift entrance: ' + e.message); }
    }
    return zombies;
  }

  function characterPool(kind) {
    const managers = globalThis.System?.get?.('chunks:///_virtual/CharacterManager.ts');
    const pool = kind === 'plant' ? managers?.PlantPool : managers?.ZombiePool;
    return pool?.cm ? pool.pool() : [];
  }

  function findLaneZombie(Square, lane, id) {
    const row = Square?.getLane?.(lane);
    return row?.zombiePool?.()?.find(z => z.uuid === id) || row?.hypnoZombiePool?.()?.find(z => z.uuid === id);
  }

  // Plant.body is a Cocos Node. Its display lives on AnimationController.
  const displayOf = character => character?.anmControl?.db ?? character?.body?.db ?? character?.db;

  function characterAnimation(z, event) {
    const db = displayOf(z);
    const state = event?.animationState ?? db?.armature?.()?.animation?.lastAnimationState;
    if (!state?.name || !(state.totalTime > 0)) return;
    let tracked = characterAnimations.get(z);
    if (tracked?.state !== state || tracked?.name !== state.name || (event && tracked.started)) {
      tracked = { state, name: state.name, id: ++animationSequence, started: false };
      characterAnimations.set(z, tracked);
    }
    if (event) tracked.started = true;
    return [state.name, tracked.id, state.playTimes || 0,
      Math.round(Math.min(1, Math.max(0, state.currentTime / state.totalTime || 0)) * 1000) / 1000,
      (Number.isFinite(db.timeScale) ? db.timeScale : 1) * (Number.isFinite(state.timeScale) ? state.timeScale : 1)];
  }

  function watchZombieAnimation(id, lane, onStart) {
    const z = findLaneZombie(findClass('Square'), lane, id) || characterPool('zombie').find(z => z.uuid === id);
    return watchAction(z, onStart);
  }

  function watchAction(z, onStart) {
    const display = displayOf(z);
    if (typeof display?.addEventListener !== 'function' || typeof display.removeEventListener !== 'function') return;
    const start = cc?.dragonBones?.EventObject?.START ?? 'start';
    const listener = event => {
      try {
        const animation = characterAnimation(z, event || {});
        if (animation) onStart(animation);
      } catch (e) { log('character animation start: ' + e.message); }
    };
    display.addEventListener(start, listener, z);
    return () => {
      characterAnimations.delete(z);
      if (display.isValid !== false) display.removeEventListener(start, listener, z);
    };
  }

  const findPlant = id => characterPool('plant').find(p => p.uuid === id);

  // Capture the native choice before the dead component leaves its lane or goes back to the pool.
  // Only primitive flags are portable. Never serialize the attacker, a Cocos object or a callback.
  function watchZombieDeath(id, lane, onDeath) {
    const square = findClass('Square');
    const z = findLaneZombie(square, lane, id) || characterPool('zombie').find(z => z.uuid === id);
    const original = z?.playDie;
    if (typeof original !== 'function') return;
    const own = Object.getOwnPropertyDescriptor(z, 'playDie');
    function observed(...args) {
      let position, previous;
      try {
        const row = z.lIndex ?? lane;
        const x = (z.worldPositionX - square.getSquareWorldPosition(row, 0).x) / square.SquareWidth;
        if (Number.isFinite(x)) position = [row, Math.round(x * 1000) / 1000];
        previous = characterAnimation(z);
      } catch {}
      const result = original.apply(this, args);
      try {
        const current = characterAnimation(z);
        const animation = current && current[1] !== previous?.[1] ? current : undefined;
        const flags = args.slice(0, 7).map(v => typeof v === 'boolean' || Number.isFinite(v) ? v : null);
        onDeath({ position, animation, flags }, z.isAlive?.() === false);
      } catch (e) { log('zombie death: ' + e.message); }
      return result;
    }
    z.playDie = observed;
    return () => {
      if (z.playDie !== observed) return;
      if (own) Object.defineProperty(z, 'playDie', own);
      else delete z.playDie;
    };
  }

  function zombieFrame(id, lane, x, boost) {
    const Square = findClass('Square');
    if (!Number.isFinite(x) || !Square?.SquareWidth || !Number.isInteger(lane)) return null;
    const origin = Square.getSquareWorldPosition(lane, 0).x;
    const z = findLaneZombie(Square, lane, id) || characterPool('zombie').find(z => z.uuid === id);
    const type = typeof z?.Zombie_Type === 'string' ? z.Zombie_Type.replace(/^RTID\(([^@]+)@[^)]+\)$/, '$1') : null;
    return {
      boardX: ((z?.worldPositionX ?? x) - origin) / Square.SquareWidth,
      pose: snowstormTweens.has(z?.sandStormTween) ? 'snowstorm'
        : z?.isEating ? 'eat' : z?.isWalking ? 'walk' : z?.isIdling ? 'idle' : null,
      nativeType: type,
      hypnotized: !!z?.hypnotized,
      animation: characterAnimation(z),
      ignited: typeof z?.ignited === 'boolean' ? z.ignited : undefined,
      haveImp: typeof z?.haveImp === 'boolean' ? z.haveImp : undefined,
      potions: z && [z.potionSpeedLevel || 0, z.potionToughnessLevel || 0, !!z.potionInvisible],
      knightHp: knightHelmetHealth(z),
      crisisHp: boost?.boosted?.(z),
      elevation: Square.SquareHeight > 0 && Number.isFinite(z?.height) && Number.isFinite(z?.depth)
        ? (z.height - z.depth) / Square.SquareHeight : undefined,
      facing: Number.isFinite(z?.scale) && z.scale !== 0 ? Math.sign(z.scale) : undefined,
    };
  }

  function watchPlantDefeats(callback, needsSnapshot = () => false) {
    const proto = findClass('Plant')?.prototype;
    if (!proto) return null;
    const Square = findClass('Square');
    const restore = [];
    const torch = findClass('EgyptExplorerZombie')?.prototype;
    const detectTorch = torch?.detectPlantWithTorch;
    let burningZombie = null;
    if (typeof detectTorch === 'function') {
      function detectWithSource(...args) {
        const previous = burningZombie;
        burningZombie = this;
        try { return detectTorch.apply(this, args); }
        finally { burningZombie = previous; }
      }
      torch.detectPlantWithTorch = detectWithSource;
      restore.push(() => { if (torch.detectPlantWithTorch === detectWithSource) torch.detectPlantWithTorch = detectTorch; });
    }
    // Turnip overrides throwAway but delegates to the same normalThrowAway.
    const throwMethod = typeof proto.normalThrowAway === 'function' ? 'normalThrowAway' : 'throwAway';
    for (const [method, effect] of [['defaultBurn', 'burn'], ['smash', 'smash'], ['absorbedByChiHole', 'chiHole'], [throwMethod, 'throwAway']]) {
      const original = proto[method];
      if (typeof original !== 'function') continue;
      function watched(...args) {
        if (effect === 'throwAway' && !isRackThrow(this) && !isBoulderHit()) return original.apply(this, args);
        // The cell dispatch calls each plant's own normalSmash, including WallNut's override.
        const targets = effect === 'smash' && !this.isAirRaidPlant
          ? (this.inLnC?.getAllPlants?.() ?? [this])
          : [this];
        const alive = targets.filter(plant => plant.isAlive());
        // An immediately defeated plant can disappear between two entity watcher samples.
        const missing = new Set(alive.filter(plant => needsSnapshot(plant.uuid)).map(plant => plant.uuid));
        const before = new Map();
        if (missing.size) {
          try {
            for (const handle of ctx.entities.list({ kind: 'plant', alive: true })) {
              if (missing.has(handle.id)) before.set(handle.id, handle.snapshot());
            }
          } catch (e) { log('plant before defeat: ' + e.message); }
        }
        const result = original.apply(this, args);
        for (const plant of alive) {
          if (plant.isAlive()) continue;
          const source = effect === 'burn' ? burningZombie : args[0];
          try {
            if (effect === 'throwAway') {
              // Native normalThrowAway's first argument means "to the left".
              callback(plant.uuid, effect, undefined, undefined, before.get(plant.uuid), args[0] === false ? 1 : -1);
              continue;
            }
            const lane = source?.lIndex;
            const x = Number.isInteger(lane) && Square?.SquareWidth && Number.isFinite(source.worldPositionX)
              ? (source.worldPositionX - Square.getSquareWorldPosition(lane, 0).x) / Square.SquareWidth : null;
            callback(plant.uuid, effect, source?.uuid, Number.isFinite(x) ? [lane, x] : undefined, before.get(plant.uuid));
          } catch (e) { log('plant defeat: ' + e.message); }
        }
        return result;
      }
      proto[method] = watched;
      restore.push(() => { if (proto[method] === watched) proto[method] = original; });
    }
    return () => restore.reverse().forEach(fn => fn());
  }

  // Keep the real renderer, armors and collision bounds, but drive movement and damage from the authority.
  // Restore instance methods before releasing a zombie because the game can reuse pooled components.
  function trackReplicaZombie(id, lane, onAnimation = () => {}) {
    const Square = findClass('Square');
    const z = findLaneZombie(Square, lane, id) || characterPool('zombie').find(z => z.uuid === id);
    if (!z?.node?.isValid || !Square.SquareWidth) return null;
    let applyingHealth = false;
    let crisisHealth;
    const knightHelmet = mirrorKnightHelmet(z, log);
    const spawnDisplay = z.body?.db;
    const frameEvent = cc?.dragonBones?.EventObject?.FRAME_EVENT
      ?? globalThis.System?.get?.('cc')?.dragonBones?.EventObject?.FRAME_EVENT ?? 'frameEvent';
    const listener = z.animationListener;
    const detachFrameEvents = typeof listener === 'function' && typeof spawnDisplay?.removeEventListener === 'function';
    if (detachFrameEvents) spawnDisplay.removeEventListener(frameEvent, listener, z);
    const torch = Array.isArray(z.fireSlots) && globalThis.System?.get?.('chunks:///_virtual/EgyptExplorerZombie.ts')?.EgyptExplorerZombie;
    const owns = Object.prototype.hasOwnProperty;
    const dealDamage = z.dealDamage;
    const playDie = z.playDie;
    const guards = {
      characterUpdate(dt) {
        // Native spawn begins offscreen at alpha zero. The regular render update restores
        // opacity, initializes hit bounds and refreshes the material after entering the lawn.
        if (z.bodyRecHiddenCD > 0) z.bodyRecHiddenCD -= dt;
        z.setBodyRec();
        z.shouldColor?.();
        z.shouldMaterial?.();
        torch?.prototype?.specialZombieUpdateForced?.call(z, dt, dt);
      },
      dealDamage(...args) { return applyingHealth ? dealDamage.apply(z, args) : z.health; },
      playHurtSound() {}, // Health correction must not double the authoritative impact sound.
      playDie() {},
      meetMower() {},
      specialAnimationListener() {},
      switchingFalse() { z.switching = false; },
    };
    const originals = Object.keys(guards).map(key => [key, owns.call(z, key), z[key]]);
    Object.assign(z, guards);
    let pose = null;
    let snowstorm;
    let lastAnimation = null;
    let fallback = null;
    let animatedDisplay = null;
    let originalSpeed;
    return {
      syncKnightHelmet: knightHelmet?.sync,
      syncCrisisHealth(active) {
        if (active) return (crisisHealth ??= new BoostHealth()).sync([z]);
        if (!crisisHealth) return false;
        crisisHealth.clear();
        crisisHealth = null;
        return true;
      },
      position(boardX, row, motionPose, visual, playbackScale = 1, elevation = visual?.elevation) {
        if (!z.node?.isValid || !z.isAlive()) return;
        const start = Square.getSquareWorldPosition(row, 0);
        const floor = Square.getLane(row)?.floorY;
        const changeLane = row !== z.lIndex && Number.isFinite(floor);
        if (changeLane) z.worldPositionY = floor;
        z.worldPositionX = start.x + boardX * Square.SquareWidth;
        if (changeLane) z.judgeInLnC?.();
        if (motionPose === 'snowstorm') {
          if (snowstorm === undefined) snowstorm = mirrorSnowstorm(z, log) ?? null;
          else snowstorm?.move();
        } else if (snowstorm !== undefined) {
          snowstorm?.close();
          snowstorm = undefined;
        }
        const display = z.body?.db;
        const { animation, ignited, haveImp, potions, facing } = visual || {};
        if (Number.isFinite(elevation) && Square.SquareHeight > 0) {
          const offset = elevation * Square.SquareHeight;
          z.height = Math.max(0, offset);
          z.depth = Math.max(0, -offset);
        }
        if ((facing === 1 || facing === -1) && Number.isFinite(z.scale) && Math.sign(z.scale) !== facing) {
          z.scale = Math.abs(z.scale) * facing;
        }
        const displayChanged = display !== animatedDisplay;
        if (displayChanged) {
          if (animatedDisplay && Number.isFinite(originalSpeed)) animatedDisplay.timeScale = originalSpeed;
          animatedDisplay = display;
          originalSpeed = display?.timeScale;
        }
        if (typeof ignited === 'boolean' && z.ignited !== ignited) z.ignite?.(ignited);
        if (typeof haveImp === 'boolean' && 'haveImp' in z && z.haveImp !== haveImp) z.haveImp = haveImp;
        if (Array.isArray(potions)) {
          const [speed, toughness, invisible] = potions;
          if (z.potionSpeedLevel !== speed) z.potionSpeedLevel = speed;
          if (z.potionToughnessLevel !== toughness) z.potionToughnessLevel = toughness;
          if (z.potionInvisible !== invisible) z.potionInvisible = invisible;
        }
        if (Array.isArray(animation) && typeof animation[0] === 'string') {
          const [name, id, times, progress, speed] = animation;
          const controller = display?.armature?.()?.animation;
          if (controller && (!controller.animationNames || controller.animationNames.includes(name))) {
            const state = controller.lastAnimationState;
            const replaced = displayChanged || (state?.name && state.name !== name);
            if (animation !== lastAnimation || replaced) {
              if (lastAnimation?.[1] !== id || lastAnimation?.[0] !== name || replaced) {
                z.body.playAnimation(name, times || 0, 0, Math.min(.999, Math.max(0, progress || 0)));
                onAnimation('play', visual, { localName: state?.name, replaced: Boolean(replaced) });
              } else {
                const correction = alignAnimation(state, progress, !times);
                if (correction) onAnimation('seek', visual, correction);
              }
              lastAnimation = animation;
            }
            fallback = null;
            display.timeScale = (Number.isFinite(speed) ? speed : 1) * playbackScale;
            // The wire speed already includes the authoritative animation state's multiplier.
            const current = controller.lastAnimationState;
            if (current?.name === name && Number.isFinite(current.timeScale)) current.timeScale = 1;
            return;
          }
        }
        if (display) display.timeScale = playbackScale;
        const reason = animation?.[0] ? (display?.armature?.()?.animation ? 'unknown-action' : 'missing-armature') : 'no-animation-sample';
        if (fallback !== reason) onAnimation('fallback', visual, { reason, motionPose });
        fallback = reason;
        if (!lastAnimation && pose === motionPose && !displayChanged) return;
        lastAnimation = null;
        pose = motionPose;
        if (pose === 'walk') z.playWalk(.1);
        else if (pose === 'eat') z.playEat(0);
        else z.playIdle(.1);
      },
      applyHealth(update) {
        applyingHealth = true;
        try { update(); } finally { applyingHealth = false; }
      },
      close(message) {
        snowstorm?.close();
        if (animatedDisplay) animatedDisplay.timeScale = Number.isFinite(originalSpeed) ? originalSpeed : 1;
        crisisHealth?.clear();
        knightHelmet?.close();
        if (detachFrameEvents && z.node?.isValid) spawnDisplay.addEventListener(frameEvent, listener, z);
        for (const [key, owned, value] of originals) {
          if (z[key] !== guards[key]) continue;
          if (owned) z[key] = value;
          else delete z[key];
        }
        if (z.node?.isValid && z.isAlive()) {
          if (message?.effect === 'tsunami' && typeof z.chomp === 'function') z.chomp();
          else if (message?.effect === 'mower' && typeof z.meetMower === 'function') z.meetMower(message.direction);
          else if (typeof playDie === 'function') {
            const flags = message?.flags;
            const args = Array.isArray(flags) ? flags.slice(0, 7).map((v, i) =>
              typeof v === 'boolean' || Number.isFinite(v) ? v : i === 1 ? null : undefined)
              : [];
            playDie.apply(z, args);
            // Random variants can differ even with identical flags. Keep the native death lifecycle.
            const animation = message?.animation;
            const controller = z.node?.isValid && z.body?.db?.armature?.()?.animation;
            if (Array.isArray(animation) && controller?.animationNames?.includes(animation[0]) &&
                controller.lastAnimationState?.name !== animation[0]) {
              z.body.playAnimation(animation[0], animation[2] || 1, 0, animation[3] || 0);
            }
          }
        }
      },
    };
  }

  // Use the same render layer as the game's sandstorm; SceneItems controls gameplay.
  async function playSandstorm(lane, fromCol, toCol, texture = null, seconds = 0.9, elapsed = null) {
    const Square = findClass('Square');
    const laneNode = Square?.getLane(lane);
    const parent = laneNode?.zombieLayer;
    if (!parent || typeof Square?.getSquareWorldPosition !== 'function') return false;
    const start = Square.getSquareWorldPosition(lane, fromCol);
    const end = Square.getSquareWorldPosition(lane, toCol);
    const y = laneNode.floorY;
    const attach = node => {
      node.active = false;
      parent.addChild(node);
      node.setWorldPosition(start.x, y, 0);
      node.active = true;
    };
    let node, storm, sprite;
    try {
      const prefab = globalThis.System?.get?.('chunks:///_virtual/Particles.ts')?.particle?.sandStorm();
      const Particle = globalThis.System?.get?.('chunks:///_virtual/EgyptSandStormParticle.ts')?.EgyptSandStormParticle;
      if (prefab && Particle) {
        node = cc.instantiate(prefab);
        storm = node.getComponent(Particle);
        if (!storm) throw new Error('missing particle component');
        attach(node);
        storm.onSettled();
      }
    } catch (e) {
      if (storm?.particleSDThere?.node?.isValid) storm.particleSDThere.node.destroy();
      node?.destroy();
      node = storm = null;
      log('native sandstorm: ' + e.message);
    }
    if (!node) {
      if (!texture) return false;
      node = stormSprite(texture, Square.SquareWidth || 68);
      node.layer = parent.layer;
      sprite = node.getComponent(cc.Sprite);
      attach(node);
    }
    const trail = storm?.particleSDThere?.node;
    const hold = storm ? SANDSTORM_TAIL_SECONDS : 0.35;
    const started = performance.now();
    const tick = () => {
      const t = Math.max(0, elapsed?.() ?? (performance.now() - started) / 1000);
      if (!node.isValid) { cc.director.off(cc.Director.EVENT_AFTER_UPDATE, tick); return; }
      const k = seconds > 0 ? Math.min(1, t / seconds) : 1;
      node.setWorldPosition(start.x + (end.x - start.x) * k, y, 0);
      if (storm && t >= seconds && !storm.ended) storm.end();
      if (sprite) {
        node.setRotationFromEuler(0, 0, Math.sin(t * 18) * 6);
        const fade = t > seconds ? Math.max(0, 1 - (t - seconds) / hold) : 1;
        const c = sprite.color;
        sprite.color = new cc.Color(c.r, c.g, c.b, Math.round(255 * fade));
      }
      if (t >= seconds + hold) {
        cc.director.off(cc.Director.EVENT_AFTER_UPDATE, tick);
        if (trail?.isValid) trail.destroy();
        node.destroy();
      }
    };
    cc.director.on(cc.Director.EVENT_AFTER_UPDATE, tick);
    tick();
    if (!playSandstorm.logged) { playSandstorm.logged = true; log('sandstorm visual: ' + (storm ? 'native EgyptSandStormParticle' : 'mod texture')); }
    return true;
  }


  function cannonTargetAvailable(lane, col) {
    try {
      const square = findClass('Square');
      if (typeof square?.getLnC !== 'function') return null;
      const cell = square.getLnC(lane, col);
      if (!cell || cell.isInLawn?.() === false) return false;
      return cell.isSolidOrDeck?.() ?? null;
    } catch (e) {
      log('pirate cannon terrain: ' + e.message);
      return null;
    }
  }

  function playCannonImpact(cells) {
    const nodes = [];
    let pools;
    try {
      const square = findClass('Square');
      const placements = cells.map(([lane, col]) => cannonPlacement(square, lane, col));
      // The particle is cosmetic. The native explosion action would also damage the lawn.
      const prefab = cc?.assetManager?.assets?.find?.(a => a?.name === 'zombossMissileExplodePAR' &&
        typeof cc.Prefab === 'function' && a instanceof cc.Prefab)
        ?? globalThis.System?.get?.('chunks:///_virtual/Particles.ts')?.particle?.explosion?.(false);
      const nativePools = globalThis.System?.get?.('chunks:///_virtual/NodePools.ts');
      pools = nativePools?.NodePools;
      if (!prefab || !nativePools?.instantiatePooly || !pools?.destroyPooly || !placements.length) return false;
      for (const { layer, point } of placements) {
        const node = nativePools.instantiatePooly(prefab);
        if (!node) throw new Error('explosion node unavailable');
        nodes.push(node);
        node.layer = layer.layer;
        node.parent = layer;
        node.worldPosition = point;
      }
    } catch (e) {
      for (const node of nodes) {
        try { pools.destroyPooly(node); }
        catch (error) { log('pirate cannon pool: ' + error.message); }
      }
      log('pirate cannon visual: ' + e.message);
      return false;
    }
    try { globalThis.System?.get?.('chunks:///_virtual/SoundRescourses.ts')?.sounds?.playExplosion?.(); }
    catch (e) { log('pirate cannon sound: ' + e.message); }
    return true;
  }

  // currentMowerLanes[lane] turns false when that lane launches (LawnMower#launch).
  function mowerLanes() {
    const lanes = levelController()?.currentMowerLanes;
    return lanes ? Array.from({ length: LANES }, (_, lane) => lanes[lane] === true) : null;
  }

  function mowerCount() {
    return mowerLanes()?.filter(Boolean).length ?? null;
  }

  function isPaused() {
    try {
      return !!cc?.director?.isPaused?.() || !!findClass('UIInGame')?.component?.paused || !!ctx.game?.getState?.()?.paused;
    } catch { return false; }
  }

  return {
    init, get cc() { return cc; }, findClass, sceneName, isInGame, canvas, projection, gridRects, screenToCell,
    forceWin, forceLose, exitLevel, startCustomLevel, findLevelHolder, spawnDinosaur, hasPlantInCell,
    setFogColumns, fogSnapshot, syncFog, mowerCount, mowerLanes, isPaused, LANES, COLS,
    gamingSpeed: () => globalThis.System?.get?.('chunks:///_virtual/UI.ts')?.gamingSpeed,
    watchBossFriendlyFire: () => watchBossFriendlyFire(findClass),
    prepareSandbag: (lane, col) => prepareSandbag(cc, findClass('Square'), lane, col),
    lostCityTrapCooldowns: () => lostCityTrapCooldowns(findClass('Square')),
    mirrorLostCityTraps: () => mirrorLostCityTraps(findClass('Square')),
    watchFogTargets: () => watchFogTargets(findClass('Square'), findClass('Plant'), findClass('Lane'),
      globalThis.System?.get?.('chunks:///_virtual/CharacterManager.ts')?.ZombiePool, globalThis.System?.entries?.()),
    lightenReplicaFog: () => lightenReplicaFog(findClass('Fog'), fog => litFogs.has(fog)),
    watchMowers: callback => watchMowers(findClass('Square'), findClass('LawnMower'), zombieClass(), callback),
    replicaMowers: () => mirrorMowers(findClass('Square')),
    diagnostics, spawnGravestones, raiseDead, listTombs, spawnZombieAt, moveZombieInLane, teleportZombie, zombieFrame, lilyPadColumn,
    zombieType: (id, lane) => findLaneZombie(findClass('Square'), lane, id)?.Zombie_Type,
    loadSharkModel: () => loadSharkModel(cc, findClass('Square')),
    tsunamiTarget(kind, id, lane) {
      if (kind === 'plant') return { unit: findPlant(id) };
      const square = findClass('Square');
      const unit = findLaneZombie(square, lane, id) || characterPool('zombie').find(z => z.uuid === id);
      if (!unit || !square?.SquareWidth || !Number.isFinite(unit.worldPositionX)) return { unit };
      const origin = square.getSquareWorldPosition(lane, 0).x;
      return { unit, boardX: (unit.worldPositionX - origin) / square.SquareWidth };
    },
    placeChiHole: (replica, age, signal) => placeChiHole(findClass('Square'), replica, age, signal),
    chiPlantFrame: id => chiPlantFrame(findClass('Square'), findPlant(id)),
    moveChiPlant: (id, frame) => moveChiPlant(findClass('Square'), findPlant(id), frame),
    absorbChiPlant: id => absorbChiPlant(findClass('Square'), findPlant(id)),
    canPlaceWeaponRack: (lane, col) => !!rackCell(findClass('Square'), lane, col),
    prepareOctopus: () => prepareTombs([OCTOPUS_TYPE]),
    canBindOctopus: (lane, col) => canBindOctopus(findClass('Square')?.getLnC?.(lane, col)),
    spawnOctopus: (lane, col, replica) => spawnOctopus(findClass('Square')?.getLnC?.(lane, col), replica),
    prepareWeaponRacks: prepareTombs, watchRackCollisions, isSkillPlantKill: isKongfuSkillKill,
    spawnWeaponRack: (lane, col, type, replica) => spawnWeaponRack(findClass('Square'), lane, col, type, replica),
    showRift: (lane, col) => showRift(cc, findClass('Square'), lane, col, log),
    async castSnowstorm(type, signal, announce) {
      const controller = levelController();
      if (signal.aborted || !snowstormPrefab() || !supportsFrostWind(controller, findClass('Square'))) return false;
      await prepareTombs([ICEBLOCK_TYPE]);
      return startSnowstorm(controller, snowstormWave(type), signal, zombie => {
        if (zombie.sandStormTween) snowstormTweens.add(zombie.sandStormTween);
        announce(zombie.uuid);
      }, log);
    },
    // GE displays the localized warning before checking for an empty roster.
    playSnowstormWarning(age) {
      mirrorFrostWind(cc, findClass('Square'), age, log);
      return runWaveAction('readWave_StormZombieSpawnerProps', { Type: 'snowstorm', Zombies: [] });
    },
    spawnIceBlock: (lane, col) => mirrorIceBlock(findClass('Square')?.getLnC?.(lane, col)),
    startPolarDomain: () => startPolarDomain(zombieClass()),
    createFrostArmor: () => createFrostArmor(globalThis.System?.get?.('chunks:///_virtual/CharacterManager.ts'), log),
    frostArmorView, zombieBodyView,
    castThunder: (count, signal) => castThunder(levelController(), count, signal),
    playThunder: event => playThunder(findClass('Square'), event),
    blackoutLawn, playThunderSound,
    spawnSkyTransport: (lane, signal) => spawnSkyTransport(findClass('Square'), lane, signal),
    skyCharges() {
      try { return skyCharges(findClass('Square')); }
      catch (e) { log('sky charge snapshot: ' + e.message); }
    },
    mirrorSkyCharges: () => mirrorSkyCharges(findClass('Square')),
    createMechCrisis: () => createMechCrisis(zombieClass()),
    createMusicParty: () => createMusicParty(zombieClass(), findClass),
    hologramSources: () => hologramSources(findClass('Square'), characterPool('zombie')),
    prepareHologram: hp => prepareHologram(cc, findClass('Square'), hp),
    loadHologramModel: type => loadHologramModel(cc, findClass('Square'), type),
    mirrorMusicParty: () => nativeJamPlayer(),
    damagePlantLayer(id, lane, col, amount) {
      // Plant.dealDamage redirects an entire stack to its front layer.
      // Apply this hit directly to each plant and retain native damage rules.
      const plant = findPlant(id);
      if (typeof plant?.dealNormalDamage !== 'function') return false;
      if (!plant.dead && plant.plantInLnC?.lIndex === lane && plant.plantInLnC.cIndex === col) {
        plant.dealNormalDamage(amount, 3);
      }
      return true;
    },
    startTurbulence: () => startTurbulence(zombieClass(),
      globalThis.System?.get?.('chunks:///_virtual/CharacterManager.ts')?.PlantPool, log),
    plantAnimation: id => characterAnimation(findPlant(id)),
    ...createPlantReplica({ findPlant, findZombie: id => characterPool('zombie').find(z => z.uuid === id),
      displayOf, alignAnimation, log }),
    watchProjectiles: () => watchProjectiles(findClass('Square'), log),
    zombieBoardX, pushZombieLeft,
    spawnMinecart: (lane, signal) => spawnMinecart(cc, findClass('Square'), lane, signal),
    boardMinecart(id, lane) {
      const square = findClass('Square');
      return boardMinecart(square, findLaneZombie(square, lane, id), lane);
    },
    minecartHit(id, lane, col, amount) {
      const plant = findPlant(id);
      if (!plant?.dealDamage || plant.dead || plant.plantInLnC?.lIndex !== lane || plant.plantInLnC.cIndex !== col) return false;
      plant.dealDamage(amount, 3);
      return true;
    },
    interceptFlatShots: (callback, firstShield) => interceptFlatShots(findClass('Square'), callback, log, firstShield),
    mirrorProjectiles: () => mirrorProjectiles(cc, findClass('Square'), log),
    watchBattleSounds: () => watchBattleSounds(findPlant, log),
    mirrorBattleSounds: () => mirrorBattleSounds(cc, log),
    watchPlantAnimation: (id, start) => watchAction(findPlant(id), start),
    trackReplicaZombie, watchZombieAnimation, watchZombieDeath, watchPlantDefeats, playSandstorm, holdPlantStart,
    cannonTargetAvailable, playCannonImpact,
    playCannonFlight: (cells, elapsed) => playCannonFlight(cc, findClass('Square'), cells, elapsed, log),
    watchSunDrops: () => watchSunDrops(cc, findClass('Square'), findClass('sun')),
    spawnSunIdol: (lane, col, absorb, signal) => spawnSunIdol(cc, findClass('Square'), lane, col, absorb, signal, log),
    mirrorSunDrops: () => mirrorSunDrops(cc, findClass('Square'), findClass('sun')),
  };
}
