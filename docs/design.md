# PvZGE 双人 PvP 联机模组 —— 策划与实现方案

## Context

目标：基于 PvZ Gardendless（Nest/Steam 桌面版 0.16.27，内置 GP-Next 1.5.5）做一个 JS 模组：主菜单左上角功能菜单新增「PvP 对战」入口，两名玩家一方种植物、一方放僵尸。第一版只做局域网，结构上为以后接 Steam SDK 预留。

已确认的环境与限制：
- 游戏是 Tauri + WebView2 包装的 Cocos Creator 3.8.4 网页游戏，资源打包压缩在 exe 内（`D:\ruanj\steam\steamapps\common\pvzge-0.16.27\`）。模组跑在浏览器页面里，**没有 Node，不能开端口**。
- GP-Next 公开 API 没有：主菜单加按钮、启动关卡、自定义 HUD、网络。但已装的「光源」模组证明可行的路子：`ctx.unsafe.engine.getCc()` 拿到 `cc`，`cc.js.getClassByName('LevelController' | 'CharacterManager' | 'UIInGame' | 'Plant' …)`、`cc.find('Canvas/FrontYard')` 访问内部；UI 用 DOM 覆盖层（shadow root）。
- 可用公开 API：`ctx.spawns.spawn({kind:'zombie'|'plant', type, at:{laneIndex,columnIndex}})`、`ctx.entities.list/watch/watchDeath/describe`、`ctx.board`、`ctx.clock.onTick`、`ctx.player.setSun`、`ctx.levels.mutateDefinition`、`ctx.game.sessions.watch`、`ctx.files.own()`。
- Tauri 带 single-instance 插件，**一台电脑只能开一个游戏实例**，联调需要两台局域网电脑或「机器人对手」脚本。

已和你确认的决策：配套联机助手程序 / 主机权威 + 快照校正 / 胜负 = 僵尸进屋或植物守满时长。

---

## 一、玩法策划

### 1. 流程
1. 主菜单左上角功能菜单 →「PvP 对战」。
2. **选择联机方式**：局域网（可用）/ Steam（灰显，"即将支持"）。检测不到联机助手时提示启动 `pvp-helper.exe`。
3. **大厅**：创建房间（填房间名）/ 房间列表（局域网自动发现）/ 手动输入 IP。
4. **房间**：显示双方昵称、阵营（植物/僵尸，房主可一键互换）、延迟。双方点「准备」。
5. 双方都准备 → 进入 **选择世界** 页：房主选世界，客人实时看到房主的选择；房主点「开始」。
6. **选卡**：植物方用游戏原生选卡界面；僵尸方用模组的选卡面板，只能选当前世界的僵尸（来自 CSV），上限 8 张；双方都确认后开局。
7. **对局** → **结算页**（胜方、用时、击杀数）→ 回到房间，可再来一局。

### 2. 对局规则（默认值全部可在 CSV 中按世界覆盖）
| 项 | 默认 |
|---|---|
| 场地 | 所选世界标准 5×9 草坪、该世界环境机制（如黑暗、潮汐），无原生出怪波次 |
| 植物方 | 原生玩法：初始阳光 150、天降阳光、向日葵、能量豆、冷却；可种第 1–8 列 |
| 僵尸方放置区 | "底线及以后"：第 9 列及其右侧场外出生区，按行点击放置 |
| 脑子 | 初始 150；增长速度 `r(t) = min(r_max, r0 + a·t)`，r0 = 2.5/秒，a = 0.5/秒每分钟，r_max = 10/秒。8 分钟总共约 2300 脑子 |
| 僵尸卡 | 每张卡有脑子花费、冷却、解锁时间（开局 N 秒后才能用，防止开局速推） |
| 割草机 | 每行 1 台，保留 |
| 胜负 | 任一僵尸进屋 → 僵尸方胜；植物方守满 8 分钟 → 植物方胜（顶部倒计时条） |
| 断线 | 30 秒内可重连，超时判断线方负 |

### 3. 场景道具与场景资源
- 所有世界共用一个资源 id `scene_energy`，每个世界有自己的名称和图标：黑暗世界 =「魔力」，侏罗纪 =「野性」。不配置的世界不显示这一栏。
- 获取：僵尸击杀植物（按植物阳光价值 × 系数，默认 0.2）、推掉割草机（+25）、每 30 秒被动 +5。上限默认 200。
- 第一版道具：
  - **侏罗纪 dino**：在某行召唤恐龙（迅猛龙、剑龙、翼龙、霸王龙、甲龙），消耗野性。
  - **黑暗 dark**：在某格投放药水，消耗魔力。具体药水种类在第 0 阶段读出游戏数据后定。
- 其他世界（如埃及墓碑、冰河冰块）以后只需要往 CSV 加行和写一个道具效果处理器即可扩展。

### 4. 数据文件（CSV，UTF-8，带表头，`#` 开头为注释）
- `data/zombies.csv`：`world,zombie_id,brain_cost,cooldown_s,unlock_s,order,enabled`
  例：`egypt,tutorial,50,5,0,1,1` / `egypt,mummy_armor2,125,12,60,3,1` / `egypt,egypt_gargantuar,350,40,240,9,1`
- `data/scene_resources.csv`：`world,resource_id,name_zh,name_en,icon,start,max,passive_per_30s,kill_plant_ratio,mower_bonus`
- `data/scene_items.csv`：`world,item_id,name_zh,icon,cost,cooldown_s,target(lane|cell),handler,entity_type`
- `data/rules.csv`：`world,sun_start,brain_start,brain_r0,brain_accel,brain_rmax,match_s,plant_max_col,zombie_min_col,lawnmower,stage`（`world=*` 一行是全局默认值）
- 第一版填写全部世界的僵尸表，内容是按 `<世界>_<类型>` 命名从游戏数据里导出的僵尸列表，加上我按阳光价值给的初始平衡数值，你之后可直接改表。
- 开局时房主把数据的哈希发给对方；两边数据不一致就拒绝开局并提示。

---

## 二、技术方案

### 1. 组成
```
D:\AI\WorkSpace\pvzge_coop\
  mod/                 GP-Next 模组（uuid: pvzge.pvp）
    pack.json          apiVersion 2, requiredGpNextFeatures ["runtime.jsModding"], gpNext 1.5.5
    data/*.csv
    src/
      main.js          setup(ctx)：取 cc、加载 CSV、挂菜单入口
      net/             transport.js（统一接口）、helperClient.js（连 ws://127.0.0.1:47800）、protocol.js
      ui/              overlay.js（shadow-root DOM 层）、menuEntry.js、lobby.js、room.js、worldSelect.js、zombieBank.js、hud.js、result.js
      match/           level.js（生成并启动关卡）、authority.js、replica.js、economy.js、sceneItems/（dino.js、dark.js）、winLose.js
      data/            csv.js、tables.js
  helper/              联机助手 Node + ws，打包成 pvp-helper.exe
    src/index.js       本地 WS 服务 127.0.0.1:47800，供模组连接
    src/transports/lan.js    UDP 47801 广播/发现房间 + TCP(WebSocket) 47802 点对点
    src/transports/steam.js  预留接口（listRooms/host/join/send/close），以后接 steamworks
  tools/probe/         第 0 阶段探测模组
  tools/bot-peer.js    机器人对手：模拟另一名玩家走协议，单机联调用
  scripts/build.mjs    esbuild 打包 src → mod/scripts/main.js，并打 zip
```
联机助手只负责发现房间和转发消息，不含游戏逻辑，所以以后加 Steam 只需在助手里加一个传输层，模组不用改。

### 2. 同步模型：植物方权威
- **权威端固定为植物方**（与谁建房无关）。原生的阳光、能量豆、选卡、冷却、伤害都在植物方的游戏里正常运行，改动最少。僵尸方的游戏是一个"镜像"：只渲染画面，并提供僵尸放置界面。
- 僵尸方操作 → 发 `placeZombie{zombieId,lane,col}` / `useItem{itemId,lane,col}` 给权威端 → 权威端校验脑子、冷却、解锁、放置区 → `ctx.spawns.spawn` → 广播 `spawned{netId,kind,type,lane,col}`。
- 权威端用 `entities.watch({kind:'plant'})` 捕捉种植/铲除，用 `watchDeath` 捕捉死亡，都即时广播。
- **快照校正**：每 250ms 广播一次 `{netId,kind,type,lane,col,x,health,alive}`。镜像端缺的补生成、多的删掉、血量直接写，位置偏差超过阈值就拉回。子弹和特效不同步，由本地模拟。
- 经济（脑子、场景资源、倒计时）只在权威端计算，跟着快照下发。
- 镜像端：隐藏原生种子栏、禁止收集阳光、关闭自身判负，胜负只以权威端为准。

### 3. 关键实现点
- **菜单入口**：进入主菜单场景时，在场景树里找到左上角功能菜单节点，克隆其中一个按钮，改成"PvP"图标和文字，并绑定打开大厅。找不到节点时，退回到在同一位置悬浮一个 DOM 按钮。
- **大厅、房间、选世界、选卡、HUD、结算**：全部用 DOM 覆盖层（参考「光源」模组的 shadow root 写法），对局中的 HUD 包括脑子条、场景资源条、僵尸卡栏和倒计时。
- **僵尸放置输入**：在游戏画布上加一层透明的点击层，通过草坪节点和相机做坐标换算得到行/列（跟 `ctx.board.getCell` 对照校验），放置区高亮显示。
- **启动对局**：按所选世界生成一份关卡 JSON（该世界的 Stage 模块、植物选卡 SeedBank、没有出怪波次），走游戏"游玩本地关卡"的内部入口启动。具体调用在第 0 阶段探测确定。
- **胜负**：hook 原生的失败流程（僵尸进屋）→ 僵尸方胜；倒计时结束时调用内部胜利流程 → 植物方胜。
- **恐龙/药水**：`dinosaur` 不在 `spawns` 支持的 kind 里，要用内部类生成，在第 0 阶段确认生成方式。

### 4. 主要风险（第 0 阶段先验证）
| 风险 | 验证 | 退路 |
|---|---|---|
| WebView 的 CSP 拦截 `ws://127.0.0.1` | 探测模组里试连 | 换成 `http://127.0.0.1` 轮询，或经 GP-Next/Tauri 已开放的通道 |
| 找不到启动自定义关卡的内部入口 | 探测"游玩本地关卡"的调用链 | 改为 `levels.mutateDefinition` 改写一个现成关卡后进入 |
| 第 9 列以外不能 spawn | 试 `columnIndex` 9/10 | 在第 9 列生成后再把节点平移到场外 |
| 恐龙/药水无法程序化生成 | 查内部类 | 道具先只做 dino 中能生成的子集 |

---

## 三、实施阶段
0. **探测（1 个探测模组）**：导出主菜单场景树、`LevelController` / `UIInGame` / `SeedBank` 等类的方法列表、"本地关卡"启动链、WS 连通性、spawn 能力与可用列、恐龙和药水类型、各世界僵尸列表。需要你在游戏里装上探测模组跑一次，把导出的 JSON 发给我。另外可选下载官方数据参考包 `game-json-0.15.0.zip`，届时会先征求你同意。
1. **联机基础**：助手（发现/建房/加入/转发/心跳）、模组传输层、菜单入口、联机方式 → 大厅 → 房间 → 准备 → 选世界同步。
2. **对局核心**：CSV 加载、关卡生成与启动、权威/镜像同步、僵尸卡栏与放置、脑子经济、倒计时、胜负与结算。
3. **场景道具**：场景资源框架 + 侏罗纪恐龙 + 黑暗药水。
4. **打磨**：断线重连、超时判负、数据哈希校验、平衡表初版、安装说明。

## 四、验证
- 单元测试（`node --test`）：CSV 解析、脑子增长曲线、协议编解码、权威端校验（脑子不足、冷却中、放置区非法）。
- 助手：两个助手进程在同一台机器上互相发现并转发消息。
- 单机联调：游戏 + 本地助手 + `bot-peer.js` 扮演对手（分别测扮植物方和扮僵尸方），检查菜单入口、大厅流程、开局、放置、快照校正、胜负。
- 最终端到端：两台局域网电脑各开游戏和助手，完整打一局（僵尸进屋和守满时长两种结局都测），并测一次断线重连。
