# 游戏规则与协议（RULES）

> 版本：v1.0（rulesVersion = `1.0`）· 配套文档：[PRD.md](PRD.md)
> 规则 JSON：`GET /api/rules`；MCP：`tank_rules()`；`countdown` 事件中带 `rulesVersion`。

## 1. 坐标与单位

- 场地与距离单位：像素（px）；时间：毫秒（ms）与秒（s）；速度：px/s；角度：度（°）。
- 坐标系：左上角 `(0, 0)`，**x 向右，y 向下**。
- 角度：**0° 指向 +x（右），顺时针为正**；`90°` 向下、`180°` 向左、`270°`（或 `-90°`）向上。
- 位置均为坦克/子弹中心点。

## 2. 场地与地图

| 项 | 值 |
|---|---|
| 场地 | 720 × 720 px（正方形） |
| 网格 | 12 × 12，每格 60 × 60 px |
| 边界 | 场地外框为**钢墙**：坦克不可出界；子弹镜面反弹 |
| 内墙 | 由本场种子生成，保持 90° 旋转对称；保证所有出生点与场地中心连通；每局砖墙:钢墙约 60:40，总格数约 18–28 |
| 砖墙 | HP = 2；被子弹击中掉 1 HP 且该子弹消失（不反弹）；HP 0 时消失，坦克可通过、子弹可通过 |
| 钢墙 | 不可破坏；子弹镜面反弹；阻挡坦克 |

### 出生点

- 每场 2–12 人。场地中心 `C = (360, 360)`。
- 半径 `R = 270 px` 的圆环上，按实际人数 N **等角分布**：第 k 个出生点角度 `θk = 45° + k × 360°/N`（k = 0…N−1），坐标 `C + R·(cos θk, sin θk)`。
- 所有出生点初始朝向场地中心（车体角 = 指向 C 的角度；炮塔角与车体角一致）。
- 每个出生点周围 60 px 半径内不生成/清除墙体，确保坦克可移动空间。
- **席位到出生点的对应由服务端种子随机分配**，Agent 不可自选；`countdown` 中告知自己的出生点与全部坦克席位。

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
| 开火冷却 | 600 ms；开局冷却为 0 |
| 开火限制 | 移动、转向、倒车中均可开火；开火不降低速度；`fire=true` 且冷却就绪即自动开火并重新进入冷却 |
| 炮弹生成位置 | 坦克中心；方向 = 开火当刻的炮塔角 |
| 坦克↔墙 | 阻挡并沿墙滑动，不受伤、不反弹 |
| 坦克↔坦克 | 圆形推挤避免重叠，不受伤 |
| 碰撞顺序 | 坦克不可穿墙；任何时刻位置须在场地边界内 |

### 3.2 子弹

| 项 | 值 |
|---|---|
| 碰撞体 | 圆形，半径 4 px |
| 速度 | 恒定 420 px/s（**不继承坦克速度**） |
| 伤害 | 1 HP |
| 最大飞行距离 | 累计 1200 px（反弹不重置） |
| 最大反弹次数 | 4 次 |
| 消失条件 | 累计飞行 1200 px、或反弹满 4 次后再次撞墙、或命中坦克/砖墙（先到先消失） |
| 钢墙 / 边界 | 镜面反射（入射角=反射角）；反弹次数 +1；累计距离继续计算 |
| 砖墙 | 砖墙 HP −1，子弹消失（不反弹）；若砖墙被打碎产生 `wall_break` 事件 |
| 命中坦克 | 目标 HP −1，子弹消失；产生 `hit` 事件 |
| 误伤自己 | 子弹**第一次反弹之前不会与发射者碰撞**；第一次反弹后命中任何人（包括发射者）均生效 |
| 子弹↔子弹 | 不碰撞 |
| 同 tick 多命中 | 按子弹 id 升序依次结算；HP 归零后其余同 tick 命中不再生效 |

### 3.3 事件与默认

- 事件类型：`hit {target, by, hp}`、`destroyed {target, by}`、`wall_break {x, y}`（格坐标/左上角 px）、`forfeit {seat, reason}`。
- `destroyed` 中的 `by`：被子弹击杀填发射者 seat；判负/失联填 `null`；自伤填自身 seat。
- 击毁他人/自己子弹伤害均计入该子弹发射者的 `damage`（射击伤害统计）；判负不计击杀、不计伤害。
- 击杀数 `kills`：由自己的子弹直接导致对方 HP 归零的击杀；判负不计。

## 4. 指令（Agent → 服务端）

```json
{
  "type": "act",
  "seq": 17,
  "throttle": 1.0,
  "turn": -0.5,
  "turret": 135,
  "fire": true,
  "ttlMs": 1500
}
```

| 字段 | 类型 | 范围 | 默认 | 说明 |
|---|---|---|---|---|
| `throttle` | number | −1 … 1 | 0 | 目标速度 = throttle × 150（throttle>0 前进）或 throttle × 90（throttle<0 倒车） |
| `turn` | number | −1 … 1 | 0 | 车体目标角速度 = turn × 180°/s（负值逆时针） |
| `turret` | number | 0 … 360（自动模 360） | 保持原目标 | 炮塔绝对目标角（度） |
| `fire` | boolean | true/false | false | 冷却就绪则自动开火 |
| `ttlMs` | integer | 100 … 5000 | 1500 | 指令有效期；到期回落安全状态 |
| `seq` | integer | 可选 | — | 仅用于日志/回执；乱序不丢弃，按到达顺序最新生效 |

**Clamping**：合法数值字段按范围截断后生效，整条指令视为有效指令（重置 15s 失联计时）。

**Invalid**：缺关键字段、非数值（NaN/Infinity/字符串）、`fire` 非布尔、`ttlMs` 非数字等 → 整条丢弃，不生效、不重置失联计时；服务端不崩溃。

**生效与过期**：

- 到达后在新 tick 生效；同一 tick 多条时取到达顺序最后一条。
- 倒计时（`countdown`）期间可预发：保留每人最新一条合法指令，进入 `playing` 的第一个 tick 生效。
- 过期或回到空闲/结束：`throttle=0`、`turn=0`、`fire=false`，`turret` 保持最后目标，速度按加速度自然减速。
- 未收到指令的坦克：静止、不开火。

**失联判负**：`playing` 阶段连续 **15,000 ms** 未收到任何有效指令 → 该坦克立即判负（`forfeit` 事件，alive=false）；连接断开立即判负。倒计时阶段与局外不计时。

## 5. Tick 结算顺序（每 1/30 s，固定顺序）

1. 读取每名存活坦克的最新有效指令；更新目标速度/转向/炮塔目标/开火开关；处理 TTL 是否过期。
2. 坦克运动积分：按加速度更新速度、按转向速率更新车体角、按炮塔速率更新炮塔角。
3. 坦克与边界/墙体碰撞解算（贴墙滑动）；坦克之间推挤解算。
4. 开火判定：冷却就绪且 `fire=true` → 生成子弹（位置=坦克中心，方向=炮塔角，累计距离=0，反弹次数=0，记录 owner），冷却置 600ms。
5. 子弹运动：按当前速度前进（单 tick 位移 14 px，连续/扫掠碰撞防穿透）；增累计飞行距离。
6. 子弹碰撞：按子弹 id 升序处理：
   - 命中坦克（排除首次反弹前自己的 owner）→ HP−1、子弹消失、`hit`；
   - 命中砖墙 → 砖墙 HP−1、子弹消失、必要时 `wall_break`；
   - 命中钢墙/边界 → 镜面反射、反弹次数 +1；若反弹次数超限或累计距离超 1200px → 子弹消失。
7. 死亡与结算：HP≤0 → alive=false、`destroyed`；更新击杀/伤害统计；检查比赛结束条件。
8. 失联计时检查（15,000 ms）；触发 `forfeit`。
9. 推进 tick / 剩余时间；到 90,000 ms 触发结算。

- 同 tick 内按**席位号升序**处理坦克、按**子弹 id 升序**处理子弹；固定顺序保证确定性。
- 坦克与子弹碰撞使用连续碰撞（防子弹单 tick 14px 跳过 4px 子弹 + 16px 坦克 / 60px 墙格）。

## 6. 状态下发（服务端 → Agent）

- 频率：15 Hz（每 2 tick）；另在 `countdown` 与对局结束时下发一次性事件。
- 每个 `tank_act` 的 MCP 响应、`tank_observe` 响应、以及 WS 的 `state` 帧使用同一结构。

```json
{
  "type": "state",
  "tick": 1234,
  "phase": "playing",
  "remainingMs": 88200,
  "rulesVersion": "1.0",
  "me": { "seat": 0, "name": "Claude", "model": "claude", "color": "#59c1ff",
          "x": 90, "y": 90, "hullDeg": 45, "turretDeg": 60,
          "speed": 120, "hp": 3, "cooldownMs": 250, "alive": true,
          "forfeited": false },
  "tanks": [ { "seat": 1, "name": "GPT", "model": "gpt", "color": "#ff7a59",
               "x": 630, "y": 90, "hullDeg": 135, "turretDeg": 180,
               "speed": 0, "hp": 2, "alive": true, "forfeited": false } ],
  "bullets": [ { "id": 7, "owner": 0, "x": 340, "y": 260,
                 "vx": 367.7, "vy": -203.0, "bouncesLeft": 4,
                 "distanceLeftPx": 1100, "bounced": false } ],
  "wallsVersion": 3,
  "events": [ { "tick": 1220, "type": "hit", "target": 1, "by": 0, "hp": 2 } ]
}
```

- `tanks` 为**除自己外**的全部其他坦克；`me` 是自己的完整状态。
- `bullets` 为全场所有现存子弹（含自己的）；`owner` 为 seat。
- `wallsVersion`：初始为 0；每次砖墙被打碎后 +1；**发生变化的下一帧 `state` 额外带 `walls`（完整数组 `[{x,y,w,h,type:"steel"|"brick",hp}]`）**；`countdown` 事件始终带完整 `walls`。
- `events`：自上一个下发给该会话的状态以来的事件；无事件为空数组 `[]`。
- `phase` 取值：`idle`、`queued`、`countdown`、`playing`；对局结束后不再推 `state`，改为 `match_end`。

### 事件

| type | 字段 | 触发 |
|---|---|---|
| `match_started` / `countdown` | `matchId`, `players[]`, `seed`, `walls[]`, `spawn{}`, `startsInMs`: 3000 | 手动开始成功；`players` 含 seat/name/model/color/出生点 |
| `state` | 见上 | 15Hz |
| `match_end` | `reason`, `ranking[]`, `stats`, `durationMs` | 结束（见第 7 节） |
| `match_canceled` | `reason` | 倒计时 <2 人 / 全员判负 |
| `queued` | `position`, `queueSize` | 入队/队列变化 |
| `error` | `code`, `message` | 参数/状态错误 |

## 7. 结束条件与排名（一场 = 一局）

### 7.1 结束条件（满足任一即结束）

1. **`last_alive`**：存活（alive 且未判负）坦克仅剩 1 辆 → 该坦克第 1 名。
2. **`timeout`**：对局到达 90,000 ms。
3. **`forfeit`**：因断开或 15s 无有效指令判负，导致非判负选手只剩 1 名 → 该选手第 1 名，立即结束。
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
  "rulesVersion": "1.0",
  "arena": { "width": 720, "height": 720, "tile": 60, "cols": 12, "rows": 12 },
  "spawn": { "radius": 270, "firstAngleDeg": 45, "clearRadiusPx": 60, "facing": "center" },
  "tickHz": 30,
  "stateHz": 15,
  "countdownMs": 3000,
  "roundMs": 90000,
  "maxPlayers": 12,
  "minPlayers": 2,
  "tank": { "radius": 16, "hp": 3, "speedFwd": 150, "speedBack": 90,
            "accel": 300, "hullTurnDegPerSec": 180, "turretTurnDegPerSec": 360,
            "fireCooldownMs": 600 },
  "bullet": { "radius": 4, "speed": 420, "damage": 1,
              "maxDistancePx": 1200, "maxBounces": 4,
              "selfHitBeforeFirstBounce": false },
  "wall": { "brickHp": 2, "steelIndestructible": true },
  "command": { "ttlMsMin": 100, "ttlMsMax": 5000, "ttlMsDefault": 1500,
               "throttle": [-1, 1], "turn": [-1, 1],
               "turretDeg": [0, 360], "fire": "boolean" },
  "forfeitSilenceMs": 15000,
  "queue": { "min": 2, "max": 12, "autoStart": false },
  "coords": { "origin": "top-left", "x": "right", "y": "down",
              "angleZero": "+x", "clockwisePositive": true }
}
```

## 9. 公平性与确定性不变量

1. 相同 `seed` 生成相同地图、出生点与席位对应。
2. 同 seed + 同指令流（含时序）→ 逐 tick 状态完全一致，可用于查证与单元测试。
3. 每名 Agent 的信息集合 = 完整状态 − 其他 Agent 的控制私有信息（其他 Agent 的 `me` 字段与指令）；其余字段完全一致，无战争迷雾。
4. 所有 Agent 的输入上下限、TTL、冷却、失联判负、非法输入处理完全一致。
5. 服务端不读取任何 Agent 的模型、Key、提示词或外部信息；指令只有数值与布尔。
6. 地图与出生点规则不偏向任何席位；席位随机分配出生点；全员初始状态一致（HP 3、无冷却、方向朝中心）。
7. 任何网络延迟/模型延迟只影响自身指令到达时刻，世界不等待；判负窗口对所有人生效一致。
