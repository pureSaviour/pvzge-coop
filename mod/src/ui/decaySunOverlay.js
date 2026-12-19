import { DECAY_BRAINS, SUN_FALL_SPEED, decayCell } from '../../../shared/decaySun.js';

// Keep the green sun out of GE's pickup pool. A native sunbomb would listen
// for the plant player's mouse and spawn an area attack or regular sunlight.
export function sunPosition(rect, secondsLeft) {
  const width = rect.right - rect.left, height = rect.bottom - rect.top;
  const lift = secondsLeft * SUN_FALL_SPEED * height / 80.77; // GE SquareHeight
  return { x: rect.left + width / 2, y: rect.top + height / 2 - lift, lift, width, height };
}

export class DecaySunOverlay {
  constructor(layer, detonate) {
    this.layer = layer;
    this.detonate = detonate;
    this.views = new Map();
  }

  create(drop) {
    const root = document.createElement('div');
    root.className = 'decay-drop';
    const ray = document.createElement('div');
    ray.className = 'decay-ray';
    const orb = document.createElement(this.detonate ? 'button' : 'div');
    orb.className = 'decay-orb';
    const sprite = document.createElement('canvas');
    sprite.width = sprite.height = 128;
    orb.appendChild(sprite);
    root.append(ray, orb);
    this.layer.appendChild(root);
    const view = { root, ray, orb, sprite };
    this.views.set(drop.id, view);
    if (this.detonate) {
      orb.type = 'button';
      orb.setAttribute('aria-label', `引爆腐朽阳光，第 ${drop.lane + 1} 行第 ${drop.col + 1} 列`);
      const press = async event => {
        if (event.button !== 0 || orb.disabled || view.pending) return;
        event.preventDefault();
        event.stopPropagation();
        view.pending = true;
        orb.disabled = true;
        try { await this.detonate(drop.id); }
        finally { view.pending = false; }
      };
      orb.onpointerdown = press;
      orb.onclick = event => { if (!event.detail) press(event); }; // Keyboard activation
    }
    return view;
  }

  sync(drops, now, rects, art, paused) {
    const present = new Set();
    for (const drop of drops.values()) {
      const rect = rects?.[drop.lane]?.[drop.col];
      const left = drop.end - now;
      if (!rect || !(left > 0)) continue;
      present.add(drop.id);
      const view = this.views.get(drop.id) ?? this.create(drop);
      const { root, ray, orb, sprite } = view;
      if (art && view.art !== art) {
        const ctx = sprite.getContext('2d');
        ctx.clearRect(0, 0, 128, 128);
        ctx.drawImage(art, 0, 0, 128, 128);
        view.art = art;
        orb.classList.add('with-art');
      }
      const { x, y, width, height, lift } = sunPosition(rect, left);
      root.style.cssText = `left:${x}px;top:${y + lift}px;width:${width}px;height:${height}px`;
      ray.style.height = lift + 'px';
      orb.style.transform = `translate(-50%, calc(-50% - ${lift}px))`;
      if (this.detonate) orb.disabled = paused || !!view.pending;
    }
    for (const [id, view] of this.views) {
      if (present.has(id)) continue;
      view.root.remove();
      this.views.delete(id);
    }
  }

  clear() {
    for (const view of this.views.values()) view.root.remove();
    this.views.clear();
  }
}

export function decayBurst(layer, rects, { lane, col, phase }) {
  if (!decayCell(lane, col)) return;
  const cell = rects?.[lane]?.[col];
  if (!cell) return;
  const flash = document.createElement('div');
  const reward = phase === 'land';
  flash.className = reward ? 'decay-reward' : 'decay-burst';
  if (reward) flash.textContent = `+${DECAY_BRAINS} 脑子`;
  flash.style.cssText = `left:${cell.left}px;top:${cell.top}px;width:${cell.right - cell.left}px;height:${cell.bottom - cell.top}px`;
  layer.appendChild(flash);
  flash.animate(reward ? [
    { transform: 'translateY(0)', opacity: 1 },
    { transform: 'translateY(-56%)', opacity: 1, offset: .6 },
    { transform: 'translateY(-95%)', opacity: 0 },
  ] : [
    { transform: 'scale(.28)', opacity: 1 },
    { transform: 'scale(1)', opacity: 1, offset: .35 },
    { transform: 'scale(1)', opacity: 0 },
  ], { duration: reward ? 850 : 420, easing: 'ease-out' }).onfinish = () => flash.remove();
}
