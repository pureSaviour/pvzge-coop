#!/usr/bin/env node
// Automated PR review runner for pureSaviour/pvzge-coop.
// Zero-dependency ESM script supporting:
//   - ci-only: reject failed CI automatically; leave passed CI for /automation review
//   - agy-cli: invoke official unmodified `agy -p` on a self-hosted runner
//   - api: optional Gemini or OpenAI-compatible API fallback
//
// Never prints secret values or tokens.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_TRUSTED = 'pureSaviour,cxl151';
const MAX_DIFF_BYTES = 180 * 1024;
const ALLOWED_DECISIONS = new Set(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']);

export function parseTrustedAuthors(raw) {
  const src = (raw === undefined || raw === null || String(raw).trim() === '')
    ? DEFAULT_TRUSTED
    : String(raw);
  return new Set(
    src
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function shouldSkipReviewedCommit(reviews, headSha) {
  if (!headSha || !Array.isArray(reviews)) return false;
  return reviews.some(r =>
    r &&
    r.commit_id === headSha &&
    r.state !== 'PENDING' &&
    r.state !== 'DISMISSED',
  );
}

export function buildCiFailureReview(ciReport = {}) {
  const lines = [
    '审查结论：**打回（REQUEST_CHANGES）**',
    '',
    '自动 CI 检查未通过，请修复后推送新提交，系统会自动重跑检查与审查。',
    '',
    '### 检查结果明细',
    `- \`git diff --check origin/main...HEAD\`: ${ciReport.diffCheckOk === false ? '❌ 失败' : '✅ 通过'}`,
    `- \`npm test\`: ${ciReport.testOk === false ? '❌ 失败' : '✅ 通过'}`,
    `- \`npm run build\`: ${ciReport.buildOk === false ? '❌ 失败' : '✅ 通过'}`,
    `- \`npm run pr:check\`: ${ciReport.prCheck?.ok === false ? '❌ 失败' : '✅ 通过'}`,
  ];

  const prCheck = ciReport.prCheck;
  if (prCheck && prCheck.ok === false && prCheck.checks) {
    const failedIssues = [];
    for (const [name, c] of Object.entries(prCheck.checks)) {
      if (c && !c.ok && Array.isArray(c.issues)) {
        for (const issue of c.issues.slice(0, 10)) {
          const msg = typeof issue === 'string'
            ? issue
            : `${issue.file}:${issue.line} \`${issue.snippet}\``;
          failedIssues.push(`- [${name}] ${msg}`);
        }
      }
    }
    if (failedIssues.length) {
      lines.push('', '### 静态检查问题', ...failedIssues);
    }
  }

  if (ciReport.runUrl) {
    lines.push('', `完整日志：${ciReport.runUrl}`);
  }

  return {
    decision: 'REQUEST_CHANGES',
    body: lines.join('\n'),
  };
}

function normalizeDecision(raw) {
  const d = String(raw || '').trim().toUpperCase();
  if (ALLOWED_DECISIONS.has(d)) return d;
  throw new Error(`无效审查结论 decision="${raw}"，仅允许 APPROVE / REQUEST_CHANGES / COMMENT`);
}

function extractCandidateJsonObject(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('模型输出为空');

  // Direct JSON object
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* fall through */ }

  // Fenced JSON block
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      const parsed = JSON.parse(fence[1].trim());
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* fall through */ }
  }

  // First balanced-ish {...} block
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) {
    const parsed = JSON.parse(trimmed.slice(start, end + 1));
    if (parsed && typeof parsed === 'object') return parsed;
  }

  throw new Error('无法从输出中解析 JSON 对象');
}

export function parseReviewJson(rawOutput) {
  let obj = typeof rawOutput === 'string' ? extractCandidateJsonObject(rawOutput) : rawOutput;

  // Unwrap CLI envelopes such as { result: "{\"decision\":...}" }
  for (const key of ['result', 'response', 'text', 'output', 'content']) {
    if (obj && typeof obj === 'object' && !('decision' in obj) && typeof obj[key] === 'string') {
      obj = extractCandidateJsonObject(obj[key]);
      break;
    }
  }

  if (!obj || typeof obj !== 'object') {
    throw new Error('审查结果必须是 JSON 对象');
  }
  const decision = normalizeDecision(obj.decision);
  const body = String(obj.body || '').trim();
  if (!body) {
    throw new Error('审查结果缺少非空 body 字段');
  }
  return { decision, body };
}

export function buildReviewPrompt({ pr, ciReport, diffText, fileList, agentsMd, architectureMd, mode }) {
  const header = mode === 'agy-cli'
    ? [
      '你是 `pureSaviour/pvzge-coop` 仓库的自动 PR 审查者。',
      '请先完整遵循仓库内的 `.agents/skills/auto-pr-review/SKILL.md` 与 `AGENTS.md` 规则，',
      '直接审查当前工作目录中的 PR 代码与改动（必要时可检查新增 PNG 的实际内容和透明通道）。',
    ]
    : [
      '你是 `pureSaviour/pvzge-coop` 仓库的自动 PR 审查者。',
      '请根据以下规则、CI 结果、文件清单与 diff 给出严谨、简洁的中文审查意见。',
    ];

  const sections = [
    ...header,
    '',
    '输出要求：**只返回严格 JSON**，格式为 `{"decision":"APPROVE"|"REQUEST_CHANGES"|"COMMENT","body":"Markdown 中文审查正文"}`。不要输出 JSON 以外的说明文字。',
    '',
    '### PR 信息',
    `- 编号：#${pr.number}`,
    `- 标题：${pr.title}`,
    `- 作者：${pr.user?.login || 'unknown'}`,
    `- Head SHA：${pr.head?.sha || 'unknown'}`,
    `- 描述：\n${(pr.body || '（无）').slice(0, 6000)}`,
    '',
    '### CI 结果',
    '```json',
    JSON.stringify(ciReport, null, 2),
    '```',
  ];

  if (mode !== 'agy-cli') {
    if (agentsMd) sections.push('', '### AGENTS.md', agentsMd.slice(0, 4000));
    if (architectureMd) sections.push('', '### docs/architecture.md（节选）', architectureMd.slice(0, 8000));
    if (fileList?.length) sections.push('', '### 改动文件列表', fileList.map(f => `- ${f}`).join('\n'));
    if (diffText) sections.push('', '### PR Diff', '```diff', diffText, '```');
  }

  return sections.join('\n');
}

function appendSummary(text) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  fs.appendFileSync(summaryPath, text + '\n', 'utf8');
}

async function githubRequest(urlPath, { token, method = 'GET', accept = 'application/vnd.github+json', body } = {}) {
  const url = urlPath.startsWith('http') ? urlPath : `https://api.github.com${urlPath}`;
  const headers = {
    Accept: accept,
    'User-Agent': 'pvzge-coop-auto-review',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, text, json: () => (text ? JSON.parse(text) : null) };
}

async function fetchAllReviews(repo, prNumber, token) {
  const reviews = [];
  for (let page = 1; page <= 10; page++) {
    const res = await githubRequest(
      `/repos/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
      { token },
    );
    if (!res.ok) throw new Error(`拉取 PR reviews 失败 (HTTP ${res.status}): ${res.text.slice(0, 300)}`);
    const batch = res.json() || [];
    reviews.push(...batch);
    if (batch.length < 100) break;
  }
  return reviews;
}

function truncateDiffUtf8(diff, maxBytes = MAX_DIFF_BYTES) {
  const buf = Buffer.from(diff || '', 'utf8');
  if (buf.length <= maxBytes) return diff || '';
  return buf.subarray(0, maxBytes).toString('utf8') + '\n... [diff 已超过 180 KB 上限，已截断]';
}

async function callGeminiApi({ apiKey, model, prompt }) {
  const targetModel = model || 'gemini-2.5-pro';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Gemini API 请求失败 (HTTP ${res.status}): ${text.slice(0, 300)}`);
  const data = JSON.parse(text);
  const content = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
  return parseReviewJson(content);
}

async function callOpenAiApi({ apiKey, baseUrl, model, prompt }) {
  const root = (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const targetModel = model || 'gpt-4.1';
  const res = await fetch(`${root}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: targetModel,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`OpenAI 兼容 API 请求失败 (HTTP ${res.status}): ${text.slice(0, 300)}`);
  const data = JSON.parse(text);
  const content = data.choices?.[0]?.message?.content || '';
  return parseReviewJson(content);
}

async function postReviewWithFallback({ repo, prNumber, headSha, decision, body, token }) {
  const payload = { commit_id: headSha, event: decision, body };
  const res = await githubRequest(`/repos/${repo}/pulls/${prNumber}/reviews`, {
    token,
    method: 'POST',
    body: payload,
  });
  if (res.ok) {
    return { postedEvent: decision, data: res.json() };
  }

  const lower = res.text.toLowerCase();
  if (
    decision === 'APPROVE' &&
    res.status === 422 &&
    (lower.includes('not permitted') || lower.includes('approve'))
  ) {
    console.warn('当前 GitHub Actions 令牌无权批准 PR（请开启 Settings -> Actions -> General -> Workflow permissions -> Allow GitHub Actions to create and approve pull requests），降级为 COMMENT 且不自动合并。');
    const fallbackBody = `${body}\n\n> 提示：当前工作流尚未开启“允许 GitHub Actions 批准 PR”权限，已降级为评论提交且跳过自动合并。`;
    const fb = await githubRequest(`/repos/${repo}/pulls/${prNumber}/reviews`, {
      token,
      method: 'POST',
      body: { commit_id: headSha, event: 'COMMENT', body: fallbackBody },
    });
    if (!fb.ok) {
      throw new Error(`降级提交 COMMENT review 失败 (HTTP ${fb.status}): ${fb.text.slice(0, 300)}`);
    }
    return { postedEvent: 'COMMENT', data: fb.json() };
  }

  throw new Error(`提交 PR review 失败 (HTTP ${res.status}): ${res.text.slice(0, 300)}`);
}

async function main() {
  const token = process.env.GITHUB_TOKEN || '';
  const repo = process.env.GITHUB_REPOSITORY || '';
  const prNumber = Number(process.env.PR_NUMBER || '0');
  const expectedSha = (process.env.PR_HEAD_SHA || '').trim();
  const ciReportPath = process.env.CI_REPORT_PATH || '';
  const trusted = parseTrustedAuthors(process.env.TRUSTED_AUTHORS);
  const autoMerge = String(process.env.AUTO_MERGE || '').toLowerCase() === 'true';
  const mode = (process.env.REVIEW_MODE || 'ci-only').trim();
  const forceReview = String(process.env.FORCE_REVIEW || '').toLowerCase() === 'true';
  const prCheckoutDir = process.env.PR_CHECKOUT_DIR || process.cwd();

  if (!token || !repo || !prNumber) {
    throw new Error('缺少必要环境变量：GITHUB_TOKEN / GITHUB_REPOSITORY / PR_NUMBER');
  }

  const prRes = await githubRequest(`/repos/${repo}/pulls/${prNumber}`, { token });
  if (!prRes.ok) {
    throw new Error(`拉取 PR #${prNumber} 失败 (HTTP ${prRes.status}): ${prRes.text.slice(0, 300)}`);
  }
  const pr = prRes.json();
  if (pr.state !== 'open' || pr.draft) {
    console.log(`PR #${prNumber} 当前状态为 ${pr.state}${pr.draft ? ' (draft)' : ''}，跳过。`);
    return;
  }

  const headSha = pr.head?.sha || '';
  if (expectedSha && headSha !== expectedSha) {
    console.log(`PR #${prNumber} head SHA 已变化（预期 ${expectedSha}，当前 ${headSha}），跳过旧审查。`);
    return;
  }

  const author = (pr.user?.login || '').toLowerCase();
  if (!trusted.has(author)) {
    console.log(`PR #${prNumber} 作者 ${pr.user?.login} 不在白名单中，静默跳过。`);
    appendSummary(`PR #${prNumber} 作者 \`${pr.user?.login}\` 不在信任白名单中，已跳过自动审查。`);
    return;
  }

  const reviews = await fetchAllReviews(repo, prNumber, token);
  if (!forceReview && shouldSkipReviewedCommit(reviews, headSha)) {
    console.log(`PR #${prNumber} 提交 ${headSha} 已有审查记录，跳过重复审查。`);
    appendSummary(`PR #${prNumber} 提交 \`${headSha.slice(0, 7)}\` 已审查，跳过重复提交。`);
    return;
  }

  const ciReport = ciReportPath && fs.existsSync(ciReportPath)
    ? JSON.parse(fs.readFileSync(ciReportPath, 'utf8'))
    : { ciOk: false, summary: '缺少 CI 报告文件' };

  let reviewResult;
  if (!ciReport.ciOk) {
    reviewResult = buildCiFailureReview(ciReport);
  } else if (mode === 'ci-only') {
    const msg = `PR #${prNumber}（\`${headSha.slice(0, 7)}\`）自动 CI 已全部通过；当前为 \`ci-only\` 模式，等待 Antigravity \`/automation\` 或自托管 \`agy-cli\` / API 审查。`;
    console.log(msg);
    appendSummary(`### 自动审查状态\n\n${msg}`);
    return;
  } else if (mode === 'agy-cli') {
    const prompt = buildReviewPrompt({ pr, ciReport, mode: 'agy-cli' });
    const out = execFileSync('agy', ['-p', prompt, '--output-format', 'json'], {
      cwd: prCheckoutDir,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    reviewResult = parseReviewJson(out);
  } else if (mode === 'api') {
    const diffRes = await githubRequest(`/repos/${repo}/pulls/${prNumber}`, {
      token,
      accept: 'application/vnd.github.v3.diff',
    });
    if (!diffRes.ok) {
      throw new Error(`拉取 PR diff 失败 (HTTP ${diffRes.status}): ${diffRes.text.slice(0, 300)}`);
    }
    const filesRes = await githubRequest(`/repos/${repo}/pulls/${prNumber}/files?per_page=100`, { token });
    const fileList = filesRes.ok ? (filesRes.json() || []).map(f => `${f.status}: ${f.filename} (+${f.additions}/-${f.deletions})`) : [];
    const agentsMd = fs.existsSync('AGENTS.md') ? fs.readFileSync('AGENTS.md', 'utf8') : '';
    const architectureMd = fs.existsSync('docs/architecture.md') ? fs.readFileSync('docs/architecture.md', 'utf8') : '';
    const prompt = buildReviewPrompt({
      pr,
      ciReport,
      diffText: truncateDiffUtf8(diffRes.text),
      fileList,
      agentsMd,
      architectureMd,
      mode: 'api',
    });
    if (process.env.GEMINI_API_KEY) {
      reviewResult = await callGeminiApi({
        apiKey: process.env.GEMINI_API_KEY,
        model: process.env.AI_REVIEW_MODEL,
        prompt,
      });
    } else if (process.env.OPENAI_API_KEY) {
      reviewResult = await callOpenAiApi({
        apiKey: process.env.OPENAI_API_KEY,
        baseUrl: process.env.OPENAI_BASE_URL,
        model: process.env.AI_REVIEW_MODEL,
        prompt,
      });
    } else {
      throw new Error('REVIEW_MODE=api 需要设置 GEMINI_API_KEY 或 OPENAI_API_KEY');
    }
  } else {
    throw new Error(`不支持的 REVIEW_MODE: ${mode}`);
  }

  const { postedEvent, data } = await postReviewWithFallback({
    repo,
    prNumber,
    headSha,
    decision: reviewResult.decision,
    body: reviewResult.body,
    token,
  });
  console.log(`已提交 review: ${postedEvent} (${data?.html_url || 'ok'})`);
  appendSummary(`### 自动审查完成\n\n- PR: #${prNumber}\n- Commit: \`${headSha.slice(0, 7)}\`\n- 结论: **${postedEvent}**\n- Review: ${data?.html_url || '已提交'}`);

  if (postedEvent === 'APPROVE' && ciReport.ciOk && autoMerge) {
    const latestRes = await githubRequest(`/repos/${repo}/pulls/${prNumber}`, { token });
    if (!latestRes.ok) {
      throw new Error(`合并前重新拉取 PR 失败 (HTTP ${latestRes.status})`);
    }
    const latest = latestRes.json();
    if (latest.state !== 'open') {
      console.log(`PR #${prNumber} 已非 open 状态，跳过合并。`);
      return;
    }
    if (latest.head?.sha !== headSha) {
      console.log(`PR #${prNumber} 在审查后有新提交（${latest.head?.sha}），跳过自动合并。`);
      return;
    }
    if (latest.mergeable === false) {
      console.log(`PR #${prNumber} 存在合并冲突，跳过自动合并。`);
      appendSummary('\n⚠️ PR 存在合并冲突，未执行自动合并。');
      return;
    }
    const mergeRes = await githubRequest(`/repos/${repo}/pulls/${prNumber}/merge`, {
      token,
      method: 'PUT',
      body: { sha: headSha, merge_method: 'merge' },
    });
    if (!mergeRes.ok) {
      throw new Error(`自动合并失败 (HTTP ${mergeRes.status}): ${mergeRes.text.slice(0, 300)}`);
    }
    const mergeData = mergeRes.json() || {};
    console.log(`已自动合并 PR #${prNumber}: ${mergeData.sha || 'ok'}`);
    appendSummary(`- 自动合并: ✅ \`${mergeData.sha || 'merged'}\``);
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch(err => {
    console.error(`[ai-pr-review] ${err.message}`);
    process.exitCode = 1;
  });
}
