# PvZGE PvP 对战模组

PvZ Gardendless（0.16.27 / GP-Next 1.6.0）的双人 PvP 模组。一方种植物守家，一方用「脑子」放僵尸进攻。
第一版支持局域网联机；联机助手的传输层已预留 Steam 接口。策划方案见 [docs/design.md](docs/design.md)，玩家安装说明见 [docs/安装说明.txt](docs/安装说明.txt)。

## 目录

| 路径 | 内容 |
|---|---|
| `mod/` | GP-Next JS 模组源码（`src/`）、清单 `pack.json`、数据表 `data/*.csv` |
| `helper/` | 游戏通过文件桥连接联机助手。助手通过 UDP（47801）发现房间，通过点对点 WebSocket（47802）转发对战消息。 |
| `shared/protocol.js` | 模组、助手、机器人共用的消息协议 |
| `tools/probe/` | 第 0 阶段探测模组：导出场景树、内部类、数据和生成能力 |
| `tools/bot-peer.js` | 机器人对手，单机联调用 |
| `test/` | `node --test` 单元/集成测试 |
| `docs/` | 策划方案、GP-Next API 类型声明、从本机 769 个社区关卡提取的僵尸/模块名（`level-scan.json`） |

## 构建与测试

```powershell
npm install
npm test
npm run build
```

`npm run build` 产出 `dist/pvzge.pvp.zip`（模组）、`dist/pvzge.pvp-probe.zip`（探测器）和 `dist/pvp-helper/`（`pvp-helper.exe`，以及备用的 `pvp-helper.cmd`）。

## 单机联调（游戏 + 机器人）

游戏一台电脑只能开一个实例，所以用机器人扮演对手。先运行 `dist/pvp-helper/pvp-helper.exe`，再按需要二选一：

```powershell
node tools/bot-peer.js --side zombie --join 127.0.0.1
```

（在游戏里先建房，并保持植物方。）

```powershell
node tools/bot-peer.js --side plant --host
```

在游戏大厅加入「Bot 的房间」，扮演僵尸方。双方准备后，在游戏内选择世界并点击「开始」。`--world dark` 可预选黑暗时代，`--auto-start` 可跳过选图以便自动化测试。植物方机器人会收集阳光，并优先在受威胁的行进行防守。机器人的草坪规则由脚本模拟。

房主可在选择世界时开启「测试模式」。僵尸和场景道具会立即解锁，消耗和冷却为零，卡组、目标和放置区规则仍会检查。机器人建房时可加 `--test` 自动开启。

```powershell
node tools/bot-peer.js --side plant --host --test
```

植物方机器人独立运行简化草坪，`--test` 解除费用、解锁和冷却限制。国王赐盔、弄臣反弹和僵王机甲需要真实的植物方游戏。单机可让机器人担任僵尸方并指定卡组：

```powershell
node tools/bot-peer.js --side zombie --host --world dark --test --zombies zombossmech_dark --rate 0.1
```

加入这个房间后，在游戏里选择黑暗时代和植物卡组。机器人每 10 秒发送一次巨龙驾驭者的放置请求。可用逗号分隔的 ID 指定最多八张卡。

13 个世界的候选卡组各有一张原版首领卡。功夫世界使用气功教主。普通对局的首领卡暂定消耗 600 脑子，开局 240 秒解锁，冷却 120 秒。类型和数值可在 [僵尸配置表](mod/data/zombies.csv) 中调整。

## 实现与验收

- [架构文档](docs/architecture.md)说明模块结构、两端权威归属、同步过程和断线恢复。
- [接口文档](docs/interfaces.md)记录连接协议、报文结构、GP-Next 原生适配和道具扩展契约。

已完成功能、各版本的验收状态和待验证项目见 [SUMMARY.md](SUMMARY.md)。

探测导出在 `log/`（v1：世界地图与关卡；v2：函数源码、CSP、文件读写、菜单按钮）。
