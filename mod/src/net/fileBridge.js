// File-mailbox link to pvp-helper, for the desktop game whose CSP (connect-src) blocks 127.0.0.1.
// Probe v2 (2026-11-26): fetch/WebSocket to 127.0.0.1 and localhost are CSP violations; the Tauri FS plugin can
// read and write below %APPDATA%\com.pvzge.game\gp-next\ (the app data root itself is a forbidden path).
//
//   <AppData>/gp-next/mod-data/pvzge.pvp/bridge/to-helper.jsonl   mod appends, helper tails
//   <AppData>/gp-next/mod-data/pvzge.pvp/bridge/to-mod.jsonl      helper appends, mod tails
//
// The mod truncates both files when a session starts; the helper notices the shrink and starts over.
// Both sides write {"t":"beat"} every 2s; silence for BRIDGE_TIMEOUT_MS closes the link.
// FileBridgeSocket mimics the small part of the WebSocket API that HelperClient uses.
import { C, M, decode } from '../../../shared/protocol.js';

export const BRIDGE_DIR = 'gp-next/mod-data/pvzge.pvp/bridge';
export const TO_HELPER = 'to-helper.jsonl';
export const TO_MOD = 'to-mod.jsonl';
export const BEAT = '{"t":"beat"}';
export const BRIDGE_POLL_MS = 30;
export const BRIDGE_BEAT_MS = 2000;
export const BRIDGE_TIMEOUT_MS = 25000;   // scene loads stall the game JS for seconds (in-game test 2026-11-26)

export function tauriFs() {
  return globalThis.__TAURI__?.fs || globalThis.__TAURI_PLUGIN_FS__ || null;
}

function enqueueLine(queue, line) {
  const packet = decode(line);
  const snap = (packet?.t === C.SEND || packet?.t === C.PEER) && packet.data?.k === M.SNAP && !packet.data.baseline
    ? packet.data : null;
  const previous = queue.at(-1);
  if (snap?.matchId && previous?.snap?.matchId === snap.matchId) {
    if (snap.frame > previous.snap.frame) queue[queue.length - 1] = { line, snap };
  } else queue.push({ line, snap });
}

export function createFileBridgeSocketClass(fs, { dir = BRIDGE_DIR, pollMs = BRIDGE_POLL_MS, beatMs = BRIDGE_BEAT_MS, timeoutMs = BRIDGE_TIMEOUT_MS } = {}) {
  const opts = { baseDir: fs.BaseDirectory?.AppData };
  const toHelper = `${dir}/${TO_HELPER}`;
  const toMod = `${dir}/${TO_MOD}`;

  return class FileBridgeSocket {
    constructor() {
      this.readyState = 0;
      this.onopen = this.onmessage = this.onclose = this.onerror = null;
      this.queue = [];
      this.pending = '';
      this.decoder = new TextDecoder();
      this.chunk = new Uint8Array(64 * 1024);
      this.lastHeard = 0;
      this.heardHelper = false;
      this.start();
    }

    async start() {
      try {
        await fs.mkdir(dir, { ...opts, recursive: true });
        await fs.writeTextFile(toMod, '', opts);
        await fs.writeTextFile(toHelper, '', opts);
        this.reader = await fs.open(toMod, { ...opts, read: true });
      } catch (e) {
        this.fail(e);
        return;
      }
      if (this.readyState === 3) { this.reader.close?.(); return; }
      this.readyState = 1;
      this.lastHeard = Date.now();
      this.pollTimer = setInterval(() => this.poll(), pollMs);
      this.beatTimer = setInterval(() => this.enqueue(BEAT), beatMs);
      this.enqueue(BEAT);
      this.onopen?.();
    }

    send(text) {
      if (this.readyState !== 1) throw new Error('bridge not open');
      this.enqueue(String(text));
    }

    // All writes go through one queue and one in-flight append, so lines keep their order.
    enqueue(line) {
      enqueueLine(this.queue, line);
      if (!this.flushScheduled) {
        this.flushScheduled = true;
        setTimeout(() => { this.flushScheduled = false; this.flush(); }, 0);
      }
    }

    async flush() {
      if (this.flushing || !this.queue.length || this.readyState !== 1) return;
      const lines = this.queue.splice(0);
      this.flushing = true;
      try { await fs.writeTextFile(toHelper, lines.map(entry => entry.line).join('\n') + '\n', { ...opts, append: true }); }
      catch (e) { this.fail(e); }
      finally {
        this.flushing = false;
        if (this.queue.length) this.flush();
      }
    }

    async poll() {
      if (this.polling || this.readyState !== 1) return;
      this.polling = true;
      try {
        for (let i = 0; i < 16; i++) {
          const n = await this.reader.read(this.chunk);
          if (!n) break;
          this.pending += this.decoder.decode(this.chunk.subarray(0, n), { stream: true });
          if (n < this.chunk.length) break;
        }
        const received = [];
        let nl;
        while ((nl = this.pending.indexOf('\n')) >= 0) {
          const line = this.pending.slice(0, nl).trim();
          this.pending = this.pending.slice(nl + 1);
          if (!line) continue;
          this.lastHeard = Date.now();
          this.heardHelper = true;
          if (line === BEAT) continue;
          enqueueLine(received, line);
        }
        for (const { line } of received) {
          if (this.readyState !== 1) break;
          this.onmessage?.({ data: line });
        }
      } catch (e) {
        this.fail(e);
      } finally {
        this.polling = false;
      }
      // no helper on the other end (yet): give up so HelperClient retries with a fresh session
      if (this.readyState === 1 && Date.now() - this.lastHeard > timeoutMs) this.close();
    }

    fail(e) {
      this.lastError = String(e?.message || e);
      this.onerror?.({ message: this.lastError });
      this.close();
    }

    close() {
      if (this.readyState === 3) return;
      const wasOpen = this.readyState === 1;
      this.readyState = 3;
      clearInterval(this.pollTimer);
      clearInterval(this.beatTimer);
      try { this.reader?.close?.(); } catch {}
      if (wasOpen || this.lastError) this.onclose?.({ code: 1006, reason: this.lastError || 'timeout' });
    }
  };
}
