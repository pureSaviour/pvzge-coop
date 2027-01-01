---
name: auto-pr-review
description: 审查 pureSaviour/pvzge-coop 仓库的 Pull Request，自动执行测试/构建/静态检查、目检新增 PNG 素材、按 PvZGE PvP 规则审阅改动，并决定批准合并或打回。
---

# 自动审查 PR（pureSaviour/pvzge-coop）

在执行定时 `/automation` 或自托管 `agy -p` 审查时，严格按以下 SOP 操作。

## 1. 筛选与去重
- 仓库：`pureSaviour/pvzge-coop`（目标分支 `main`）。
- 仅处理状态为 `OPEN` 且非 `draft` 的 PR。
- **作者白名单**：默认仅自动审查并合并 `pureSaviour`、`cxl151` 的 PR；其他作者的 PR 静默跳过（不自动运行可信凭据、不自动合并）。
- **提交去重**：拉取该 PR 的既有 reviews；若当前 `headRefOid` 已存在非 `PENDING`/`DISMISSED` 的审查记录，跳过重复审查（除非明确要求强制重审）。

## 2. 检出与自动验证
1. 使用 `gh pr checkout <PR_NUMBER>`（或自托管工作流提供的 `pr-checkout` 目录）检出待审代码。
2. 如缺少 `node_modules`，执行 `npm ci`。
3. 依次运行并记录结果：
   - `git diff --check main...HEAD`
   - `npm test`
   - `npm run build`
   - `node scripts/pr-check.mjs --base origin/main`（或 `npm run pr:check`）
4. **PNG 素材目检**（遵循 `AGENTS.md`）：
   - 若 PR 新增或修改了 `mod/assets/**/*.png`，必须确认 `scripts/pr-check.mjs` 的 RGBA 与透明通道检查通过（四角 Alpha 为 0 且存在透明像素）。
   - 同时直接打开图片目检画面，确认符合《植物大战僵尸 2》风格的卡通画法、原创绘制、无白底或棋盘格伪透明背景。

## 3. PvZGE PvP 专项审查清单
对照 `docs/architecture.md`、`docs/interfaces.md` 和改动 diff，重点检查：
- **裁判权威与经济一致性**：指令校验、阳光/脑子/能量扣减、冷却与返还必须由房主助手/裁判统一权威结算，双方不可各自信任本地预测。
- **暂停、重连与跨局状态**：暂停/恢复时间基准一致；重连快照与插值同步完整；退局、加载失败、换局后 HUD/覆层/定时器/事件监听全部清理，不残留到下一局。
- **Cocos 3804 规则**：`mod/src/**/*.js` 中严禁使用 `addComponent(cc.XXX)` 传入类构造函数，必须传字符串类名（如 `addComponent('cc.UIOpacity')`）。`getComponent(cc.XXX)` 允许使用类构造函数。
- **Hook 还原**：使用 `patchMethod` / `patchMethods` 临时覆盖原生方法时，必须在 `finally` 以及取消/退出路径双重恢复原值，避免污染植物方、后续关卡或存档。
- **版本、协议与数据表同步**：修改版本号、助手版本或协议号时，`mod/pack.json`、`helper/src/index.js`、`shared/protocol.js` 与 `README.md`、`docs/architecture.md`、`docs/interfaces.md`、`docs/安装说明.txt` 须同步更新；五张 CSV 经 `buildTables()` 零告警，所有 `texture` 文件存在。
- **异常与边界**：新增实体/召唤物是否明确是否计入进屋判负、常规僵尸流、音乐派对等全局加成；空值与卸载时序是否安全。

## 4. 提交审查结论与合并
- **发现阻断性问题**（CI 失败、逻辑缺陷、同步/清理漏洞、3804 风险、素材不透明或风格违规、版本文档不一致）：
  - 使用 `gh pr review <PR_NUMBER> -R pureSaviour/pvzge-coop --request-changes --body-file <file>` 提交中文审查意见，明确指出文件、行号、风险和修复建议。
  - **不要合并**。
- **全部检查通过且无阻断性问题**：
  - 使用 `gh pr review <PR_NUMBER> -R pureSaviour/pvzge-coop --approve --body-file <file>` 提交中文批准意见，写明核查要点、验证结果及非阻塞小建议。
  - 确认 CI 已通过且无冲突后，使用 `gh pr merge <PR_NUMBER> -R pureSaviour/pvzge-coop --merge` 合并。
  - **注意**：fork 仓库 PR **禁止**传递 `--delete-branch`。
- 若仓库尚未开启 `Allow GitHub Actions to create and approve pull requests` 导致 `APPROVE` 返回 422，改用评论说明原因且**不要**自动合并。

## 5. 收尾清理
- 切回 `main`，同步最新提交，删除本地临时检出分支与 `dist/` 构建产物（以及临时 review 正文文件），确保工作区干净。
- 避免修改无关代码，不打印任何令牌或密钥。
