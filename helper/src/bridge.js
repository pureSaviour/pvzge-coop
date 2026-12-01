// Helper side of the file mailbox (see mod/src/net/fileBridge.js for the layout).
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

export const TO_HELPER = 'to-helper.jsonl';
export const TO_MOD = 'to-mod.jsonl';
export const BEAT = '{"t":"beat"}';

export function defaultBridgeDir() {
  const appData = process.env.APPDATA || path.join(process.env.HOME || '.', 'AppData', 'Roaming');
  return path.join(appData, 'com.pvzge.game', 'gp-next', 'mod-data', 'pvzge.pvp', 'bridge');
}

// Events: 'session' (the mod started a new session), 'message' (raw line), 'lost' (mod silent too long)
export class FileBridge extends EventEmitter {
  constructor({ dir = defaultBridgeDir(), pollMs = 20, beatMs = 2000, timeoutMs = 25000, log = () => {} } = {}) {
    super();
    this.dir = dir;
    this.inPath = path.join(dir, TO_HELPER);
    this.outPath = path.join(dir, TO_MOD);
    this.pollMs = pollMs;
    this.beatMs = beatMs;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.offset = 0;
    this.pending = '';
    this.lastHeard = 0;
    this.alive = false;
  }

  start() {
    fs.mkdirSync(this.dir, { recursive: true });
    // Ignore whatever an earlier session left behind.
    try { this.offset = fs.statSync(this.inPath).size; } catch { this.offset = 0; }
    this.pollTimer = setInterval(() => this.poll(), this.pollMs);
    this.beatTimer = setInterval(() => { if (this.alive) this.writeLines([BEAT]); }, this.beatMs);
    this.log('file bridge watching', this.dir);
  }

  poll() {
    let size;
    try { size = fs.statSync(this.inPath).size; } catch { return this.checkLost(); }
    if (size < this.offset) {
      // the mod truncated the mailbox: new session
      this.offset = 0;
      this.pending = '';
    }
    if (size > this.offset) {
      let fd;
      try {
        fd = fs.openSync(this.inPath, 'r');
        const buf = Buffer.alloc(size - this.offset);
        const n = fs.readSync(fd, buf, 0, buf.length, this.offset);
        this.offset += n;
        this.pending += buf.subarray(0, n).toString('utf8');
      } catch (e) {
        this.log('bridge read failed', e.message);
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
      let nl;
      while ((nl = this.pending.indexOf('\n')) >= 0) {
        const line = this.pending.slice(0, nl).trim();
        this.pending = this.pending.slice(nl + 1);
        if (!line) continue;
        this.lastHeard = Date.now();
        if (!this.alive) { this.alive = true; this.emit('session'); }
        if (line !== BEAT) this.emit('message', line);
      }
    }
    this.checkLost();
  }

  checkLost() {
    if (this.alive && Date.now() - this.lastHeard > this.timeoutMs) {
      this.alive = false;
      this.emit('lost');
    }
  }

  writeLines(lines) {
    try { fs.appendFileSync(this.outPath, lines.join('\n') + '\n'); }
    catch (e) { this.log('bridge write failed', e.message); }
  }

  send(text) {
    if (this.alive) this.writeLines([text]);
  }

  close() {
    clearInterval(this.pollTimer);
    clearInterval(this.beatTimer);
    this.alive = false;
  }
}
