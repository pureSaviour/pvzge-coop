// Lobby screens: 联机方式 → 大厅 → 房间 → 选择世界 → (对局：双方在关卡内的原生选卡界面选卡) → 结算
import { esc } from './overlay.js';
import { SIDES } from '../../../shared/protocol.js';

const SIDE_TEXT = { plant: '植物方', zombie: '僵尸方' };
const SIDE_ICON = { plant: '🌻', zombie: '🧟' };
const REASON = { timer: '植物方守满了时间', house: '僵尸攻进了房子', native: '关卡结束', surrender: '一方认输', disconnect: '对手断线超时', left: '一方退出了关卡' };

export class PvpApp {
  constructor({ overlay, session, link, match, tables, log, exitLevel = () => false }) {
    this.overlay = overlay;
    this.session = session;
    this.link = link;
    this.match = match;
    this.tables = tables;
    this.log = log;
    this.exitLevel = exitLevel;
    this.open = false;
    this.screen = 'method';
    this.inputs = { roomName: `${session.me} 的房间`, address: '' };
    this.offs = [
      session.on('change', () => {
        // the room host went back to the room: clear our finished match and show the room again
        if (match.state?.phase === 'ended' && session.room?.phase === 'room') { this.open = true; match.dismiss(); }
        this.render();
      }),
      session.on('notice', n => overlay.toast(n.text, n.level)),
      match.on('change', () => this.render()),
      overlay.onAction('screen', (action, arg) => this.act(action, arg)),
    ];
    const input = ev => { const key = ev.target?.dataset?.input; if (key) this.inputs[key] = ev.target.value; };
    overlay.layers.screen.addEventListener('input', input);
    const keys = ev => { if (ev.key === 'Enter' && ev.target?.dataset?.enter) { ev.preventDefault(); this.act(ev.target.dataset.enter); } };
    overlay.layers.screen.addEventListener('keydown', keys);
    this.offs.push(() => overlay.layers.screen.removeEventListener('input', input), () => overlay.layers.screen.removeEventListener('keydown', keys));
  }

  show() {
    this.open = true;
    if (!this.session.room) this.screen = 'method';
    this.link.connect();
    this.render();
  }
  hide() { this.open = false; this.render(); }

  get inMatch() {
    const p = this.match.state?.phase;
    return !!p && p !== 'ended';
  }

  act(action, arg) {
    const s = this.session;
    switch (action) {
      case 'close': this.hide(); break;
      case 'method': if (arg === 'lan') { this.screen = 'lobby'; this.link.discover(); } break;
      case 'retry': this.link.connect(); break;
      case 'back': this.screen = 'method'; break;
      case 'host': s.hostRoom(this.inputs.roomName.trim()); break;
      case 'join': {
        const room = this.link.rooms.find(r => r.id === arg);
        if (room) s.joinRoom({ address: room.address, port: room.port, name: room.name });
        break;
      }
      case 'joinAddress': {
        const [address, port] = this.inputs.address.trim().split(':');
        if (address) s.joinRoom({ address, port: Number(port) || undefined, name: address });
        break;
      }
      case 'leave':
        s.leave();
        if (this.match.state?.phase === 'ended') {
          this.exitLevel();
          this.match.dismiss();
        }
        this.open = true;
        this.screen = 'lobby';
        break;
      case 'ready': s.setReady(!(s.room.isHost ? s.room.ready.host : s.room.ready.guest)); break;
      case 'swap': s.swapSides(); break;
      case 'world': s.selectWorld(arg); break;
      case 'testMode': s.setTestMode(!s.room.testMode); break;
      case 'confirmWorld': s.confirmWorld(); break;
      case 'toRoom':
        // leave the finished level, then back to the room (a guest asks the host)
        this.exitLevel();
        this.match.dismiss();
        this.open = true;
        s.requestBackToRoom();
        break;
      case 'dismiss': {
        // the match never started (level error): the host resets the room, a guest leaves it
        const failed = !this.match.state?.result && s.room?.phase === 'match';
        this.match.dismiss();
        if (failed) { if (s.room.isHost) s.backToRoom({ force: true }); else { s.leave(); this.screen = 'lobby'; } }
        break;
      }
    }
    this.render();
  }

  worldOf(id = this.session.room?.world) { return id ? this.tables.world(id) : null; }

  render() {
    const layer = this.overlay.layers.screen;
    const html = this.screenHtml();
    if (html === this.lastHtml) return;
    const focused = this.overlay.root.activeElement?.dataset?.input;
    layer.innerHTML = html;
    this.lastHtml = html;
    if (focused) {
      const el = layer.querySelector(`[data-input="${focused}"]`);
      if (el) { el.focus(); el.setSelectionRange?.(el.value.length, el.value.length); }
    }
  }

  screenHtml() {
    const ms = this.match.state;
    if (ms?.phase === 'ended') return this.resultHtml(ms);
    if (this.inMatch) return '';           // HUD takes over
    const room = this.session.room;
    if (room?.phase === 'result' && !ms) return this.resultHtml({ result: room.result, side: this.session.mySide, won: room.result?.winner === this.session.mySide });
    if (!this.open) return '';
    if (room) {
      if (room.phase === 'world') return this.worldHtml(room);
      return this.roomHtml(room);
    }
    if (this.session.joining) return this.frame('正在加入房间…', '<div class="empty">正在连接到房主…</div>', true);
    return this.screen === 'lobby' ? this.lobbyHtml() : this.methodHtml();
  }

  frame(title, body, closable = true) {
    return `<div class="backdrop"><div class="panel"><h1>⚔ ${esc(title)}${closable ? '<button class="close" data-action="close" title="关闭">✕</button>' : ''}</h1>${body}${this.noticeHtml()}</div></div>`;
  }

  noticeHtml() {
    const n = this.session.notice;
    return n && Date.now() - n.at < 8000 ? `<div class="notice ${esc(n.level)}">${esc(n.text)}</div>` : '';
  }

  helperStatus() {
    const st = this.link.status;
    const dot = st === 'online' ? 'ok' : st === 'connecting' ? 'wait' : 'bad';
    const text = st === 'online' ? '联机助手已连接' : st === 'connecting' ? '正在连接联机助手…' : '未连接联机助手';
    return `<span class="status"><i class="dot ${dot}"></i>${text}</span>`;
  }

  methodHtml() {
    const online = this.link.status === 'online';
    const steam = !!this.link.transports.steam;
    const hint = online ? '' : `<div class="notice warning">没有检测到联机助手。请先运行 <b>pvp-helper</b>（随模组附带），Windows 防火墙提示时允许访问专用网络。
      <div class="row" style="margin-top:8px"><button class="btn secondary" data-action="retry">重新检测</button></div></div>`;
    return this.frame('PvP 对战', `
      <div class="sub">两名玩家对战：一方种植物守家，一方用脑子召唤僵尸进攻。先选择联机方式。 ${this.helperStatus()}</div>
      <div class="methods">
        <button class="method ${online ? '' : 'disabled'}" data-action="method" data-arg="lan" ${online ? '' : 'disabled'}>
          <b>🖧 局域网</b><span>同一局域网（同一路由器 / Wi-Fi）内的两台电脑，自动发现房间，也可以直接输入 IP。</span></button>
        <button class="method disabled" disabled>
          <b>🎮 Steam<span class="tag">即将支持</span></b><span>${steam ? '' : '通过 Steam 好友邀请联机，后续版本提供。'}</span></button>
      </div>${hint}`);
  }

  lobbyHtml() {
    const rooms = this.link.rooms;
    const list = rooms.length
      ? rooms.map(r => `<div class="room"><div class="grow"><div class="name">${esc(r.name)}</div>
          <div class="meta">房主 ${esc(r.hostName)} · ${esc(r.address)}:${r.port} · ${r.players}/2</div></div>
          <button class="btn" data-action="join" data-arg="${esc(r.id)}" ${r.players >= 2 ? 'disabled' : ''}>${r.players >= 2 ? '已满' : '加入'}</button></div>`).join('')
      : '<div class="empty">正在搜索局域网中的房间…</div>';
    const ips = this.link.addresses.length ? `本机地址：${this.link.addresses.map(esc).join('，')}` : '';
    return this.frame('局域网大厅', `
      <div class="sub">${this.helperStatus()} ${ips}</div>
      <h2>创建房间</h2>
      <div class="row"><input class="field grow" data-input="roomName" data-enter="host" maxlength="40" value="${esc(this.inputs.roomName)}" placeholder="房间名">
        <button class="btn" data-action="host">创建房间</button></div>
      <h2>加入房间</h2>
      <div class="rooms">${list}</div>
      <div class="row" style="margin-top:10px"><input class="field grow" data-input="address" data-enter="joinAddress" value="${esc(this.inputs.address)}" placeholder="或输入房主 IP，例如 192.168.1.23">
        <button class="btn secondary" data-action="joinAddress">直接加入</button></div>
      <div class="row" style="margin-top:16px"><button class="btn secondary" data-action="back">← 返回</button></div>`);
  }

  seatHtml(role, room) {
    const side = role === 'host' ? room.hostSide : room.hostSide === SIDES.PLANT ? SIDES.ZOMBIE : SIDES.PLANT;
    const name = room.names[role];
    const ready = room.ready[role];
    const me = (role === 'host') === room.isHost;
    return `<div class="seat ${side}"><div class="icon">${SIDE_ICON[side]}</div><div class="side">${SIDE_TEXT[side]}${role === 'host' ? ' · 房主' : ''}</div>
      <div class="who">${name ? esc(name) + (me ? '（你）' : '') : '等待玩家加入…'}</div>
      ${name ? `<div class="ready ${ready ? 'on' : ''}">${ready ? '已准备' : '未准备'}</div>` : ''}</div>`;
  }

  roomHtml(room) {
    const s = this.session;
    const myReady = room.isHost ? room.ready.host : room.ready.guest;
    const sub = [];
    if (room.isHost && room.hosting) sub.push(`其他玩家可在大厅看到本房间，或输入 ${room.hosting.addresses.map(a => esc(a)).join(' / ')} 加入`);
    if (room.peer && room.ping !== null) sub.push(`延迟 ${room.ping} ms`);
    const mismatch = room.peer && !room.dataOk ? '<div class="notice error">双方的模组版本或数据表（CSV）不一致，请使用同一份模组文件。</div>' : '';
    return this.frame(room.name, `
      <div class="sub">${sub.join(' · ')}</div>
      <div class="versus">${this.seatHtml('host', room)}<div class="vs">VS</div>${this.seatHtml('guest', room)}</div>
      ${mismatch}
      <div class="row" style="margin-top:16px">
        <button class="btn danger" data-action="leave">离开房间</button>
        <span class="grow"></span>
        <button class="btn secondary" data-action="swap" ${room.peer || room.isHost ? '' : 'disabled'}>⇄ 交换阵营</button>
        <button class="btn" data-action="ready" ${room.peer && room.dataOk ? '' : 'disabled'}>${myReady ? '取消准备' : '准备'}</button>
      </div>
      <div class="sub" style="margin-top:10px">你是<b>${SIDE_TEXT[s.mySide]}</b>。双方都准备后进入选择世界。</div>`);
  }

  worldHtml(room) {
    const host = this.session.canChooseWorld;
    const cards = this.tables.worlds.filter(w => w.enabled).map(w => {
      const extra = w.resource ? `${w.resource.icon} 场景道具 · ${esc(w.resource.name)}` : '';
      return `<button class="world ${room.world === w.id ? 'selected' : ''} ${host ? '' : 'readonly'}" ${host ? `data-action="world" data-arg="${esc(w.id)}"` : ''}>
        <b>${esc(w.name)}</b><small>${esc(w.nameEn)} · ${w.zombies.filter(z => z.enabled).length} 种僵尸</small>${extra ? `<span class="extra">${extra}</span>` : ''}</button>`;
    }).join('');
    const sel = this.worldOf();
    return this.frame('选择世界', `
      <div class="sub">${host ? '选择对战的世界。' : '对手正在选择世界…'} 当前：<b>${esc(sel?.name || '未选择')}</b>
        ${sel ? ` · 对局 ${Math.round(sel.rules.match_s / 60)} 分钟 · 初始阳光 ${sel.rules.sun_start} · 初始脑子 ${sel.rules.brain_start}` : ''}</div>
      <div class="worlds">${cards}</div>
      <div class="row" style="margin-top:12px">
        ${host && room.peerTestMode ? `<button class="btn secondary" data-action="testMode" aria-pressed="${room.testMode}">${room.testMode ? '测试模式：开启' : '测试模式：关闭'}</button>` : ''}
        ${room.testMode ? '<span class="sub">僵尸和场景道具免费，立即解锁，无冷却。</span>' : ''}
      </div>
      <div class="row" style="margin-top:16px"><button class="btn danger" data-action="leave">离开房间</button><span class="grow"></span>
        ${host ? '<button class="btn" data-action="confirmWorld">开始 ▶</button>' : ''}</div>`);
  }

  resultHtml(ms) {
    const r = ms.result || {};
    const err = ms.error ? `<div class="notice error">${esc(ms.error)}</div>` : '';
    if (!ms.result) {
      return this.frame('对局未能开始', `${err}<div class="row" style="margin-top:14px"><span class="grow"></span><button class="btn" data-action="dismiss">返回房间</button></div>`, false);
    }
    if (r.reason === 'disconnect-unconfirmed') {
      return this.frame('连接中断', `<div class="notice">暂未收到本局结果。重连后会核对结算。</div>
        <div class="row"><button class="btn danger" data-action="leave">离开房间</button></div>`, false);
    }
    const t = Number(r.t) || 0;
    const stats = r.stats || {};
    return this.frame('对局结束', `<div class="result">
      <div class="big ${ms.won ? 'win' : 'lose'}">${ms.won ? '胜利！' : '失败'}</div>
      <div>${SIDE_ICON[r.winner] || ''} ${SIDE_TEXT[r.winner] || ''}获胜 · ${esc(REASON[r.reason] || r.reason || '')}</div>
      <table><tr><td>用时</td><td>${Math.floor(t / 60)} 分 ${t % 60} 秒</td></tr>
        <tr><td>放置僵尸</td><td>${stats.zombiesPlaced ?? '-'}</td></tr>
        <tr><td>消耗脑子</td><td>${stats.brainsSpent ?? '-'}</td></tr>
        <tr><td>吃掉植物</td><td>${stats.plantsKilled ?? '-'}</td></tr>
        <tr><td>使用道具</td><td>${stats.itemsUsed ?? '-'}</td></tr></table>
      </div>${err}
      <div class="row"><button class="btn danger" data-action="leave">离开房间</button><span class="grow"></span>
        <button class="btn" data-action="toRoom">回到房间</button></div>`, false);
  }

  dispose() { this.offs.forEach(off => off()); }
}
