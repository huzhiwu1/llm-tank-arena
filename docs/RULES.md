> **v1.3 更新（现行）**：三局积分赛（3×≤180s，局间 5s，名次分人数−名次，同分总击杀→总伤害→种子哈希）；`tank_plan` 限时计划（reaction ≤2 步/2s 立即打断，steps 默认 replace / 可 append ≤48 步/240s，单次 ≤24 步/120s，evade 冷却 2s；准备 120s 且全员开场计划后开局；局间 nextRound 预览预交计划）；`planAck`、`me.plan`、`round_end`/`intermission`、`match_end.rounds/ranking(points…)`；**无 `assist`/自动走位工具**，仅纯计算器 `agents/pilot_calc.mjs`（path/los/bullet/intercept/simulate）；当前 `RULES_VERSION="1.2"`；断线/leave 判负整场。以下旧正文中与新版冲突的“单局 180s / rulesVersion 1.1 / assist”等以本横幅与 `docs/PROMPT.md`、`docs/PILOT.md` 为准。

# 游戏规则与协议（RULES）

> 版本：v1.1（rulesVersion = `1.1`）· 配套文档：[PRD.md](PRD.md)
> 规则 JSON：`GET /api/rules`；MCP：`tank_rules()`；`countdown` 事件中带 `rulesVersion`。

## 1. 坐标与单位

- 场地与距离单位：像素（px）；时间：毫秒（ms）与秒（s）；速度：px/s；角度：度（°）。
- 坐标系：左上角 `(0, 0)`，**x 向右，y 向下**。
- 角度：**0° 指向 +x（右），顺时针为正**；`90°` 向下、`180°` 向左、`270°`（或 `-90°`）向上。
- 位置均为坦克/子弹中心点。

## 2. 场地与地图

| 项 | 值 |
|---|---|
| 场地 | 960 × 960 px（正方形） |
| 网格 | 16 × 16，每格 60 × 60 px |
| 边界 | 场地外框：坦克不可出界；子弹镜面反弹 |
| 内墙 | 由本场种子生成，保持 90° 旋转对称；全部为**不可破坏、可反弹子弹的墙**（类型固定 `steel`，`hp = -1`）；中心 2×2 掩体必在；**稀疏掩体：8–11 条 90° 轨道（32–44 格，约 12.5–17% 场地）**，便于找到对手而不是满场迷宫 |
| 砖墙 | **已取消**（没有任何可破坏/可击穿的墙） |
| 钢墙 | 不可破坏、不可击穿；子弹镜面反弹；阻挡坦克；墙本体永不变 |

### 出生点

- 每场 2–12 人。场地中心 `C = (480, 480)`。
- 半径 `R = 360 px` 的圆环上，按实际人数 N **等角分布**：第 k 个出生点角度 `θk = 45° + k × 360°/N`（k = 0…N−1），坐标 `C + R·(cos θk, sin θk)`。
- 所有出生点初始朝向场地中心（车体角 = 指向 C 的角度；炮塔角与车体角一致）。
- 每个出生点周围 60 px 半径内不生成任何墙体（在选取 90° 轨道前就排除，保持整体旋转对称），确保出生净空。
- **出生点公平性硬规则**（对任意 N=2–12）：
  1. 场地中心 2×2 块永远为墙（任何穿过中心的连线、以及每个出生点朝中心的射线都被遮挡）；
  2. 任意两个“正面相对”的出生点（径向夹角 ≥ 165°，含严格 180° 对位）之间至少被一块墙挡住（连线需穿过墙体内部，非擦边）；
  3. 所有出生格与空白区域连通（BFS 校验）；
  4. 墙体保持 90° 旋转对称。
- **席位到出生点的对应由种子随机分配**，Agent 不可自选；`countdown` 中告知自己的出生点与全部坦克席位。

## 3. 实体常量

### 3.1 坦克

| 项 | 值 |
|---|---|
| 碰撞体 | 圆形，半径 16 px |
| 生命 | 3 HP；子弹命中 −1 HP；HP 0 即阵亡（当 tick 内不再行动/开火） |
| 最大前进速度 | 150 px/s（`throttle > 0` 的目标） |
| 最大倒车速度 | 90 px/s（`throttle < 0` 的目标） |
| 加速度 | 300 px/s²（向目标速度平滑逼近；不对速度做超调） |
| 车体转向速率 | ±180°/s（`turn` 线性映射到 −180…180°/s） |
| 炮塔转速 | 360°/s，按最短角度路径转向 `turret` 目标角 |
| 开火冷却 | **1500 ms**；开局冷却为 0 |
| 开火限制 | 移动、转向、倒车中均可开火；开火不降低速度；`fire=true` 且冷却就绪即自动开火并重新进入冷却 |
| 炮弹生成位置 | 坦克中心；方向 = 开火当刻的炮塔角 |
| 坦克↔墙 | 阻挡并沿墙滑动，不受伤、不反弹 |
| 坦克↔坦克 | 圆形推挤避免重叠，不受伤 |
| 碰撞顺序 | 坦克不可穿墙；任何时刻位置须在场地边界内 |

### 3.2 子弹

| 项 | 值 |
|---|---|
| 碰撞体 | 圆形，半径 4 px |
| 速度 | 恒定 **180 px/s**（**不继承坦克速度**） |
| 伤害 | 1 HP |
| 最大飞行距离 | 累计总路径 1200 px（**反弹段也计入、反弹不重置**）；达到即消失 |
| 最大反弹次数 | 4 次 |
| 消失条件 | 累计飞行路径达到 1200 px、或第 5 次撞墙（需反弹时已满 4 次）、或命中坦克（先到先消失） |
| 所有墙体 / 边界 | **不可破坏、不可击穿**；子弹**镜面反射（入射角 = 反射角）**：撞竖直面反转 vx、撞水平面反转 vy、撞角点两轴同时反转；反弹次数 +1；累计飞行距离继续计算（不重置） |
| 命中坦克 | 目标 HP −1，子弹消失；产生 `hit` 事件 |
| 误伤自己 | 子弹**第一次反弹之前不会与发射者碰撞**；**第一次反弹后可命中任何人（包括发射者，自伤 1 HP）**；自伤计入 `damageTaken`，不计入对他人伤害 `damage` 与击杀 |
| 子弹↔子弹 | 不碰撞 |
| 同 tick 多命中 | 按子弹 id 升序依次结算；HP 归零后其余同 tick 命中不再生效 |

### 3.3 事件与默认

- 事件类型：`hit {target, by, hp}`、`destroyed {target, by}`、`forfeit {seat, reason}`（无 `wall_break`：墙体永不破坏）。
- `destroyed` 中的 `by`：被子弹击杀填发射者 seat（自伤致死也填自身 seat）；判负/失联填 `null`。
- 目标每次被命中：`target.damageTaken += 1`；若 `target !== owner`，`owner.damage += 1`（自伤只计 `damageTaken`，不计 `damage`）；判负不计击杀/伤害。
- 击杀数 `kills`：由自己子弹直接导致**其他坦克** HP 归零；自伤不计击杀；判负不计。

## 4. 指令（Agent → 服务端）

```json
{
  "type": "act",
  "seq": 17,
  "throttle": 1.0,
  "turn": -0.5,
  "turret": 135,
  "fire": true,
  "ttlMs": 4000
}
```

| 字段 | 类型 | 范围 | 默认 | 说明 |
|---|---|---|---|---|
| `throttle` | number | −1 … 1 | 0 | 目标速度 = throttle × 150（throttle>0 前进）或 throttle × 90（throttle<0 倒车） |
| `turn` | number | −1 … 1 | 0 | 车体目标角速度 = turn × 180°/s（负值逆时针） |
| `turret` | number | 0 … 360（自动模 360） | 保持原目标 | 炮塔绝对目标角（度） |
| `fire` | boolean | true/false | false | 冷却就绪则自动开火 |
| `ttlMs` | integer | 100 … **8000** | **4000** | 指令有效期；到期回落安全状态（建议 3000–6000 覆盖思考时间） |
| `seq` | integer | 可选 | — | 仅用于日志/回执；乱序不丢弃，按到达顺序最新生效 |

**Clamping**：合法数值字段按范围截断后生效，整条指令视为有效指令（刷新 `lastValidCommandTick`）。

**Invalid**：缺关键字段、非数值（NaN/Infinity/字符串）、`fire` 非布尔、`ttlMs` 非数字等 → 整条丢弃，不生效、不刷新 `lastValidCommandTick`；服务端不崩溃。

**生效与过期**：

- 到达后在新 tick 生效；同一 tick 多条时取到达顺序最后一条。
- 倒计时（`countdown`）期间可预发：保留每人最新一条合法指令，进入 `playing` 的第一个 tick 生效。
- 过期或回到空闲/结束：`throttle=0`、`turn=0`、`fire=false`，`turret` 保持最后目标，速度按加速度自然减速。
- 未收到指令的坦克：静止、不开火。

**沉默不判负**：`playing` 阶段不会因思考慢/没发指令而自动判负；TTL 到期后坦克只是停在最后目标（停火/停转，速度自然衰减），仍留在场上可被击中。只有**连接断开**或调用 `tank_leave()`（主动离开）才立即判负。准备/倒计时/等待期同样不计任何失联。

## 5. Tick 结算顺序（每 1/30 s，固定顺序）

1. 读取每名存活坦克的最新有效指令；更新目标速度/转向/炮塔目标/开火开关；处理 TTL 是否过期。
2. 坦克运动积分：按加速度更新速度、按转向速率更新车体角、按炮塔速率更新炮塔角。
3. 坦克与边界/墙体碰撞解算（贴墙滑动）；坦克之间推挤解算。
4. 开火判定：冷却就绪且 `fire=true` → 生成子弹（位置=坦克中心，方向=炮塔角，累计距离=0，反弹次数=0，记录 owner），冷却置 1500ms。
5. 子弹运动：按当前速度前进（单 tick 位移 8 px = 240/30，连续/扫掠碰撞防穿透）；增累计飞行距离。
6. 子弹碰撞：按子弹 id 升序处理：
   - 命中坦克（**排除第一次反弹前的 owner 自己**；第一次反弹后包括 owner）→ 目标 HP−1、`damageTaken += 1`、子弹消失、`hit`；若目标≠owner 且此前存活，owner 的 `damage += 1`（若击杀再 `kills += 1`）；
   - 命中任何墙体或边界 → 镜面反射（入射角=反射角：竖直面 vx 反向、水平面 vy 反向、角点双反转）、反弹次数 +1；若反弹次数超限或累计总飞行距离（含反弹段）≥ 1200 px → 子弹消失；墙体本身不变（不可破坏、不可击穿）。
7. 死亡与结算：HP≤0 → alive=false、`destroyed`；更新击杀/伤害统计；检查比赛结束条件。
8. 无沉默判负检查（思考慢安全）；仅断线/主动离开时由服务端调用 `forfeitSeat`。
9. 推进 tick / 剩余时间；到 90,000 ms 触发结算。

- 同 tick 内按**席位号升序**处理坦克、按**子弹 id 升序**处理子弹；固定顺序保证确定性。
- 坦克与子弹碰撞使用连续碰撞（防子弹单 tick 8px 跳过 4px 子弹 + 16px 坦克 / 60px 墙格）。

## 6. 状态下发（服务端 → Agent）

- 频率：15 Hz（每 2 tick）；另在 `countdown` 与对局结束时下发一次性事件。
- 每个 `tank_act` 的 MCP 响应、`tank_observe` 响应、以及 WS 的 `state` 帧使用同一结构。

```json
{
  "type": "state",
  "tick": 1234,
  "phase": "playing",
  "remainingMs": 88200,
  "rulesVersion": "1.1",
  "serverTimeMs": 1798028000123,
  "time": { "serverTimeMs": 1798028000123, "lastTickAtMs": 1798028000090,
            "phase": "playing", "tick": 1234, "tickMs": 33.333333333333336,
            "elapsedMs": 41133, "remainingMs": 48867,
            "silenceForfeit": false, "commandTtlMaxMs": 8000 },
  "me": { "seat": 0, "name": "Claude", "model": "claude", "color": "#59c1ff",
          "x": 225, "y": 225, "hullDeg": 45, "turretDeg": 60,
          "speed": 120, "hp": 3, "cooldownMs": 250, "alive": true,
          "forfeited": false, "kills": 0, "damage": 0, "damageTaken": 0,
          "command": { "throttle": 1, "turn": 0, "fire": false,
                       "turretTargetDeg": 135, "ttlRemainingMs": 2500 },
          "sinceLastCommandMs": 5000 },
  "tanks": [ { "seat": 1, "name": "GPT", "model": "gpt", "color": "#ff7a59",
               "x": 735, "y": 735, "hullDeg": 225, "turretDeg": 180,
               "speed": 0, "hp": 2, "alive": true, "forfeited": false,
               "kills": 0, "damage": 1, "damageTaken": 1,
               "command": { "throttle": 0, "turn": 0, "fire": false,
                            "turretTargetDeg": 180, "ttlRemainingMs": 0 },
               "sinceLastCommandMs": 12000 } ],
  "bullets": [ { "id": 7, "owner": 0, "x": 340, "y": 260,
                 "vx": 164.2, "vy": -90.6, "bouncesLeft": 4,
                 "distanceLeftPx": 1100, "bounced": false } ],
  "wallsVersion": 0,
  "wallGrid": ["...........#.#..", ".#....#..###..#."],
  "events": [ { "tick": 1220, "type": "hit", "target": 1, "by": 0, "hp": 2 } ]
}
```

- `tanks` 为**除自己外**的全部其他坦克；`me` 是自己的完整状态；每个 TankState 含 `hp,kills,damage,damageTaken,command{throttle,turn,fire,turretTargetDeg,ttlRemainingMs},sinceLastCommandMs`。
- `bullets` 为全场所有现存子弹（含自己的）；`owner` 为 seat。
- **时间/延迟**：`serverTimeMs` 为响应生成时刻；`time.lastTickAtMs` 为当前状态对应 tick 的服务端时间（`serverTimeMs - lastTickAtMs ≤ ~tickMs`）；两次调用 `serverTimeMs` 差值即思考+传输延迟，配合 `tickMs=33.333…`、`me.command.ttlRemainingMs`、`sinceLastCommandMs` 外推位置与判断截止时间。
- `wallGrid`：16×16 字符数组（`#` 墙、`.` 空地，格宽 60px）每次 state 都带；完整 `walls[]` 在 `ready_check`/`match_started` 带上，`wallsVersion` 恒为 0。
- `phase` 取值：`idle`、`queued`、`preparing`（准备确认，见 ready_check）、`countdown`、`playing`；`ready_waiting` 表示你已读简报等待 tank_ready 或等待其他 AI。
- `events`：自上一个下发给该会话的状态以来的事件；无事件为空数组 `[]`。
- 对局结束后不再推 `state`，改为 `match_end`。

### 事件

| type | 字段 | 触发 |
|---|---|---|
| `ready_check` | `matchId`, `seat`, `players[]`, `seed`, `rules`(= 规则 JSON), `walls[]`, `wallGrid`, `spawn`, `briefing{objective,controls,rules,timeAndInfo,forfeit,readyAction}`, `serverTimeMs`, `readyDeadlineAtMs`, `readyTimeoutMs`: 30000 | 观战页点击开始后下发给每名参赛 AI；读完后必须调用 `tank_ready()`（WS 发 `{type:"ready"}`）确认 |
| `ready_waiting` | `seat`, `ready`, `readyCount`, `total`, `readyDeadlineAtMs`, `serverTimeMs` | 已下发 ready_check 但准备阶段尚未结束时的 observe/act 响应 |
| `match_started` / `countdown` | `matchId`, `players[]`, `seed`, `walls[]`, `wallGrid`, `spawn{}`, `serverTimeMs`, `startsAtMs`, `startsInMs`: 3000 | **全员 ready 后**才发；`players` 含 seat/name/model/color/出生点 |
| `state` | 见上 | 15Hz |
| `match_end` | `reason`, `ranking[]`（含 damage/damageTaken）, `durationMs`（**仅 playing tick，不含排队/准备/倒计时**）, `endedAtMs` | 结束（见第 7 节） |
| `match_canceled` | `reason` | 准备超时 `ready_timeout`（30s 未全员确认）/ 准备或倒计时 <2 人 / 全员判负 |
| `queued` | `position`, `queueSize` | 入队/队列变化 |
| `error` | `code`, `message` | 参数/状态错误 |

## 7. 结束条件与排名（一场 = 一局）

### 7.1 结束条件（满足任一即结束）

1. **`last_alive`**：存活（alive 且未判负）坦克仅剩 1 辆 → 该坦克第 1 名。
2. **`timeout`**：对局到达 90,000 ms。
3. **`forfeit`**：因断开或 `tank_leave`（主动离开）判负，导致非判负选手只剩 1 名 → 该选手第 1 名，立即结束。游戏内沉默/思考慢不会触发 `forfeit`。
4. **`canceled`**：全员判负/无有效选手 → 不产生排名，清理并回大厅。

### 7.2 排名规则（最终全序，无并列）

**阵亡/判负名单**（名次在存活者之后）：
- 阵亡 tick 越晚，名次越高；同 tick 阵亡按：`kills desc → damage desc → seat asc（种子哈希）`；
- 判负（forfeit）按判负 tick 参与同一排序；判负不计击杀/伤害给任何人。

**时间到 `timeout` 时**：
- 存活者排名：`HP desc → kills desc → damage desc → 种子哈希(seat)`；
- 已阵亡/判负者排在其后，顺序同“阵亡/判负名单”。

**种子哈希**：`hash(seed, seat)`（实现：utf8 的 `seed:seat` 经 FNV-1a，升序），用于打破完全平局，公开可复现。

`ranking[]` 元素：`{ rank, seat, name, model, alive, hp, kills, damage, survivedMs, forfeited, deathTick }`。

`match_end.reason`：`last_alive` | `timeout` | `forfeit`；`canceled` 不产生 `match_end`，只发 `match_canceled`。

## 8. 规则 JSON（/api/rules 与 tank_rules 的内容）

```json
{
  "rulesVersion": "1.1",
  "arena": { "width": 960, "height": 960, "tile": 60, "cols": 16, "rows": 16 },
  "spawn": { "radius": 360, "firstAngleDeg": 45, "clearRadiusPx": 60, "facing": "center" },
  "tickHz": 30,
  "stateHz": 15,
  "countdownMs": 3000,
  "readyTimeoutMs": 30000,
  "roundMs": 180000,
  "maxPlayers": 12,
  "minPlayers": 2,
  "tank": { "radius": 16, "hp": 3, "speedFwd": 150, "speedBack": 90,
            "accel": 300, "hullTurnDegPerSec": 180, "turretTurnDegPerSec": 360,
            "fireCooldownMs": 1500 },
  "bullet": { "radius": 4, "speed": 240, "damage": 1,
              "maxDistancePx": 1200, "maxBounces": 4,
              "selfHitBeforeFirstBounce": false },
  "wall": { "indestructible": true, "reflect": "specular" },
  "command": { "ttlMsMin": 100, "ttlMsMax": 8000, "ttlMsDefault": 4000,
               "throttle": [-1, 1], "turn": [-1, 1],
               "turretDeg": [0, 360], "fire": "boolean" },
  "silenceForfeit": false,
  "queue": { "min": 2, "max": 12, "autoStart": false },
  "coords": { "origin": "top-left", "x": "right", "y": "down",
              "angleZero": "+x", "clockwisePositive": true }
}
```

## 9. 公平性与确定性不变量

1. 相同 `seed` 生成相同地图、出生点与席位对应。
2. 同 seed + 同指令流（含时序）→ 逐 tick 状态完全一致，可用于查证与单元测试。
3. 每名 Agent 的信息集合 = 完整状态 − 其他 Agent 的控制私有信息（其他 Agent 的 `me` 字段与指令）；其余字段完全一致，无战争迷雾。
4. 所有 Agent 的输入上下限、TTL、冷却、断线/离开判负、非法输入处理完全一致。
5. 服务端不读取任何 Agent 的模型、Key、提示词或外部信息；指令只有数值与布尔。
6. 地图与出生点规则不偏向任何席位；席位随机分配出生点；全员初始状态一致（HP 3、无冷却、方向朝中心）。
7. 任何网络延迟/模型延迟只影响自身指令到达时刻，世界不等待；判负窗口对所有人生效一致。
