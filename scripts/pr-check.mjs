#!/usr/bin/env node
// Automated static PR checks for pureSaviour/pvzge-coop.
// Zero-dependency ESM script for local runs and GitHub Actions CI.
//
// Usage:
//   node scripts/pr-check.mjs [--base <git-ref>] [--json <output-path>]

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA_FILES, buildTables } from '../mod/src/data/tables.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Inspect a single PNG (Buffer or file path) to verify it is 8-bit RGBA
 * with real transparency (at least one alpha=0 pixel and all four corners alpha=0).
 */
export function checkPngAlpha(input, label = '') {
  const file = typeof input === 'string' ? input : (label || '<buffer>');
  let buf;
  try {
    buf = Buffer.isBuffer(input) ? input : fs.readFileSync(input);
  } catch (err) {
    return { ok: false, file, error: `无法读取文件: ${err.message}` };
  }

  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, file, error: '不是有效的 PNG 文件（签名不匹配）' };
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = -1;
  let colorType = -1;
  let compression = -1;
  let filterMethod = -1;
  let interlace = -1;
  let sawIhdr = false;
  let sawIend = false;
  const idatChunks = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      return { ok: false, file, error: `PNG 数据块 ${type} 长度越界` };
    }
    const chunk = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === 'IHDR') {
      if (length !== 13) {
        return { ok: false, file, error: 'IHDR 数据块长度非法' };
      }
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      compression = chunk[10];
      filterMethod = chunk[11];
      interlace = chunk[12];
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idatChunks.push(chunk);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }

  if (!sawIhdr || !sawIend) {
    return { ok: false, file, error: 'PNG 缺少 IHDR 或 IEND 数据块' };
  }
  if (width === 0 || height === 0) {
    return { ok: false, file, error: 'PNG 宽高必须大于 0' };
  }
  if (bitDepth !== 8 || colorType !== 6) {
    return {
      ok: false,
      file,
      width,
      height,
      bitDepth,
      colorType,
      error: `必须为 8 位 RGBA 格式（当前 bitDepth=${bitDepth}, colorType=${colorType}）`,
    };
  }
  if (compression !== 0 || filterMethod !== 0 || interlace !== 0) {
    return {
      ok: false,
      file,
      width,
      height,
      error: `不支持的 PNG 编码/隔行模式（compression=${compression}, filter=${filterMethod}, interlace=${interlace}）`,
    };
  }

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch (err) {
    return { ok: false, file, width, height, error: `IDAT 解压失败: ${err.message}` };
  }

  const bpp = 4;
  const stride = width * bpp;
  const expectedLength = height * (1 + stride);
  if (raw.length !== expectedLength) {
    return {
      ok: false,
      file,
      width,
      height,
      error: `解压后像素长度不匹配（预期 ${expectedLength}，实际 ${raw.length}）`,
    };
  }

  const prevRow = new Uint8Array(stride);
  const currRow = new Uint8Array(stride);
  let transparentCount = 0;
  const cornerAlphas = [null, null, null, null]; // TL, TR, BL, BR

  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    const filterType = raw[rowStart];
    for (let x = 0; x < stride; x++) {
      const filt = raw[rowStart + 1 + x];
      const left = x >= bpp ? currRow[x - bpp] : 0;
      const up = prevRow[x];
      const upLeft = x >= bpp ? prevRow[x - bpp] : 0;
      let val;
      if (filterType === 0) {
        val = filt;
      } else if (filterType === 1) {
        val = (filt + left) & 0xff;
      } else if (filterType === 2) {
        val = (filt + up) & 0xff;
      } else if (filterType === 3) {
        val = (filt + ((left + up) >> 1)) & 0xff;
      } else if (filterType === 4) {
        val = (filt + paethPredictor(left, up, upLeft)) & 0xff;
      } else {
        return { ok: false, file, width, height, error: `未知 PNG 滤波类型 ${filterType}（行 ${y}）` };
      }
      currRow[x] = val;
    }

    for (let px = 0; px < width; px++) {
      const alpha = currRow[px * 4 + 3];
      if (alpha === 0) transparentCount++;
      if (y === 0 && px === 0) cornerAlphas[0] = alpha;
      if (y === 0 && px === width - 1) cornerAlphas[1] = alpha;
      if (y === height - 1 && px === 0) cornerAlphas[2] = alpha;
      if (y === height - 1 && px === width - 1) cornerAlphas[3] = alpha;
    }

    prevRow.set(currRow);
  }

  const allCornersTransparent = cornerAlphas.every(a => a === 0);
  if (transparentCount === 0) {
    return {
      ok: false,
      file,
      width,
      height,
      transparentCount,
      cornerAlphas,
      error: '未检测到 alpha=0 的透明像素',
    };
  }
  if (!allCornersTransparent) {
    return {
      ok: false,
      file,
      width,
      height,
      transparentCount,
      cornerAlphas,
      error: `四角必须全部透明（alpha=0），当前四角 Alpha=[${cornerAlphas.join(', ')}]`,
    };
  }

  return { ok: true, file, width, height, transparentCount, cornerAlphas };
}

function listFilesRecursive(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursive(full, predicate, out);
    } else if (entry.isFile() && predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

function stripCommentsAndStrings(code) {
  // Replace comments and string literals with whitespace while preserving newlines,
  // so line numbers stay accurate and regex matching ignores prose/strings.
  let out = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < n && code[i] !== '\n') {
        out += ' ';
        i++;
      }
    } else if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) {
        out += code[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < n) {
        out += '  ';
        i += 2;
      }
    } else if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ' ';
      i++;
      while (i < n) {
        const c = code[i];
        if (c === '\\') {
          out += ' ';
          i++;
          if (i < n) {
            out += code[i] === '\n' ? '\n' : ' ';
            i++;
          }
        } else if (c === quote) {
          out += ' ';
          i++;
          break;
        } else {
          out += c === '\n' ? '\n' : ' ';
          i++;
        }
      }
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/**
 * Scan JS source files (under rootDir/mod/src) or raw code string for
 * `.addComponent(cc.<Class>)`, which fails with Cocos error 3804 in PVZGE.
 */
export function checkCocosAddComponent(rootDirOrFiles) {
  const issues = [];
  const pattern = /\.addComponent\s*\(\s*cc\./g;

  const files = Array.isArray(rootDirOrFiles)
    ? rootDirOrFiles
    : listFilesRecursive(path.join(rootDirOrFiles, 'mod', 'src'), f => f.endsWith('.js')).map(full => ({
      file: path.relative(rootDirOrFiles, full).replaceAll('\\', '/'),
      content: fs.readFileSync(full, 'utf8'),
    }));

  for (const item of files) {
    const cleaned = stripCommentsAndStrings(item.content);
    const lines = item.content.split(/\r?\n/);
    let match;
    pattern.lastIndex = 0;
    while ((match = pattern.exec(cleaned)) !== null) {
      const lineNum = cleaned.slice(0, match.index).split('\n').length;
      issues.push({
        file: item.file,
        line: lineNum,
        snippet: (lines[lineNum - 1] || '').trim(),
      });
    }
  }

  return {
    ok: issues.length === 0,
    checkedFiles: files.length,
    issues,
  };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Verify mod/pack.json version, HELPER_VERSION, and PROTOCOL_VERSION match documentation.
 */
export function checkVersionsAndDocs(rootDir = DEFAULT_ROOT) {
  const issues = [];
  const packPath = path.join(rootDir, 'mod', 'pack.json');
  const helperPath = path.join(rootDir, 'helper', 'src', 'index.js');
  const protocolPath = path.join(rootDir, 'shared', 'protocol.js');

  let modVersion = null;
  let helperVersion = null;
  let protocolVersion = null;

  try {
    const pack = JSON.parse(fs.readFileSync(packPath, 'utf8'));
    modVersion = String(pack.version || '').trim() || null;
    if (!modVersion) issues.push('mod/pack.json 缺少 version 字段');
  } catch (err) {
    issues.push(`无法读取 mod/pack.json: ${err.message}`);
  }

  try {
    const helperText = fs.readFileSync(helperPath, 'utf8');
    const m = helperText.match(/export\s+const\s+HELPER_VERSION\s*=\s*['"]([^'"]+)['"]/);
    helperVersion = m ? m[1] : null;
    if (!helperVersion) issues.push('helper/src/index.js 未找到 HELPER_VERSION');
  } catch (err) {
    issues.push(`无法读取 helper/src/index.js: ${err.message}`);
  }

  try {
    const protocolText = fs.readFileSync(protocolPath, 'utf8');
    const m = protocolText.match(/export\s+const\s+PROTOCOL_VERSION\s*=\s*(\d+)/);
    protocolVersion = m ? m[1] : null;
    if (!protocolVersion) issues.push('shared/protocol.js 未找到 PROTOCOL_VERSION');
  } catch (err) {
    issues.push(`无法读取 shared/protocol.js: ${err.message}`);
  }

  const modDocs = ['README.md', 'docs/architecture.md', 'docs/interfaces.md', 'docs/安装说明.txt'];
  const fullDocs = ['README.md', 'docs/interfaces.md', 'docs/安装说明.txt'];
  const protoRegex = protocolVersion
    ? new RegExp(`(?:协议|PROTOCOL_VERSION|protocol)[^\\n]{0,20}\\b${escapeRegExp(protocolVersion)}\\b`, 'i')
    : null;

  for (const rel of modDocs) {
    const full = path.join(rootDir, rel);
    let content;
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch (err) {
      issues.push(`无法读取文档 ${rel}: ${err.message}`);
      continue;
    }
    if (modVersion && !content.includes(modVersion)) {
      issues.push(`${rel} 未包含当前模组版本 ${modVersion}`);
    }
    if (fullDocs.includes(rel)) {
      if (helperVersion && !content.includes(helperVersion)) {
        issues.push(`${rel} 未包含当前助手版本 ${helperVersion}`);
      }
      if (protoRegex && !protoRegex.test(content)) {
        issues.push(`${rel} 未包含当前协议版本 ${protocolVersion}`);
      }
    }
  }

  return {
    ok: issues.length === 0,
    modVersion,
    helperVersion,
    protocolVersion,
    issues,
  };
}

/**
 * Parse all 5 CSV data files via buildTables() and verify zero warnings
 * and all referenced resource/item textures exist under mod/.
 */
export function checkCsvAndAssets(rootDir = DEFAULT_ROOT) {
  const issues = [];
  const texts = {};
  for (const [key, rel] of Object.entries(DATA_FILES)) {
    const full = path.join(rootDir, 'mod', rel);
    try {
      texts[key] = fs.readFileSync(full, 'utf8');
    } catch (err) {
      issues.push(`无法读取数据表 mod/${rel}: ${err.message}`);
      texts[key] = '';
    }
  }

  const tables = buildTables(texts);
  const warnings = tables.warnings || [];
  for (const w of warnings) issues.push(`CSV 告警: ${w}`);

  const checkedTextures = [];
  const missingTextures = [];
  const seen = new Set();

  const verifyTex = (tex, context) => {
    if (!tex) return;
    if (!seen.has(tex)) {
      seen.add(tex);
      checkedTextures.push(tex);
    }
    const full = path.join(rootDir, 'mod', tex);
    if (!fs.existsSync(full)) {
      missingTextures.push({ texture: tex, context });
      issues.push(`贴图不存在: mod/${tex}（${context}）`);
    }
  };

  for (const world of tables.worlds) {
    if (world.resource?.texture) verifyTex(world.resource.texture, `${world.id} resource`);
    for (const item of world.items) {
      if (item.texture) verifyTex(item.texture, `${world.id}/${item.id}`);
    }
  }

  return {
    ok: issues.length === 0,
    worldCount: tables.worlds.length,
    warnings,
    checkedTextures: checkedTextures.length,
    missingTextures,
    issues,
  };
}

function resolvePngTargets(rootDir, baseRef) {
  if (baseRef) {
    const out = execFileSync(
      'git',
      ['diff', '--name-only', '--diff-filter=AM', `${baseRef}...HEAD`, '--', 'mod/assets'],
      { cwd: rootDir, encoding: 'utf8' },
    );
    return out
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(s => s.toLowerCase().endsWith('.png'));
  }
  return listFilesRecursive(path.join(rootDir, 'mod', 'assets'), f => f.toLowerCase().endsWith('.png'))
    .map(full => path.relative(rootDir, full).replaceAll('\\', '/'))
    .sort();
}

export function runAllChecks({ rootDir = DEFAULT_ROOT, baseRef = null } = {}) {
  let pngResult;
  try {
    const targets = resolvePngTargets(rootDir, baseRef);
    const results = targets.map(rel => checkPngAlpha(path.join(rootDir, rel), rel));
    const issues = results
      .filter(r => !r.ok)
      .map(r => `${r.file}: ${r.error}`);
    pngResult = {
      ok: issues.length === 0,
      mode: baseRef ? `diff:${baseRef}` : 'all',
      checkedCount: targets.length,
      issues,
    };
  } catch (err) {
    pngResult = {
      ok: false,
      mode: baseRef ? `diff:${baseRef}` : 'all',
      checkedCount: 0,
      issues: [`获取待检查 PNG 列表失败: ${err.message}`],
    };
  }

  const cocos3804 = checkCocosAddComponent(rootDir);
  const versionSync = checkVersionsAndDocs(rootDir);
  const csvIntegrity = checkCsvAndAssets(rootDir);

  const checks = {
    pngAlpha: pngResult,
    cocos3804,
    versionSync,
    csvIntegrity,
  };
  const ok = Object.values(checks).every(c => c.ok);
  const summary = [
    `PNG 透明通道 (${pngResult.checkedCount} 张): ${pngResult.ok ? 'PASS' : `FAIL (${pngResult.issues.length})`}`,
    `Cocos 3804 addComponent (${cocos3804.checkedFiles} 文件): ${cocos3804.ok ? 'PASS' : `FAIL (${cocos3804.issues.length})`}`,
    `版本与文档同步 (${versionSync.modVersion || '?'} / ${versionSync.helperVersion || '?'} / p${versionSync.protocolVersion || '?'}): ${versionSync.ok ? 'PASS' : `FAIL (${versionSync.issues.length})`}`,
    `CSV 与贴图完整性 (${csvIntegrity.checkedTextures} 张贴图): ${csvIntegrity.ok ? 'PASS' : `FAIL (${csvIntegrity.issues.length})`}`,
  ].join('\n');

  return {
    ok,
    checks,
    summary,
    modVersion: versionSync.modVersion,
    helperVersion: versionSync.helperVersion,
    protocolVersion: versionSync.protocolVersion,
  };
}

function parseCliArgs(argv) {
  const opts = { baseRef: null, jsonPath: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') opts.baseRef = argv[++i] || null;
    else if (a === '--json') opts.jsonPath = argv[++i] || null;
  }
  return opts;
}

function main() {
  const { baseRef, jsonPath } = parseCliArgs(process.argv.slice(2));
  const report = runAllChecks({ rootDir: DEFAULT_ROOT, baseRef });

  console.log(report.summary);
  if (!report.ok) {
    for (const [name, c] of Object.entries(report.checks)) {
      if (!c.ok && c.issues?.length) {
        console.error(`\n[${name}]`);
        for (const issue of c.issues) {
          console.error(`- ${typeof issue === 'string' ? issue : `${issue.file}:${issue.line} ${issue.snippet}`}`);
        }
      }
    }
  }

  if (jsonPath) {
    fs.mkdirSync(path.dirname(path.resolve(jsonPath)), { recursive: true });
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  process.exitCode = report.ok ? 0 : 1;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) main();
