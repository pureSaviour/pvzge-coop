import { beachCanvas } from './beachCanvas.js';
import { CHOIR_SECONDS, NOTES_SECONDS } from '../game/hologramChoir.js';

const palette = [[71, 248, 255], [255, 111, 215], [157, 133, 255], [90, 255, 176], [255, 210, 92]];
const rgb = color => 'rgb(' + color.join(',') + ')';

function lights(c, age, reduced) {
  if (age < 0 || age >= .95) return;
  c.save();
  c.globalAlpha = (1 - age / .95) * (reduced ? .2 : .28 + .16 * Math.cos(age * 14));
  for (let i = 0; i < 5; i++) {
    const x = 90 + 180 * i, dx = reduced ? 0 : 94 * Math.sin(age * 5 + 2 * i);
    const beam = c.createLinearGradient(x, -90, x + dx, 500);
    beam.addColorStop(0, '#fff');
    beam.addColorStop(.2, rgb(palette[i]));
    beam.addColorStop(1, 'transparent');
    c.fillStyle = beam;
    c.beginPath();
    c.moveTo(x - 9, -90);
    c.lineTo(x + 9, -90);
    c.lineTo(x + dx + 123, 500);
    c.lineTo(x + dx - 123, 500);
    c.fill();
  }
  c.restore();
}

function notes(c, p, reduced) {
  c.globalAlpha = Math.min(1, (1 - p) * 2);
  c.textAlign = 'center';
  c.lineJoin = 'round';
  c.lineWidth = 3.5;
  c.strokeStyle = '#411864';
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4;
    const r = reduced ? 28 : 10 + 56 * (1 - (1 - p) ** 3);
    const x = Math.cos(a) * r, y = -49 + Math.sin(a) * r * .67 - 40 * p;
    const glyph = i % 2 ? '♪' : '♫';
    c.font = 'bold ' + (i % 3 ? 24 : 30) + 'px "Segoe UI Symbol", sans-serif';
    c.fillStyle = rgb(palette[i % palette.length]);
    c.strokeText(glyph, x, y);
    c.fillText(glyph, x, y);
  }
}

export function drawChoir(c, frames, now, model, icon, reduced) {
  const { width, height } = c.canvas;
  c.clearRect(0, 0, width, height);
  c.save();
  c.scale(width / 1040, height / 620);
  c.translate(70, 90);
  lights(c, now - frames.at(-1).start, reduced);
  for (const f of frames) {
    const age = Math.max(0, now - f.start);
    c.save();
    c.translate(50 + 100 * f.x, 83 + 100 * f.lane);
    if (f.broken != null) {
      const p = (now - f.broken) / NOTES_SECONDS;
      if (p >= 0 && p < 1) notes(c, p, reduced);
    } else if (age < CHOIR_SECONDS) {
      const color = palette[(f.id - 1) % palette.length];
      const modeled = model(f, age, color);
      c.globalAlpha = Math.min(1, (CHOIR_SECONDS - age) * 4);
      c.strokeStyle = rgb(color);
      c.lineWidth = 2.5;
      c.fillStyle = '#37136788';
      c.beginPath();
      c.ellipse(0, 0, 30, 7, 0, 0, 2 * Math.PI);
      c.fill();
      c.stroke();
      if (!modeled && icon) {
        const sway = reduced ? 0 : Math.sin(age * (f.eating ? 14 : 7)) * 4;
        c.drawImage(icon, -37 + (f.eating ? sway : 0), -78 + (f.eating ? 0 : sway), 75, 75);
      }
      const size = /zomboss|gargantuar/.test(f.type) ? 1.65 : 1;
      const y = -size * (reduced ? 42 : 8 + (age * 66) % 79);
      const scan = c.createLinearGradient(-33 * size, 0, 33 * size, 0);
      scan.addColorStop(0, 'transparent');
      scan.addColorStop(.3, rgb(color));
      scan.addColorStop(.5, '#fff');
      scan.addColorStop(.7, rgb(color));
      scan.addColorStop(1, 'transparent');
      c.fillStyle = scan;
      c.fillRect(-33 * size, y, 66 * size, 2.5);
      c.globalAlpha *= .42;
      c.fillRect(-29 * size, y + 5, 58 * size, 1.5);
    }
    c.restore();
  }
  c.restore();
}

export class ChoirOverlay {
  constructor(engine, log) {
    this.engine = engine;
    this.log = log;
    this.models = new Map();
  }

  show(f, age, color) {
    const entry = this.models.get(f.id);
    if (!entry) {
      const pending = {};
      this.models.set(f.id, pending);
      Promise.resolve().then(() => this.engine.loadHologramModel?.(f.type)).then(model => {
        if (this.models.get(f.id) === pending) pending.model = model;
        else model?.close();
      }).catch(e => this.log?.('choir model: ' + e.message));
    } else if (entry.model) {
      try {
        entry.model.update(f, age, color);
        return true;
      } catch (e) {
        entry.model.close();
        entry.model = null;
        this.log?.('choir display: ' + e.message);
      }
    }
    return false;
  }

  update(layer, rects, frames, now, icon, reduced) {
    if (!rects || !frames?.length || !Number.isFinite(now)) return this.close();
    this.canvas = beachCanvas(layer, this.canvas, rects);
    const active = new Set();
    drawChoir(this.canvas.getContext('2d'), frames, now, (f, age, color) => {
      active.add(f.id);
      return this.show(f, age, color);
    }, icon, reduced);
    for (const [id, entry] of this.models) if (!active.has(id)) {
      entry.model?.close();
      this.models.delete(id);
    }
  }

  close() {
    for (const entry of this.models.values()) entry.model?.close();
    this.models.clear();
    this.canvas?.remove();
    this.canvas = null;
  }
}
