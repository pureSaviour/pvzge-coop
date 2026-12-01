// "PvP 对战" entry. On the world map (the game's main menu) it is a native button in the top-left
// function menu (see nativeButton.js). Anywhere else outside a level, or if the native button cannot be
// built, a DOM button pinned to the top-left of the game canvas is used instead.
import { esc } from './overlay.js';
import { createNativeButton } from './nativeButton.js';

export class MenuEntry {
  constructor({ overlay, engine, onOpen, isBusy, log }) {
    this.overlay = overlay;
    this.engine = engine;
    this.onOpen = onOpen;
    this.isBusy = isBusy;
    this.log = log;
    this.native = null;
    this.nativeFailedFor = null;   // scene for which building the native button failed
    this.el = document.createElement('button');
    this.el.className = 'entry';
    this.el.innerHTML = `<span class="swords">⚔</span>${esc('PvP 对战')}`;
    this.el.onclick = ev => { ev.stopPropagation(); this.onOpen(); };
    this.el.style.display = 'none';
    this.layer = document.createElement('div');
    this.layer.className = 'layer layer-entry';
    this.layer.appendChild(this.el);
    overlay.layers.screen.parentNode.insertBefore(this.layer, overlay.layers.screen);
    this.timer = setInterval(() => this.sync(), 400);
  }

  nativeAlive() {
    const cc = this.engine.cc;
    try { return !!this.native && (!cc?.isValid || cc.isValid(this.native, true)); } catch { return false; }
  }

  sync() {
    const cc = this.engine.cc;
    const scene = this.engine.sceneName();
    const outside = !this.engine.isInGame();
    if (!this.nativeAlive()) this.native = null;
    if (cc && outside && scene === 'worldMapScene' && !this.native && this.nativeFailedFor !== scene + this.sceneId()) {
      try { this.native = createNativeButton(cc, () => this.onOpen(), msg => this.log('menu entry: ' + msg)); }
      catch (e) { this.log('menu entry failed: ' + e.message); }
      if (!this.native) this.nativeFailedFor = scene + this.sceneId();
    }
    if (this.native) {
      try { this.native.active = !this.isBusy(); } catch {}
      this.el.style.display = 'none';
      return;
    }
    const rect = this.engine.canvas()?.getBoundingClientRect();
    // Fallback only where the native button belongs (it overlapped the almanac tabs elsewhere, in-game test).
    if (!outside || scene !== 'worldMapScene' || this.isBusy() || !rect || !rect.width) { this.el.style.display = 'none'; return; }
    this.el.style.display = 'flex';
    this.el.style.left = Math.round(rect.left + rect.width * 0.012) + 'px';
    this.el.style.top = Math.round(rect.top + rect.height * 0.16) + 'px';
  }

  sceneId() {
    try { return this.engine.cc.director.getScene().uuid || ''; } catch { return ''; }
  }

  dispose() {
    clearInterval(this.timer);
    try { if (this.nativeAlive()) this.native.destroy(); } catch {}
    this.layer.remove();
  }
}
