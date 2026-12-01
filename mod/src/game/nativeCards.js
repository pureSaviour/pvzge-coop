// Native zombie cards for the zombie side (probe v3, 2026-11-26).
//
// A card node = CardFeature (+ CardSelectAlmanac "ca": _bgDB world background, _plantDB portrait armature,
// _priceLB price label, disallowed/lock, Chosen highlight). CardFeatureZombie#cardGrouperByTypeZombie(type)
// turns a card into that zombie's card (world background + almanac portrait). It is a prototype method, so
// it can run on the plain CardFeature cards the native seed chooser / seed bank (Cards) create.
//
// The replica level's chooser lists placeholder plants (placeholders.js). Every frame this converts
// placeholder cards into zombie cards, keeps price = brain cost, labels the chooser's info panel, and once
// the native start button is pressed reads the bank as the loadout and takes over the card clicks.
// During the match the replica's sun value is the brain count, so the native affordability / sun counter
// show brains; cooldown, lock and selection are driven from the authority's economy.
import { zombieCardMap } from './placeholders.js';

const LOCK = 2;   // CardSelectAlmanac.disallowed value that plays "lock_medium"

// ---------- zombie card art ----------
// Card portraits are DragonBones animations. Plant cards carry the plant-card armature, which has no zombie
// animations: cardGrouperZombie plays e.g. "mummy" on it and nothing changes (in-game test 0.3.1). The
// almanac's AlmanacZombiePage holds `zombieCardTemp`, the zombie card prefab with the zombie-card armature.
// Load the almanac scene asset (no scene switch), take that prefab and copy its armature assets onto our
// cards before converting them.
export const cardArt = { status: 'not loaded', value: null, promise: null };

const armatureOf = (d) => (d ? { dragonAsset: d.dragonAsset, dragonAtlasAsset: d.dragonAtlasAsset, armatureName: d.armatureName } : null);

export function loadZombieCardArt(engine, log = () => {}) {
  if (cardArt.value) return Promise.resolve(cardArt.value);
  if (cardArt.promise) return cardArt.promise;
  cardArt.status = 'loading';
  cardArt.promise = (async () => {
    const cc = engine.cc;
    const bundle = cc.resources || cc.assetManager.getBundle('resources');
    // the path is listed in the resources bundle (probe v3); bundle.loadScene is the usual API for scenes
    const sceneAsset = await new Promise((ok, fail) => bundle.load('scenes/almanacScene', cc.SceneAsset, (e, a) => (e ? fail(e) : ok(a))))
      .catch(first => new Promise((ok, fail) => {
        if (typeof bundle.loadScene !== 'function') { fail(first); return; }
        bundle.loadScene('almanacScene', (e, a) => (e ? fail(new Error(first.message + ' / loadScene: ' + e.message)) : ok(a)));
      }));
    const Z = engine.findClass('CardFeatureZombie');
    const Page = engine.findClass('AlmanacZombiePage');
    let prefab = null;
    // 1. the page component inside the scene data (works when the page is not a nested prefab)
    const walk = n => {
      if (prefab || !n) return;
      const c = Page && n.getComponent?.(Page);
      if (c?.zombieCardTemp?.data) { prefab = c.zombieCardTemp; return; }
      for (const ch of n.children || []) walk(ch);
    };
    walk(sceneAsset.scene);
    // 2. otherwise every asset the scene pulled in: the prefab whose root (or child) is a CardFeatureZombie
    //    (0.3.2: the page sat in a nested prefab that is only expanded when the scene is opened)
    const seen = { prefabs: 0, armatures: [] };
    cc.assetManager.assets.forEach(asset => {
      if (asset instanceof cc.Prefab) {
        seen.prefabs++;
        if (!prefab && Z) {
          try { if (asset.data?.getComponent(Z) || asset.data?.getComponentInChildren(Z)) prefab = asset; } catch {}
        }
      } else if (/card|zombie/i.test(asset?.name || '') && /DragonBones/.test(cc.js.getClassName(asset) || '')) {
        seen.armatures.push(asset.name);
      }
    });
    cardArt.seen = seen;
    if (!prefab?.data) throw new Error(`no zombie card prefab (scanned ${seen.prefabs} prefabs; armatures: ${seen.armatures.slice(0, 20).join(', ') || 'none'})`);
    // the card root may be the prefab root or a child of it
    const root = prefab.data.getComponent(Z) ? prefab.data : prefab.data.getComponentInChildren(Z)?.node || prefab.data;
    prefab.addRef?.();
    const Display = cc.dragonBones?.ArmatureDisplay || engine.findClass('dragonBones.ArmatureDisplay');
    const part = name => armatureOf(root.getChildByName(name)?.getComponent(Display));
    const value = { plant: part('Plant'), background: part('Background') };
    if (!value.plant?.dragonAsset) throw new Error('zombie card template has no Plant armature');
    cardArt.value = value;
    cardArt.status = `ok: prefab ${prefab.name || '?'}, portrait ${value.plant.dragonAsset.name || '?'} / ${value.plant.armatureName}`;
    log('zombie card art ' + cardArt.status);
    return value;
  })().catch(e => {
    cardArt.status = 'failed: ' + e.message;
    cardArt.promise = null;
    log('zombie card art ' + cardArt.status);
    return null;
  });
  return cardArt.promise;
}

// Put the zombie-card armature on one ArmatureDisplay (no-op when it already has it).
function applyArmature(display, a) {
  if (!display || !a?.dragonAsset) return false;
  if (display.dragonAsset === a.dragonAsset && display.armatureName === a.armatureName) return false;
  display.dragonAsset = a.dragonAsset;
  display.dragonAtlasAsset = a.dragonAtlasAsset;
  display.armatureName = a.armatureName;
  return true;
}

export class NativeZombieCards {
  constructor({ engine, world, testMode = false, log = () => {}, onStart = () => {}, onPick = () => {}, getSelectedId = () => null, getEcon = () => null, art = null }) {
    this.testMode = testMode;
    this.engine = engine;
    this.world = world;
    this.log = log;
    this.onStart = onStart;
    this.onPick = onPick;
    this.getSelectedId = getSelectedId;
    this.getEcon = getEcon;
    this.map = new Map(zombieCardMap(world).map(m => [m.placeholder, m.card]));
    this.started = false;
    this.lastEcon = null;
    this.art = art;
    this.artVersion = art ? 1 : 0;
    this.frame = this.frame.bind(this);
  }

  // Art may arrive after the chooser is up: every card is converted again with it.
  setArt(art) {
    if (!art) return;
    this.art = art;
    this.artVersion++;
  }

  classes() {
    const f = this.engine.findClass;
    return { Z: f('CardFeatureZombie'), Cards: f('Cards'), Chooser: f('SeedChooser'), UI: f('UIInGame') };
  }

  available() {
    if (typeof this.engine?.findClass !== 'function' || !this.engine.cc) return false;
    const { Z, Cards, Chooser } = this.classes();
    return !!(this.engine.cc && typeof Z?.prototype?.cardGrouperByTypeZombie === 'function'
      && typeof Z.prototype.cardGrouperZombie === 'function' && Cards && Chooser);
  }

  attach() {
    const cc = this.engine.cc;
    cc.director.on(cc.Director.EVENT_AFTER_UPDATE, this.frame);
    this.attached = true;
  }

  detach() {
    this.detachPreview();
    if (!this.attached) return;
    try { this.engine.cc.director.off(this.engine.cc.Director.EVENT_AFTER_UPDATE, this.frame); } catch {}
    this.attached = false;
  }

  frame() {
    const { Z, Cards, Chooser, UI } = this.classes();
    const chooser = Chooser?.component;
    const bank = Cards?.component;
    if (chooser?.node?.isValid && !this.started) {
      for (const cf of chooser.CFs || []) this.guard('convert', () => this.convert(Z, cf));
      this.guard('chooser', () => this.labelChooser(chooser));
    }
    if (!bank?.node?.isValid) return;
    for (const cf of bank.CFs || []) this.guard('convert', () => this.convert(Z, cf));
    if (bank.gameStarted && !this.started) this.guard('start', () => this.start(bank));
    if (this.started) this.guard('drive', () => this.drive(bank, UI?.component));
  }

  // One failing step must not stop the others; each distinct error is logged once.
  guard(step, fn) {
    try { return fn(); }
    catch (e) {
      const key = step + ': ' + e.message;
      if (!this.seenErrors) this.seenErrors = new Set();
      if (!this.seenErrors.has(key) && this.seenErrors.size < 20) { this.seenErrors.add(key); this.log('native cards ' + key); }
      return null;
    }
  }

  // Placeholder card -> zombie card. Re-applied if native code re-groups the card back into the plant.
  convert(Z, cf) {
    const card = cf && this.map.get(cf.Type);
    const ca = card && cf.ca;
    if (!ca) return null;
    const anim = ca._plantDB?.animationName;
    if (cf._pvpCard !== card.id || cf._pvpArt !== this.artVersion || (cf._pvpAnim && anim !== cf._pvpAnim)) {
      cf._pvpArt = this.artVersion;
      if (this.art) {
        applyArmature(ca._plantDB, this.art.plant);
        applyArmature(ca._bgDB, this.art.background);
      }
      const plantId = cf.pID;   // keep the plant id: native cooldown/loading code reads it as a plant
      // cardGrouperByTypeZombie calls this.cardGrouperZombie(...), which a plain CardFeature does not have
      // (in-game test 0.3.0): lend it the zombie method for the duration of the call.
      const had = Object.prototype.hasOwnProperty.call(cf, 'cardGrouperZombie');
      if (!had) cf.cardGrouperZombie = Z.prototype.cardGrouperZombie;
      try { Z.prototype.cardGrouperByTypeZombie.call(cf, card.type, true); }
      finally { if (!had) delete cf.cardGrouperZombie; }
      cf.pID = plantId;
      cf._pvpCard = card.id;
      cf._pvpAnim = cf.thisZombie?._CARDSPRITENAME || ca._plantDB?.animationName || null;
    }
    const cost = this.testMode ? 0 : card.cost;
    if (cf._SUNCOST !== cost) cf._SUNCOST = cost;
    const price = String(cost);
    if (ca._priceLB && ca._priceLB.string !== price) ca._priceLB.string = price;
    return card;
  }

  labelChooser(chooser) {
    const cf = chooser.CFs?.[chooser.current_card_index];
    const card = cf && this.map.get(cf.Type);
    if (!card) return;
    if (chooser.plantNameLabel && chooser.plantNameLabel.string !== card.name) chooser.plantNameLabel.string = card.name;
    const brief = this.testMode ? '测试模式 · 免费 · 无冷却' : `消耗 ${card.cost} 脑子 · 冷却 ${card.cooldown} 秒${card.unlock ? ` · 开局 ${card.unlock} 秒后可用` : ''}`;
    if (chooser.briefIntroLabel && chooser.briefIntroLabel.string !== brief) chooser.briefIntroLabel.string = brief;
    // plant-only controls (boost, costumes, the plant's own animation)
    for (const node of [chooser.boostButton?.node, chooser.boostLabel?.node, chooser.boostGemLabel?.node, chooser.boostCountLabel?.node, chooser.costumeRoller, chooser.plantDisplayed]) {
      if (node?.isValid && node.active) node.active = false;
    }
    if (this.previewFor !== card.id) {
      this.previewFor = card.id;
      this.plantRef = chooser.plantDisplayed;
      showZombiePreview(this, chooser.plantDisplayer, card).catch(e => this.log('preview ' + card.id + ': ' + e.message));
    }
  }

  detachPreview() {
    this.previewToken = (this.previewToken || 0) + 1;
    if (this.previewNode?.isValid) this.previewNode.destroy();
    this.previewNode = null;
  }

  start(bank) {
    this.started = true;
    this.detachPreview();
    this.lastEcon = null;
    // Card clicks and the native hotkeys (1-4, Q W E R) stay native: they set UIInGame.index, which
    // drive() turns into a PvP selection (node listeners of our own were overridden by the game, test 0.3.2).
    const loadout = [];
    bank.CFs.forEach(cf => {
      const card = this.map.get(cf.Type);
      if (card) loadout.push(card.id);
    });
    // the native highlight follows the plant selection index; ours follows the PvP selection instead
    bank.cardSelect = () => {};
    this.log('native zombie loadout: ' + loadout.join(', '));
    this.onStart(loadout);
  }

  drive(bank, ui) {
    // a native card selection (mouse or hotkey) becomes a PvP selection; never a plant ghost
    if (ui && ui.index >= 0 && typeof ui.tryChangingIndex === 'function') {
      const index = ui.index;
      ui.tryChangingIndex(-1);
      const card = this.map.get(bank.CFs[index]?.Type);
      if (card) {
        this.log(`native card ${index} (${card.id}) picked`);
        this.onPick(card, index);
      }
    }
    const econ = this.getEcon();
    const fresh = econ && econ !== this.lastEcon;
    const selected = this.getSelectedId();
    bank.CFs.forEach((cf, i) => {
      const card = this.map.get(cf.Type);
      const ca = card && cf.ca;
      if (!ca) return;
      ca.Chosen = selected === card.id ? 1 : 0;
      const locked = !econ || (!this.testMode && econ.t < card.unlock);
      const want = locked ? LOCK : 0;
      if (ca.disallowed !== want) {
        ca.disallowed = want;
        if (!want) ca.suncostShown = true;
      }
      const cu = bank.cardsUIUpper?.[i];
      if (cu && fresh) {
        cu.Cooldown = card.cooldown > 0 ? card.cooldown : 1e-5;
        cu.CD = econ.cd?.[card.id] || 0;
      }
    });
    if (fresh) this.lastEcon = econ;
  }
}

// The native almanac builds a detached zombie with its body, StartingArmors and their
// DragonBones sockets. Use the type (including its property overrides) from the PvP card.
async function showZombiePreview(owner, parent, card) {
  if (!parent?.isValid) return;
  owner.detachPreview();
  const token = owner.previewToken;
  const { cc } = owner.engine;
  const zombies = globalThis.System?.get?.('chunks:///_virtual/Zombies.ts')?.zombies;
  if (!zombies) throw new Error('native zombies module unavailable');
  const zombie = await zombies.getZombieCompByType(card.type, true);
  if (!zombie?.node) throw new Error('native preview unavailable');
  if (token !== owner.previewToken || !parent.isValid) {
    zombie.node.destroy();
    return;
  }
  // Keep the native renderers and armour scripts. The detached character must never
  // enter the lawn simulation or register as a match entity when its node is attached.
  zombie.disabled = true;
  zombie.enabled = false;
  zombie.displayed = true;
  const node = zombie.node;
  node.name = 'PvpZombiePreview';
  node.setLayerWithAllChildren(parent.layer);
  owner.previewNode = node;
  parent.addChild(node);
  try {
    const body = zombie.body;
    const Display = cc.dragonBones?.ArmatureDisplay || owner.engine.findClass('dragonBones.ArmatureDisplay');
    const display = body?.node?.getComponent(Display);
    if (!display) throw new Error('native preview has no body armature');
    body.db = display;
    if (zombie.butterFace?.node) zombie.butterFace.node.active = false;
    body.showArm(true);
    body.showHead(true);
    if (body.IdleAnm) display.playAnimation(body.IdleAnm, 0);
    fitPreview(node, display, parent.getComponent(cc.UITransform), cc, owner.plantRef);
    owner.log(`preview ${card.id}: native idle, ${zombie.armors.length} armour piece(s)`);
  } catch (error) {
    owner.detachPreview();
    throw error;
  }
}

// Scale and place the zombie so it stands inside the display box, from the armature's bounding box
// (DragonBones ArmatureData.aabb, y pointing down). On screen the armature is AABB_TO_SCREEN times larger
// than that box says (0.4.0 test: aabb-fitted zombies came out ~2.2× the box height), so the factor is
// applied to both size and offsets.
export const AABB_TO_SCREEN = 2.4;
// The parent's UITransform (300×240) is not the visible frame: in the 0.4.1 test the zombie's head sat on the
// frame's bottom edge. Measured from that screenshot, lifting the feet by 1.09 × the parent height puts the
// zombie inside the frame.
export const PREVIEW_LIFT = 1.09;   // only when the plant's spot is unknown

// The hidden plant node's position in the preview's parent space (0.4.2 log: (0,0), same parent).
function plantSpot(node, ref, cc) {
  if (!ref?.isValid || !node.parent) return null;
  if (ref.parent === node.parent) return { x: ref.position.x, y: ref.position.y };
  const ui = node.parent.getComponent(cc.UITransform);
  if (!ui) return null;
  const p = ui.convertToNodeSpaceAR(ref.worldPosition);
  return { x: p.x, y: p.y };
}
export function fitPreview(node, display, box, cc, plantRef = null) {
  const w = box?.width || 300, h = box?.height || 240;
  const ax = box ? box.anchorX : 0.5, ay = box ? box.anchorY : 0.5;
  const centerX = (0.5 - ax) * w, bottom = -ay * h;
  const aabb = display.armature?.()?.armatureData?.aabb;
  const k = AABB_TO_SCREEN;
  if (aabb && aabb.height > 1 && aabb.width > 1) {
    const scale = Math.min((h * 0.85) / (aabb.height * k), (w * 0.9) / (aabb.width * k));
    node.setScale(scale, scale, 1);
    const at = plantSpot(node, plantRef, cc);
    if (at) node.setPosition(at.x, at.y, 0);   // where the game stands the plant: zombie origin = feet, like plants
    // feet (aabb bottom, y down) on the box floor, body centred horizontally
    else node.setPosition(centerX - (aabb.x + aabb.width / 2) * k * scale, bottom + h * (0.05 + PREVIEW_LIFT) + (aabb.y + aabb.height) * k * scale, 0);
    return { box: [Math.round(w), Math.round(h)], aabb: [aabb.x, aabb.y, aabb.width, aabb.height].map(Math.round), scale: +scale.toFixed(3) };
  }
  const scale = h / 720;   // measured from the 0.3.5 screenshot
  node.setScale(scale, scale, 1);
  const at = plantSpot(node, plantRef, cc);
  if (at) node.setPosition(at.x, at.y, 0);
  else node.setPosition(centerX, bottom + h * (0.08 + PREVIEW_LIFT), 0);
  return { box: [Math.round(w), Math.round(h)], aabb: null, scale: +scale.toFixed(3) };
}
