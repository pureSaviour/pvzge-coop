# PvZGE PvP 接口文档

模组 **0.6.35**，清单声明 PVZGE **0.16.27**，GP-Next 模组 API **2**，联机协议 **8**，联机助手 **0.4.4**。模组与助手须使用同一联机协议。包清单声明 GP-Next 最低版本 **1.5.5**，桌面实测环境为 PVZGE **0.16.31** 和 GP-Next **1.6.4**。 [架构文档](architecture.md) · [模组清单](../mod/pack.json) · [共享协议源码](../shared/protocol.js)

## 1. 连接与消息封装

| 接口 | 位置 | 用途 |
| --- | --- | --- |
| 桌面 JSONL 文件桥 | `%APPDATA%\com.pvzge.game\gp-next\mod-data\pvzge.pvp\bridge\` | `to-helper.jsonl` 由模组追加，`to-mod.jsonl` 由助手追加，每行一个 JSON 对象。模组开新连接时清空信箱，助手跟随文件偏移。每 `2 s` 双向写 `{"t":"beat"}`，静默超过 `25 s` 判连接丢失。默认模组每 `30 ms`、助手每 `20 ms` 轮询。 |
| 本地 HTTP 与 WebSocket | `127.0.0.1:47800` | 浏览器测试台和机器人通过 WebSocket 使用相同控制包。`GET /status` 返回 `ok`、`helperVersion`、`protocol`、`modConnected`、`modLink`、`bridgeDir`、`peer`、`addresses`。开发探针通过 `POST /probe` 保存诊断导出。 |
| 局域网发现 | UDP `47801`，组播 `239.255.80.86`，各网卡另发广播 | 建房时每 `1 s` 公告 `app`、`protocol`、`id`、`name`、`hostName`、`port`、`players`、`meta`。客人也会发出带 `app`、`protocol`、`query: "rooms"` 的询问，房主单播回复。房间从 UDP 源地址获得 `address`，最后一次公告超过 `3500 ms` 后由定期清理移除。 |
| 助手对助手 | TCP WebSocket，默认 `47802` | 房主监听，同房接入一位客人。仅传内层对战 JSON；连接层每 `2 s` 检查并发 Ping，超过 `6 s` 无 Pong 终止。 |
| 备用直连 | UDP `47801` 单播 | TCP 握手失败时自动尝试。双向握手后按序发送最多 1152 字节的分片，在 48 片窗口内独立确认，超时重传。 |

调试两类消息时，用顶层字段判断层级。本机模组发 `{ "t": "send", "data": { "k": "…" } }`，对方助手收到内层 `{ "k": "…" }` 后交给它的模组 `{ "t": "peer", "data": { "k": "…" } }`。`t` 是本机控制协议，`k` 是双方模组的房间与对局协议。解析器接受 JSON 对象，并限制输入长度，助手 WebSocket 上限为 `1 MiB`。 [模组连接](../mod/src/net/helperClient.js) · [文件桥](../mod/src/net/fileBridge.js) · [助手入口](../helper/src/index.js) · [UDP 和 WebSocket](../helper/src/lan.js)

### 本机控制包 `C`

| `t` | 方向 | 主要字段与行为 |
| --- | --- | --- |
| `hello` | 模组 → 助手 | `name, protocol`。协议 8 支持局域网 TCP、UDP 直连和分阵营发送资源信息。未通过协议校验的会话无法建房、加入或转发对局消息。 |
| `welcome` | 助手 → 模组 | `helperVersion, protocol, transports, addresses`。协议匹配时 `transports` 为 `{lan: true, steam: false}`。协议不符时模组提示更新，忽略旧助手发送的房间和对局消息。 |
| `host` / `hosting` | 请求 / 响应 | 请求携带 `transport` 与 `room: {name, hostName, meta}`。局域网 `lan` 返回 `port, addresses, roomId`。 |
| `discover` / `rooms` | 请求 / 响应或自动推送 | 模组发送 `{transport: 'lan', on: true}` 立即主动搜房，`on: false` 停止轮询。助手返回 `rooms`，每项为 `{id, name, hostName, address, port, players, meta}`。 |
| `join` / `peerOpen` | 请求 / 连接通知 | 请求带 `address, port`，点击列表房间另带 `roomId`。助手切换到 UDP 时发送 `fallback`。连接成功后返回 `role, remote, via`，其中 `via` 为 TCP 或 UDP。 |
| `send` / `peer` | 模组 → 本机助手 / 对方助手 → 对方模组 | `data` 为内层消息对象。房主开局时在外层附本地 `world` 规则对象，仅提供给房主助手。 |
| `leave` / `unhost` | 模组 → 助手 | 离开对端连接或停止建房公告。 |
| `peerClose` / `error` | 助手 → 模组 | 掉线带 `reason`。错误带 `code, message`，可附触发请求的 `for`。 |

## 2. 房间与对局协议 `M`

`host` 和 `guest` 表示房间角色。`plant` 和 `zombie` 表示对局阵营。房主助手按连接身份区分上报方，统一分配战斗事件的帧号和时间戳。每条对局消息都携带 `matchId`。经过兼容握手后，只有 ID 与本局一致的对局消息才会转交对局控制器。权威端的快照与场上事件共用递增的 `frame`，`at` 表示记录消息时的权威对局秒数。 [房间状态机](../mod/src/net/session.js) · [对局分派](../mod/src/game/match.js)

### 房间消息

| `k` | 方向 | 字段与约定 |
| --- | --- | --- |
| `hello` | 双向 | `name, modVersion, protocol, dataHash, testModeSupported, matchId`。`matchId` 初次连接时可为 `null`。开局兼容门槛取 `protocol` 和 `dataHash`，`modVersion` 供诊断等用途。 |
| `room` | 房主 → 客人 | `room` 含 `name, phase, hostSide, ready, names, world, matchId, result, testMode, guestChoosesWorld`。`ready` 与 `names` 分别含 `host`、`guest`，`phase` 为 `room`、`world`、`match`、`result`。 |
| `ready` / `swap` | 客人 → 房主 | `ready` 带布尔值 `ready`。`swap` 请求交换阵营，无业务字段。 |
| `world` | 受委托的客人 → 房主 | 可带 `world`、`testMode` 或 `start: true`。房主在 `world` 阶段验证世界可用并应用选择。 |
| `start` | 房主 → 客人 | `matchId, world, hostSide, testMode`，重连可带 `resume: true`。此消息触发进入关卡和选卡阶段。 |
| `back` / `leave` | 客人 → 房主 / 双向 | `back` 请求退出结算回到房间，`leave` 通知离开。 |
| `ping` / `pong` | 双向 | `ts` 为发送端 `Date.now()`，回传同一个 `ts` 测量往返时间。它与助手的传输层心跳各自运行。 |

`dataHash` 按 `rules → zombies → resources → items → itemOptions` 顺序计算，对原始 CSV 去掉 `\r` 后使用 FNV-1a，输出 8 位十六进制。改动空格或注释也可能改变结果。 [数据表加载与校验](../mod/src/data/tables.js)

### 对局消息

| `k` | 方向 | 字段与约定 |
| --- | --- | --- |
| `native` | 两端 → 房主助手 | `event` 取 `ready`、`pause`、`death`、`plantKilled` 或 `house`。僵尸端报告的本地死亡触发草坪复核。只有房主助手可发出 `removed` 和 `end`。 |
| `loadout` | 僵尸端 → 房主助手 | `zombies: string[]`、`items: string[]`，最多八张启用的僵尸卡。 |
| `begin` | 房主助手 → 两端 | `econ, matchS, botLawn`。助手收到草坪运行和僵尸选卡事件后开局。 |
| `cmd` | 玩家 → 房主助手 | 僵尸端放置使用 `placeZombie` 或 `useItem`，提交 `seq, op, id, lane, col, option?, targetId?`。火药桶的 `targetId` 为僵尸生命周期编号。点击腐朽阳光只提交 `seq, op: "detonateSun", id`，助手忽略客户端传入的坐标。两端均可提交 `surrender` 或 `left`。 |
| `execute` / `executed` | 房主助手 ↔ 原生草坪 | 助手校验后发 `seq, id, lane, col, option?`。引爆阳光时另带 `op: "detonateSun"`，落点取自助手记录。草坪按序号去重，回复 `seq, ok, reason`。仅在引爆前查询植物列表失败时附带 `sunUnspent: true`。已扣费的放置指令失败时退费，引爆无需另付费用。 |
| `resync` / `pause` | 房主助手 → 客户端 | 请求草坪发送基准快照，或向另一端传递 `paused` 状态。 |
| `ack` | 房主助手 → 僵尸方 | `seq, ok, reason, econ`。重发同序号的请求可取得缓存结果。 |
| `spawned` | 房主助手 → 两端 | `e: EntityTuple`，尽快生成新对象的镜像。 |
| `animation` | 房主助手 → 两端 | `id, animation: AnimationFrame`，原生骨骼动作开始。 |
| `moved` | 房主助手 → 两端 | `ents: EntityTuple[]`，在事件时间应用不连续位移，目前用于沙尘暴逐格移动。 |
| `impact` | 房主助手 → 两端 | `e: EntityTuple`，受支持的投射物直击僵尸后，使用此实体帧播放命中反馈并校正血量。 |
| `removed` | 房主助手 → 两端 | `id` 必填。僵尸死亡可附 `flags`、`animation` 和最终位置。可带 `effect: 'burn' \| 'smash' \| 'mower' \| 'chiHole' \| 'throwAway' \| 'tsunami'`、攻击者生命 ID `source`、`position: [lane, boardX]`。海啸传被冲走单位的位置。海啸、黑洞、武器架和滚石不需要攻击者 ID。烧和砸的 `position` 是攻击者位置，小推车的 `position` 是被撞的僵尸位置，并可带 `mower: [boardX, moving]` 及原生 `direction`。 |
| `item` | 房主助手 → 两端 | 恐龙 `{handler: 'dino', type, lane}`，沙尘暴 `{handler: 'sandstorm', lane, from, to, seconds}`，暴风雪预警和寒风 `{handler: 'snowstorm', replayUntil}`，时空黑洞 `{handler: 'chiHole', replayUntil}`，天空之城电闪雷鸣 `{handler: 'thunder', cells, sign}`，海盗炮 `{handler: 'bombardment', phase: 'flight' 或 'impact', cells: [lane, col][], replayUntil}`。落雷按 `cells` 中的 `[lane, col]` 顺序回放，`sign` 为 `1` 或 `-1`。海盗炮每阶段最多带 3 个位置，同格只播放一次。仅用于播放特效。 |
| `item`（腐朽阳光） | 房主助手 → 对应阵营 | `{handler: "decaySun", id, lane, col}` 让双方播放单格闪光。触地奖励另带 `phase: "land"`，仅发给僵尸方显示「+50 脑子」。 |
| `snap` | 房主助手 → 两端 | `baseline, ready, botLawn, scannedZombies, scannedPlants, deaths, econ, ents, sceneItems, mowers, mowerFrames, sunDrops, projectiles, sounds`，约每 `100 ms` 发送一份。重连时 `baseline: true` 用于重新建立镜像和播放时钟。 |
| `end` | 房主助手 → 两端 | `winner: 'plant' \| 'zombie', reason, t, stats`。当前原因包括 `timer`、`house`、`surrender`、`left`、`disconnect`。房主助手保留终局，在同一局重连时补发。 |

### 放置坐标、回执和经济字段

- `lane` 和 `col` 从零开始，草坪 `lane=0–4`、`col=0–8`。僵尸方指令允许在 `zombie_min_col` 至 `10` 之间点放，权威实际调用原生生成时钳到 `8`。道具目标 `lane` 只需行，`cell` 需行列且列不得小于 `min_col`，`none` 可让行列为 `null`。`option` 是选项 ID 字符串，如 `"5"` 表示增加五列迷雾。已有覆盖加上这次增量超过五列时，回执返回 `fog-limit`。
- 植物方在 `begin` 和 `snap` 的 `econ` 中只收到 `testMode, t, timeLeft`。僵尸方另收到 `brains, rate, energy, cd` 和可选的 `remaining`。后者记录一次激活后还能放多少次。冷却键默认用卡 ID，独立选项冷却用 `itemId:optionId`，如 `dinosaur:raptor`。阳光余额只在植物端维护，掉落物仍随快照同步。只有僵尸方的 `end.stats` 包含 `brainsSpent`，共享房间状态省略此字段。
- 常见拒绝原因包括 `unknown-card`、`bad-option`、`bad-lane`、`bad-column`、`outside-zone`、`not-running`、`match-over`、`locked`、`cooldown`、`party-active`（音乐派对仍在播放，暂时不能切歌或再次施放）、`brains`、`energy`、`busy`、`occupied`、`no-target`、`unsupported`、`spawn-failed`。客户端在连接不可用时返回 `disconnected`，已发送但未收到回执时返回 `unconfirmed`。

以下示例为 JSONL 格式。第一行是僵尸方送给助手的请求，后两行是该方从本机助手收到的生成与成功回执，使用埃及铁桶木乃伊。

```jsonl
{"t":"send","data":{"k":"cmd","matchId":"m1","seq":7,"op":"placeZombie","id":"mummy_armor2","lane":3,"col":8}}
{"t":"peer","data":{"k":"spawned","matchId":"m1","frame":132,"at":31.4,"e":["z:4","zombie","mummy_armor2",3,8,null,null,8,"idle"]}}
{"t":"peer","data":{"k":"ack","matchId":"m1","seq":7,"ok":true,"reason":null,"econ":{"testMode":false,"t":31.4,"brains":307,"rate":9,"energy":1,"timeLeft":449,"cd":{"mummy_armor2":9.2}}}}
```

规则见 [房主助手](../helper/src/referee.js) · [原生执行器](../mod/src/game/nativeLawn.js) · [经济状态](../mod/src/match/economy.js) · [副本命令实现](../mod/src/game/replica.js)。

## 3. 快照和事件的数据结构

### `EntityTuple`

```ts
type AnimationFrame = [name: string, instanceId: number, playTimes: number | null, progress: number, speed?: number | null];
type PotionsFrame = [speedLevel: number, toughnessLevel: number, invisible: boolean];
type EntityTuple = [
  id: string, kind: string, type: string, lane: number | null, col: number | null,
  x: number | null, hp: number | null,
  boardX?: number, pose?: 'walk' | 'eat' | 'idle' | 'snowstorm' | null,
  animation?: AnimationFrame | null, ignited?: boolean | null,
  haveImp?: boolean | null, potions?: PotionsFrame | null, knightHp?: number | null,
  elevation?: number | null, facing?: -1 | 1 | null,
  crisisHp?: true | null, frostHp?: number,
];
```

- `kind` 在现行快照中为 `plant`、`zombie` 或 `tomb`。药水使用 `plant`，防具随僵尸的原生类型创建。`type` 为游戏内部类型 ID。植物和僵尸分别使用本局生命 ID `p:<序号>` 和 `z:<序号>`。墓碑使用原生草坪实体 ID，墓碑池补齐项可用 `tomb:<节点 UUID>`。
- `x` 是实体快照报告的 X 坐标，`hp` 为本体加防具的总当前血量，两者保留 1 位小数，缺失用 `null`。`boardX` 为连续草坪坐标，从同行首格中心算起，以格宽为 1，最多 3 位小数。副本优先使用 `boardX`，旧帧可回退到 `col`。
- 前七项固定。存在有限的 `boardX` 才会附 `boardX, pose`。有附加动画或状态时依序附加后续项，其中缺位使用 `null`，避免移位。`animation.progress` 为采样时的归一化进度（`0–1`），供副本起播和校正同一动作的进度。副本根据 `instanceId` 区分同名动作的连续实例。`ignited` 表示火把点燃，`haveImp` 表示巨人仍持有小鬼，`potions` 为药水等级与隐形标志。
- `pose = 'snowstorm'` 表示该僵尸正在原生雪卷中。副本将原生粒子放在僵尸的插值坐标处，姿态变化或实体移除时结束粒子。
- `knightHp` 是黑暗时代骑士头盔或功夫世界武器架头盔的剩余耐久。正数表示已装备，零表示没有头盔。旧版本或简化机器人可以省略该字段。僵尸方根据拾取能力选择原生护甲预制体，再校正身体生命值。
- `frostHp` 是冰甲剩余耐久，位于数组下标 17，仅在冰甲存在时传输，向上取整到 1–300。缺省时视为无冰甲。它独立于原生 `hp` 与 `knightHp`，副本仅用于显示，重连沿用最新快照。
- `crisisHp` 为 `true` 时，该单位享受智械危机或音乐派对的 50% 血量加成。副本在校正血量前同步本体、护甲上限和僵王的阶段血量阈值。后续帧省略时按比例还原。
- 功夫世界的武器架以 `tomb` 传输，类型为 `kongfu_rack_torch`、`kongfu_rack_bomb`、`kongfu_rack_flag`、`kongfu_rack_hammer` 或 `kongfu_rack_helmet`。可顶飞植物的格子也参与抽取，不足四个可用格时返回 `rack-space`。原生黑洞移动植物时，`col` 表示目标列，`boardX` 表示移动过程中的实际横坐标。
- 冰河世纪冻结植物的冰块以 `tomb` 传输，类型为 `planttarget_iceblock`。植物端读取每格的冰块和实际耐久，排除僵尸冰块。副本在植物加载完成后还原冰块，快照中冰块消失时立即解冻。
- 巨浪沙滩的章鱼以 `tomb` 传输，类型为 `planttarget_squid`。植物端从原生格子补齐实体，镜像端以格子和实体 ID 匹配。仅技能生成的章鱼在捆绑 20 秒后自动解除。
- 武器架落地、植物撞架或被失落之城滚石撞飞时，`removed.effect` 为 `throwAway`，`direction` 为 `-1` 表示向左，`1` 表示向右。旧消息省略方向时按原生默认向左播放。第 9 列的武器架同样会阻挡向右移动的植物。
- `elevation` 以一行高度为单位，正值表示离地，负值表示低于地面。`facing` 是原生水平缩放的符号。缺少这两项时保留既有的原生表现。`animation.speed` 包含骨骼显示和动作实例各自的速度倍率。

编码与消费见 [打包与解包](../shared/protocol.js) · [原生僵尸帧](../mod/src/game/engine.js) · [镜像校正](../mod/src/game/replica.js)。

### 快照扩展字段与单次撞击

| 字段 | 结构 | 语义 |
| --- | --- | --- |
| `ready` | `boolean` | 房主助手已收到原生草坪就绪事件和僵尸卡组，可以开始计时。 |
| `botLawn` | `boolean` | 草坪由联调机器人模拟。 |
| `scannedZombies` | `boolean` | 为 `false` 时，扫描不完整，不能据此认定僵尸死亡。 |
| `scannedPlants` | `boolean` | 为 `false` 时保留未读到的植物。完整扫描先移除缺失的旧生命，再生成补种植物。 |
| `deaths` | `removed[]` | 最近 1 秒的植物和僵尸死亡，最多 96 条，按生命 ID 去重补播。 |
| `projectiles` | `[id, type, lane, x, y, angle, scaleX, scaleY, animation, hit?][]` | 相对同行首格中心的横向格数和向上行高。命中帧的 `hit` 为真，播放粒子后回收。失落之城的中立滚石 `trap_boulder` 和沙袋 `zomboss_lostcity_sandbag` 也通过该字段回放，副本仅显示，不执行碰撞或伤害。空数组表示当前没有投射物。 |
| `sounds` | `[id, key, volume, speed][]`，可省略 | 每份快照最多 32 条新音效，另附上一批，合计最多 64 条。`id` 在本局递增，`key` 为本机已加载的 `AudioClip` UUID 或原生音效列表中的植物攻击、僵尸本体或护甲受击音效名。受击音效支持以 `Hit` 或 `Hit` 加数字结尾的名称。按相对音量和速度播放，按序号去重。资源未就绪时最多等待 0.25 秒，基准快照不补播。 |
| `ents` | `EntityTuple[]` | 当前存活集合。副本按 ID 对齐，明确死亡的生命 ID 不再参与镜像。 |
| `sceneItems.fog` | `[lane, col, secondsOrNull, revealed?][]` | `null` 表示雾格无限时长。原生驱雾效果覆盖雾格时追加 `true`，该格暂时不遮挡视线，副本隐藏对应雾层。同一行左侧仍有雾时，该格内的僵尸依然不可锁定。空数组撤去全部覆盖。 |
| `sceneItems.storms` | 沙尘暴 `item` 消息数组 | 仍在播放的沙尘暴，沿用各自的 `frame` 和 `at`。 |
| `sceneItems.sunPlunder` | `{seq, lane, col, hp, stored, age, ended, flights, settled?}` | 神像的施放编号、格子、剩余生命、储存量与已经过的秒数。`ended` 在生效期间为 `null`，结束后为距结束的秒数。生命归零时返还阳光，存活满 12 秒时助手发放等量脑子。`flights` 为光束起点和经过秒数的数组 `[x,y,elapsed][]`。助手确认 `settled` 前保留结算信息以供重连。 |
| `sceneItems.lostCityTraps` | `number[8]` | 各机关剩余冷却毫秒数。前 5 项为第 9 列从上到下的火焰，后 3 项依次为左上、左下和第 3 行第 3 列的滚石。0 表示就绪。重复快照不重播，冷却再次增加时重新触发。 |
| `sceneItems.rainforestDrop` | `{age, cells: [lane, col][] }[]` | 每架飞机分别计时，`age` 是施放后经过的草坪秒数。每组 4 个不同格子，行索引 0–4，列索引 2–5。副本用 `at - age` 还原起飞时间，字段省略时移除特效。落地单位通过常规实体消息同步。 |
| `sceneItems.musicParty` | `{jam, playing, left}` | `jam` 为选定的 `jam_punk`、`jam_pop`、`jam_rap`、`jam_8bit` 或 `jam_metal`。`playing` 是原生当前曲风，音箱僵尸可临时切换到 `jam_ballad`，独奏期间仍按 `jam` 保留朋克、流行或重金属的移速倍率。`left` 是剩余草坪秒数（最多 30）。省略时恢复音乐并解锁技能。 |
| `sceneItems.hologramChoir` | `[id, type, lane, x, eating, age, burst][]` | 分身序号、本体型号、行、浮点列坐标、啃食状态、生成后秒数和击破后秒数。存活期间 `burst` 为 `null`，最多持续 6 秒。击破后只播放 0.75 秒音符。省略时移除所有分身。 |
| `sceneItems.polarDomain` | `{left}` | 极寒领域剩余的对局秒数，范围为 (0, 15]。副本按 `at + left` 还原结束时间，缺省或无效时清除领域。 |
| `sceneItems.mechCrisis` | `{left}` | 智械危机剩余的草坪秒数，每次施放追加 5 秒。副本按本帧 `at + left` 还原结束时间，省略时清除倒计时。兼容旧版的 `{age}` 单次施放计时。 |
| `sceneItems.decaySun` | `[id, lane, col, left][]` | 助手写入的空中阳光。行索引 0–4，列索引 0–3，`left` 是距触地的剩余秒数。字段省略时移除所有绿色阳光。 |
| `sceneItems.tsunami` | `{age, hits: [time, lane, boardX, kind][]}[]` | 每次施放单独计时。`age` 是施放后经过的草坪秒数，`time` 是命中时的 `age`，`kind` 为 `plant` 或 `zombie`。前 2.5 秒扫过五行，击杀特效保留 1 秒。字段省略时清除。 |
| `sceneItems.octopusParty` | `[lane, col, slot, age, boundAge, endAge][]` | 四只章鱼的 `slot` 从 0 到 3，每隔 0.14 秒抛出一只，飞行 0.84 秒。`col=9` 表示落回海里。三个时间分别从施放、成功捆绑和消失算起，单位为草坪秒。尚未发生的事件填 `null`。消失特效持续 0.55 秒，字段省略时清除。 |
| `sceneItems.sharkAttack` | `[id, lane, age, hit][]` | 施放序号、行号（0–4）、施放后草坪秒数和命中列（1–8，从 0 开始计列）。未命中为 `null`。预警 1.5 秒，之后从列坐标 8.5 每秒向左游 3 格。镜像端只恢复表现，省略时清理。 |
| `sceneItems.thunder` | `[lane, col, charge][]` | 场上有效电荷，取值为 -2、-1、0、1、2。零代表正负电荷组合，空数组清除全部电荷。 |
| `sceneItems.skyRaid` | `{lane, age, hp, hitAt?}[]` | 每架运输机的行号（0–4）、施放后草坪秒数、剩余生命值（0–2000）和被击落时的相对秒数。正常飞行 10 秒，击落后保留 1.2 秒用于表现。省略时清空。实体、动作与位移通过通常的僵尸同步路径传输。 |
| `sceneItems.turbulence` | `{age, cells: [lane, col][]}` | `age` 为施放后经过的草坪秒数。前 3 秒显示全场风带，前 4 秒在受影响格显示星环。字段省略时撤去特效。 |
| `sceneItems.modern.rifts` | `{lane, col, left}[]` | 最多 4 条。每条记录独立的行、列（从 0 开始）和剩余秒数。空数组表示全部关闭。 |
| `sceneItems.modern.portals` | `{group, a, b, left}[]` | 最多 3 组，组号为 1–3。每个端点是 `[lane,col]`，列索引限 4–8（第 5–9 列）。等待配对时 `b` 和 `left` 均为 `null`。配对后 `left` 为该组剩余秒数。 |
| `sceneItems.recentVisuals` | 带 `frame`、`at` 和 `replayUntil` 的 `item` 消息数组 | 暴风雪预警保留 3 秒。重连补播时跳过已经吹过的行。时空黑洞保留至吸引结束。海盗炮的飞行消息保留至落地（0.8 秒），命中消息保留 1 秒。按原帧号去重，补播时沿用对局时钟。 |
| `mowers` | `boolean[] \| null`，通常 5 项 | `true` 表示该行仍有待命小推车。`false` 表示没有待命车，可能已发车或退场。 |
| `mowerFrames` | `([boardX, moving] \| null)[]`，5 项，可省略 | 按行记录已经激活、还未退场的推车。单行 `null` 和 `mowers[lane]` 结合判断当前显示状态。完全缺少该字段时，副本可用旧的待命布尔位触发视觉发车。 |
| `sunDrops` | `[id, column, lane, height, value, mode?, scale?][]`，可省略 | `id` 是本局阳光序号。`column` 与 `lane` 为可带小数的格坐标，`height` 以一行高度为单位。`mode` 为原生模式，`scale` 是可选 `[scaleX, scaleY]`。副本支持原生面值 `5/25/50/75`。缺字段表示本帧未提供阳光数据，空数组表示当前没有阳光。 |

快照中标出有一份在空中的 50 点阳光和第四行的移动小推车。随后同一行一次独立的碰撞事件只移除 `z:4`。

```jsonl
{"k":"snap","matchId":"m1","frame":189,"at":44.8,"ready":true,"scannedZombies":true,"scannedPlants":true,"econ":{"testMode":false,"t":44.8,"brains":428,"rate":9,"energy":2,"timeLeft":436,"cd":{}},"ents":[["z:4","zombie","mummy_armor2",3,0,null,null,0.45,"walk"]],"sceneItems":{},"mowers":[true,true,true,false,true],"mowerFrames":[null,null,null,[-0.35,true],null],"sunDrops":[[3,4,1,1.5,50,null,[0.42,0.42]]],"projectiles":[]}
{"k":"removed","matchId":"m1","frame":190,"at":44.95,"id":"z:4","effect":"mower","position":[3,0.45],"mower":[0.12,true],"direction":true}
```

太阳面值、模式和坐标见 [阳光适配](../mod/src/game/nativeSun.js)。小推车帧和撞击来源见 [小推车适配](../mod/src/game/nativeMowers.js)。

## 4. PVZGE / GP-Next 适配接口

### GP-Next 上下文 `ctx`

| 项目实际调用 | 用途 |
| --- | --- |
| `files.own().readText(path)`、`settings.defineSchema(schema)`、`settings.get(key)` | 读模组内 CSV、加载玩家昵称。贴图也经模组文件 API 读取。 |
| `zombies.listTypeEntries()`、`plants.getProps(type)`、`plants.getFeature(type)` | 启动时校验僵尸 ID 及别名。海盗炮按格累加有效的非负 `SunCost`，仅用于选取目标。费用为 0 的非一次性植物可使格子入选。费用未知的植物跳过计价，原生 `TAGS` 带 `losingPlant` 的植物只贡献费用。 |
| `spawns.spawn({kind, type, at: {laneIndex, columnIndex}})` | 生成副本、药水和备用生成。成功时返回 `entities`，失败时可读取 `reason`。 |
| `entities.list(query)`、`listInCell(lane, col, query)`、`watch(query, fn, options)`、`watchDeath(fn)` | 查询当前存活对象、检查目标格，订阅植物、墓碑增删和原生死亡。 |
| `EntityHandle.snapshot/isAlive/damage/heal/eliminate/moveToCell` | 采样、调整副本和备用格移动。读血量使用 `health.totalCurrent`，校正僵尸血量时传入 `armorKnockSound: false` 和 `bodyKnockSound: false`。命中帧保留闪烁，默认先扣护甲。已单独同步骑士头盔耐久时只校正本体血量。海盗炮调用 `eliminate()` 后通过 `isAlive()` 确认死亡，房主助手对同一株植物的移除和 `watchDeath` 上报去重。 |
| `levels.onLevelLoaded(fn)`、`game.getState()`、`game.watchState(fn, options)` | 识别关卡载入、运行和僵尸进屋，由助手确认胜负。 |
| `clock.onTick(fn)`、`runtime.setInterval(fn, ms)`、`runtime.onDispose(cleanup)` | 用游戏时间驱动原生效果和插值，经济由助手时钟驱动，用定时器持续发快照，卸载时释放监听。 |
| `player.setSun(value)`、`player.setPlantFood(value)` | 植物方设置初始阳光。僵尸方借用同一原生界面，显示脑子和场景资源。 |
| `controls.definePanel(...)`、`ui.toast(...)`、`log.info/warn(...)` | 大厅和诊断入口、状态提示和日志。 |

完整类型以 [仓库保存的 GP-Next 声明](gp-next-api.d.ts) 为准。它与此处描述的模组内部方法分开维护。

### 项目内部适配器 `createEngine(ctx, log)`

这些方法是当前模组内部约定。`engine.init()` 优先从 `ctx.unsafe.engine.getCc()` 获取 Cocos，再尝试 `System.import('cc')`。适配器按当前游戏版本查找原生类、`System` 模块和对象池。可选方法应检查能力，释放订阅并恢复被覆盖的原生方法。 [适配器源码](../mod/src/game/engine.js)

| 内部接口 | 原生入口与调用约定 |
| --- | --- |
| `startCustomLevel(objects)` | 借用 `KeyListener.GoToGame` 和原生关卡数据入口。返回 `{ok, reason?, warning?}`。底层调用抛错时可能已启动，`LevelLauncher` 继续等待关卡就绪。 |
| `gridRects()`、`screenToCell(x, y, rects?)` | 用 `Square.getSquareWorldPosition` 和草坪相机计算可点格子，返回 `{laneIndex, columnIndex}` 或 `null`。 |
| `spawnZombieAt(type, lane, col, entrance = 'appear')` | 默认使用 `appear` 在指定格生成。`rift` 额外调用 `playTeleportSpawn`。`fromlane` 使用原生行入口，调用 `judgeInLnC()` 刷新实际所在格。缺少行入口时按传入的备用列生成。`null` 表示原生路径不可用，可尝试通用生成。空数组表示原生路径没有有效生成。 |
| `showRift(lane, col)` | 从 `particle.portal()` 读取原生显示组件，返回可按剩余时间更新和关闭的视图。原生资源不可用时由 HUD 显示备用标记。 |
| `blackoutLawn(light)`、`playThunderSound()` | 仅植物端使用。直接渲染和渲染纹理均优先在 `CameraUIUpper` 原生控件之前绘制天气。清理函数的 `refresh(light)` 以相机实际宽高反投影当前视口，隐藏界面时使用掉落物相机。临时调整卡槽绘制顺序时不写玩家设置，清理时恢复。没有可用相机时，纯黑阶段可调暗两张渲染纹理，其余情况由 DOM 按画布边界绘制，暂停时仅隐藏草坪。每轮开始时播放一次本机雷声。 |
| `createFrostArmor()` | 返回 `cast()`、`hp(id)`、`tick()` 和 `close()`。植物端给场上友方单位加甲或补满耐久。空场或全员满甲返回 `no-target`。原生接口异常时回滚新挂载的方法。 |
| `zombieBodyView(read)` | 以本机僵尸 ID 调用 `read`，返回空值的单位不绘制。其余单位按实际身体碰撞框投影，返回画布矩形 `rect` 和带中心位置、尺寸及附加数据的 `markers`。火药桶的绘制和点击共用该坐标。 |
| `startPolarDomain()` | 仅在植物端安装攻速、火焰系攻击力和移动速度的临时调整，返回带 `close()` 的对象。不可用时退回能量及冷却。 |
| `frostArmorView(readHp)` | 逐只读取本机僵尸的耐久与坐标，返回相机画布矩形和护盾位置。副本根据本机 ID 查对应的远端实体。 |
| `castSnowstorm(type, signal, announce)` | 植物端在 `readWave_StormZombieSpawnerProps` 首次预警时调用 `readWave_FrostWindWaveActionProps`，传入第 0–4 行、`Direction = right` 和 `BlastCount = 2`。对局结束时取消待吹的行和后续出怪。每只原生僵尸就绪后调用 `announce(uuid)`。 |
| `playSnowstormWarning(age)` | 僵尸端以空的 `Zombies` 数组播放预警，依据对局时间调用 `Lane.chillWind(false)` 的粒子效果，跳过冻结回调。 |
| `spawnIceBlock(lane, col)` | 僵尸端调用 `LnC.iceblockSpawn(true)`，按快照更新耐久和破冰表现。 |
| `castThunder(count, signal)` | 在植物端调用 `readWave_ThunderChargeWaveAction`。用 `LnC.addSkyCharge` 观察实际路径，返回 `visual` 中的有序 `cells` 和 `sign`。无目标返回 `no-target`。同一 `LnC` 原型已有雷电波次执行时返回 `busy`。 |
| `spawnSkyTransport(lane, signal)` | 调用 `SpawnZombieByZombieType` 生成 `sky_dropship`，返回 `id`、`health()`、`move(col)`、`open()`、`drop(col, signal)` 和 `close()`。投放使用 `sky_imp` 的 `leapTo` 和 `onThrownByDropShip`。不可用时施放失败并退费。 |
| `skyCharges()` | 读取草坪格上的 `SkyChargePSD.currentCharge`，返回 `[lane, col, charge][]`。无电荷时返回空数组，原生接口不可用时返回 `undefined`。 |
| `playThunder(event)`、`mirrorSkyCharges()` | 副本按极性和格子顺序播放原生雷击和连线。持续电荷用 `sync(charges)` 还原，显示组件不绑定草坪逻辑，结束时调用 `close()`。 |
| `lostCityTrapCooldowns()` | 植物端按 §3 的 `sceneItems.lostCityTraps` 顺序读取 8 个原生陷阱的剩余冷却，单位为毫秒。缺少 `Square.getLnC` 时返回 `undefined`。 |
| `mirrorLostCityTraps()` | 僵尸端返回含 `sync(cooldowns?)` 和 `close()` 的句柄。首次调用 `sync()` 禁用本地踩踏及沙袋判定，后续传入 8 个冷却值，按快照更新地砖和火焰。重复快照不重复点火。`close()` 恢复原生方法。缺少 `Square.getLnC` 时返回 `undefined`。 |
| `createMusicParty()` | 植物端以 `start(jam)` 激活原版曲风和全体加成，`update(jam)` 跟踪新入场单位及魅惑，`heal(fraction)` 结算 8 位回血。僵王有待执行的阶段切换（`willChangeStage >= 0`）时暂停回血，切换后以新阶段血量为上限。`playing()` 读取实际曲风，`close()` 还原音乐、血量及原生方法。 |
| `mirrorMusicParty()` | 僵尸端只调用 `play(playing)` 与 `close()` 控制本地音乐和舞台。相同曲风不重新播放。 |
| `createMechCrisis()` | 仅在遥远未来的植物端观察僵王黄桃眩晕来源。`start()` 开启强化，重复施放由场景道具延长计时。`update()` 跟踪机械单位、血量和移动。`boosted(z)` 返回原生僵尸实例 `z` 当前是否已获得血量加成。`end()` 按比例还原血量并撤销加成，`close()` 同时解除眩晕来源监听。 |
| `startTurbulence()` | 返回 `update(windy)` 和 `close()`。前者返回眩晕格坐标，`windy` 为假时释放移速加成并停止纳入新植物。后者撤销本次所有临时效果。 |
| `zombieType(id, lane)` | 读取当前行中僵尸组件的 `Zombie_Type`，供传送门识别首领。 |
| `teleportZombie(id, fromLane, lane, col)` | 传送门排除首领后，更新现有僵尸的世界坐标并调用 `judgeInLnC()`。返回 `false` 时尝试通用 `moveToCell`。 |
| `zombieFrame(id, lane, x, boost)` | 从原生僵尸读取连续坐标、骨骼动作及特有状态。可选参数 `boost` 是 `createMechCrisis()` 或 `createMusicParty()` 返回的句柄，用 `boost.boosted(z)` 采样 `crisisHp`。未传句柄时该字段为 `undefined`。 |
| `trackReplicaZombie(id, lane)` | 副本跟踪句柄含 `position(boardX, lane, pose, visual)`、`applyHealth(fn)` 和 `close(message?)`。校正血量前调用 `syncCrisisHealth(active)`，根据 `crisisHp` 同步或撤销本体、护甲和僵王阶段阈值的加成。返回 `true` 时须重新读取实体快照。 |
| `watchZombieDeath(id, lane, fn)` | 在单个原生实例上观察 `playDie`，仅同步位置、布尔或数字参数以及可读的动作，退场后恢复方法。 |
| `watchPlantDefeats(fn, needsSnapshot?)`、`playPlantDefeat(id, effect, sourceId?, direction?)` | 监听烧灼、砸击、黑洞吞噬和弹飞。通过 `normalThrowAway` 捕获白萝卜等覆写 `throwAway` 的植物，只上报武器架和滚石碰撞触发的弹飞。该接口返回取消监听的函数。回调为 `fn(id, effect, sourceId, position, before, direction?)`。若首次采样前植物就被击杀，`needsSnapshot(id)` 可请求保留死亡前的快照。副本按 `direction` 回放 `Plant.throwAway`。吞噬使用 `effect: 'chiHole'`，副本调用 `absorbChiPlant` 回放 `Plant.absorbedByChiHole`。 |
| `watchRackCollisions()` | 仅在功夫世界植物方安装对 `footballmech.pushPlantLeft` 和 `pushPlantRight` 的拦截。气功和其他左右推拉遇到生效中的武器架时，沿移动方向弹飞该格植物。返回的清理函数在对局结束时恢复两个原生方法。 |
| `placeChiHole(replica = false, age = 0, signal?)` | 调用 `Square.placeKongfuChiHole`，返回是否创建成功。`age` 为已过去的对局秒数。植物方在黑洞更新期间限制每株植物的移动距离，黑洞结束或对局的 `AbortSignal` 触发时恢复原生方法。副本只播放黑洞和预警。 |
| `chiPlantFrame(id)` | 读取 `plantInLnC` 和植物的世界坐标，返回 `{lane, col, boardX}`。移动开始时 `col` 已指向落点，`boardX` 记录当前进度。原生坐标不可用时返回 `undefined`。 |
| `moveChiPlant(id, frame)` | 副本按目标格和剩余距离调用 `Plant.leapTo`。跳跃中、已到位或目标无效时跳过。 |
| `absorbChiPlant(id)` | 副本收到吞噬事件后，调用 `Plant.absorbedByChiHole` 将植物吸向右侧黑洞。返回是否已移除植物，失败时沿用通用移除流程。 |
| `canPlaceWeaponRack(lane, col)` | 通过 `LnC.tombable(true, false)` 检查地形和已有物件，另行检查生成状态和各层植物能否顶飞。道具层通过 `min_col` 限定候选列。 |
| `lilyPadColumn(lane, col)` | 根据水域、自由放置开关和原生 `LevelPlay.maxTideDistance` 判断该列的地形是否允许莲叶，忽略冷却和临时占位。无法读取原生状态时返回 `undefined`，海啸按关卡的 `StartingWaveLocation` 回退。 |
| `loadSharkModel()` | 异步读取本机 `zombossmech_beach` 预制体的 `sharkPF`，返回按行创建模型的函数。模型通过 `update(pose)` 定位并播放动画，`close()` 销毁实例。若本机缺少对应资源，则使用画布动画。 |
| `hologramSources()`、`prepareHologram(hp)`、`loadHologramModel(type)` | 植物端扫描己方单位，按每只本体的最大血量创建独立受击目标。`mount(lane, x)` 入场，`read()` 返回位置和啃食状态，返回空值时视为击破。两端用 `update(frame, age, color)` 播放模型，`close()` 释放实例。 |
| `prepareOctopus()`、`canBindOctopus(lane, col)` | 施放前预加载原生章鱼模型，逐格判断所有植物能否被捆绑。没有合格目标时技能返回 `no-target` 并退还消耗。 |
| `spawnOctopus(lane, col, replica)` | 植物端检查保护伞并调用原生 `octopusSpawn()`。镜像端等待目标植物加载，不重复触发拦截。返回支持受击、生命值校正和解缚的章鱼句柄。 |
| `prepareWeaponRacks(types)` | 若 GE 提供资源加载接口，在顶飞植物前加载本次抽到的装备。加载失败时中止施放并退费。 |
| `spawnWeaponRack(lane, col, type, replica = false)` | 植物方用 `LnC.SpawnGridItem` 允许植物暂留。四个句柄的 `ready()` 都确认武器架和植物仍有效后，统一调用 `commit()` 顶飞植物并播放特效。任一落点失效则撤回全部武器架。副本等待对应植物的移除事件。成功后返回带有 `id`、`kind`、`isAlive`、`snapshot`、`damage`、`heal` 和 `eliminate` 的句柄。格子不可用或缺少原生组件时返回 `undefined`。 |
| `watchMowers(fn)`、`replicaMowers()` | 植物方回调 `fn(zombieId, position, mowerFrame, direction)`，监听对象含 `snapshot()` 与 `close()`。副本用 `sync(available, frames)`、`impact(lane, frame)`、`tick(dt)`、`close()`。 |
| `watchSunDrops()`、`mirrorSunDrops()` | 原生草坪返回 `snapshot()` 与 `close()`。副本返回 `sync(frames)`、`tick(dt)` 与 `close()`。从原生 `Droppings` 读层级，通过 `NodePools` 生成和回收阳光。 |
| `setFogColumns(columns)`、`fogSnapshot()`、`syncFog(tiles)` | 通过 `Square` 读写具有 `PvPSceneFog` 标记的原生迷雾格。 |
| `watchFogTargets()`、`lightenReplicaFog()` | 前者从普通索敌结果中过滤掉目标所在行第一格有效迷雾及其右侧的僵尸，后者降低僵尸方雾层浓度。成功时返回清理函数。雾层接口不可用时后者返回 `undefined`，副本在下次有雾的快照重试。 |
| `watchBossFriendlyFire()` | 仅植物端的 `NativeLawn.begin()` 调用。首领落地、冲锋和施放技能时排除同阵营僵尸。声波与风暴按投射物的 `enemyType` 区分敌我，鲨鱼、地火和沙袋触发的陷阱沿用释放时的阵营。安装成功时返回清理函数，对局结束时先于迷雾索敌恢复原生方法。无可用方法时返回 `undefined`。 |
| `trackReplicaPlant(id)`、`syncPlantAnimation(id, animation, playbackScale)` | 植物副本生成时立即抑制本地攻击。跟踪句柄提供 `speed(rate)` 和 `close()`。动作回放独立于本地攻击抑制。 |
| `watchProjectiles()`、`mirrorProjectiles()` | 前者采集原生子弹和命中位置，后者用原生骨骼显示并插值，结束时调用 `close()`。 |
| `watchBattleSounds()`、`mirrorBattleSounds()` | 前者通过 `watchPlant(id)` 监听植物的原生回调，`snapshot(baseline)` 返回混音器实际播放的战斗音效。植物移除时撤销监听，对局结束时调用 `close()`。后者通过 `sync(sounds, at, baseline)` 跟随快照回放，使用本机音量。 |
| `spawnDinosaur(type, lane)` | 用原生 `DinosaurEnum` 和 `dinosaurs.createDinosaurByID`。异步返回是否得到有效原生节点。 |
| `hasPlantInCell(lane, col)`、`moveZombieInLane(id, lane, col)` | 检查原生植物或排队中的种植。设置原生僵尸世界坐标，调用 `judgeInLnC()` 刷新所在格。 |
| `spawnGravestones(cells, type)`、`raiseDead(type, zombies)`、`listTombs(type)` | 调用原生生成墓碑和格子物件出怪的波次动作。墓碑查询直接访问 `GridItemPool`，用途包括核对原生结果和补齐快照。 |
| `playSandstorm(lane, fromCol, toCol, texture, seconds, elapsed?)` | 在原生僵尸渲染层放置沙尘暴预制体，资源不可用时使用模组贴图。`elapsed` 可提供当前播放位置，用于和位移同步或从中途恢复。 |
| `cannonTargetAvailable(lane, col)` | 使用原生 `Square.getLnC` 和 `LnC.isSolidOrDeck` 确认地面或甲板。返回 `false` 表示不可炮击，底层不可用时返回 `null`。 |
| `playCannonFlight(cells, elapsed)` | 使用准星和僵王火箭的 DragonBones 动画，按对局时间推进。只创建显示节点，不加载原生投射物的伤害逻辑。资源不可用时返回 `false`，由 HUD 绘制。 |
| `playCannonImpact(cells)` | 优先使用僵王火箭爆炸粒子，缺失时使用普通爆炸粒子，整轮只播放一次音效。全部落点处理成功时返回 `true`。出现失败时回收已获取的节点并返回 `false`，交给 HUD 表现。 |

僵尸选卡预览通过 `Zombies.ts` 的 `zombies.getZombieCompByType(type, true)` 构建一个展示实例，使用类型自带的防具和挂点。预览实例停用战斗逻辑，并随切卡或离开场景销毁。 [预览实现](../mod/src/game/nativeCards.js)

## 5. 场景道具扩展接口

### 数据配置

| 文件 | 关键列 |
| --- | --- |
| [`rules.csv`](../mod/data/rules.csv) | `world, stage, mowers, enabled, night` 及起始资源、计时和放置配置。`brain_rates` 用 `\|` 分隔六档每秒收入。`zombie_cooldown_rate` 为僵尸卡冷却速度倍率，当前为 1.3。加载卡表时用 `cooldown_s` 除以该倍率，助手和客户端使用同一结果。`plant_max_col` 当前用于机器人种植。 |
| [`zombies.csv`](../mod/data/zombies.csv) | `world, zombie_id, brain_cost, cooldown_s, unlock_s, order, enabled`。 |
| [`scene_resources.csv`](../mod/data/scene_resources.csv) | `world, resource_id, start, max, passive_per_30s, kill_plant_ratio, mower_bonus, icon, texture`，另有显示名。所有世界的僵尸方能量上限固定为 5 格，保留 `max` 列以兼容旧表。 |
| [`scene_items.csv`](../mod/data/scene_items.csv) | `world, item_id, target, min_col, handler, entity_type, param, cost, cooldown_s, unlock_s, order, texture, placements, option_cooldowns`，另有显示名和 `icon`。配置了资源的世界才可使用这些道具卡。 |
| [`scene_item_options.csv`](../mod/data/scene_item_options.csv) | `world + item_id` 关联道具，`option_id` 在该道具内唯一。选项可覆盖 `cost, cooldown_s, unlock_s, entity_type, param`，行序控制菜单顺序。 |

`itemChoice(card, optionId)` 把选项覆盖合并到临时卡对象。`target` 取 `none`、`lane` 或 `cell`。`placements` 设置一次激活可放置几次，`option_cooldowns=1` 使用独立选项冷却。当前的剩余次数按道具 ID 记账，因此重新选择有效药水类型时仍会使用这批剩余次数。 [数据加载](../mod/src/data/tables.js) · [选项与计费](../mod/src/match/economy.js)

### `EFFECTS` 注册表

`EFFECTS` 是 `items.js` 内部的 `Map`。复用现有行为时改 CSV 即可，新增行为时按 `handler` 注册以下约定。返回值中的 `ok` 决定是否保留权威扣费。 [道具分派实现](../mod/src/game/items.js)

「腐朽阳光」由房主助手直接处理 `decaySun` 的扣费、生成和到期奖励。僵尸方点击后，助手按 ID 暂时移除阳光，保留原落点和截止时间。原生草坪执行获准的 `detonateSun(id, lane, col)`，逐层应用伤害。

仅当草坪返回 `ok: false` 且 `sunUnspent: true` 时，助手才恢复原阳光。若此时已到期，立即按触地规则发放一次 50 脑子。未到期可用新序号重试，重发旧序号只返回原结果。伤害生效后，特效或快照发送失败均不恢复阳光。已消耗或已到期的阳光再次被点击时返回 `sun-gone`。

| 回调 | 约定 |
| --- | --- |
| `use(items, card, lane, col)` | 原生草坪执行效果，返回或异步返回 `{ok, reason?, visual?, snapshot?, eliminated?}`，可附业务结果。`card` 已合并选项。`items.visual(visual, local = true)` 向助手上报事件并返回带帧号和时间的消息。默认同时在本地播放。原生黑洞已经在植物方播放，调用时传入 `false`，只让副本回放。成功时可用 `snapshot: true` 请求立即下发快照。 |
| `visual(engine, payload, textures, elapsed)` | 播放一次视觉效果。`elapsed` 可选，返回自事件开始经过的对局秒数。返回布尔值或其 Promise，`true` 表示已处理，`false` 交给 HUD。原生效果已经发生时只在副本回放。 |
| `snapshot(engine)` | 每份快照采样可持续状态，写到 `sceneItems[handler]`。返回 `undefined` 时省略此字段。 |
| `sync(engine, state)` | 副本应用该处理器的快照状态。应能重复应用同一份数据，并处理空集合等清除信号。 |

冰河世纪的「暴风雪」使用 `snowstorm`，目标为 `none`，每次消耗 1 点能量。配置表中 `entity_type` 为 `iceage_armor1`。双股寒风扫过全部五行，雪卷从零基列区间 [3, 5) 取落点。见[冰河测试](../test/iceage.test.js)。

冰河世纪的「极寒领域」使用 `polar_domain`、`handler = polarDomain`、`target = none`。开局 20 秒解锁，消耗 2 点能量，冷却 25 秒，作用 15 秒。见[领域测试](../test/polarDomain.test.js)。

炫光魔音游的「假唱天团」使用 `hologram_choir`、`handler = hologramChoir`、`target = none`。开局可用，消耗 1 点能量，冷却 15 秒。无目标时返回 `no-target` 并退还消耗。见[分身测试](../test/hologramChoir.test.js)。

冰河世纪的「冰霜铠甲」使用 `frost_armor`、`handler = frostArmor`、`target = none`。施放消耗 2 点能量，成功后立即上报快照。火焰按 `CharacterManager.ZombieDamageType.fire` 识别。

失落之城的「电闪雷鸣」使用 `night_storm`、`handler = nightStorm`、`target = none`，开局 20 秒解锁，消耗 2 点能量，冷却 20 秒。仅植物方保留施放时间。第 3 秒和第 7 秒各触发一轮闪电。以参考录像的 24 帧每秒为时间基准，每轮持续 32 帧，按草坪时间插值播放。开启系统的减少动态效果选项时跳过频闪，照明窗口保持不变。满 10 秒恢复白昼。重发同一指令沿用原结果。天空之城的同名技能独立使用 `thunder`。见[失落之城测试](../test/lostCity.test.js)。

失落之城的「机关轰炸」使用 `trap_bombardment`、`handler = trapBombardment`、`target = cell`。房主与植物端都按[机关表](../shared/lostCityTraps.js)校验坐标，普通格返回 `trap-cell`。植物端通过 `prepareSandbag(lane, col)` 取得投放函数。双方用 `sceneItems.trapBombardment = [lane, col, age]` 同步预警和落点，行列从 0 开始，age 是已过的草坪秒数。重连只重建视觉状态。

金矿热潮使用 `gold_rush`、`handler = goldRush`、`target = none`。开局 40 秒解锁，消耗 3 点能量。每行生成 `chicken_farmer` 和 `west_bull` 各 1 只，全部失败时退费。施放后第 8 秒每行生成 2 只 `prospector`、1 只 `west_bull_veteran`、1 只 `poncho`。见[西部技能测试](../test/cowboy.test.js)。

十八铜人阵使用 `bronze_formation`、`handler = bronzeFormation`、`target = none`。开局 60 秒解锁，消耗 4 点能量，冷却 45 秒。植物方在施放时、第 5 秒和第 10 秒各从最右列召唤 6 个铜人，每个独立等概率抽取 `kongfu_bronze_strong`、`kongfu_bronze_hook` 或 `kongfu_bronze_chi`。首波全部失败时返回 `spawn-failed` 并退费。首波生成成功后，后两波自动触发，无需再次发送指令。见[功夫技能测试](../test/kongfu.test.js)。

沙漠旅行使用 `desert_travel`、`handler = desertTravel`、`target = none`，消耗 2 点能量。植物端按同一行的相对位移检查接触，首次接触时将僵尸向左推 1 格。普通平射按弹道顺序与僵尸比较。穿透弹保留首次碰到风滚草之前的命中，直线穿透攻击按原生攻击范围与第一团风滚草结算，每次命中只扣一团草的生命。无法安装拦截器时退费。快照 `sceneItems.desertTravel` 每项为 `[lane, age, hp, hitAge, pushAge, brokenAge]`，所有时间均为距离快照的秒数，未发生的事件为 `null`。生命归零后保留 0.5 秒碎裂动画，期间不再参与碰撞。见[沙漠旅行测试](../test/desert.test.js)。

矿车大劫案使用 `minecart_heist`、`handler = minecartHeist`、`target = lane`。植物端通过 `spawnMinecart`、`boardMinecart` 和 `minecartHit` 创建受击目标、控制原僵尸和结算单株伤害。快照 `sceneItems.minecartHeist` 的每项包含 `id, lane, hp, speed, count, age, x`，速度单位为格每秒。结束时附加 `finish`（`impact`、`broken` 或 `stop`）和 `endAge`，受击后附加 `hitAge`。所有年龄字段都是相对快照的秒数。结束帧保留 1 秒。乘客的坐标和高度走普通实体快照。见[矿车测试](../test/minecart.test.js)。

火药桶狂欢使用 `powder_keg`、`handler = powderKeg`、`target = cell`，`param` 为每株植物的伤害值，默认 900。点中模型时，助手校验 `targetId` 仍在场并转发，植物端再次核对阵营、存活状态和绑桶状态。指定目标失效时返回 `keg-target` 并退费。未指定编号时选该格离格心最近的未绑桶友军。`sceneItems.powderKegs` 保存携带者编号数组，死亡时发布带 `lane, col, replayUntil` 的 `item` 事件。重放只显示爆炸，伤害仅由植物端结算。见[火药桶测试](../test/powderKeg.test.js)。

海盗大登陆使用 `pirate_landing`、`handler = pirateLanding`、`target = none`。消耗 2 格火药，开局 45 秒解锁，冷却 35 秒。每行 2 只 `swashbuckler` 通过 `fromlane` 入场，由原生 `LandingColumns` 决定落点。简化草坪或缺少原生行入口时使用列索引 4。每行的 `seagull`、`cannon` 和 `pirate_captain` 各 1 只，仍在列索引 8 生成。全部失败时返回 `spawn-failed` 并退费。见[海盗技能测试](../test/pirate.test.js)。

海盗炮开局 40 秒解锁，消耗 2 格火药，冷却 20 秒。`param` 为目标格数（1–3，默认 3）。发射时先按实体 ID 去重，再按行列分组，记录每格植物的实体、生命周期和阳光总价。格内至少有一株费用有效的非一次性植物才能入选。依次在最高总价、最低总价和两者之间的合格格子中各随机选择一格，名额不足时从剩余格子中随机补齐。僵尸药水、僵尸方和中立实体不参与计价或结算。落地时仅处理仍在原位的原有植物，跳过补种的植物。

`item.cells` 在飞行阶段传递锁定位置，在命中阶段只传递实际击杀位置，每格只出现一次。成功后，本地字段 `eliminated` 以 `{id, codename}[]` 返回已确认消灭的全部植物，数量可超过 3 株。原生草坪在落地时标记整格原有植物，跳过炮击触发的普通击杀回调。确认消灭后逐株上报 `plantKilled`，奖励基数 `cost` 固定为 0，房主助手按生命周期去重并统计击杀。

例如增加一个迷雾宽度只涉及既有 `fog` 处理器可接受的配置范围。增加新的持续道具时，先确定权威状态可如何快照，再把原生执行与画面方法封装到 `engine.js`。仅需一次性播放的表现可走 `item`，实体位置和生死继续走实体同步。道具测试可覆盖有效目标、无效目标、扣费与失败回退、副本重建，以及状态在重新收到快照时能否恢复。 [场景道具测试](../test/sync.test.js) · [道具栏测试](../test/match.test.js)
