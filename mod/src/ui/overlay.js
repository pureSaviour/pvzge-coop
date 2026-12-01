// DOM overlay in a shadow root (keeps our styles away from the game page and vice versa).
import { STYLES } from './styles.js';

export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function createOverlay() {
  const host = document.createElement('div');
  host.id = 'pvzge-pvp-overlay';
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483000;pointer-events:none';
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = STYLES;
  const layers = {};
  for (const name of ['board', 'hud', 'hudCards', 'itemMenu', 'screen', 'toast']) {
    const el = document.createElement('div');
    el.className = 'layer layer-' + name;
    layers[name] = el;
  }
  root.append(style, ...Object.values(layers));
  document.body.appendChild(host);

  let toastTimer = null;
  return {
    host, root, layers,
    toast(text, level = 'info', ms = 2600) {
      layers.toast.innerHTML = `<div class="toast ${esc(level)}">${esc(text)}</div>`;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { layers.toast.innerHTML = ''; }, ms);
    },
    // Delegated click handling: elements carry data-action="name" and optional data-arg.
    onAction(layer, handler) {
      const fn = ev => {
        const el = ev.target.closest('[data-action]');
        if (!el || el.disabled || el.classList.contains('disabled')) return;
        ev.preventDefault();
        ev.stopPropagation();
        handler(el.dataset.action, el.dataset.arg, el, ev);
      };
      layers[layer].addEventListener('click', fn);
      return () => layers[layer].removeEventListener('click', fn);
    },
    destroy() { clearTimeout(toastTimer); host.remove(); },
  };
}
