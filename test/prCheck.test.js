import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  checkPngAlpha,
  checkCocosAddComponent,
  checkVersionsAndDocs,
  checkCsvAndAssets,
} from '../scripts/pr-check.mjs';
import {
  parseTrustedAuthors,
  parseReviewJson,
  shouldSkipReviewedCommit,
  buildCiFailureReview,
} from '../scripts/ai-pr-review.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  const crc = zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0;
  crcBuf.writeUInt32BE(crc, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng(width, height, colorType, rows) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const raw = Buffer.concat(rows);
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

test('checkPngAlpha accepts 8-bit RGBA PNG with transparent corners and opaque center', () => {
  // 3x3 RGBA with filter types 0 (None), 1 (Sub), 2 (Up)
  const pixels = [
    [0, 0, 0, 0, 10, 20, 30, 0, 0, 0, 0, 0],
    [0, 0, 0, 0, 255, 0, 128, 255, 0, 0, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  ];
  const row0 = Buffer.from([0, ...pixels[0]]);
  // Row 1 using filter 1 (Sub)
  const row1 = Buffer.from([1, ...pixels[1].map((v, i) => (v - (i >= 4 ? pixels[1][i - 4] : 0)) & 0xff)]);
  // Row 2 using filter 2 (Up)
  const row2 = Buffer.from([2, ...pixels[2].map((v, i) => (v - pixels[1][i]) & 0xff)]);
  const png = makePng(3, 3, 6, [row0, row1, row2]);
  const res = checkPngAlpha(png, 'valid.png');
  assert.equal(res.ok, true);
  assert.equal(res.transparentCount, 8);
  assert.deepEqual(res.cornerAlphas, [0, 0, 0, 0]);
});

test('checkPngAlpha handles Average (3) and Paeth (4) filter types', () => {
  const row0 = [0, 0, 0, 0, 100, 150, 200, 255, 0, 0, 0, 0];
  const row1 = [0, 0, 0, 0, 20, 40, 60, 128, 0, 0, 0, 0];
  const avgRow1 = Buffer.from([3, ...row1.map((v, i) => {
    const left = i >= 4 ? row1[i - 4] : 0;
    const up = row0[i];
    return (v - ((left + up) >> 1)) & 0xff;
  })]);
  const pngAvg = makePng(3, 2, 6, [Buffer.from([0, ...row0]), avgRow1]);
  assert.equal(checkPngAlpha(pngAvg, 'avg.png').ok, true);

  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
  };
  const paethRow1 = Buffer.from([4, ...row1.map((v, i) => {
    const left = i >= 4 ? row1[i - 4] : 0;
    const up = row0[i];
    const upLeft = i >= 4 ? row0[i - 4] : 0;
    return (v - paeth(left, up, upLeft)) & 0xff;
  })]);
  const pngPaeth = makePng(3, 2, 6, [Buffer.from([0, ...row0]), paethRow1]);
  assert.equal(checkPngAlpha(pngPaeth, 'paeth.png').ok, true);
});

test('checkPngAlpha rejects opaque RGB, opaque corners, and invalid PNG signature', () => {
  const rgb = makePng(2, 2, 2, [
    Buffer.from([0, 255, 255, 255, 255, 255, 255]),
    Buffer.from([0, 255, 255, 255, 255, 255, 255]),
  ]);
  assert.equal(checkPngAlpha(rgb, 'rgb.png').ok, false);

  const badCorner = makePng(2, 2, 6, [
    Buffer.from([0, 0, 0, 0, 255, 0, 0, 0, 0]),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0]),
  ]);
  const cornerRes = checkPngAlpha(badCorner, 'bad-corner.png');
  assert.equal(cornerRes.ok, false);
  assert.deepEqual(cornerRes.cornerAlphas, [255, 0, 0, 0]);

  const fullyOpaque = makePng(1, 1, 6, [Buffer.from([0, 10, 20, 30, 255])]);
  assert.equal(checkPngAlpha(fullyOpaque, 'opaque.png').ok, false);

  assert.equal(checkPngAlpha(Buffer.from('not a png'), 'fake.png').ok, false);
});

test('checkCocosAddComponent detects class constructor calls and ignores comments/strings', () => {
  const res = checkCocosAddComponent([
    {
      file: 'sample.js',
      content: [
        '// node.addComponent(cc.Sprite) in comment is allowed',
        '/* node.addComponent(cc.UIOpacity) */',
        "const txt = 'node.addComponent(cc.Label)';",
        "node.addComponent('cc.Sprite');",
        'node.addComponent(cc.UIOpacity);',
        'node.addComponent( cc.Sprite );',
      ].join('\n'),
    },
  ]);
  assert.equal(res.ok, false);
  assert.equal(res.issues.length, 2);
  assert.equal(res.issues[0].line, 5);
  assert.equal(res.issues[1].line, 6);
});

test('repo checks pass on current codebase', () => {
  assert.equal(checkCocosAddComponent(REPO_ROOT).ok, true);
  assert.equal(checkVersionsAndDocs(REPO_ROOT).ok, true);
  assert.equal(checkCsvAndAssets(REPO_ROOT).ok, true);
});

test('checkVersionsAndDocs flags doc mismatch', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pvzge-prcheck-'));
  try {
    fs.mkdirSync(path.join(tmp, 'mod'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'helper', 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'shared'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'mod', 'pack.json'), JSON.stringify({ version: '1.2.3' }));
    fs.writeFileSync(path.join(tmp, 'helper', 'src', 'index.js'), "export const HELPER_VERSION = '0.9.0';\n");
    fs.writeFileSync(path.join(tmp, 'shared', 'protocol.js'), 'export const PROTOCOL_VERSION = 99;\n');
    fs.writeFileSync(path.join(tmp, 'README.md'), '1.2.3 0.9.0 协议 99');
    fs.writeFileSync(path.join(tmp, 'docs', 'architecture.md'), '1.2.3');
    fs.writeFileSync(path.join(tmp, 'docs', 'interfaces.md'), '1.2.3 0.8.0 协议 99');
    fs.writeFileSync(path.join(tmp, 'docs', '安装说明.txt'), '1.2.3 0.9.0 协议 98');
    const res = checkVersionsAndDocs(tmp);
    assert.equal(res.ok, false);
    assert.ok(res.issues.some(i => i.includes('docs/interfaces.md') && i.includes('0.9.0')));
    assert.ok(res.issues.some(i => i.includes('docs/安装说明.txt') && i.includes('99')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ai-pr-review helpers handle allowlist, JSON parsing, dedup, and CI failure review', () => {
  const defaultSet = parseTrustedAuthors('');
  assert.equal(defaultSet.has('puresaviour'), true);
  assert.equal(defaultSet.has('cxl151'), true);
  assert.equal(defaultSet.has('stranger'), false);

  const customSet = parseTrustedAuthors('Alice, bob');
  assert.equal(customSet.has('alice'), true);
  assert.equal(customSet.has('bob'), true);
  assert.equal(customSet.has('cxl151'), false);

  assert.deepEqual(
    parseReviewJson('{"decision":"approve","body":"LGTM"}'),
    { decision: 'APPROVE', body: 'LGTM' },
  );
  assert.deepEqual(
    parseReviewJson('结果如下：\n```json\n{"decision":"REQUEST_CHANGES","body":"请修复"}\n```'),
    { decision: 'REQUEST_CHANGES', body: '请修复' },
  );
  assert.deepEqual(
    parseReviewJson(JSON.stringify({ result: '{"decision":"COMMENT","body":"提示"}' })),
    { decision: 'COMMENT', body: '提示' },
  );
  assert.throws(() => parseReviewJson('{"decision":"MERGE","body":"bad"}'));
  assert.throws(() => parseReviewJson('{"decision":"APPROVE","body":"   "}'));

  const reviews = [
    { commit_id: 'aaa', state: 'APPROVED' },
    { commit_id: 'bbb', state: 'DISMISSED' },
    { commit_id: 'ccc', state: 'PENDING' },
  ];
  assert.equal(shouldSkipReviewedCommit(reviews, 'aaa'), true);
  assert.equal(shouldSkipReviewedCommit(reviews, 'bbb'), false);
  assert.equal(shouldSkipReviewedCommit(reviews, 'ccc'), false);
  assert.equal(shouldSkipReviewedCommit(reviews, 'ddd'), false);

  const failure = buildCiFailureReview({
    diffCheckOk: true,
    testOk: false,
    buildOk: true,
    prCheck: {
      ok: false,
      checks: {
        cocos3804: { ok: false, issues: [{ file: 'mod/src/a.js', line: 12, snippet: 'n.addComponent(cc.Sprite)' }] },
      },
    },
    runUrl: 'https://github.com/pureSaviour/pvzge-coop/actions/runs/1',
  });
  assert.equal(failure.decision, 'REQUEST_CHANGES');
  assert.ok(failure.body.includes('npm test'));
  assert.ok(failure.body.includes('mod/src/a.js:12'));
  assert.ok(failure.body.includes('https://github.com/pureSaviour/pvzge-coop/actions/runs/1'));
});
