# PvZGE PvP 接口文档

模组 **0.4.22**，PVZGE **0.16.27**，GP-Next 模组 API **2**，联机协议 **2**。模组与助手须使用同一联机协议。包清单声明 GP-Next 最低版本 **1.5.5**，前次桌面实机环境为 **1.6.0**。 [架构文档](architecture.md) · [模组清单](../mod/pack.json) · [共享协议源码](../shared/protocol.js)

## 1. 连接与消息封装

| 接口 | 位置 | 用途 |
| --- | --- | --- |
| 桌面 JSONL 文件桥 | `%APPDATA%\com.pvzge.game\gp-next\mod-data\pvzge.pvp\bridge\` | `to-helper.jsonl` 由模组追加，`to-mod.jsonl` 由助手追加，每行一个 JSON 对象。模组开新连接时清空信箱，助手跟随文件偏移。每 `2 s` 双向写 `{"t":"beat"}`，静默超过 `25 s` 判连接丢失。默认模组每 `30 ms`、助手每 `20 ms` 轮询。 |
| 本地 HTTP 与 WebSocket | `127.0.0.1:47800` | 浏览器测试台和机器人通过 WebSocket 使用相同控制包。`GET /status` 返回 `ok`、`helperVersion`、`protocol`、`modConnected`、`modLink`、`bridgeDir`、`peer`、`addresses`。开发探针通过 `POST /probe` 保存诊断导出。 |
| 局域网发现 | UDP `47801`，组播 `239.255.80.86`，另发广播 | 建房时每 `1 s` 公告 `app`、`protocol`、`id`、`name`、`hostName`、`port`、`players`、`meta`。房间从 UDP 源地址获得 `address`，最后一次公告超过 `3500 ms` 后由定期清理移除。 |
| 助手对助手 | TCP WebSocket，默认 `47802` | 房主监听，同房接入一位客人。仅传内层对战 JSON；连接层每 `2 s` 检查并发 Ping，超过 `6 s` 无 Pong 终止。 |

调试两类消息时，用顶层字段判断层级。本机模组发 `{ "t": "send", "data": { "k": "…" } }`，对方助手收到内层 `{ "k": "…" }` 后交给它的模组 `{ "t": "peer", "data": { "k": "…" } }`。`t` 是本机控制协议，`k` 是双方模组的房间与对局协议。解析器接受 JSON 对象，并限制输入长度，助手 WebSocket 上限为 `1 MiB`。 [模组连接](../mod/src/net/helperClient.js) · [文件桥](../mod/src/net/fileBridge.js) · [助手入口](../helper/src/index.js) · [UDP 和 WebSocket](../helper/src/lan.js)

### 本机控制包 `C`

| `t` | 方向 | 主要字段与行为 |
| --- | --- | --- |
| `hello` | 模组 → 助手 | `name, protocol`，建立模组侧会话。 |
| `welcome` | 助手 → 模组 | `helperVersion, protocol, transports, addresses`。`transports` 当前为 `{lan: true, steam: false}`。 |
| `host` / `hosting` | 请求 / 响应 | 请求携带 `transport: 'lan', room: {name, hostName, meta}`。响应携带 `port, addresses, roomId`。 |
| `discover` / `rooms` | 请求 / 响应或自动推送 | 模组发送 `{transport: 'lan', on: true}` 请求列表。助手返回 `rooms`，每项为 `{id, name, hostName, address, port, players, meta}`。 |
| `join` / `peerOpen` | 请求 / 连接通知 | `join` 携带 `transport: 'lan', address, port`。连接建立后分别收到 `role: 'host' \| 'guest', remote`，已存在的连接也可能带 `resumed: true`。 |
| `send` / `peer` | 模组 → 本机助手 / 对方助手 → 对方模组 | `data` 为内层消息对象。 |
| `leave` / `unhost` | 模组 → 助手 | 离开对端连接或停止建房公告。 |
| `peerClose` / `error` | 助手 → 模组 | 掉线带 `reason`。错误带 `code, message`，可附触发请求的 `for`。 |

## 2. 房间与对局协议 `M`

`host` 和 `guest` 表示房间角色。`plant` 和 `zombie` 表示对局阵营。植物方发送权威战斗数据。每条对局消息都携带 `matchId`。经过兼容握手后，只有 ID 与本局一致的对局消息才会转交对局控制器。权威端的快照与场上事件共用递增的 `frame`，`at` 表示记录消息时的权威对局秒数。 [房间状态机](../mod/src/net/session.js) · [对局分派](../mod/src/game/match.js)

### 房间消息

| `k` | 方向 | 字段与约定 |
| --- | --- | --- |
| `hello` | 双向 | `name, modVersion, protocol, dataHash, testModeSupported, matchId`。`matchId` 初次连接时可为 `null`。开局兼容门槛取 `protocol` 和 `dataHash`，`modVersion` 供诊断等用途。 |
| `room` | 房主 → 客人 | `room` 含 `name, phase, hostSide, ready, names, world, matchId, result, testMode, guestChoosesWorld`。`ready` 与 `names` 分别含 `host`、`guest`，`phase` 为 `room`、`world`、`match`、`result`。 |
| `ready` / `swap` | 客人 → 房主 | `ready` 带布尔值 `ready`。`swap` 请求交换阵营，无业务字段。 |
| `world` | 受委托的客人 → 房主 | 可带 `world`、`testMode` 或 `start: true`。房主在 `world` 阶段验证世界可用并应用选择。 |
| `start` | 房主 → 客人 | `matchId, world, hostSide, testMode`，重连可带 `resume: true`。此消息触发进入关卡和选卡阶段。 |
| `back` / `leave` | 客人 → 房主 / 双向 | `back` 请求退出结算回到房间，`leave` 通知离开。 |
| `ping` / `pong` | 双向 | `ts` 为发送端 `Date.now()`，回传同一个 `ts` 测量往返时间。它与助手的 WebSocket 心跳各自运行。 |

`dataHash` 按 `rules → zombies → resources → items → itemOptions` 顺序计算，对原始 CSV 去掉 `\r` 后使用 FNV-1a，输出 8 位十六进制。改动空格或注释也可能改变结果。 [数据表加载与校验](../mod/src/data/tables.js)

### 对局消息

| `k` | 方向 | 字段与约定 |
| --- | --- | --- |
| `loadout` | 僵尸方 → 植物方 | `zombies: string[]`、`items: string[]`，ID 来自所选世界。权威忽略未知或禁用的卡，僵尸列表最多取前八项。 |
| `begin` | 植物方 → 僵尸方 | `econ, matchS`，表示植物关卡运行且权威端已拿到卡组。`snap.ready` 也可以使副本进入运行态。`begin` 和 `snap` 的 `botLawn` 标记植物方简化机器人。 |
| `cmd` | 僵尸方 → 植物方 | `seq, op, id, lane, col, option?`。`op` 由客户端发 `placeZombie`、`useItem` 或 `surrender`。权威端对 `surrender` 单独处理，其他请求依卡 ID 的类型分派。 |
| `ack` | 植物方 → 僵尸方 | `seq, ok, reason, econ`，`reason` 成功时为 `null`。本局同一 `seq` 共享执行结果，回执附当前经济状态。客户端等待 `4 s` 后标记为待确认，重连时用原序号补发。 |
| `spawned` | 植物方 → 僵尸方 | `e: EntityTuple`，尽快生成新对象的镜像。 |
| `animation` | 植物方 → 僵尸方 | `id, animation: AnimationFrame`，原生骨骼动作开始。 |
| `moved` | 植物方 → 僵尸方 | `ents: EntityTuple[]`，在事件时间应用不连续位移，目前用于沙尘暴逐格移动。 |
| `impact` | 植物方 → 僵尸方 | `e: EntityTuple`，受支持的投射物直击僵尸后，使用此实体帧播放命中反馈并校正血量。 |
| `removed` | 植物方 → 僵尸方 | `id` 必填。可带 `effect: 'burn' \| 'smash' \| 'mower'`、攻击者生命 ID `source`、`position: [lane, boardX]`。烧和砸的 `position` 是攻击者位置，小推车的 `position` 是被撞的僵尸位置，并可带 `mower: [boardX, moving]` 及原生 `direction`。 |
| `item` | 植物方 → 僵尸方 | 恐龙 `{handler: 'dino', type, lane}`，沙尘暴 `{handler: 'sandstorm', lane, from, to, seconds}`，海盗炮 `{handler: 'bombardment', cells: [lane, col][]}`。表示一次视觉事件。 |
| `snap` | 植物方 → 僵尸方 | `baseline, ready, econ, ents, sceneItems, mowers, mowerFrames, sunDrops`，约每 `250 ms` 发送一份。重连时 `baseline: true` 用于重新建立镜像和播放时钟。 |
| `end` | 植物方 → 僵尸方 | `winner: 'plant' \| 'zombie', reason, t, stats`。当前原因包括 `timer`、`house`、`native`、`surrender`、`left`、`disconnect`。植物方保留终局，在同一局重连时补发。 |

### 放置坐标、回执和经济字段

- `lane` 和 `col` 从零开始，草坪 `lane=0–4`、`col=0–8`。僵尸方指令允许在 `zombie_min_col` 至 `10` 之间点放，权威实际调用原生生成时钳到 `8`。道具目标 `lane` 只需行，`cell` 需行列且列不得小于 `min_col`，`none` 可让行列为 `null`。`option` 是选项 ID 字符串，如 `"5"` 表示增加五列迷雾。已有覆盖加上这次增量超过五列时，回执返回 `fog-limit`。
- `econ` 含 `testMode`、已用秒数 `t`、脑子 `brains`、每秒脑子 `rate`、场景资源 `energy`、剩余秒数 `timeLeft`、各卡剩余冷却 `cd`，以及可选的 `remaining`。`remaining` 记一次激活后还能放多少次。冷却键默认用卡 ID，独立选项冷却用 `itemId:optionId`，如 `dinosaur:raptor`。
- 常见拒绝原因包括 `unknown-card`、`bad-option`、`bad-lane`、`bad-column`、`outside-zone`、`not-running`、`match-over`、`locked`、`cooldown`、`brains`、`energy`、`busy`、`occupied`、`no-target`、`unsupported`、`spawn-failed`。客户端在连接不可用时返回 `disconnected`，已发送但未收到回执时返回 `unconfirmed`。

以下示例为 JSONL 格式。第一行是僵尸方送给助手的请求，后两行是该方从本机助手收到的生成与成功回执，使用埃及铁桶木乃伊。

```jsonl
{"t":"send","data":{"k":"cmd","matchId":"m1","seq":7,"op":"placeZombie","id":"mummy_armor2","lane":3,"col":8}}
{"t":"peer","data":{"k":"spawned","matchId":"m1","frame":132,"at":31.4,"e":["z:4","zombie","mummy_armor2",3,8,null,null,8,"idle"]}}
{"t":"peer","data":{"k":"ack","matchId":"m1","seq":7,"ok":true,"reason":null,"econ":{"testMode":false,"t":31.4,"brains":145,"rate":2.76,"energy":1,"timeLeft":449,"cd":{"mummy_armor2":12}}}}
```

规则见 [权威执行器](../mod/src/game/authority.js) · [经济状态](../mod/src/match/economy.js) · [副本命令实现](../mod/src/game/replica.js)。

## 3. 快照和事件的数据结构

### `EntityTuple`

```ts
type AnimationFrame = [name: string, instanceId: number, playTimes: number | null, progress: number, speed?: number | null];
type PotionsFrame = [speedLevel: number, toughnessLevel: number, invisible: boolean];
type EntityTuple = [
  id: string, kind: string, type: string, lane: number | null, col: number | null,
  x: number | null, hp: number | null,
  boardX?: number, pose?: 'walk' | 'eat' | 'idle' | null,
  animation?: AnimationFrame | null, ignited?: boolean | null,
  haveImp?: boolean | null, potions?: PotionsFrame | null, knightHp?: number | null,
  elevation?: number | null, facing?: -1 | 1 | null,
];
```

- `kind` 在现行快照中为 `plant`、`zombie` 或 `tomb`。药水使用 `plant`，防具随僵尸的原生类型创建。`type` 为游戏内部类型 ID，僵尸 `id` 则为当前对局内的单次生命 ID `z:<序号>`。植物和墓碑使用权威端实体 ID，墓碑池补齐项可用 `tomb:<节点 UUID>`。
- `x` 是实体快照报告的 X 坐标，`hp` 为本体加防具的总当前血量，两者保留 1 位小数，缺失用 `null`。`boardX` 为连续草坪坐标，从同行首格中心算起，以格宽为 1，最多 3 位小数。副本优先使用 `boardX`，旧帧可回退到 `col`。
- 前七项固定。存在有限的 `boardX` 才会附 `boardX, pose`。有附加动画或状态时依序附加后续项，其中缺位使用 `null`，避免移位。`animation.progress` 为采样时的归一化进度（`0–1`），供副本起播和校正同一动作的进度。副本根据 `instanceId` 区分同名动作的连续实例。`ignited` 表示火把点燃，`haveImp` 表示巨人仍持有小鬼，`potions` 为药水等级与隐形标志。
- `knightHp` 是黑暗时代骑士头盔的剩余耐久。正数表示已装备，零表示没有头盔。旧版本或简化机器人可以省略该字段。僵尸方使用原生护甲预制体应用该状态，再校正身体生命值。
- `elevation` 以一行高度为单位，正值表示离地，负值表示低于地面。`facing` 是原生水平缩放的符号。缺少这两项时保留既有的原生表现。`animation.speed` 包含骨骼显示和动作实例各自的速度倍率。

编码与消费见 [打包与解包](../shared/protocol.js) · [原生僵尸帧](../mod/src/game/engine.js) · [镜像校正](../mod/src/game/replica.js)。

### 快照扩展字段与单次撞击

| 字段 | 结构 | 语义 |
| --- | --- | --- |
| `ready` | `boolean` | 权威端卡组就绪，用作 `begin` 的补充入口。 |
| `ents` | `EntityTuple[]` | 当前存活集合。副本按 ID 对齐，明确死亡的生命 ID 不再参与镜像。 |
| `sceneItems.fog` | `[lane, col, secondsOrNull][]` | 当前被 PvP 迷雾覆盖的格子，`null` 表示无限时长。空数组表示撤去当前覆盖。 |
| `sceneItems.storms` | 沙尘暴 `item` 消息数组 | 仍在播放的沙尘暴，沿用各自的 `frame` 和 `at`。 |
| `mowers` | `boolean[] \| null`，通常 5 项 | `true` 表示该行仍有待命小推车。`false` 表示没有待命车，可能已发车或退场。 |
| `mowerFrames` | `([boardX, moving] \| null)[]`，5 项，可省略 | 按行记录已经激活、还未退场的推车。单行 `null` 和 `mowers[lane]` 结合判断当前显示状态。完全缺少该字段时，副本可用旧的待命布尔位触发视觉发车。 |
| `sunDrops` | `[id, column, lane, height, value, mode?, scale?][]`，可省略 | `id` 是本局阳光序号。`column` 与 `lane` 为可带小数的格坐标，`height` 以一行高度为单位。`mode` 为原生模式，`scale` 是可选 `[scaleX, scaleY]`。副本支持原生面值 `5/25/50/75`。缺字段表示本帧未提供阳光数据，空数组表示当前没有阳光。 |

快照中标出有一份在空中的 50 点阳光和第四行的移动小推车。随后同一行一次独立的碰撞事件只移除 `z:4`。

```jsonl
{"k":"snap","matchId":"m1","frame":189,"at":44.8,"ready":true,"econ":{"testMode":false,"t":44.8,"brains":188,"rate":2.87,"energy":2,"timeLeft":436,"cd":{}},"ents":[["z:4","zombie","mummy_armor2",3,0,null,null,0.45,"walk"]],"sceneItems":{},"mowers":[true,true,true,false,true],"mowerFrames":[null,null,null,[-0.35,true],null],"sunDrops":[[3,4,1,1.5,50,null,[0.42,0.42]]]}
{"k":"removed","matchId":"m1","frame":190,"at":44.95,"id":"z:4","effect":"mower","position":[3,0.45],"mower":[0.12,true],"direction":true}
```

太阳面值、模式和坐标见 [阳光适配](../mod/src/game/nativeSun.js)。小推车帧和撞击来源见 [小推车适配](../mod/src/game/nativeMowers.js)。

## 4. PVZGE / GP-Next 适配接口

### GP-Next 上下文 `ctx`

| 项目实际调用 | 用途 |
| --- | --- |
| `files.own().readText(path)`、`settings.defineSchema(schema)`、`settings.get(key)` | 读模组内 CSV、加载玩家昵称。贴图也经模组文件 API 读取。 |
| `zombies.listTypeEntries()`、`plants.getProps(type)` | 启动时校验僵尸 ID 及别名，植物死亡时查阳光价格用于场景能量奖励。 |
| `spawns.spawn({kind, type, at: {laneIndex, columnIndex}})` | 生成副本、药水和备用生成。成功时返回 `entities`，失败时可读取 `reason`。 |
| `entities.list(query)`、`listInCell(lane, col, query)`、`watch(query, fn, options)`、`watchDeath(fn)` | 查询当前存活对象、检查目标格，订阅植物、墓碑增删和原生死亡。 |
| `EntityHandle.snapshot/isAlive/damage/heal/eliminate/moveToCell` | 采样、调整副本和备用格移动。读血量使用 `health.totalCurrent`，扣血通过 `{flash: false, armorProtection: true}`。 |
| `levels.onLevelLoaded(fn)`、`game.getState()`、`game.watchState(fn, options)` | 识别关卡载入、运行和原生胜负。 |
| `clock.onTick(fn)`、`runtime.setInterval(fn, ms)`、`runtime.onDispose(cleanup)` | 用游戏时间驱动经济和插值，用定时器持续发快照，卸载时释放监听。 |
| `player.setSun(value)`、`player.setPlantFood(value)` | 植物方设置初始阳光。僵尸方借用同一原生界面，显示脑子和场景资源。 |
| `controls.definePanel(...)`、`ui.toast(...)`、`log.info/warn(...)` | 大厅和诊断入口、状态提示和日志。 |

完整类型以 [仓库保存的 GP-Next 声明](gp-next-api.d.ts) 为准。它与此处描述的模组内部方法分开维护。

### 项目内部适配器 `createEngine(ctx, log)`

这些方法是当前模组内部约定。`engine.init()` 优先从 `ctx.unsafe.engine.getCc()` 获取 Cocos，再尝试 `System.import('cc')`。适配器按当前游戏版本查找原生类、`System` 模块和对象池。可选方法应检查能力，释放订阅并恢复被覆盖的原生方法。 [适配器源码](../mod/src/game/engine.js)

| 内部接口 | 原生入口与调用约定 |
| --- | --- |
| `startCustomLevel(objects)` | 借用 `KeyListener.GoToGame` 和原生关卡数据入口。返回 `{ok, reason?, warning?}`。底层调用抛错时可能已启动，`LevelLauncher` 继续等待关卡就绪。 |
| `gridRects()`、`screenToCell(x, y, rects?)` | 用 `Square.getSquareWorldPosition` 和草坪相机计算可点格子，返回 `{laneIndex, columnIndex}` 或 `null`。 |
| `spawnZombieAt(type, lane, col)` | 调用 `LnC.SpawnZombieByZombieType(type, appear)`。`null` 表示原生路径不可用，可尝试通用生成。空数组表示原生路径没有有效生成。 |
| `zombieFrame(id, lane, x)`、`trackReplicaZombie(id, lane)` | 从原生僵尸读取连续坐标、骨骼动作及特有状态。副本跟踪句柄含 `position(boardX, lane, pose, visual)`、`applyHealth(fn)`、`close(message?)`。 |
| `watchPlantDefeats(fn)`、`playPlantDefeat(id, effect, sourceId?)` | 监听原生烧灼和砸击。回调 `fn(id, effect, sourceId, position)`。同一个权威事件在副本调用 `Plant.burn` 或 `Plant.normalSmash`。|
| `watchMowers(fn)`、`replicaMowers()` | 植物方回调 `fn(zombieId, position, mowerFrame, direction)`，监听对象含 `snapshot()` 与 `close()`。副本用 `sync(available, frames)`、`impact(lane, frame)`、`tick(dt)`、`close()`。 |
| `watchSunDrops()`、`mirrorSunDrops()` | 权威返回 `snapshot()` 与 `close()`。副本返回 `sync(frames)`、`tick(dt)` 与 `close()`。从原生 `Droppings` 读层级，通过 `NodePools` 生成和回收阳光。 |
| `setFogColumns(columns)`、`fogSnapshot()`、`syncFog(tiles)` | 通过 `Square` 读写具有 `PvPSceneFog` 标记的原生迷雾格。 |
| `spawnDinosaur(type, lane)` | 用原生 `DinosaurEnum` 和 `dinosaurs.createDinosaurByID`。异步返回是否得到有效原生节点。 |
| `hasPlantInCell(lane, col)`、`moveZombieInLane(id, lane, col)` | 检查原生植物或排队中的种植。设置原生僵尸世界坐标，调用 `judgeInLnC()` 刷新所在格。 |
| `spawnGravestones(cells, type)`、`raiseDead(type, zombies)`、`listTombs(type)` | 调用原生生成墓碑和格子物件出怪的波次动作。墓碑查询直接访问 `GridItemPool`，用途包括核对原生结果和补齐快照。 |
| `playSandstorm(lane, fromCol, toCol, texture, seconds, elapsed?)` | 在原生僵尸渲染层放置沙尘暴预制体，资源不可用时使用模组贴图。`elapsed` 可提供当前播放位置，用于和位移同步或从中途恢复。 |

僵尸选卡预览通过 `Zombies.ts` 的 `zombies.getZombieCompByType(type, true)` 构建一个展示实例，使用类型自带的防具和挂点。预览实例停用战斗逻辑，并随切卡或离开场景销毁。 [预览实现](../mod/src/game/nativeCards.js)

## 5. 场景道具扩展接口

### 数据配置

| 文件 | 关键列 |
| --- | --- |
| [`rules.csv`](../mod/data/rules.csv) | `world, stage, mowers, enabled, night` 及起始资源、计时和放置配置。`brain_rates` 用 `\|` 分隔六档每秒收入。`plant_max_col` 当前用于机器人种植。 |
| [`zombies.csv`](../mod/data/zombies.csv) | `world, zombie_id, brain_cost, cooldown_s, unlock_s, order, enabled`。 |
| [`scene_resources.csv`](../mod/data/scene_resources.csv) | `world, resource_id, start, max, passive_per_30s, kill_plant_ratio, mower_bonus, icon, texture`，另有显示名。场景道具世界采用 `0–5` 格能量。 |
| [`scene_items.csv`](../mod/data/scene_items.csv) | `world, item_id, target, min_col, handler, entity_type, param, cost, cooldown_s, unlock_s, order, texture, placements, option_cooldowns`，另有显示名和 `icon`。配置了资源的世界才可使用这些道具卡。 |
| [`scene_item_options.csv`](../mod/data/scene_item_options.csv) | `world + item_id` 关联道具，`option_id` 在该道具内唯一。选项可覆盖 `cost, cooldown_s, unlock_s, entity_type, param`，行序控制菜单顺序。 |

`itemChoice(card, optionId)` 把选项覆盖合并到临时卡对象。`target` 取 `none`、`lane` 或 `cell`。`placements` 设置一次激活可放置几次，`option_cooldowns=1` 使用独立选项冷却。当前的剩余次数按道具 ID 记账，因此重新选择有效药水类型时仍会使用这批剩余次数。 [数据加载](../mod/src/data/tables.js) · [选项与计费](../mod/src/match/economy.js)

### `EFFECTS` 注册表

`EFFECTS` 是 `items.js` 内部的 `Map`。复用现有行为时改 CSV 即可，新增行为时按 `handler` 注册以下约定。返回值中的 `ok` 决定是否保留权威扣费。 [道具分派实现](../mod/src/game/items.js)

| 回调 | 约定 |
| --- | --- |
| `use(items, card, lane, col)` | 权威端执行效果，返回或异步返回 `{ok, reason?, visual?}`，可附业务结果。`card` 已合并选项。需要在效果开始时通知两边播放的处理器可以调用 `items.visual(visual)`，如沙尘暴。 |
| `visual(engine, payload, textures)` | 播放一次视觉效果。返回真值表示已处理，否则 `MatchController` 可把视觉事件交给 HUD。带 `visual` 的成功返回也能发 `item` 事件，权威原生效果已经发生时只向副本发送该事件。 |
| `snapshot(engine)` | 每份快照采样可持续状态，写到 `sceneItems[handler]`。返回 `undefined` 时省略此字段。 |
| `sync(engine, state)` | 副本应用该处理器的快照状态。应能重复应用同一份数据，并处理空集合等清除信号。 |

例如增加一个迷雾宽度只涉及既有 `fog` 处理器可接受的配置范围。增加新的持续道具时，先确定权威状态可如何快照，再把原生执行与画面方法封装到 `engine.js`。仅需一次性播放的表现可走 `item`，实体位置和生死继续走实体同步。道具测试可覆盖有效目标、无效目标、扣费与失败回退、副本重建，以及状态在重新收到快照时能否恢复。 [场景道具测试](../test/sync.test.js) · [道具栏测试](../test/match.test.js)
