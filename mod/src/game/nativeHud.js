// Native in-level HUD changes for PvP (probe v1 node paths, inGameScene):
//   Canvas/UIInGame/SunSlot            SunSlotIcon, SunCount, add (buy sun with coins)
//   Canvas/UIInGame/PlantFoodSlot      Icon (leaf), slots/slot×5 (count), Button (use), add (buy)
//   Canvas/UIInGameUpper/PowerUpSlots/PowerUps/slot0..4   flame, snow, toss, zap, cherry (cheat mode only)
// Both sides: no coin "+" buttons. Plant side: no power-ups. Zombie side: brain icon instead of the sun,
// the world's scene resource (e.g. 绷带) instead of plant food (count = plant food dots, set by
// MatchController), and plant food cannot be used.
// Components are added by class name: addComponent(cc.Sprite) fails with engine error 3804 in this build
// (0.4.0 test) although getComponent(cc.Sprite) works. Icons come from the mod's textures (textures.js) and
// fall back to the drawings below.
import { squared } from './textures.js';
import { patchMethod } from './nativePatch.js';
import { MAX_SCENE_ENERGY } from '../match/economy.js';

// GE builds the meter once, using the player's unlocked plant-food slot count.
// Let the native layout create all five dots for this zombie level only.
export function prepareZombieEnergySlots(engine) {
  const get = name => globalThis.System?.get?.('chunks:///_virtual/' + name + '.ts');
  const counter = get('PlantFoodCount')?.PlantFoodCount ?? engine.findClass?.('PlantFoodCount');
  const level = get('levelController')?.LevelPlay ?? engine.findLevelHolder?.();
  if (!counter || !Number.isFinite(level?.BasePFSlotcount)) return;
  const restore = patchMethod(counter.prototype, 'onLoad', load => function (...args) {
    restore();
    const original = level.BasePFSlotcount;
    try {
      level.BasePFSlotcount = MAX_SCENE_ENERGY;
      return load.apply(this, args);
    } finally {
      level.BasePFSlotcount = original;
    }
  });
  return restore;
}

const PATHS = {
  sunSlot: 'Canvas/UIInGame/SunSlot',
  foodSlot: 'Canvas/UIInGame/PlantFoodSlot',
  powerUps: 'Canvas/UIInGameUpper/PowerUpSlots/PowerUps',
  plantFoodKey: 'Canvas/UIInGameUpper/KeyTip/KeyF',
  speed: 'Canvas/UIInGameUpper/2x',
};

// ---------- icons drawn on a canvas (the game has no brain or bandage sprite to borrow) ----------
function canvas(size) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  return [c, c.getContext('2d')];
}

export function drawBrain(size = 128) {
  const [c, g] = canvas(size);
  const s = size / 128;
  g.scale(s, s);
  g.lineJoin = 'round';
  const lobe = (x, y, r) => { g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); g.stroke(); };
  g.fillStyle = '#f48fb1';
  g.strokeStyle = '#7a2346';
  g.lineWidth = 6;
  for (const [x, y, r] of [[40, 50, 24], [64, 38, 26], [88, 50, 24], [36, 76, 22], [62, 80, 26], [90, 76, 22]]) lobe(x, y, r);
  g.fillStyle = '#f8bbd0';
  for (const [x, y, r] of [[40, 50, 18], [64, 38, 20], [88, 50, 18], [36, 76, 16], [62, 80, 20], [90, 76, 16]]) { g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); }
  g.strokeStyle = '#c2185b';
  g.lineWidth = 4;
  for (const [x1, y1, x2, y2] of [[64, 22, 64, 100], [36, 62, 56, 62], [72, 62, 94, 62], [46, 88, 58, 96]]) { g.beginPath(); g.moveTo(x1, y1); g.quadraticCurveTo((x1 + x2) / 2 + 6, (y1 + y2) / 2, x2, y2); g.stroke(); }
  return c;
}

const RESOURCE_STYLE = {
  '火药': { fill: '#f3bd68', line: '#633b29' },
  '绷带': { fill: '#f5f0dc', line: '#8d7a4a', mark: '#c9b37a' },
  '魔力': { fill: '#b388ff', line: '#4a148c', mark: '#e1bee7' },
  '野性': { fill: '#ffb74d', line: '#6d3b00', mark: '#fff3e0' },
  '时空能量': { fill: '#6774cf', line: '#2d215e' },
};

export function drawResource(name, emoji, size = 128) {
  const [c, g] = canvas(size);
  const s = size / 128;
  g.scale(s, s);
  if (name === '绷带') {
    // a bandage roll with a loose end
    g.lineWidth = 6;
    g.strokeStyle = '#6b5a32';
    g.fillStyle = '#f3ecd2';
    g.beginPath(); g.ellipse(58, 64, 34, 40, 0, 0, Math.PI * 2); g.fill(); g.stroke();
    g.fillStyle = '#d9cfa8';
    g.beginPath(); g.ellipse(58, 64, 12, 15, 0, 0, Math.PI * 2); g.fill(); g.stroke();
    g.strokeStyle = '#bba873'; g.lineWidth = 3;
    for (const r of [20, 27]) { g.beginPath(); g.ellipse(58, 64, r, r * 1.18, 0, 0, Math.PI * 2); g.stroke(); }
    g.fillStyle = '#f3ecd2'; g.strokeStyle = '#6b5a32'; g.lineWidth = 6;
    g.beginPath(); g.moveTo(84, 92); g.lineTo(118, 110); g.lineTo(110, 122); g.lineTo(74, 102); g.closePath(); g.fill(); g.stroke();
    return c;
  }
  const st = RESOURCE_STYLE[name] || { fill: '#90caf9', line: '#0d47a1' };
  g.fillStyle = st.fill; g.strokeStyle = st.line; g.lineWidth = 7;
  g.beginPath(); g.arc(64, 64, 50, 0, Math.PI * 2); g.fill(); g.stroke();
  g.font = '64px "Segoe UI Emoji", "Apple Color Emoji", sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(emoji || '✨', 64, 70);
  return c;
}

function spriteFrame(cc, cvs) {
  const image = new cc.ImageAsset(cvs);
  const texture = new cc.Texture2D();
  texture.image = image;
  const frame = new cc.SpriteFrame();
  frame.texture = texture;
  return frame;
}

// A sprite node standing in for `over` (same parent, position and size); the original is hidden.
function replaceIcon(cc, over, name, cvs) {
  const parent = over.parent;
  let node = parent.getChildByName(name);
  if (!node) {
    node = new cc.Node(name);
    node.layer = over.layer;
    const ui = node.addComponent('cc.UITransform');
    const src = over.getComponent(cc.UITransform);
    ui.setContentSize(src?.width || 80, src?.height || 80);
    const sprite = node.addComponent('cc.Sprite');
    sprite.sizeMode = cc.Sprite.SizeMode.CUSTOM;
    sprite.spriteFrame = spriteFrame(cc, cvs);
    parent.addChild(node);
    node.setSiblingIndex(over.getSiblingIndex() + 1);
  }
  node.setPosition(over.position);
  node.setScale(over.scale);
  if (over.active) over.active = false;
  return node;
}

const hide = node => { if (node?.isValid && node.active) node.active = false; };

export class NativeHud {
  constructor({ engine, side, world, art = null, log = () => {} }) {
    this.engine = engine;
    this.art = art || {};
    this.side = side;
    this.world = world;
    this.log = log;
    this.frame = this.frame.bind(this);
    this.errors = new Set();
  }

  attach() {
    const cc = this.engine.cc;
    if (typeof cc?.director?.on !== 'function' || !cc.Director) return false;
    cc.director.on(cc.Director.EVENT_AFTER_UPDATE, this.frame);
    this.attached = true;
    this.guard('speed', () => this.disableSpeed());
    return true;
  }

  detach() {
    if (!this.attached) return;
    try { this.engine.cc.director.off(this.engine.cc.Director.EVENT_AFTER_UPDATE, this.frame); } catch {}
    this.restoreSpeed?.();
    this.restoreSpeed = this.speedUI = null;
    this.attached = false;
  }

  disableSpeed() {
    const ui = this.engine.findClass?.('UIInGame')?.component;
    hide(ui?.s2xButton?.node ?? this.engine.cc.find(PATHS.speed));
    if (!ui || ui === this.speedUI || typeof ui.speedUp !== 'function') return;
    this.restoreSpeed?.();
    // Native mouse and Game_SpeedUp key handlers both call this instance method.
    if (this.engine.gamingSpeed?.() > 1) ui.speedUp(false);
    this.restoreSpeed = patchMethod(ui, 'speedUp', () => () => {});
    if (this.restoreSpeed) this.speedUI = ui;
  }

  guard(step, fn) {
    try { fn(); } catch (e) {
      const key = step + ': ' + e.message;
      if (!this.errors.has(key) && this.errors.size < 20) { this.errors.add(key); this.log('native hud ' + key); }
    }
  }

  frame() {
    const cc = this.engine.cc;
    const sun = cc.find(PATHS.sunSlot), food = cc.find(PATHS.foodSlot), power = cc.find(PATHS.powerUps);
    // coin "+" buttons are not part of a PvP match
    this.guard('add', () => { hide(sun?.getChildByName('add')); hide(food?.getChildByName('add')); });
    this.guard('powerups', () => hide(power?.parent));
    this.guard('speed', () => this.disableSpeed());
    if (this.side !== 'zombie') return;
    this.guard('brain', () => {
      const icon = sun?.getChildByName('SunSlotIcon');
      if (icon?.isValid) replaceIcon(cc, icon, 'PvpBrainIcon', this.brainCanvas ||= (squared(this.art.brain) || drawBrain()));
    });
    this.guard('resource', () => this.resource(cc, food));
  }

  resource(cc, food) {
    if (!food?.isValid) return;
    const res = this.world.resource;
    if (!res) { hide(food); return; }
    hide(food.getChildByName('Button'));   // plant food cannot be used by the zombie side
    // icon only: no name, no "F" key tip (the zombie side cannot use plant food; user request 0.4.2)
    const icon = food.getChildByName('Icon');
    if (icon?.isValid) replaceIcon(cc, icon, 'PvpResourceIcon', this.resourceCanvas ||= (squared(this.art.resource) || drawResource(res.name, res.icon)));
    hide(cc.find(PATHS.plantFoodKey));
  }
}
