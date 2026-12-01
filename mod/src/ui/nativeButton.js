// "PvP" button in the world map's top-left function menu.
// Probe 2026-11-26: worldMapScene → Canvas/Buttons holds exitButton, settingButton, arcadeButton, almanacButton,
// zengardenButton in a row ~70px apart (x = -472 … -193, y = 282). Each button is a single node whose own Sprite
// is the icon, with a cc.Button whose clickEvents call the Canvas controller. Class names are minified, so
// components are looked up by engine class (cc.Button, cc.Sprite, cc.Widget, cc.UITransform).

export const MENU_PATH = 'Canvas/Buttons';
export const TEMPLATE = 'zengardenButton';
export const PREVIOUS = 'almanacButton';
export const NODE_NAME = 'pvpButton';

// Square tile in the style of the neighbouring menu buttons: dark outline, orange bevelled frame,
// coloured face, white-outlined pictogram.
export function drawIcon(w = 147, h = 138, scale = 2) {
  const c = document.createElement('canvas');
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  const g = c.getContext('2d');
  g.scale(scale, scale);
  const rr = (x, y, ww, hh, r) => {
    g.beginPath();
    g.moveTo(x + r, y); g.arcTo(x + ww, y, x + ww, y + hh, r); g.arcTo(x + ww, y + hh, x, y + hh, r);
    g.arcTo(x, y + hh, x, y, r); g.arcTo(x, y, x + ww, y, r); g.closePath();
  };
  const pad = 6;
  // outline + shadow
  g.fillStyle = '#2a1405';
  rr(pad, pad + 3, w - pad * 2, h - pad * 2, 16); g.fill();
  // orange bevel frame
  const frame = g.createLinearGradient(0, pad, 0, h - pad);
  frame.addColorStop(0, '#ffd08a'); frame.addColorStop(0.45, '#f39a3c'); frame.addColorStop(1, '#a9561a');
  g.fillStyle = frame;
  rr(pad, pad, w - pad * 2, h - pad * 2 - 3, 15); g.fill();
  // face
  const inset = 15;
  const face = g.createLinearGradient(0, inset, 0, h - inset);
  face.addColorStop(0, '#7fc441'); face.addColorStop(1, '#2f6b17');
  g.fillStyle = face;
  rr(inset, inset, w - inset * 2, h - inset * 2 - 3, 9); g.fill();
  g.lineWidth = 2; g.strokeStyle = 'rgba(40, 20, 5, .75)'; g.stroke();
  // gloss
  g.fillStyle = 'rgba(255, 255, 255, .18)';
  rr(inset + 3, inset + 3, w - inset * 2 - 6, (h - inset * 2) * 0.38, 7); g.fill();
  // crossed swords
  const cx = w / 2, cy = h * 0.43;
  const sword = angle => {
    g.save(); g.translate(cx, cy); g.rotate(angle);
    g.lineJoin = 'round';
    g.beginPath(); g.moveTo(0, -34); g.lineTo(6, -26); g.lineTo(6, 14); g.lineTo(-6, 14); g.lineTo(-6, -26); g.closePath();
    g.fillStyle = '#eef3f7'; g.fill(); g.lineWidth = 3; g.strokeStyle = '#26323a'; g.stroke();
    g.fillStyle = '#c98a2c'; g.fillRect(-14, 14, 28, 6); g.strokeRect(-14, 14, 28, 6);
    g.fillStyle = '#6b3b12'; g.fillRect(-4, 20, 8, 14); g.strokeRect(-4, 20, 8, 14);
    g.restore();
  };
  sword(-Math.PI / 4.2); sword(Math.PI / 4.2);
  // label
  g.font = '900 30px "Microsoft YaHei", "PingFang SC", sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.lineJoin = 'round'; g.lineWidth = 7; g.strokeStyle = '#1e2a0c'; g.strokeText('PvP', cx, h * 0.76);
  g.fillStyle = '#fff8d6'; g.fillText('PvP', cx, h * 0.76);
  return c;
}

function spriteFrameFromCanvas(cc, canvas) {
  const image = new cc.ImageAsset(canvas);
  const texture = new cc.Texture2D();
  texture.image = image;
  const frame = new cc.SpriteFrame();
  frame.texture = texture;
  return frame;
}

// Returns the created node, or null (with a reason in `report`) when the menu is not on screen.
export function createNativeButton(cc, onClick, report = () => {}) {
  const menu = cc.find(MENU_PATH);
  if (!menu) { report('no ' + MENU_PATH); return null; }
  const existing = menu.getChildByName(NODE_NAME);
  if (existing) return existing;
  const template = menu.getChildByName(TEMPLATE);
  if (!template) { report('no ' + TEMPLATE); return null; }
  const previous = menu.getChildByName(PREVIOUS);
  const step = previous ? template.position.x - previous.position.x : 70;

  const node = cc.instantiate(template);
  node.name = NODE_NAME;
  const button = node.getComponent(cc.Button);
  if (button) {
    button.clickEvents = [];
    // a SPRITE transition would swap our icon back to the zen garden frames on hover
    if (cc.Button.Transition) button.transition = cc.Button.Transition.SCALE;
    button.zoomScale = 1.1;
  }
  const sprite = node.getComponent(cc.Sprite);
  const ui = node.getComponent(cc.UITransform);
  const size = ui ? { w: ui.width, h: ui.height } : null;
  if (sprite) {
    if (cc.Sprite.SizeMode) sprite.sizeMode = cc.Sprite.SizeMode.CUSTOM;
    sprite.spriteFrame = spriteFrameFromCanvas(cc, drawIcon(size?.w || 147, size?.h || 138));
    if (ui && size) ui.setContentSize(size.w, size.h);
  }
  menu.addChild(node);
  const widget = node.getComponent(cc.Widget);
  const templateWidget = template.getComponent(cc.Widget);
  if (widget && templateWidget && widget.isAlignLeft) {
    widget.left = templateWidget.left + step;
    widget.updateAlignment();
  } else {
    node.setPosition(template.position.x + step, template.position.y, template.position.z);
  }
  node.on('click', () => onClick());
  report(`added after ${TEMPLATE} (step ${step}, size ${size ? size.w + 'x' + size.h : '?'}, widget ${!!widget})`);
  return node;
}
