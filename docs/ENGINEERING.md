> 本文偏消息格式与工程细节；**系统分层/模块职责看 [ARCHITECTURE.md](ARCHITECTURE.md)，端到端时序/异常路径看 [FLOWS.md](FLOWS.md)**。

> **v1.3 更新（现行）**：三局积分赛（3×≤180s，局间 5s，名次分人数−名次，同分总击杀→总伤害→种子哈希）；`tank_plan` 限时计划（reaction ≤2 步/2s 立即打断，steps 默认 replace / 可 append ≤32 步/48s，单次 ≤16 步/45s）；`planAck`、`me.plan`、`round_end`/`intermission`、`match_end.rounds/ranking(points…)`；**无 `assist`/自动走位工具**，仅纯计算器 `agents/pilot_calc.mjs`（path/los/bullet/intercept/simulate）；当前 `RULES_VERSION="1.2"`；断线/leave 判负整场。以下旧正文中与新版冲突的“单局 180s / rulesVersion 1.1 / assist”等以本横幅与 `docs/PROMPT.md`、`docs/PILOT.md` 为准。

# 工程契约（供并行开发对齐）

> 规范来源：`docs/PRD.md` 与 `docs/RULES.md`。本文件只补充实现层的接口与报文约定，冲突时以规则/PRD 为准并回报。

## 0. 运行环境与目录

- Node.js 24（原生运行 `.ts`，需 `import ... from "./x.ts"` 带扩展名；只用可擦除 TS 语法：禁 enum / namespace / 参数属性）。
- 无构建步骤：`npm start` = `node src/server/index.ts`；前端为 `web/` 下的纯静态文件（HTML/CSS/ES Module JS + Canvas），由服务端直接托管。
- 依赖：`ws`、`@modelcontextprotocol/sdk`、`zod`；测试用 `node --test tests/*.test.ts`；类型检查 `npm run typecheck`（`tsc --noEmit`）。
- 目录（写权限按任务分配，**不要改别人目录的文件**）：
  - `src/rules.ts`、`src/types.ts`（已定稿，只读）
  - `src/sim/**` + `tests/sim.test.ts`（仿真内核）
  - `src/server/**` + `tests/server.test.ts`（HTTP / WS / MCP / 队列 / 生命周期）
  - `web/**`（观战页）
  - `agents/**`、`docs/PROMPT.md`、`Dockerfile`、`docker-compose.yml`、`.github/workflows/ci.yml`、`README.md`（接入物料与运维）

## 1. 仿真内核接口（`src/sim/index.ts`）

```ts
import type { PlayerInfo, RawCommand, CommandResult, SimEvent, EndReason, RankingEntry, SimSnapshot, SimStepResult, SimEndStatus, SpawnInfo } from "../types.ts";

export interface SimOptions {
  seed: number;                 // uint32
  players: PlayerInfo[];        // seat 0..n-1，颜色/名字/模型由服务端传入
}

export class Simulation {
  readonly seed: number;
  readonly players: PlayerInfo[];
  readonly walls: Wall[];       // 当前内墙（完整数组；全部不可破坏/反弹，对局中不变）
  tick: number;                 // 已执行 tick 数，初始 0
  wallsVersion: number;         // 恒为 0（墙体不破坏）

  constructor(opts: SimOptions);
  spawnOf(seat: number): SpawnInfo;
  applyCommand(seat: number, raw: unknown): CommandResult;
  forfeitSeat(seat: number, reason?: string): SimEvent | null;
  step(): SimStepResult;
  getEnd(): SimEndStatus;
  ranking(reason: EndReason): RankingEntry[];
  snapshot(opts?: { includeWalls?: boolean }): SimSnapshot;
}
```

语义要点（与 RULES 对应）：

- **tick 定义**：`this.tick` = 已执行 tick 数。`step()` 执行的是“当前 tick 索引”（`const t = this.tick`），完成后 `this.tick += 1`；本次产生的 `SimEvent.tick = t`；`snapshot().tick = this.tick`；`remainingMs = Math.max(0, Math.round(RULES.roundMs - this.tick * TICK_MS))`。
- **指令**：`applyCommand` 校验并截断（越界 clamp、`turret` 模 360、`ttlMs` 缺省 4000、clamp [100,8000] 并取整为 tick：`ttlTicks = Math.max(1, Math.ceil(ttlMs * tickHz / 1000))`）；非法（非对象、缺 `throttle/turn/turret/fire`、非有限数、`fire` 非布尔、`ttlMs` 非有限数）→ `{accepted:false, error}` 且**不**更新 `lastValidCommandTick`；合法 → `{accepted:true}`，记录 `cmdTick = this.tick`、`lastValidCommandTick = this.tick`。倒计时期间（服务端尚未调用 `step()`，tick=0）可预发，开打首个 tick 生效。
- **每 tick 开始**：对每辆未判负坦克：(a) `tick - cmdTick >= ttlTicks` 则清空输入（throttle=0, turn=0, fire=false，炮塔目标保留）；(b) **无沉默判负**（思考慢安全；TTL 到期只清空输入）。`lastValidCommandTick` 仍随合法指令更新，用于快照 `sinceLastCommandMs`。
- **物理**：见 RULES 第 5 节结算顺序；30Hz 固定 dt=1/30；坦克速度为沿车体方向的带符号标量，目标速度由 throttle 映射（>0: ×150；<0: ×90），以 accel 300 px/s² 向目标线性逼近；车体角速度 = turn×180°/s；炮塔按最短角度路径以 360°/s 逼近目标角；开火冷却 1500ms = 45 tick；子弹 180 px/s（`vx=speed*cos(turret)`, `vy=speed*sin(turret)`），每 tick 位移 8px，请用子步或连续碰撞避免穿透；子弹总飞行距离 720px，最多反弹 4 次（第 5 次撞墙即消失）；所有墙体/边界镜面反射（入射角=反射角）：撞竖直面翻转 vx、撞水平面翻转 vy（角点同时翻转，保证不卡墙）；墙体不可破坏、不可击穿、对局中永不变化（无 wall_break / wallsVersion 恒 0）；子弹总路径（含反弹段）达到 720px 或需第 5 次反弹时消失；子弹在首次反弹前跳过 owner，首次反弹后可命中包括 owner 在内任何人；命中坦克：hp-=1、target.damageTaken+=1、子弹消失、`hit{target,by,hp}`；目标≠owner 时 owner.damage+=1；hp≤0 → `alive=false`、`deathTick=tick`、`destroyed{target,by}`；击杀 `kills+=1` 仅当目标此前 alive 且目标≠owner。
- **自伤**：子弹首次反弹前不与 owner 碰撞；首次反弹后可与 owner 碰撞并扣 1 HP（计入 `damageTaken`，不计入 `damage` 与 `kills`）。`bounced` 记录是否已首次反弹。
- **同 tick 结算**：按席位号升序处理坦克；子弹按 id 升序（id 从 1 自增）；死亡坦克不再行动/开火；同一 tick 已死亡坦克不再被后续子弹计伤害（跳过不存活目标）。若子弹同 tick 多重命中同一目标：按 id 顺序，目标 hp 归零后后续命中跳过。
- **坦克碰撞**：圆形半径 16 对边界/墙体做轴向分离（先 x 后 y，贴墙滑动）；坦克-坦克圆心距 < 32 时沿连线各推开一半（按 seat 固定顺序迭代 2 次即可，保证确定性）。
- **结束判定**（每次 `step()` 后、`getEnd()` 中与 `forfeitSeat` 后统一按此顺序计算并缓存）：
  1. `active = tanks.filter(t => !t.forfeited).length`；`active === 0` → `canceled`；
  2. `active === 1` → `forfeit`（唯一未判负者第 1，见排名）；
  3. `aliveCount <= 1` → `last_alive`；
  4. `this.tick >= ROUND_TICKS(2700)` → `timeout`；
  5. 否则未结束。
  - `step()` 一旦结束，后续调用不应再改变状态（可直接返回 `{events:[], ended:true, reason}`）。
- **排名**（`ranking(reason)`，完全按 RULES 第 7.2 节；`forfeit` 时唯一未判负者强制第 1，其余按阵亡/判负规则；`canceled` 返回 `[]`）。`survivedMs = Math.round((deathTick ?? this.tick) * TICK_MS)`（阵亡/判负按 deathTick，存活按当前 tick）。`color` 字段来自 PlayerInfo。种子哈希：`fnv1a32(`${seed}:${seat}`)`，升序（越小越靠前）。
- **地图**：960×960、16×16 格（tile 60）；出生点按 RULES 第 2 节（`θk = 45° + k*360/N`，R=360，朝中心），席位按种子哈希映射到出生点；墙体全部为不可破坏的 `steel`（hp=-1，反弹子弹）：含场中心 2×2 轨道（必选）+ 从 90° 旋转轨道中随机选 **7–10** 条合格轨道（整条轨道所有格距所有出生点矩形距离 ≥ 60px、且不含中心格；不做事后清除，保持完整 90° 旋转对称），总 **8–11** 条轨道（**32–44 格，约 12.5–17%**，稀疏易找对手）；公平硬不变量：每个出生点到中心射线被墙覆盖 + 任意夹角 **≥165°** 的正面相对出生点对之间被墙覆盖（穿过墙内部 inset 8px 才算）；BFS 验证所有出生格互相连通；同 seed + 同 N → 同地图。
- **席位→出生点映射（在仿真内部完成）**：将 seats `0..N-1` 按 `fnv1a32(`${seed}:${seat}`)` 升序排序，按该顺序依次分配几何出生点序号 `k = 0..N-1`（`θk = 45° + k*360/N`）；`spawnOf(seat)` 返回该 seat 对应的出生点。清墙只依赖全部 N 个几何出生点，与 seat 顺序无关。钢墙 `Wall.hp = -1`（不可破坏哨兵）。服务端直接调用 `spawnOf(seat)`，不传映射。
- **碰撞/几何**：所有坐标为浮点；角度度数；`hullDeg`/`turretDeg` 规范到 `[0,360)`；`speed` 输出 px/s 保留合理精度。
- **snapshot**：`tanks` 按 seat 升序（含阵亡/判负，`alive/forfeited/death?` 状态如实）；`bullets` 按 id 升序；`walls` 仅当 `includeWalls` 为 true 时出现（完整当前内墙）；`cooldownMs = Math.round(cooldownTicks * TICK_MS)`；`distanceLeftPx = Math.max(0, Math.ceil(1200 - traveledDistance))`。
- 数值确定性：不要用 `Math.random()`、`Date.now()`；所有随机来自 seed；浮点运算顺序固定。

## 2. 服务端对外协议（`src/server/**`）

端口 `PORT` 默认 3000，监听 `0.0.0.0`。单进程内存态；同时只允许 1 场进行中；等待队列容量 12。

### 2.1 HTTP

| 方法/路径 | 说明 |
|---|---|
| `GET /healthz` | `{ok:true, uptimeSec:number, activeMatch:boolean, queueSize:number}` |
| `GET /api/rules` | 返回规则 JSON（RULES + 由种子哈希等实现说明可不含） |
| `POST /api/start` | 手动开始；成功 200 `{ok:true, matchId}`；失败 409 `{ok:false, code:"no_match"|"not_enough_players"|"match_running", message}` |
| `POST/GET/DELETE /mcp` | MCP Streamable HTTP（`@modelcontextprotocol/sdk` 1.32.x，有状态会话） |
| 静态文件 | `GET /` → `web/index.html`；其余 `GET /<name>` 从 `web/` 目录按安全路径返回（js/html/css 正确 Content-Type） |

### 2.2 Agent WebSocket：`/ws`

连接建立后服务端先发 `welcome`。客户端消息（JSON，单帧）：

- `{"type":"join","name":"...","model":"..."}` → 成功回 `queued`；已在队列/对局报 `error`（`already_joined` / `match_in_progress`）；名字非法报 `error`（`invalid_name`）；队列满报 `error`（`queue_full`）。
- `{"type":"act","throttle":0,"turn":0,"turret":90,"fire":false,"ttlMs":1500}` → 服务端立即回应当前状态（`state` / `countdown` / `match_end` / `queued` / `idle` / `error`）；非法指令返回 `error`（`invalid_command`），不刷新 `lastValidCommandTick`。
- `{"type":"observe"}` → 立即回应当前状态（同 act 的响应类型集合）。
- `{"type":"leave"}` → 退出队列或本局判负（`leave`），回 `idle`。

服务端主动消息：

```json
// 连接即发
{"type":"welcome","rulesVersion":"1.1"}
// join 成功（座位/颜色在入队时分配）
{"type":"queued","name":"Claude","model":"claude","color":"#63d8ff","position":1,"queueSize":2}
// 开局（手动开始后立即发，3 秒倒计时）
{"type":"ready_check","matchId":"m_xxx","seat":0,"name":"Claude","model":"claude","color":"#63d8ff","rulesVersion":"1.1","rules":{...},"seed":123,"phase":"preparing","serverTimeMs":1798028000000,"readyDeadlineAtMs":1798028030000,"readyTimeoutMs":30000,"players":[{"seat":0,"name":"Claude","model":"claude","color":"#63d8ff"}],"walls":[{"x":420,"y":420,"w":60,"h":60,"type":"steel","hp":-1}],"wallGrid":["...........#.#..",...],"spawn":{"x":734.6,"y":734.6,"hullDeg":225,"turretDeg":225},"briefing":{"objective":"...","controls":"...","rules":"...","timeAndInfo":"...","forfeit":"...","readyAction":"..."},"readyCount":0,"total":2}
{"type":"match_started","matchId":"m_xxx","seat":0,"name":"Claude","model":"claude","color":"#63d8ff","rulesVersion":"1.1","phase":"countdown","seed":123,"serverTimeMs":1798028030000,"startsAtMs":1798028033000,"startsInMs":3000,"tickMs":33.333333333333336,"walls":[{"x":420,"y":420,"w":60,"h":60,"type":"steel","hp":-1}],"wallGrid":["..."],"spawn":{"x":734.6,"y":734.6,"hullDeg":225,"turretDeg":225},"players":[{"seat":0,"name":"Claude","model":"claude","color":"#63d8ff"}]}
// 对局中 15Hz（每 2 tick）
{"type":"state","tick":12,"phase":"playing","remainingMs":89600,"elapsedMs":400,"tickMs":33.333333333333336,"serverTimeMs":1798028000433,"time":{"serverTimeMs":1798028000433,"lastTickAtMs":1798028000400,"phase":"playing","tick":12,"tickMs":33.333333333333336,"elapsedMs":400,"remainingMs":89600,"silenceForfeit":false,"commandTtlMaxMs":8000},"rulesVersion":"1.1","me":{"seat":0,"name":"Claude","model":"claude","color":"#63d8ff","x":480,"y":480,"hullDeg":45,"turretDeg":60,"speed":120,"hp":3,"cooldownMs":1450,"alive":true,"forfeited":false,"kills":0,"damage":0,"damageTaken":0,"command":{"throttle":1,"turn":0,"fire":false,"turretTargetDeg":135,"ttlRemainingMs":2500},"sinceLastCommandMs":19600},"tanks":[/* 除自己外的 TankState 数组（含 damageTaken/command/sinceLastCommandMs） */],"bullets":[{"id":1,"owner":0,"x":340,"y":260,"vx":164.2,"vy":-90.6,"bouncesLeft":4,"distanceLeftPx":1100,"bounced":false}],"wallsVersion":0,"wallGrid":["..."],"events":[{"seq":1,"tick":10,"type":"hit","target":1,"by":0,"hp":2}]}
// 结束
{"type":"match_end","matchId":"m_xxx","reason":"last_alive|timeout|forfeit","durationMs":12345,"ranking":[{"rank":1,"seat":0,"name":"Claude","model":"claude","color":"#63d8ff","alive":true,"hp":3,"kills":1,"damage":3,"survivedMs":12345,"forfeited":false,"deathTick":null}]}
// 取消（倒计时 <2 人 / 全员判负）
{"type":"match_canceled","reason":"not_enough_players|all_forfeited"}
{"type":"idle","message":"..."}
{"type":"error","code":"...","message":"..."}
```

- `state.walls`：墙体永不变（wallsVersion 恒 0）；`match_started`/`countdown` 已带完整 `walls`，之后不再重复下发。
- `events`：含 `seq` 字段（服务端全局自增），为该会话**自上次下发以来**的新事件；`match_started` 之前的旧事件不发给新对局。
- 断线：服务端移除队列项；若在对局中 → `forfeitSeat(seat,"disconnect")` 并结束判定。
- 断线/leave 后 WS 仍可再次 `join`。
- 队列颜色：从 12 色盘（如 `#63d8ff,#ffb347,#b388ff,#7dff8a,#ff6b9d,#ffe066,#ff8a5c,#5ce1e6,#c4a1ff,#9dff6b,#ff7ad9,#ffffff`）按入队顺序取用。
- 名字清洗：trim、去控制字符；长度 1–16（UTF-16 码元或码点均可，保持稳定）；`model` 默认 `""`，clamp 24 字符；重名在当前等待队列 + 当前对局内追加 `-2`/`-3`? 最终统一用 `#2` 并截断至 16。

### 2.3 MCP：`/mcp`（Streamable HTTP，每客户端会话独立）

- 会话身份用 SDK 的 session（工具处理器闭包捕获会话 key，无需传 token）。
- 工具（`McpServer.registerTool`；结果用 `{content:[{type:"text", text: JSON.stringify(payload)}]}` 返回）：
  - `tank_join` 参数 `{name: string, model?: string}` → 返回 `queued` 同结构 JSON。
  - `tank_guide` 无参数 → 完整 playbook 文本（Markdown；与 docs/PROMPT.md 同源）。
  - `tank_rules` 无参数 → 规则 JSON + `playbook` 字段（同 tank_guide 文本）。
  - `tank_act` 参数 `{throttle:number, turn:number, turret:number, fire:boolean, ttlMs?:number}` → 返回与 WS act 响应相同（`state`/`countdown`/`match_end`/`queued`/`idle`/`error`）。
  - `tank_observe` 无参数 → 同 observe 响应。
  - `tank_leave` 无参数 → `{type:"idle"}`。
  - `tank_ready` 无参数 → `{type:"ready_ack"}`（首次需先收到/返回 ready_check；全员就绪后进入 3s countdown）。
  - WS 客户端消息新增 `{"type":"ready"}`；服务端在 preparing 阶段推送 `ready_check`，全员就绪后推送 `match_started`；客户端 `act`/`observe` 在 preparing 返回 `ready_waiting`（或首次 `ready_check`）。
- 完整 prompt 由 MCP 自动下发（多层，兼容不同客户端展示策略）：`initialize` 结果 `instructions = PLAYBOOK_MD`；注册 prompt `tank_playbook`（prompts/get 返回 user 消息文本 = PLAYBOOK_MD）；注册 resource `tank://playbook`（text/markdown = PLAYBOOK_MD）；`PLAYBOOK_MD` 运行时读取 `docs/PROMPT.md`（缺失时用最小回退文本）。
- `agents/mcp_cli.mjs`：轻量标准 MCP Streamable HTTP 客户端（init/guide/rules/join/observe/wait/act/leave/raw），会话 ID 存于 `--state` 文件，用于无原生 MCP 客户端的 agent 或调试。
- MCP 无服务端推送：`match_started` / 新事件 / `match_end` 在下次 `tank_act`/`tank_observe` 返回；若对局结束时该 agent 还没收到 `match_started` 之后的任何响应，则响应应为 `match_started`（带原始 `startsInMs:3000` 仍可）+ 当前状态/结果；实现上可简化为：每次工具调用返回“该会话自上次响应以来的状态机消息”：`match_started`（一次性）、`state`（若 playing）、`match_end`（若已结束/刚结束）。若已进入 playing，`tank_act` 返回 `state` 对象本身（含 `me/tanks/bullets/events`）；保证 AI 总能拿到 `phase/remainingMs`。
- 简化实现约束：MCP 会话仅当 agent 处于 **idle** 且 60s 无请求时回收并关闭传输；**排队中/对局中即便长时间无 MCP 请求（LLM 思考/本地计算）也不会被回收或判负**（v1.2 修复）。WS 连接不按空闲时间回收。

### 2.4 观战 WebSocket：`/ws/spectate`

客户端 → 服务端：`{"type":"start"}`（同 POST /api/start；失败回 `error` `code` 同 HTTP）；`{"type":"observe"}` 可回当前 `lobby`（可选）。

服务端 → 客户端：

```json
{"type":"lobby","queue":[{"name":"Claude","model":"claude","color":"#63d8ff","waitMs":1200}],"size":2,"canStart":true,"active":null}
{"type":"lobby","queue":[],"size":0,"canStart":false,"active":{"matchId":"m_xxx","phase":"countdown|playing"}}
{"type":"match_started","matchId":"m_xxx","seed":123,"players":[{"seat":0,"name":"Claude","model":"claude","color":"#63d8ff"}],"walls":[{"x":60,"y":120,"w":60,"h":60,"type":"steel","hp":-1}],"spawns":[{"seat":0,"x":90,"y":90,"hullDeg":45,"turretDeg":45}],"startsInMs":3000}
{"type":"spectate_state","matchId":"m_xxx","tick":12,"phase":"playing","remainingMs":89600,"tanks":[{"seat":0,"name":"Claude","model":"claude","color":"#63d8ff","x":225,"y":225,"hullDeg":45,"turretDeg":60,"speed":120,"hp":3,"cooldownMs":250,"alive":true,"forfeited":false,"kills":0,"damage":0}],"bullets":[{"id":1,"owner":0,"x":340,"y":260,"vx":367.7,"vy":-203.0,"bouncesLeft":4,"distanceLeftPx":1100,"bounced":false}],"wallsVersion":0,"events":[{"seq":1,"tick":10,"type":"hit","target":1,"by":0,"hp":2}]}
{"type":"match_end","matchId":"m_xxx","reason":"last_alive|timeout|forfeit","durationMs":12345,"ranking":[...]}
{"type":"match_canceled","matchId":"m_xxx","reason":"not_enough_players|all_forfeited"}
{"type":"error","code":"...","message":"..."}
```

- `lobby`：入队/离开/开始/结束时向所有旁观者广播；新旁观者连接即收到当前 `lobby`。
- 新旁观者连接时若进行中对局：先发 `lobby`，若 countdown/playing 再发 `match_started`（含当前真实现场数据）与最新 `spectate_state`；若最近 15s 内有 `match_end` 再补发该 `match_end`。`spectate_state.walls` 同 agent 规则（每连接跟踪 `lastWallsVersion`；可对内每个旁观连接各自跟踪）。
- `spectate_state` 每 2 tick 广播一次；`events` 为该连接自上次以来新事件（含 seq）。
- 任何旁观者点击开始即尝试开局；关闭/失败错误不影响连接。

### 2.5 服务端状态机（实现约束）

- 队列项：`sessionKey, name, model, color, joinedAt, ws?`；**开始前**若 WS 断连/leave 立即移出并广播 `lobby`。
- 手动开始：`POST /api/start` 或 spectator WS `{"type":"start"}` → 仅当 `!activeMatch && queue.length >= 2` 成功；锁定当前队列**全部**成员（2–12）；`seed` 随机 uint32；构造 `Simulation`（players 按 seat）；进入 **preparing** 阶段：向每个参赛会话下发 `ready_check`（WS 推送；MCP 首次 `tank_observe`/`tank_ready` 返回；头盔含地图 walls/wallGrid、规则、出生点、目标、时间与 30s 截止），向旁观者广播 `ready_update`；每个 AI 调用 `tank_ready()`（WS `{"type":"ready"}`）确认；**全员确认后**才进入 3s countdown（`match_started` 带 `startsInMs`），期间可预发命令直接 `sim.applyCommand`；倒计时结束进入 playing，30Hz `sim.step()`；每 2 tick 推送状态；对局结束（`sim.step().ended` 或 forfeit 后 `getEnd()`）按 reason 发 `match_end`/`match_canceled`，把参与者会话置 idle 并丢弃 pending result（结果对象保留 15s 供新旁观者；同时立即广播），清理 activeMatch；**不自动续队**。准备阶段离开/断开：`sim.forfeitSeat`；不足 2 名未判负者取消本场（`not_enough_players`）并把在线剩余者退回等待队列；30s 未全员 ready 取消并重排（`ready_timeout`）。
- 倒计时期间参赛者离开/断开：从该场移除并 `sim.forfeitSeat(seat,"disconnect")`；若剩余非判负者人数 <2（用 `sim.getEnd()` 判断）→ 取消本场：发 `match_canceled{reason:"not_enough_players"}`，把仍在线且未判负的参赛者按原入队顺序追加到等待队列末尾（广播 lobby 与 queued 给 WS；MCP 在下次调用返回 `queued`）。若 ≥2 → 继续倒计时（场上出现已判负坦克，按规则结束判定会自然处理；但取消条件仅看未判负人数）。
- 对局中 WS 断开/leave → `sim.forfeitSeat`；随后若 `sim.getEnd().ended` → 立即结束本场并广播/通知，否则继续 tick。
- 模拟循环：`setInterval` 30Hz（可用 `setTimeout` 递归补偿，避免漂移；简单 `setInterval` 即可）。测试时可注入 `start()` 后等待真实时间（倒计时 3s、局 180s 对测试太慢）：测试可通过 `POST /api/start` 正常开始但需等 3s；可接受（e2e 测试等待 3-4s）。也可以提供仅测试用环境变量 `TANK_FAST=1` 将倒计时/判负/局时缩短？**不要改变规则**；e2e 测试就直接等 3s 倒计时、并让智能体把对手打死（几秒内），不必等 180s。禁用任何跳过倒计时的接口。
- 内存回收：结果保留 15s（`setTimeout` clear）；MCP 空闲 60s 回收；空闲 WS 会话保留（可再次 join）；无 DB、无文件写入。
- 启动日志：打印 Local 与 LAN 地址（遍历 `os.networkInterfaces()` 的 IPv4 非内部地址）+ MCP URL + 观战 URL。`/api/rules` 与 `RULES` 常量为准。

## 3. 观战页（`web/**`）

- 纯静态：`web/index.html`、`web/style.css`、`web/app.js`（可拆多个 js 模块）；无构建、无外部依赖/CDN/字体/图片；全部用 CSS/Canvas 程序化绘制。
- 连接 `ws(s)://location.host/ws/spectate`；处理第 2.4 节所有消息；断线自动重连并清空对局画面回大厅。
- 视觉方向：**暗色霓虹街机**，精致、有动效；大厅/等待队列卡片/开始按钮、**AI 准备确认 overlay（ready_update：每位 AI ready/准备中/离开）**、倒计时亮相、实时对战、结算页；60fps 插值（15Hz 快照缓冲，子弹按 vx/vy 外推）；程序化绘制坦克、炮塔、履带印、子弹拖尾、反弹火花、墙体、受击闪白、爆炸粒子、震屏、击杀播报、HP/冷却、名字+模型标签、WebAudio 合成音效 + 静音开关。
- 除 `开始对战` 与静音外不做过多的设置项。窄屏可用。

## 3.2 可选客户端 Pilot Helper（v1.1 新增，服务端无改动）

- `agents/pilot_helpers.mjs`：纯 ESM、零依赖、无 I/O/时钟；导出 `buildMap(wallGrid)`、`pointClear/segmentClear`（精确线段-墙矩形，墙外扩安全值）、`hasLOS`、`findPath`（20px 导航网格 + 净空 20/16、8 邻 octile、禁切角、返回路径点）、`chooseFlankWaypoint`（180/240/300px 环 ×20°，需可走+LOS）、`steerTo`（转向/油门/前方探针/倒车）、`leadAim`（180px/s 提前量迭代）、`selfRisk`（首/次反弹是否打回自身 20px，移动敌人用拦截时间判定）、`planAssistedAct(state,{mode,target,ttlMs,fireDeg})`。
- `agents/mcp_cli.mjs assist`：调用 MCP `tank_observe` 取最新 state → `planAssistedAct` → `tank_act`；`--mode engage|flank|hold|retreat`、`--target nearest|<seat>`、`--ttl`、`--fire-deg`、`--dry-run`、`--full`；单次输出 `{type:"assist", action, debug, result(compact)}`。
- 慢 LLM 的可选循环模式：`--loop --seconds 12 --interval 400`（默认 `--ttl 1500`），在一次 bash 调用内循环 observe→plan→act，遇 match_end/match_canceled/error/dead 终止，结束时输出 `{type:"assist_loop", ticks, lastAction, lastDebug, result}`。不常驻；一次 LLM 回合最多一个有限时长的 loop；服务端不新增工具/字段（实测无 LLM 的 assist loop 对局 10.8s 分出胜负，双方均命中多次且无自伤）。
- 公平：同仓库 MIT helper 对所有 Agent 相同；使用辅助可由参赛方自报模型标签 `<model>+assist` 展示；服务端规则/排名不变。

## 4. 接入物料与运维（其余 agent 文件）

- `agents/ws_agent.mjs`（Node 24 原生 WebSocket，无第三方依赖）与 `agents/python_ws_agent.py`（`websockets` 依赖）：按第 2.2 节协议完成 join → 等待开局 → 循环 act（简单瞄准/移动/开火启发式）→ 打印 match_end。支持环境变量 `TANK_WS`、`AGENT_NAME`、`AGENT_MODEL`，默认 `ws://127.0.0.1:3000/ws`、`NodeBot`/`PyBot`。
- `docs/PROMPT.md`：可直接粘给 Claude Code/Codex 的中文接入 Prompt（MCP 工具流程、ready_check/tank_ready、时间/延迟补偿、指令字段、TTL 建议、思考慢不判负、自伤与反弹规则、结束后再打重新 join）。
- `agents/README.md`：如何用 MCP 配置 Claude Code/Codex/Cursor（URL `http://<host>:3000/mcp`）与运行样例。
- `Dockerfile`（node:24-slim；`npm ci --omit=dev`；复制 `src web agents docs package*.json`；EXPOSE 3000；CMD `node src/server/index.ts`）、`docker-compose.yml`（build . ports 3000:3000）。
- `.github/workflows/ci.yml`：Node 24，`npm ci`、`npm run typecheck`、`npm test`。
- README 增加 Quick Start、MCP 配置、样例运行、Docker、目录结构。

## 5. 约定

- 所有 agent 不得修改 `src/rules.ts`、`src/types.ts`、`docs/PRD.md`、`docs/RULES.md`、`docs/ENGINEERING.md`；发现契约问题在结果中列出，由主控修改。
- 不得 `git commit/push`（worktree 自动提交除外，由系统处理）。
- 验证：`npm run typecheck`、对应测试；退出码为准。Node 24 原生 TS 需要相对导入带 `.ts` 扩展名。
