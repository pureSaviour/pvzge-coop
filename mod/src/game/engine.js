// Access to Cocos internals that GP-Next does not expose publicly.
// Everything here is best effort and guarded: a missing class or method returns null/false instead of throwing.
// Names marked PROBE are still unconfirmed; the rest were checked against the probe dumps in log/.
import { mirrorSunDrops, watchSunDrops } from './nativeSun.js';
import { mirrorMowers, watchMowers } from './nativeMowers.js';
import { knightHelmetHealth, mirrorKnightHelmet } from './nativeArmor.js';
import { fogTiles, SANDSTORM_TAIL_SECONDS } from './items.js';

const LANES = 5;
const COLS = 9;
const PVP_FOG = 'PvPSceneFog';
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
  const zombieAnimations = new WeakMap();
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
      const controller = cc.find('LevelController')?.getComponent(findClass('levelController'));
      let sprite = controller?.LawnRTSprite;
      if (!valid(sprite) || sprite.spriteFrame?.texture !== camera.targetTexture) {
        sprite = cc.director.getScene()?.getComponentsInChildren(cc.Sprite)
          .find(item => valid(item) && item.node.activeInHierarchy && item.spriteFrame?.texture === camera.targetTexture);
      }
      if (!valid(sprite)) return null;
      spriteTransform = sprite.getComponent(cc.UITransform);
      outputCamera = cc.director.root?.batcher2D?.getFirstRenderCamera(sprite.node);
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

  function fogSnapshot() {
    const Square = findClass('Square');
    return Square?.getFogs?.()?.filter(fog => fog.FogName === PVP_FOG && fog.lifeCD > 0)
      .map(fog => [fog.lIndex, fog.cIndex, Number.isFinite(fog.lifeCD) ? fog.lifeCD : null]);
  }

  function syncFog(tiles) {
    const Square = findClass('Square');
    if (!Square?.component || typeof Square.setFog !== 'function' || typeof Square.getFogs !== 'function' || !Array.isArray(tiles)) return false;
    const next = new Set();
    const changed = new Map();
    try {
      const previous = Square.getFogs().filter(fog => fog.FogName === PVP_FOG);
      for (const tile of tiles) {
        if (!Array.isArray(tile)) continue;
        const [lane, col, seconds] = tile;
        if (!Number.isInteger(lane) || lane < 0 || lane >= LANES || !Number.isInteger(col) || col < 0 || col >= COLS) continue;
        const life = seconds == null ? Infinity : seconds;
        const existing = Square.getFog(lane, col);
        const fog = existing || Square.setFog(lane, col, life, PVP_FOG) || Square.getFog(lane, col);
        if (!fog) throw new Error(`fog tile ${lane},${col} did not appear`);
        if (!changed.has(fog)) changed.set(fog, existing ? [fog.FogName, fog.lifeCD] : [PVP_FOG, 0]);
        fog.FogName = PVP_FOG;
        fog.lifeCD = life;
        next.add(fog);
      }
      if (next.size !== tiles.length) throw new Error('incomplete fog coverage');
      for (const fog of previous) if (!next.has(fog)) fog.lifeCD = 0;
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

  function listTombs(type) {
    const pool = globalThis.System?.get?.('chunks:///_virtual/GridItem.ts')?.GridItemPool;
    if (!pool) return null;
    return pool.PoolByType(`RTID(${type}@GridItemTypes)`).flatMap(grid => {
      const tomb = grid._component;
      const cell = tomb?.tombInLnC;
      if (!cell?.isInLawn() || !tomb.node?.activeInHierarchy || !tomb.isAlive()) return [];
      return [{
        id: 'tomb:' + tomb.node.uuid, kind: 'tomb', codename: type,
        laneIndex: cell.lIndex, columnIndex: cell.cIndex,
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

  // The native custom-level SpawnZombies action calls this same cell method.
  async function spawnZombieAt(type, lane, col) {
    const square = findClass('Square');
    const style = globalThis.System?.get?.('chunks:///_virtual/LnC.ts')?.LnCSpawnZombieStyleEnum?.appear;
    if (typeof square?.getLnC !== 'function' || !Number.isInteger(style)) return null;
    const cell = square.getLnC(lane, col);
    if (!cell?.isInLawn?.() || typeof cell.SpawnZombieByZombieType !== 'function') return [];
    return (await cell.SpawnZombieByZombieType(type, style)).filter(z => z?.node?.isValid);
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

  function zombieAnimation(z, event) {
    const db = z?.body?.db;
    const state = event?.animationState ?? db?.armature?.()?.animation?.lastAnimationState;
    if (!state?.name || !(state.totalTime > 0)) return;
    let tracked = zombieAnimations.get(z);
    if (tracked?.state !== state || tracked?.name !== state.name || (event && tracked.started)) {
      tracked = { state, name: state.name, id: ++animationSequence, started: false };
      zombieAnimations.set(z, tracked);
    }
    if (event) tracked.started = true;
    return [state.name, tracked.id, state.playTimes || 0,
      Math.round(Math.min(1, Math.max(0, state.currentTime / state.totalTime || 0)) * 1000) / 1000,
      (Number.isFinite(db.timeScale) ? db.timeScale : 1) * (Number.isFinite(state.timeScale) ? state.timeScale : 1)];
  }

  function watchZombieAnimation(id, lane, onStart) {
    const z = findLaneZombie(findClass('Square'), lane, id) || characterPool('zombie').find(z => z.uuid === id);
    const display = z?.body?.db;
    if (typeof display?.addEventListener !== 'function' || typeof display.removeEventListener !== 'function') return;
    const start = cc?.dragonBones?.EventObject?.START ?? 'start';
    const listener = event => {
      try {
        const animation = zombieAnimation(z, event || {});
        if (animation) onStart(animation);
      } catch (e) { log('zombie animation start: ' + e.message); }
    };
    display.addEventListener(start, listener, z);
    return () => {
      zombieAnimations.delete(z);
      if (display.isValid !== false) display.removeEventListener(start, listener, z);
    };
  }

  function zombieFrame(id, lane, x) {
    const Square = findClass('Square');
    if (!Number.isFinite(x) || !Square?.SquareWidth || !Number.isInteger(lane)) return null;
    const origin = Square.getSquareWorldPosition(lane, 0).x;
    const z = findLaneZombie(Square, lane, id) || characterPool('zombie').find(z => z.uuid === id);
    const type = typeof z?.Zombie_Type === 'string' ? z.Zombie_Type.replace(/^RTID\(([^@]+)@[^)]+\)$/, '$1') : null;
    return {
      boardX: ((z?.worldPositionX ?? x) - origin) / Square.SquareWidth,
      pose: z?.isEating ? 'eat' : z?.isWalking ? 'walk' : z?.isIdling ? 'idle' : null,
      nativeType: type,
      animation: zombieAnimation(z),
      ignited: typeof z?.ignited === 'boolean' ? z.ignited : undefined,
      haveImp: typeof z?.haveImp === 'boolean' ? z.haveImp : undefined,
      potions: z && [z.potionSpeedLevel || 0, z.potionToughnessLevel || 0, !!z.potionInvisible],
      knightHp: knightHelmetHealth(z),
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
    for (const [method, effect] of [['defaultBurn', 'burn'], ['smash', 'smash']]) {
      const original = proto[method];
      if (typeof original !== 'function') continue;
      function watched(...args) {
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

  function playPlantDefeat(id, effect, sourceId) {
    const plant = characterPool('plant').find(p => p.uuid === id);
    if (!plant?.isAlive()) return false;
    if (effect === 'burn') plant.burn();
    else if (effect === 'smash') {
      const source = characterPool('zombie').find(z => z.uuid === sourceId);
      plant.normalSmash(source);
      if (source?.smashSounds?.length) {
        globalThis.System?.get?.('chunks:///_virtual/SoundRescourses.ts')?.sounds?.playArray(source.smashSounds, 1, .4);
      }
    }
    return !plant.isAlive();
  }

  // Keep the real renderer, armors and collision bounds, but drive movement and damage from the authority.
  // Restore instance methods before releasing a zombie because the game can reuse pooled components.
  function trackReplicaZombie(id, lane, onAnimation = () => {}) {
    const Square = findClass('Square');
    const z = findLaneZombie(Square, lane, id) || characterPool('zombie').find(z => z.uuid === id);
    if (!z?.node?.isValid || !Square.SquareWidth) return null;
    let applyingHealth = false;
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
      playDie() {},
      meetMower() {},
      specialAnimationListener() {},
      switchingFalse() { z.switching = false; },
    };
    const originals = Object.keys(guards).map(key => [key, owns.call(z, key), z[key]]);
    Object.assign(z, guards);
    let pose = null;
    let lastAnimation = null;
    let fallback = null;
    let animatedDisplay = null;
    let originalSpeed;
    return {
      syncKnightHelmet: knightHelmet?.sync,
      position(boardX, row, motionPose, visual, playbackScale = 1, elevation = visual?.elevation) {
        if (!z.node?.isValid || !z.isAlive()) return;
        const start = Square.getSquareWorldPosition(row, 0);
        const floor = Square.getLane(row)?.floorY;
        if (row !== z.lIndex && Number.isFinite(floor)) z.worldPositionY = floor;
        z.worldPositionX = start.x + boardX * Square.SquareWidth;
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
        if (animatedDisplay) animatedDisplay.timeScale = Number.isFinite(originalSpeed) ? originalSpeed : 1;
        knightHelmet?.close();
        if (detachFrameEvents && z.node?.isValid) spawnDisplay.addEventListener(frameEvent, listener, z);
        for (const [key, owned, value] of originals) {
          if (z[key] !== guards[key]) continue;
          if (owned) z[key] = value;
          else delete z[key];
        }
        if (z.node?.isValid && z.isAlive()) {
          if (message?.effect === 'mower' && typeof z.meetMower === 'function') z.meetMower(message.direction);
          else playDie.call(z, true, null, false, undefined, false, false, false);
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
    const square = findClass('Square');
    if (typeof square?.getLnC !== 'function') return undefined;
    const cell = square.getLnC(lane, col);
    if (!cell || cell.isInLawn?.() === false) return false;
    return cell.isSolidOrDeck?.();
  }

  function playCannonImpact(lane, col) {
    const square = findClass('Square');
    const cell = square?.getLnC?.(lane, col);
    const layer = cell?.inLane?.prjLayer;
    const point = cell?.plantPoint?.worldPosition ?? cell?.node?.worldPosition;
    if (!layer || !point) return false;
    // Use only the particle. Native explosion actions also damage the lawn.
    let node;
    try {
      const prefab = globalThis.System?.get?.('chunks:///_virtual/Particles.ts')?.particle?.explosion?.(false);
      const spawn = globalThis.System?.get?.('chunks:///_virtual/NodePools.ts')?.instantiatePooly;
      if (!prefab || !spawn) return false;
      node = spawn(prefab);
      if (!node) return false;
      node.parent = layer;
      node.worldPosition = point;
      node.setScale?.(.55, .55, .55);
      return true;
    } catch (e) {
      node?.destroy?.();
      log('pirate cannon visual: ' + e.message);
      return false;
    }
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
    watchMowers: callback => watchMowers(findClass('Square'), findClass('LawnMower'),
      globalThis.System?.get?.('chunks:///_virtual/Zombie.ts')?.Zombie ?? findClass('Zombie Features'), callback),
    replicaMowers: () => mirrorMowers(findClass('Square')),
    diagnostics, spawnGravestones, raiseDead, listTombs, spawnZombieAt, moveZombieInLane, zombieFrame,
    trackReplicaZombie, watchZombieAnimation, watchPlantDefeats, playPlantDefeat, playSandstorm, holdPlantStart,
    cannonTargetAvailable, playCannonImpact,
    watchSunDrops: () => watchSunDrops(cc, findClass('Square'), findClass('sun')),
    mirrorSunDrops: () => mirrorSunDrops(cc, findClass('Square'), findClass('sun')),
  };
}
