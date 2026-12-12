// In-match HUD: timer, opponent info, zombie card bar, placement layer, banners.
import { esc } from './overlay.js';
import { SIDES } from '../../../shared/protocol.js';
import { cardStatus, itemChoice, itemSlotStatus, REASON_TEXT } from '../match/economy.js';
import { cannonImpactCells, MAX_FOG_COLUMNS } from '../game/items.js';

const fmt = s => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;

export class Hud {
  constructor({ overlay, match, engine, tables, log }) {
    this.overlay = overlay;
    this.match = match;
    this.engine = engine;
    this.tables = tables;
    this.log = log;
    this.hoverCell = null;
    this.confirmSurrender = false;
    this.approxWarned = false;
    this.lastHud = '';
    this.lastBoard = '';
    this.frame = null;
    this.offs = [
      match.on('change', () => this.update()),
      match.on('select', () => this.update()),
      match.on('notice', (reason, level = 'warning') => overlay.toast(REASON_TEXT[reason] || reason || '无法使用', level, 1600)),
      match.on('visual', v => {
        if (v.handler === 'sandstorm') this.sandstorm(v);
        else if (v.handler === 'bombardment') this.cannonImpact(v);
      }),
      overlay.onAction('hud', (action, arg, el) => this.act(action, arg, el)),
      overlay.onAction('hudCards', (action, arg, el) => this.act(action, arg, el)),
      overlay.onAction('itemMenu', (action, arg) => this.act(action, arg)),
    ];
    this.onKey = ev => this.key(ev);
    window.addEventListener('keydown', this.onKey, true);
    this.loop = () => { this.frame = requestAnimationFrame(this.loop); this.tickBoard(); };
    this.frame = requestAnimationFrame(this.loop);
  }

  get state() { return this.match.state; }
  get selected() { return this.cards().find(c => c.id === this.match.selectedId) || null; }
  clearSelection() { if (this.match.selectedId || this.match.itemMenu) this.match.select(null); }
  get world() { return this.state ? this.tables.world(this.state.world) : null; }
  get isZombie() { return this.state?.side === SIDES.ZOMBIE; }
  get active() { const p = this.state?.phase; return !!p && p !== 'ended'; }

  cards() {
    const w = this.world, lo = this.state?.loadout;
    if (!w || !lo) return [];
    // loadout order = seed bank order, so hotkeys and slots line up (in-game test 0.3.2)
    const zs = lo.zombies.map(id => w.zombies.find(z => z.enabled && z.id === id)).filter(Boolean);
    const items = w.resource ? lo.items.map(id => w.items.find(i => i.id === id)).filter(Boolean) : [];
    return [...zs, ...items];
  }

  act(action, arg, el) {
    if (action === 'card') {
      const card = this.cards().find(c => c.id === arg);
      if (card?.kind === 'item') {
        const rect = el?.getBoundingClientRect();
        this.match.useItem(card, rect ? { x: rect.left + rect.width / 2, y: rect.top } : null);
      } else if (card) this.match.select(card);
    } else if (action === 'item-option') {
      this.match.chooseItemOption(arg);
    } else if (action === 'dismiss-item-menu') {
      this.clearSelection();
    } else if (action === 'surrender') {
      if (!this.confirmSurrender) { this.confirmSurrender = true; setTimeout(() => { this.confirmSurrender = false; this.update(); }, 3000); }
      else { this.confirmSurrender = false; this.match.surrender(); }
    }
    this.update();
  }

  key(ev) {
    if (this.active && this.isZombie && (ev.key === 'f' || ev.key === 'F')) { ev.stopPropagation(); ev.preventDefault(); return; }   // no plant food for zombies
    if (!this.active || !this.isZombie || this.state.phase !== 'running') return;
    if (ev.key === 'Escape') { if (this.selected || this.match.itemMenu) { this.clearSelection(); ev.stopPropagation(); } return; }
    const n = Number(ev.key);
    // with native zombie cards the game's own hotkeys select bank slots (handled in nativeCards.drive)
    if (n >= 1 && n <= 9 && !this.state.nativeCards) {
      const card = this.cards()[n - 1];
      if (card) {
        if (card.kind === 'item') this.match.useItem(card);
        else this.match.select(card);
        ev.stopPropagation(); ev.preventDefault();
      }
    }
  }

  update() {
    const { hud, hudCards, itemMenu, board } = this.overlay.layers;
    const html = this.active ? this.hudHtml() : '';
    if (html !== this.lastHud) {
      hud.innerHTML = html;
      this.lastHud = html;
    }
    const cards = this.isZombie && this.state?.phase === 'running' ? this.barHtml(this.state.econ) : '';
    const art = this.match.textures?.items;
    if (cards !== this.lastCards || art !== this.lastItemArt) {
      hudCards.innerHTML = cards;
      this.lastCards = cards;
      this.lastItemArt = art;
      for (const canvas of hudCards.querySelectorAll('canvas[data-item-icon]')) {
        const icon = art[canvas.dataset.itemIcon];
        const scale = Math.min(canvas.width / icon.width, canvas.height / icon.height);
        const w = icon.width * scale, h = icon.height * scale;
        canvas.getContext('2d').drawImage(icon, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
      }
    }
    if (cards && !this.state.nativeCards) {
      const econ = this.state.econ;
      const balances = {
        brains: `🧠 ${econ?.brains ?? '-'}`,
        rate: `+${econ?.rate ?? '-'} / 秒`,
        energy: `${this.world.resource?.icon || '✨'} ${econ?.energy ?? '-'}`,
      };
      for (const field of hudCards.querySelectorAll('[data-balance]')) field.textContent = balances[field.dataset.balance];
    }
    const menu = this.state?.phase === 'running' ? this.match.itemMenu : null;
    if (menu !== this.lastMenu) {
      itemMenu.innerHTML = menu ? this.itemMenuHtml(menu) : '';
      this.lastMenu = menu;
    }
    if (menu) {
      // Keep the clicked option mounted as economy snapshots change its label or availability.
      for (const button of itemMenu.querySelectorAll('[data-action="item-option"]')) {
        const { detail, disabled } = this.itemOptionState(menu.item, button.dataset.arg);
        button.disabled = disabled;
        button.querySelector('small').textContent = detail;
      }
      const left = this.state.econ?.remaining?.[menu.item.id] || 0;
      itemMenu.querySelector('.item-menu-title small').textContent = menu.item.handler === 'fog'
        ? `已覆盖 ${this.state.fogColumns ?? 0}/${MAX_FOG_COLUMNS} 列`
        : left ? `剩 ${left} 瓶` : '';
    }
    if (!this.active) { board.innerHTML = ''; this.lastBoard = ''; }
  }

  itemOptionState(item, id) {
    const choice = itemChoice(item, id);
    const econ = this.state.econ;
    const left = econ?.remaining?.[item.id] || 0;
    const { locked, label, cd, poor } = cardStatus(choice, econ);
    const remaining = MAX_FOG_COLUMNS - (this.state.fogColumns ?? 0);
    if (item.handler === 'fog' && choice.param > remaining) {
      return { detail: remaining > 0 ? `最多再加 ${remaining} 列` : '已达上限', disabled: true };
    }
    const detail = locked ? `🔒 ${label}` : cd > 0 ? `${Math.ceil(cd)}s` : left ? '已付费'
      : econ?.testMode ? '免费' : `${this.world.resource.icon} ${choice.cost}`;
    return { detail, disabled: !!(locked || cd || poor || this.state.peerLost) };
  }

  itemMenuHtml(menu) {
    const { item, anchor } = menu;
    const canvas = this.engine.canvas()?.getBoundingClientRect();
    const width = Math.min(210, window.innerWidth - 16);
    const pos = Math.max(8, Math.min(window.innerWidth - width - 8, (anchor?.x ?? (canvas?.left || 0) + 54) - width / 2));
    const bottom = Math.max(8, Math.min(window.innerHeight - 255, window.innerHeight - (anchor?.y ?? (canvas?.bottom || window.innerHeight) - 90) + 8));
    const options = item.options.map(o => `<button type="button" data-action="item-option" data-arg="${esc(o.id)}">
      <span>${esc(o.name)}</span><small></small></button>`).join('');
    return `<div class="item-menu-dismiss" data-action="dismiss-item-menu"></div>
      <section class="item-menu" aria-label="${esc(item.name)}" style="left:${pos}px;bottom:${bottom}px;width:${width}px">
      <div class="item-menu-title">${esc(item.name)} <small></small></div>${options}</section>`;
  }

  hudHtml() {
    const s = this.state;
    const w = this.world;
    if (s.phase === 'launching') return '<div class="banner">正在准备 PvP 关卡…</div>';
    if (s.phase === 'waitingLevel') return `<div class="banner">正在进入 <b>${esc(w?.name)}</b> PvP 关卡…</div>`;
    const econ = s.econ;
    const corner = `<div class="corner"><button class="btn danger" data-action="surrender">${this.confirmSurrender ? '确定认输？' : '🏳 认输'}</button></div>`;
    const lost = s.peerLost ? '<div class="lost">连接中断，等待重连（30 秒）…</div>' : '';
    // During card selection only a small hint at the top: the native seed chooser must stay visible.
    if (s.phase === 'choosing') {
      let hint;
      if (!this.isZombie) hint = '选择植物后点击「开始」';
      else if (!s.loadoutSent) hint = s.nativeCards ? '选择僵尸卡后点击「开始」，价格为消耗的脑子' : '正在准备僵尸卡…';
      else hint = '等待植物方选择植物…';
      return `<div class="hint">${s.testMode ? '测试模式 · ' : ''}${hint}</div>` + lost;
    }
    const total = w?.rules.match_s || 480;
    const left = econ ? econ.timeLeft : total;
    const foe = !this.isZombie && econ ? `<div class="foe">僵尸方 🧠 ${econ.brains}（+${econ.rate}/秒）${w?.resource ? ` · ${esc(w.resource.icon)} ${econ.energy}` : ''}</div>` : '';
    const timer = `<div class="timer"><div class="clock">${fmt(left)}</div><div class="bar"><i style="width:${(left / total * 100).toFixed(1)}%"></i></div>${s.testMode ? '<div class="foe">测试模式</div>' : foe}</div>`;
    const waiting = !this.isZombie && s.zombieReady === false ? '<div class="hint">等待僵尸方选卡…计时尚未开始</div>' : '';
    const bot = this.isZombie && s.botLawn ? '<div class="bot-lawn">植物方是简化机器人，原版特殊能力需在真实对局中测试</div>' : '';
    return timer + corner + lost + waiting + bot;
  }

  // The native seed bank stays in the game. Scene items use viewport coordinates so narrow windows
  // don't crop the first slots of the game's fixed-width power-up strip.
  barHtml(econ) {
    const w = this.world;
    const native = !!this.state.nativeCards;
    const all = this.cards();
    const cards = native ? all.filter(c => c.kind === 'item') : all;
    if (native && !cards.length) return '';
    const zcards = cards.map((c, i) => {
      const slot = c.kind === 'item' ? itemSlotStatus(c, econ) : null;
      const st = slot?.status ?? cardStatus(c, econ);
      const ratio = st.cd && c.cooldown > 0 ? Math.min(1, st.cd / c.cooldown) : 0;
      const cls = ['zcard', c.kind === 'item' ? 'item' : '', this.selected?.id === c.id ? 'sel' : '', (slot ? !slot.usable : st.poor) ? 'poor' : ''].join(' ');
      const icon = this.match.textures?.items?.[c.id]
        ? `<canvas width="96" height="96" class="item-icon" data-item-icon="${esc(c.id)}" aria-hidden="true"></canvas>`
        : `<span class="ic" aria-hidden="true">${esc(c.kind === 'item' ? c.icon : '🧟')}</span>`;
      const cur = c.currency === 'brain' ? '🧠' : (w.resource?.icon || '✨');
      const key = native ? '' : (i < 9 ? i + 1 : '');
      return `<button class="${cls}" data-action="card" data-arg="${esc(c.id)}" title="${esc(c.name)}">
        ${key ? `<span class="key">${key}</span>` : ''}${icon}<span class="nm">${esc(c.name)}</span><span class="cs">${slot?.remaining ? `剩 ${slot.remaining}` : this.state.testMode ? '免费' : cur + (slot?.cost ?? c.cost)}</span>
        ${ratio ? `<span class="shade" style="height:${(ratio * 100).toFixed(0)}%"></span>` : ''}
        ${st.locked ? `<span class="lock">🔒 ${esc(st.label)}</span>` : ''}</button>`;
    }).join('');
    if (native) return `<div class="scene-items">${zcards}</div>`;
    const purse = '<div class="purse"><span class="big" data-balance="brains"></span><span class="small" data-balance="rate"></span></div>';
    const energy = w?.resource ? `<div class="purse energy"><span class="big" data-balance="energy"></span><span class="small">${esc(w.resource.name)} / ${w.resource.max}</span></div>` : '';
    return `<div class="zbar">${purse}${energy}<div class="zcards">${zcards}</div></div>`;
  }

  // ---------- board layer (needs per-frame positions) ----------
  rects() {
    const real = this.engine.gridRects();
    if (real) return real;
    // Approximation from the canvas when the lawn projection is unavailable.
    const r = this.engine.canvas()?.getBoundingClientRect();
    if (!r) return null;
    if (!this.approxWarned) { this.approxWarned = true; this.log('lawn projection unavailable, using approximate grid'); }
    const x0 = r.left + r.width * 0.245, cw = r.width * 0.0735, y0 = r.top + r.height * 0.17, ch = r.height * 0.155;
    return Array.from({ length: 5 }, (_, lane) => Array.from({ length: 11 }, (_, col) => ({
      lane, col, left: x0 + col * cw, right: x0 + (col + 1) * cw, top: y0 + lane * ch, bottom: y0 + (lane + 1) * ch, offBoard: col > 8,
    })));
  }

  zoneFor(card) {
    if (!card) return null;
    const min = card.kind === 'zombie' ? this.world.rules.zombie_min_col : card.target === 'cell' ? card.minCol : 0;
    const max = card.kind === 'zombie' ? 10 : 8;
    return { min, max, rowOnly: card.kind === 'item' && card.target === 'lane' };
  }

  tickBoard() {
    const layer = this.overlay.layers.board;
    const s = this.state;
    // Leave the native intro and pause dialogs clickable even with a card selected.
    if (!this.active || !this.isZombie || s.phase !== 'running' || this.engine.isPaused?.()) {
      this.hoverCell = null;
      if (this.lastBoard) { layer.innerHTML = ''; this.lastBoard = ''; }
      return;
    }
    const canvasRect = this.engine.canvas()?.getBoundingClientRect();
    const rects = this.rects();
    if (!canvasRect || !rects) return;
    // The click catcher exists only while a card is selected; otherwise clicks reach the game
    // (the replica level's "关卡任务" dialog, pause button, …). In-game test 2026-11-26.
    const zone = this.zoneFor(this.selected);
    const parts = [];
    if (zone) {
      const left = Math.max(canvasRect.left, rects[0][0].left);
      const top = Math.max(canvasRect.top, rects[0][0].top);
      const right = Math.min(canvasRect.right, rects[0][zone.max].right);
      const bottom = Math.min(canvasRect.bottom, rects[4][0].bottom);
      parts.push(`<div class="catcher" style="left:${left}px;top:${top}px;width:${right - left}px;height:${bottom - top}px"></div>`);
      const a = rects[0][zone.min], b = rects[4][zone.max];
      parts.push(`<div class="zone" style="left:${a.left}px;top:${a.top}px;width:${b.right - a.left}px;height:${b.bottom - a.top}px"></div>`);
      const hc = this.hoverCell;
      if (hc) {
        const ok = hc.columnIndex >= zone.min && hc.columnIndex <= zone.max;
        const c = zone.rowOnly ? null : rects[hc.laneIndex][Math.min(10, hc.columnIndex)];
        const box = zone.rowOnly ? { left: rects[hc.laneIndex][0].left, right: rects[hc.laneIndex][8].right, top: rects[hc.laneIndex][0].top, bottom: rects[hc.laneIndex][0].bottom } : c;
        parts.push(`<div class="hover ${ok || zone.rowOnly ? '' : 'bad'}" style="left:${box.left}px;top:${box.top}px;width:${box.right - box.left}px;height:${box.bottom - box.top}px"></div>`);
      }
    }
    this.currentRects = rects;
    const html = parts.join('');
    if (html !== this.lastBoard) {
      layer.innerHTML = html;
      this.lastBoard = html;
      const catcher = layer.querySelector('.catcher');
      if (!catcher) return;
      catcher.onpointermove = ev => { this.hoverCell = this.engine.screenToCell(ev.clientX, ev.clientY, this.currentRects); };
      catcher.onpointerleave = () => { this.hoverCell = null; };
      catcher.oncontextmenu = ev => { ev.preventDefault(); this.clearSelection(); };
      catcher.onpointerdown = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.button === 0) this.click(ev.clientX, ev.clientY, this.currentRects, ev.shiftKey);
      };
    }
  }

  async click(x, y, rects, keepSelection = false) {
    const card = this.selected;
    const option = this.match.selectedOption;
    if (!card || this.state?.phase !== 'running' || this.engine.isPaused?.() || (card.kind === 'item' && this.placingItem)) return;
    const cell = this.engine.screenToCell(x, y, rects);
    if (!cell) return;
    const zone = this.zoneFor(card);
    let col = cell.columnIndex;
    if (zone.rowOnly) col = null;
    else if (col < zone.min) { this.overlay.toast(REASON_TEXT['outside-zone'], 'warning', 1500); return; }
    if (card.kind === 'item') this.placingItem = true;
    let res;
    try { res = await this.match.place(card, cell.laneIndex, col, option); }
    finally { if (card.kind === 'item') this.placingItem = false; }
    if (!res.ok) this.overlay.toast(REASON_TEXT[res.reason] || res.reason || '放置失败', 'warning', 1500);
    else if (this.match.selectedId === card.id && this.match.selectedOption === option
      && !(this.state?.econ?.remaining?.[card.id] > 0) && !(keepSelection && !(card.placements > 1))) this.clearSelection();
    this.update();
  }

  // Fallback sandstorm when the game's own particle could not be used: a sand cloud sweeping the lane.
  sandstorm(v) {
    const rects = this.rects();
    const row = rects?.[v.lane | 0];
    if (!row) return;
    const from = row[Math.min(10, v.from ?? 8)], to = row[Math.max(0, v.to ?? 3)];
    const el = document.createElement('div');
    el.className = 'storm';
    el.style.cssText = `left:${from.left}px;top:${from.top}px;width:${from.right - from.left}px;height:${from.bottom - from.top}px`;
    this.overlay.layers.toast.appendChild(el);
    const distance = to.left - from.left;
    if (v.elapsed && v.seconds > 0) {
      const draw = () => {
        if (!el.isConnected) return;
        const time = Math.max(0, v.elapsed() ?? 0);
        if (time >= v.seconds + 0.35) { el.remove(); return; }
        el.style.transform = `translateX(${distance * Math.min(1, time / v.seconds)}px)`;
        el.style.opacity = String(0.9 * (1 - Math.max(0, time - v.seconds) / 0.35));
        requestAnimationFrame(draw);
      };
      draw();
      return;
    }
    el.animate([{ transform: 'translateX(0)', opacity: 0.9 }, { transform: `translateX(${distance}px)`, opacity: 0.9 }, { opacity: 0 }],
      { duration: 1800, easing: 'ease-in' }).onfinish = () => el.remove();
  }

  cannonImpact(v) {
    if (this.state?.phase !== 'running') return;
    const rects = this.rects();
    for (const [lane, col] of cannonImpactCells(v.cells)) {
      const rect = rects?.[lane]?.[col];
      if (!rect) continue;
      const impact = document.createElement('div');
      impact.className = 'cannon-impact';
      impact.style.cssText = `left:${rect.left}px;top:${rect.top}px;width:${rect.right - rect.left}px;height:${rect.bottom - rect.top}px`;
      this.overlay.layers.toast.appendChild(impact);
      impact.animate([
        { transform: 'scale(.35)', opacity: 1 },
        { transform: 'scale(1.18)', opacity: 0 },
      ], { duration: 420, easing: 'ease-out' }).onfinish = () => impact.remove();
    }
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    window.removeEventListener('keydown', this.onKey, true);
    this.offs.forEach(off => off());
  }
}
