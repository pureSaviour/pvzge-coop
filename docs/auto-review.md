# 自动 PR 审查配置说明

本仓库已配置两层自动审查机制：**GitHub Actions 自动 CI（`PR CI`）** + **AI 审查执行器（`PR Auto Review`）**。

## 为什么不在 GitHub 托管机里直接放个人 OAuth 令牌？

按照 Antigravity 服务条款与架构限制，个人订阅的 OAuth 凭据不能提取并写入 GitHub Secrets 放到 `ubuntu-latest` 托管机里复用。因此本仓库提供以下 **3 种合规方案**，按需任选一种即可：

---

## 方案 1：Antigravity 云端 `/automation`（推荐，零自建主机，使用订阅额度）

适合不想常开机器的场景。GitHub Actions 会先自动运行 `PR CI`（测试、构建、格式、静态检查）；若 CI 失败，`PR Auto Review` 会**自动打回（`REQUEST_CHANGES`）**。对于 CI 已通过的 PR，在 Antigravity 网页/桌面端配置定时 `/automation` 任务，使用你的订阅额度执行代码与 PNG 视觉审查、批准并合并。

可直接复制以下提示词到 `/automation`：

```text
请严格遵循仓库 `pureSaviour/pvzge-coop` 中的 `.agents/skills/auto-pr-review/SKILL.md` 与 `AGENTS.md`，巡检所有状态为 OPEN 且非 draft 的 Pull Request：
1. 仅处理白名单作者（`pureSaviour`、`cxl151`）的 PR；若当前 `headRefOid` 已有审查记录则跳过。
2. 等待或核实该提交的 `PR CI` 已全部通过；若失败则直接 `REQUEST_CHANGES`。
3. 检出 PR 分支，执行 `npm test`、`npm run build`、`git diff --check main...HEAD`、`npm run pr:check`，并对新增/修改的 `mod/assets/**/*.png` 目检画面与透明通道。
4. 对照 PvZGE PvP 专项清单审查代码后，自行决定 `APPROVE`（通过后使用 `gh pr merge --merge` 合并，fork PR 不要加 `--delete-branch`）或 `REQUEST_CHANGES`。
5. 完成后切回 `main`，清理临时分支与 `dist/`。
```

---

## 方案 2：自托管 GitHub Actions Runner + 官方 `agy -p`（事件驱动，使用订阅额度）

如果你有一台可长期在线且已登录官方 `agy` CLI 的机器（单账号直接使用官方未修改的 `agy -p`，不做第三方代理或账号轮换），可实现 PR 创建/更新后自动触发：

1. 在仓库 `Settings → Actions → Runners` 添加 self-hosted runner，并为其添加标签 **`agy-reviewer`**。
2. 确保该 runner 运行用户已安装并登录官方 `agy` CLI，且装有 Node.js 22。
3. 在仓库 `Settings → Secrets and variables → Actions → Variables` 中新增变量：
   - `AUTO_REVIEW_RUNNER` = `self-hosted-agy`

启用后，当白名单作者的 PR 通过 `PR CI` 时，工作流会自动在 `[self-hosted, agy-reviewer]` 上检出 `main` 的可信脚本和待审 `pr-checkout` 目录，调用 `agy -p` 按 `.agents/skills/auto-pr-review/SKILL.md` 审查、评论并在批准后自动合并。

---

## 方案 3：可选云端 API 兜底（按量计费）

若希望完全在 GitHub 托管 `ubuntu-latest` 上事件驱动完成 AI 审查，可在 `Settings → Secrets and variables → Actions → Secrets` 中配置以下任意一个密钥：

- `GEMINI_API_KEY`（默认模型 `gemini-2.5-pro`，可通过变量 `AI_REVIEW_MODEL` 覆盖）
- 或 `OPENAI_API_KEY`（默认模型 `gpt-4.1`，可通过变量 `OPENAI_BASE_URL` 与 `AI_REVIEW_MODEL` 覆盖）

未配置上述变量/密钥时，仓库默认运行在 `ci-only` 模式：CI 失败自动打回，CI 通过则在 Actions 摘要中提示等待 `/automation` 审查。

---

## 安全与仓库变量说明

- **信任作者白名单**：默认 `pureSaviour,cxl151`，可通过仓库变量 `AUTO_REVIEW_TRUSTED_AUTHORS` 调整（逗号分隔）。非白名单作者的 PR 仅运行只读无密钥的 `PR CI`，不会执行任何带写权限或凭据的自动审查/合并。
- **自动合并开关**：默认开启（`true`），可通过仓库变量 `AUTO_MERGE_ENABLED` 设为 `false` 关闭自动合并（仅评论/批准）。
- **Approve 权限**：自动批准与合并需在 `Settings → Actions → General → Workflow permissions` 开启 **Allow GitHub Actions to create and approve pull requests**。未开启时，`scripts/ai-pr-review.mjs` 会自动降级为 `COMMENT` 评论并跳过自动合并，不会报错中断。
- **本地静态检查**：随时可运行 `npm run pr:check`（或 `node scripts/pr-check.mjs --base origin/main`），检查 PNG RGBA 透明通道、Cocos 3804 `addComponent` 调用、版本/协议/文档同步及五张 CSV 与贴图完整性。
- **手动触发审查**：在 Actions 页面手动运行 `PR Auto Review`，填入 `pr_number`（可选勾选 `force` 强制重审当前提交）。
