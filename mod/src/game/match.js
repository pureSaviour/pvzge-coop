// Drives one match on this client: level setup, authority/replica, disconnect handling, result.
import { M, SIDES, otherSide } from '../../../shared/protocol.js';
import { Emitter } from '../util/emitter.js';
import { Authority } from './authority.js';
import { Replica } from './replica.js';
import { LevelLauncher, ROLE_AUTHORITY, ROLE_REPLICA } from './level.js';
import { NativeZombieCards, loadZombieCardArt, cardArt } from './nativeCards.js';
import { MAX_ZOMBIE_SLOTS } from './placeholders.js';
import { NativeHud } from './nativeHud.js';
import { loadWorldTextures } from './textures.js';
import { RECONNECT_WINDOW_MS } from '../net/session.js';
import { itemChoice } from '../match/economy.js';
import { playItemVisual } from './items.js';

const authorityReady = msg => msg.k === M.BEGIN || (msg.k === M.SNAP && msg.ready);

export class MatchController extends Emitter {
  constructor({ ctx, engine, session, tables, log, trace = () => {} }) {
    super();
    this.ctx = ctx;
    this.engine = engine;
    this.session = session;
    this.tables = tables;
    this.log = log;
    this.trace = trace;
    this.launcher = new LevelLauncher({ ctx, engine, log });
    this.state = null;       // { phase, side, world, hostLevel, direct, error, result, econ }
    this.authority = null;
    this.replica = null;
    this.native = null;
    this.selectedId = null;   // zombie-side card selection, shared by the native bar and the HUD
    this.selectedOption = null;
    this.itemMenu = null;
    this.forfeitTimer = null;
    this.stateOff = null;
    this.offs = [
      session.on('start', s => this.start(s)),
      session.on('resume', s => this.resume(s)),
      session.on('match', m => this.onMessage(m)),
      session.on('peerLost', () => this.onPeerLost()),
      session.on('peerBack', () => this.onPeerBack()),
    ];
  }

  set(patch) {
    this.state = { ...(this.state || {}), ...patch };
    this.emit('change', this.state);
  }

  get active() { return !!this.state && this.state.phase !== 'ended'; }

  async start({ matchId, world: worldId, loadout = null, side, testMode = false }) {
    this.cleanup();
    const launchToken = this.launchToken = {};
    this.early = [];
    const world = this.tables.world(worldId);
    if (!world?.enabled) { this.set({ phase: 'ended', error: '世界未开放 ' + worldId }); return; }
    const role = side === SIDES.PLANT ? ROLE_AUTHORITY : ROLE_REPLICA;
    this.selectedId = null;
    this.shownBrains = this.shownEnergy = undefined;
    this.set({ phase: 'launching', matchId, side, world: world.id, worldName: world.name, loadout, role, testMode, error: null, result: null, econ: null, fogColumns: 0, nativeCards: false, loadoutSent: false, botLawn: false });
    let hostLevel;
    try { hostLevel = this.launcher.prepare(world, role); }
    catch (e) { this.set({ phase: 'ended', error: e.message }); return; }
    this.set({ phase: 'waitingLevel', hostLevel });
    // zombie side: load the zombie-card art (from the almanac scene asset) while the level loads
    const artLoad = role === ROLE_REPLICA && this.engine.cc && typeof this.engine.findClass === 'function'
      ? loadZombieCardArt(this.engine, this.log) : Promise.resolve(null);
    // the mod's own textures (brain, scene resource, item icons, sandstorm)
    const texturesLoad = loadWorldTextures(this.ctx, world, this.log).then(art => {
      if (this.launchToken === launchToken) this.textures = art;
      return art;
    }).catch(() => null);
    try {
      const { direct, warning } = await this.launcher.launch();
      if (this.launchToken !== launchToken) return;
      this.set({ direct, warning: warning || null });
      // leaving the level (pause menu → quit) ends the match for this player
      this.sceneWatch = setInterval(() => this.checkLeftLevel(), 500);
      // Brain and scene-resource counters in the native HUD, once the textures are in
      // (never blocks the match: the chooser conversion must start right away)
      if (this.engine.cc?.director && typeof this.engine.findClass === 'function') {
        Promise.race([texturesLoad, new Promise(r => setTimeout(r, 3000))]).then(art => {
          if (this.launchToken !== launchToken || this.nativeHud) return;
          this.attachNativeHud(side, world, art);
        });
      }
    } catch (e) {
      if (this.launchToken !== launchToken) return;
      this.launcher.restore();
      this.set({ phase: 'ended', error: e.message });
      return;
    }
    const send = msg => this.session.sendMatch(msg, matchId);
    const trace = (event, details) => this.trace({ matchId, side, event, ...details });
    if (role === ROLE_AUTHORITY) {
      this.authority = new Authority({ ctx: this.ctx, engine: this.engine, world, loadout, testMode, send, trace, log: this.log, onEnd: r => this.finish(r), onVisual: v => this.playVisual(v) });
      for (const msg of this.early.splice(0)) this.onMessage(msg);
      if (this.authority.ended) return;
      this.set({ phase: 'choosing' });   // native seed chooser; begin once the level runs
      this.stateOff = this.ctx.game.watchState(ev => {
        if (ev.current.running && !this.authority.running && !this.authority.ended) {
          this.authority.begin();
          this.set({ phase: 'running' });
        }
      }, { intervalMs: 200, emitInitial: true });
      this.econTimer = this.ctx.runtime.setInterval(() => { if (this.authority?.running) this.set({ econ: this.authority.econ.state(), zombieReady: this.authority.ready }); }, 250);
    } else {
      this.replica = new Replica({ ctx: this.ctx, send, trace, engine: this.engine, log: this.log, onVisual: v => this.playVisual(v) });
      // Zombie cards are picked in the level's native seed chooser (nativeCards.js). Without the native
      // classes (browser harness, bot) the default loadout is sent at once.
      const native = new NativeZombieCards({
        engine: this.engine, world, testMode, log: this.log,
        onStart: ids => this.sendLoadout(world, ids),
        onPick: card => this.select(card),
        getSelectedId: () => this.selectedId,
        getEcon: () => this.state?.econ || null,
        art: cardArt.value,
      });
      if (native.available()) {
        native.attach();
        this.native = native;
        artLoad.then(art => { if (this.native === native) native.setArt(art); });
        this.set({ phase: 'choosing', nativeCards: true });
      } else {
        this.set({ phase: 'choosing', nativeCards: false });
        this.sendLoadout(world, world.zombies.filter(z => z.enabled).slice(0, MAX_ZOMBIE_SLOTS).map(z => z.id));
      }
    }
  }

  checkLeftLevel() {
    if (!this.active || !this.engine.cc) return;
    const scene = this.engine.sceneName?.();
    if (!scene || scene === 'inGameScene') return;
    const winner = otherSide(this.state.side);
    this.log('left the level during the match');
    if (this.authority) { this.authority.end(winner, 'left'); return; }   // onEnd -> finish
    this.session.sendMatch({ k: M.CMD, seq: 0, op: 'surrender', id: null, lane: 0, col: null });
    this.replica?.stop();
    this.finish({ winner, reason: 'left' });
  }

  async playVisual(v) {
    const { authority, replica } = this;
    const elapsed = v.handler === 'sandstorm' && Number.isFinite(v.at) ? () => {
      const source = authority || replica;
      if (!source?.running) return Infinity;
      const time = authority?.econ.t ?? replica?.playTime;
      return Number.isFinite(time) ? time - v.at : undefined;
    } : null;
    try {
      const result = await playItemVisual(this.engine, v, this.textures, elapsed);
      if (result && v.handler === 'bombardment' && result !== true) this.emit('visual', result);
      if (result) return;
    }
    catch (e) { this.log('item visual ' + v.handler + ': ' + e.message); }
    this.emit('visual', elapsed ? { ...v, elapsed } : v);
  }

  attachNativeHud(side, world, art) {
    this.nativeHud = new NativeHud({ engine: this.engine, side, world, art, log: this.log });
    // purely cosmetic: a failure here must never stop the match
    try { if (!this.nativeHud.attach()) this.nativeHud = null; }
    catch (e) { this.log('native hud: ' + e.message); this.nativeHud = null; }
  }

  useItem(item, anchor) {
    if (this.state?.phase !== 'running') return;
    if (item.options.length) {
      const next = this.itemMenu?.item === item ? null : { item, anchor };
      this.select(null);
      this.itemMenu = next;
      this.emit('select', null);
      return;
    }
    this.activateItem(item);
  }

  chooseItemOption(option) {
    const item = this.itemMenu?.item;
    if (item && itemChoice(item, option)) {
      this.log(`item option ${item.id}:${option}`);
      this.activateItem(item, option);
    }
  }

  activateItem(item, option = null) {
    if (item.target !== 'none') { this.select(item, option); return; }
    this.select(null);
    this.place(item, null, null, option).then(r => {
      if (!r.ok) this.emit('notice', r.reason);
      else if (item.handler === 'fog') this.emit('notice', `已增加 ${itemChoice(item, option).param} 列迷雾`, 'success');
    });
  }

  sendLoadout(world, zombieIds) {
    const loadout = { zombies: zombieIds, items: world.resource ? world.items.map(i => i.id) : [] };
    this.set({ loadout, loadoutSent: true });
    this.session.sendMatch({ k: M.LOADOUT, ...loadout });
    this.beginReplicaIfReady();
  }

  // Zombie-side card selection (null = none). Picking the selected card again clears it.
  select(card, option = null) {
    this.itemMenu = null;
    const same = card?.id === this.selectedId && option === this.selectedOption;
    this.selectedId = card && !same ? card.id : null;
    this.selectedOption = this.selectedId ? option : null;
    this.log('select ' + (this.selectedId || '-'));
    this.emit('select', this.selectedId);
  }

  // Network messages may arrive while the native level is still loading.
  bufferEarly(msg) {
    if (!this.active || !this.early) return;
    if (this.state.role === ROLE_AUTHORITY) {
      if (msg.k === M.LOADOUT || (msg.k === M.CMD && msg.op === 'surrender')) this.early.push(msg);
      return;
    }
    // Each snapshot supersedes the older board. Keep the changes since it in wire order.
    if (msg.k === M.SNAP) this.early = this.early.filter(m => m.k === M.BEGIN);
    if (msg.k === M.BEGIN) this.early = this.early.filter(m => m.k !== M.BEGIN);
    if ([M.BEGIN, M.SNAP, M.SPAWNED, M.ANIMATION, M.MOVED, M.IMPACT, M.REMOVED, M.ITEM].includes(msg.k)) {
      this.early.push(msg);
    }
  }

  beginReplicaIfReady() {
    if (!this.replica || this.state?.phase !== 'choosing' || !this.state.loadoutSent) return;
    const ready = this.early.find(authorityReady);
    if (!ready) return;
    // The last board can precede BEGIN. Start playback before handing any of it to the replica.
    this.replica.begin();
    this.set({ phase: 'running', econ: ready.econ });
    for (const msg of this.early.splice(0)) this.onMessage(msg);
  }

  // A rejoined guest gets START again. If its level is still loaded, keep going.
  resume(s) {
    if (this.state && this.state.matchId === s.matchId) return;
    this.start(s);
  }

  onMessage(msg) {
    if (msg.k === M.END && this.state?.role === ROLE_REPLICA) {
      this.replica?.stop();
      this.finish({ winner: msg.winner, reason: msg.reason, t: msg.t, stats: msg.stats }, { confirmed: true });
      return;
    }
    if (this.authority) {
      if (msg.k === M.CMD) this.authority.onCommand(msg);
      else if (msg.k === M.LOADOUT) this.authority.onLoadout(msg);
      return;
    }
    if (!this.replica?.running) {
      this.bufferEarly(msg);
      if (authorityReady(msg)) this.beginReplicaIfReady();
      return;
    }
    if (authorityReady(msg) && msg.botLawn === true && !this.state.botLawn) this.set({ botLawn: true });
    this.replica.onMessage(msg);
    if (msg.k === M.SNAP || msg.k === M.ACK || msg.k === M.BEGIN) {
      this.set({ econ: this.replica.econ, fogColumns: this.replica.fogColumns });
      // the zombie side's sun counter / card affordability show brains
      if (this.native && this.replica.econ) {
        // only on change: setting plant food replays the meter's "gained" animation (flicker, 0.4.1 test)
        const { brains, energy } = this.replica.econ;
        if (brains !== this.shownBrains) { this.shownBrains = brains; try { this.ctx.player.setSun(brains); } catch {} }
        // the scene resource (0-5) shows in the plant food dots
        if (world0(this).resource && energy !== this.shownEnergy) { this.shownEnergy = energy; try { this.ctx.player.setPlantFood(energy); } catch {} }
      }
    }
  }

  // Zombie player actions.
  place(card, lane, col, option) {
    if (this.state?.peerLost) return Promise.resolve({ ok: false, reason: 'disconnected' });
    if (!this.replica || this.state?.phase !== 'running') {
      this.log(`place ${card?.id} refused locally: phase ${this.state?.phase}`);
      return Promise.resolve({ ok: false, reason: 'not-running' });
    }
    return this.replica.command(card.kind === 'zombie' ? 'placeZombie' : 'useItem', card.id, lane, col, option).then(r => {
      this.log(`place ${card.id} @${lane},${col} -> ${r.ok ? 'ok' : r.reason}`);
      return r;
    });
  }

  surrender() {
    if (this.authority?.running) this.authority.surrender(SIDES.PLANT);
    else if (this.replica && this.state?.phase === 'running') this.replica.command('surrender', null, 0, null);
  }

  onPeerLost() {
    if (!this.active) return;
    this.clearForfeit();
    this.set({ peerLost: true });
    this.forfeitTimer = setTimeout(() => {
      if (this.authority) this.authority.end(SIDES.PLANT, 'disconnect');
      else if (this.state?.role === ROLE_AUTHORITY) this.finish({ winner: SIDES.PLANT, reason: 'disconnect' }, { publish: true });
      else {
        this.replica?.stop();
        this.finish({ winner: null, reason: 'disconnect-unconfirmed' });
      }
    }, RECONNECT_WINDOW_MS);
  }

  onPeerBack() {
    this.clearForfeit();
    if (this.active) this.replica?.resume();
    if (this.replica && this.state?.phase === 'choosing' && this.state.loadoutSent) {
      // A loadout chosen while offline may have been dropped by the lobby.
      this.session.sendMatch({ k: M.LOADOUT, ...this.state.loadout });
    }
    if (this.authority?.running) {
      if (this.authority.ready) this.authority.sendBegin();
      this.authority.sendSnapshot(true);
    }
  }

  clearForfeit() {
    clearTimeout(this.forfeitTimer);
    this.forfeitTimer = null;
    if (this.state?.peerLost) this.set({ peerLost: false });
  }

  finish(result, { publish = false, confirmed = false } = {}) {
    if (!this.state || (this.state.phase === 'ended' && (!confirmed || this.state.resultConfirmed))) return;
    if (publish) this.session.sendMatch({ k: M.END, ...result }, this.state.matchId);
    this.launchToken = null;
    this.clearForfeit();
    this.launcher.restore();
    this.set({ phase: 'ended', result, resultConfirmed: confirmed, won: result.winner === this.state.side });
    this.session.finishMatch(result, { confirmed });
    this.stopSync();
    if (this.native) { this.native.detach(); this.native = null; }
  }

  stopSync() {
    if (this.nativeHud) { this.nativeHud.detach(); this.nativeHud = null; }
    clearInterval(this.sceneWatch);
    this.sceneWatch = null;
    if (this.stateOff) { try { this.stateOff(); } catch {} this.stateOff = null; }
    if (this.econTimer) { try { this.econTimer(); } catch {} this.econTimer = null; }
  }

  cleanup() {
    this.launchToken = null;
    this.itemMenu = this.selectedId = this.selectedOption = null;
    this.clearForfeit();
    this.stopSync();
    if (this.authority) { this.authority.stop(); this.authority = null; }
    if (this.replica) { this.replica.stop(); this.replica = null; }
    if (this.native) { this.native.detach(); this.native = null; }
    this.launcher.restore();
  }

  dismiss() {
    this.cleanup();
    this.state = null;
    this.emit('change', null);
  }

  dispose() {
    this.cleanup();
    this.offs.forEach(off => off());
    this.clear();
  }
}

const world0 = m => m.tables.world(m.state?.world) || {};

export { otherSide };
