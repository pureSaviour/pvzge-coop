// Builds everything into dist/:
//   dist/pvzge.pvp.zip          the PvP mod (import in GP-Next: 模组 → 导入 ZIP)
//   dist/pvzge.pvp-probe.zip    the phase-0 probe mod
//   dist/pvp-helper/            the LAN helper (pvp-helper.cjs + pvp-helper.cmd, and pvp-helper.exe when Node SEA works)
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const dist = path.join(root, 'dist');
const rel = p => path.join(root, p);

// Replace outputs one by one: a running pvp-helper.exe keeps its own folder locked on Windows.
fs.mkdirSync(dist, { recursive: true });
for (const name of ['pvzge.pvp', 'pvzge.pvp-probe', 'pvzge.pvp.zip', 'pvzge.pvp-probe.zip']) {
  fs.rmSync(path.join(dist, name), { recursive: true, force: true });
}

// ---------- mod ----------
const modDir = path.join(dist, 'pvzge.pvp');
await build({
  entryPoints: [rel('mod/src/main.js')], bundle: true, format: 'esm', platform: 'browser', target: 'es2020',
  outfile: path.join(modDir, 'scripts/main.js'), legalComments: 'none', charset: 'utf8',
  banner: { js: '// PvZGE PvP 对战模组 — built ' + new Date().toISOString() },
});
fs.copyFileSync(rel('mod/pack.json'), path.join(modDir, 'pack.json'));
fs.mkdirSync(path.join(modDir, 'data'), { recursive: true });
for (const f of fs.readdirSync(rel('mod/data'))) fs.copyFileSync(rel('mod/data/' + f), path.join(modDir, 'data', f));
fs.cpSync(rel('mod/assets'), path.join(modDir, 'assets'), { recursive: true });   // textures (brain, scene resources, items)
fs.copyFileSync(rel('docs/安装说明.txt'), path.join(modDir, '安装说明.txt'));
zipDir(modDir, path.join(dist, 'pvzge.pvp.zip'));

// ---------- probe ----------
const probeDir = path.join(dist, 'pvzge.pvp-probe');
await build({
  entryPoints: [rel('tools/probe/src/main.js')], bundle: true, format: 'esm', platform: 'browser', target: 'es2020',
  outfile: path.join(probeDir, 'scripts/main.js'), legalComments: 'none', charset: 'utf8',
});
fs.copyFileSync(rel('tools/probe/pack.json'), path.join(probeDir, 'pack.json'));
zipDir(probeDir, path.join(dist, 'pvzge.pvp-probe.zip'));

// ---------- helper ----------
const helperDir = path.join(dist, 'pvp-helper');
await build({
  entryPoints: [rel('helper/src/index.js')], bundle: true, format: 'cjs', platform: 'node', target: 'node20',
  outfile: path.join(helperDir, 'pvp-helper.cjs'), external: ['bufferutil', 'utf-8-validate'],
  banner: { js: "process.env.PVP_HELPER_MAIN='1';" }, define: { 'import.meta.url': '""' }, logLevel: 'error',
});
fs.writeFileSync(path.join(helperDir, 'pvp-helper.cmd'), '@echo off\r\ntitle PvZGE PvP 联机助手\r\nnode "%~dp0pvp-helper.cjs" %*\r\npause\r\n');
tryBuildExe(helperDir);

for (const f of fs.readdirSync(dist)) {
  const p = path.join(dist, f);
  const st = fs.statSync(p);
  console.log(st.isDirectory() ? `${f}/` : `${f}  ${(st.size / 1024).toFixed(1)} KB`);
}

// Node single executable application. Optional: falls back to the .cmd launcher.
function tryBuildExe(dir) {
  const config = path.join(dir, 'sea-config.json');
  const exe = path.join(dir, 'pvp-helper.exe');
  // A running exe cannot be deleted on Windows but it can be renamed: move it aside, clean up old ones later.
  for (const f of fs.readdirSync(dir)) {
    if (/^pvp-helper\.old-\d+\.exe$/.test(f)) { try { fs.rmSync(path.join(dir, f)); } catch {} }
  }
  try { fs.rmSync(exe, { force: true }); }
  catch {
    try {
      fs.renameSync(exe, path.join(dir, `pvp-helper.old-${Date.now()}.exe`));
      console.log('pvp-helper.exe is running: moved the old exe aside; restart the helper to use the new one');
    } catch { console.log('pvp-helper.exe is locked: close it and build again to refresh the exe'); return; }
  }
  fs.writeFileSync(config, JSON.stringify({ main: path.join(dir, 'pvp-helper.cjs'), output: exe, disableExperimentalSEAWarning: true }));
  try {
    execFileSync(process.execPath, ['--build-sea', config], { stdio: 'pipe' });
    console.log('pvp-helper.exe built with Node SEA');
  } catch (e) {
    console.log('Node SEA build skipped (' + String(e.stderr || e.message).split('\n')[0] + '); use pvp-helper.cmd');
  } finally {
    fs.rmSync(config, { force: true });
  }
}

// ---------- minimal zip writer (deflate) ----------
function zipDir(dir, out) {
  const files = [];
  (function walk(d, prefix) {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      if (fs.statSync(full).isDirectory()) walk(full, prefix + name + '/');
      else files.push({ name: prefix + name, data: fs.readFileSync(full) });
    }
  })(dir, '');
  const chunks = [], central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const deflated = zlib.deflateRawSync(f.data, { level: 9 });
    const crc = zlib.crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(deflated.length, 18); local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, deflated);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8); cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(0, 12); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(deflated.length, 20); cen.writeUInt32LE(f.data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + deflated.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(out, Buffer.concat([...chunks, centralBuf, end]));
}
