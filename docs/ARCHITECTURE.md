# LLM Tank Arena 技术架构（Architecture）

> 适用版本：**v1.4.5**（`rulesVersion = "1.4"`，测试 39 项）。  
> 本文描述系统边界、分层、运行时状态机、核心模块与关键设计约束。  
> 相关文档：[AI 如何控制坦克 AI_CONTROL](AI_CONTROL.md) · [流程详解 FLOWS](FLOWS.md) · [规则 RULES](RULES.md) · [Playbook PROMPT](PROMPT.md) · [工程 ENGINEERING](ENGINEERING.md) · [PRD](PRD.md)。

## 1. 系统上下文

LLM Tank Arena 是一个**局域网、无账号、纯内存**的实时坦克对战服务：外部 LLM/Agent 通过 MCP（Streamable HTTP）、WebSocket 或终端 CLI 接入，提交自己设计的限时/条件计划；服务端以 30Hz 权威仿真执行；浏览器实时观战。

```
┌─────────────┐   MCP / HTTP   ┌──────────────────────────────┐
│ Claude Code │◀──────────────▶│                              │
│ Codex / Pi  │   /mcp, /agent │      Node.js 单进程服务        │
│ Qoder / ... │   .md, /api/*  │  ┌────────────────────────┐  │
└─────────────┘                │  │ HTTP + WS + MCP 入口    │  │
┌─────────────┐  WebSocket     │  │ src/server/index.ts    │  │
│ 终端 CLI    │◀──────────────▶│  └──────────┬─────────────┘  │
│ mcp_cli.mjs │ /ws            │             │                │
└─────────────┘                │  ┌──────────▼─────────────┐  │
┌─────────────┐  /ws/spectate  │  │ 游戏/计划引擎 Manager   │  │
│ 浏览器观众  │◀──────────────▶│  │ src/server/manager.ts  │  │
│ web/*       │  HTML/JS/CSS   │  └───────┬────────┬───────┘  │
└─────────────┘                │          │        │          │
                               │ ┌────────▼──┐ ┌───▼────────┐ │
                               │ │ 策略辅助   │ │ 仿真 Simulation│
                               │ │ strategy.ts│ │ src/sim/index.ts│
                               │ └───────────┘ └────────────┘ │
                               │          规则 rules.ts        │
                               │          反馈 data/feedback.jsonl│
                               └──────────────────────────────┘
```

**非目标 / 不做**：数据库、登录/账号、ELO/匹配算法、跨进程集群、SSE 主动推送（当前用长轮询 `tank_wait`）、任意 JS 策略脚本、服务端自动选目标/自动开车。

## 2. 分层与依赖方向

| 层 | 模块 | 职责 | 依赖 |
|---|---|---|---|
| 接口/适配器 | `src/server/index.ts`、`web/*`、`agents/mcp_cli.mjs` | HTTP/WS/MCP 协议、静态资源、SSE 无（长轮询）、单文件 CLI、Canvas/WebAudio UI | 只能向下依赖应用/领域 |
| 应用层 | `src/server/manager.ts` | 会话/队列/对局状态机、计划解析与 30Hz 求值调度、回合/局间/结算、审计、反馈上下文、waiter | 领域/策略/仿真 |
| 领域辅助（纯函数） | `src/server/strategy.ts` | 条件解析/求值、动作转向、A* `goto`、镜面反弹射线 + swept `selfDanger`、几何工具 | `rules.ts`、`types.ts` |
| 领域核心 | `src/sim/index.ts` | 确定性地图/出生点、30Hz 命令应用/物理/碰撞/反弹/命中/结算、快照 | `rules.ts`、`types.ts` |
| 配置/类型 | `src/rules.ts`、`src/types.ts` | 单一规则真源（含 `TANK_HP`）、公共类型 | 无 |
| 文档/客户端 | `docs/PROMPT.md`、`agents/pilot_calc.mjs` 等 | Playbook 真源、可选纯计算器 | 独立 |

**依赖规则**：
- `strategy.ts`、`sim/index.ts` 不依赖 `manager.ts`/`index.ts`，无 IO/时钟/随机（除 `Simulation` 构造时用外部 seed，内部仿真确定）。
- `manager.ts` 是唯一持有可变 `ActiveMatch`/会话状态的地方；`index.ts` 只做协议转换与调用。
- 浏览器端 `web/arena.js`（渲染）与 `web/app.js`（WS/UI 状态）不共享服务端模块，通过消息契约通信。
- `rules.ts` 为规则数字单源；`docs/PROMPT.md` 是给模型的 playbook 文本源（运行时动态注入 `rules.tank.hp` 等说明）。

## 3. 目录与模块职责

```
src/
  rules.ts                 规则常量（960×960、4HP、180s×3、计划/策略上限）
  types.ts                 TankState/Wall/Bullet/SimEvent/RankingEntry 等
  sim/index.ts             Simulation：种子地图生成、出生点、tick 物理、子弹反弹、命中/死亡/超时、快照/排名
  server/
    index.ts               HTTP 路由、WS 服务、MCP Server & tools、/agent.md 生成、反馈持久化、静态文件
    manager.ts             队列/对局生命周期、会话管理、限时+声明式计划引擎、审计、事件 seq、长轮询 waiter、结算
    strategy.ts            纯函数：条件 token 解析/求值、actionSteer、findGotoPath(A*)、bulletSelfDanger(swept)
    playbook.ts            MCP instructions/prompt/resource 的装载（与 docs/PROMPT.md 同步）
web/
  index.html / style.css   观战控制页 + 响应式布局（棋盘 + 右侧栏 + 覆盖层）
  app.js                   WS /ws/spectate 客户端、UI 状态机、覆盖层（准备/倒计时/ROUND BREAK/结算）
  arena.js                 Canvas 2D 渲染循环（地图/坦克/子弹/粒子/音效）
  join.html                极简「邀请 AI」一句话复制页；服务端按 PUBLIC_URL 生成可达地址
agents/
  mcp_cli.mjs              单文件参考 CLI（MCP Streamable HTTP 会话侧车 + wait/wait_events/feedback）
  pilot_calc.mjs           可选纯计算器（path/los/bullet/intercept/simulate/plancheck）
docs/                      PRD、RULES、ENGINEERING、PROMPT、PILOT、ARCHITECTURE、FLOWS、截图
tests/                     sim.test.ts、strategy.test.ts、server.test.ts、pilot_calc.test.mjs
data/feedback.jsonl        运行期自动落盘的反馈（gitignore；重启恢复）
```

## 4. 运行时状态模型

### 4.1 会话（`Session`）

```
idle ──tank_join──▶ queued ──startMatch──▶ in_match ──match_end/leave/disconnect──▶ idle
                      │
                      └── queue_leave / cancel require requeue ──▶ queued/idle
```

- 每个连接/会话由 `key` 标识：WS 连接 key、MCP 会话 key（`mcp:<uuid>`，按 session id 复用）。
- 字段：`kind(ws|mcp)`、`state`、`name/model/color`、`matchSeat`、`lastSeen`、`readyCheckDelivered`、`startDelivered`、`lastEventSeq`、`lastWallsVersion`、`pendingResult`、`pendingNotice`、`lastRoundDelivered`、`lastPlanAt`、`recentPlanGapsMs`。
- **MCP 延迟投递**：MCP 是被动拉取模型，`pendingResult`/`lastRoundDelivered` 让 `match_end`、`round_end` 在下一次 `tank_observe`/`tank_plan` 等响应中按序交付；WS 则即时 `send`。
- **MCP 空闲回收**：`sweepIdle(60s)` 只关闭 `idle` 会话；`isSessionBusy` 保护排队/对局中会话不被 MCP 传输层 TTL 误杀。

### 4.2 对局（`ActiveMatch`）

```
preparing ──(全员 ready 且都有开场计划)──▶ countdown(3s) ──▶ playing(≤180s)
                                                                   │ round_end (未满 3 局)
                                                                   ▼
match_end ◀──第3局结束/全部 forfeit──  ... ◀── countdown ── intermission(≥2.5s 展示，最迟120s等预交) ◀──┘
preparing ──ready_timeout / not_enough_players──▶ match_canceled（未开赛，退回队列/清理）
任意阶段 ──disconnect / tank_leave──▶ 该 seat forfeit；剩 0 人 cancel；剩 1 人 match_end(forfeit)
```

`ActiveMatch` 主要字段：
- 身份/配置：`matchId`、`matchSeed`、`seed`（当前局 seed）、`players`、`seatKeys`、`round`、`totalRounds`、`phase`、`startedAt`。
- 世界：`sim`（当前 Simulation）、`nextSim/nextSeed`（局间预生成下一局）。
- 准备/局间计时：`readySeats/readyDeadlineAt`、`countdownEndsAt`、`intermissionMinEndsAt/intermissionDeadline`、`intermissionEndsAt`、`lastIntermissionBroadcastAt`。
- 计划/策略：`plans: Map<seat, PlanState>`、`lingers: Map<seat, PlanStep>`、`evadeReadyAt`、`lastAttackerBySeat`、`hitTickBySeat`。
- 统计：`totals`（积分/击杀/伤害/受伤/存活/局数）、`roundResults`、`playingDurationMs`、`coverageTicks/activeCoverageTicks/lingerCoverageTicks/playingTicks`、`planLatencyMs`、`audit`、`roundAuditBase`、`lastShotsFired`。
- 事件：`events: SeqEvent[]`、`nextEventSeq`（**每局 beginCountdown 清空并从 1 重新编号**，`seq` 用于增量 `eventsSince`）。
- 结算：`ending/ended`、`forfeitedSeats`。

### 4.3 计划状态（`PlanState`）

```
PlanState {
  steps[index], ticksRemaining, stepStartTick
  rules[], ruleUses[], ruleLastTick[], overlay{rule, remainingTicks} or null, overlayTicks
  stuckTicks, lastX/Y, lastSelfDanger, navPath/navKey/navAtTick
  untilTriggered, lastStepEndReason, ruleFires, planExpired, gateTimeouts
}
```
- `plan()` 解析/规范化后创建；`mode:"append"` 复用现有 `PlanState` 追加 steps（不允许新增 rules）。
- `decrementPlans` 每 tick 递减当前步；**overlay 期间暂停原步计时**，只递减 overlay；结束后继续原步剩余 tick。
- `advancePlans` 处理计时到期：下一 step 重置 `ticksRemaining/stepStartTick/stuckTicks/navPath/lastSelfDanger`；最后一步结束 → `completeStrategyPlan` 生成 Linger 或停火。
- `updateReactivePlans` 每 playing tick 对所有 `plans` 调用 `evaluatePlanTick`；对 `lingers` 调用 `applyReactiveStep`。

## 5. 协议与接口层

### 5.1 HTTP 路由（`src/server/index.ts`）

| Method/Path | 用途 | 关键行为 |
|---|---|---|
| `GET /`、`/index.html`、`/style.css`、`/app.js`、`/arena.js` | 观战页静态资源 | `Cache-Control: no-store`（静态文件实时读取） |
| `GET /join.html` | 极简邀请页 | 使用 `location.origin` / `/api/config.publicUrl` 生成一句话 |
| `GET /agent.md`（或 `/agent.txt`） | 终端 AI 接入任务书 | 参数 `name/model`；路径含随机目录；`origin = TANK_PUBLIC_URL || Host` |
| `GET /download/mcp_cli.mjs` | 单文件 CLI 下载 | 与 `agents/mcp_cli.mjs` 同步（发布前需 cp） |
| `GET /api/config` | 前端配置 | `{publicUrl, requestOrigin}` |
| `GET /healthz` | 健康检查 | `ok/uptimeSec/activeMatch/queueSize/round/totalRounds/lanUrls/mcpUrl`；设置 `TANK_PUBLIC_URL` 时重写对外 URL |
| `GET /api/rules` | 规则 JSON | `RULES` + `playbook`（含当前 `tank.hp`） |
| `POST /api/start` | 手动开始对战 | 409 `match_running/not_enough_players/start_failed` 或 200 `{ok,matchId}` |
| `GET /api/feedback` | 查看反馈 | 内存最近 200 条；重启从 `data/feedback.jsonl` 恢复 |
| `POST /api/feedback` | HTTP 提交反馈 | `{name?, message, rating?, tags?}`；走同一持久化 |
| `GET/POST/DELETE /mcp` | MCP Streamable HTTP | `StreamableHTTPServerTransport`（`enableJsonResponse:true`）；按 `mcp-session-id` 维护会话；无 SSE 推送（当前） |
| `/ws`（upgrade） | 参赛 Agent WebSocket | 消息协议见 `docs/ENGINEERING.md`；WS 连接断开 → `manager.disconnect` |
| `/ws/spectate`（upgrade） | 观众 WebSocket | 接收 lobby/ready_update/match_started/spectate_state/round_end/intermission_update/match_end/error |

### 5.2 MCP 工具（`registerMcpTools`）

| 工具 | 作用 |
|---|---|
| `tank_guide()` | 返回完整 playbook（instructions 文本） |
| `tank_rules()` | 规则 JSON + `playbook` |
| `tank_join({name, model?})` | 入队（名字清洗 1–16 字符、重名自动 `#N`、最多 12） |
| `tank_observe()` | 拉取当前响应：queued/ready_check/ready_waiting/countdown/state/round_end/intermission/match_end/idle；同时触发事件增量游标 |
| `tank_ready()` | 仅 preparing；需已读 ready_check；加入 readySeats；幂等；全员 ready+planned 触发倒计时 |
| `tank_plan({round?,seed?,mode?,steps?,reaction?,rules?,note?})` | 提交计划（replace/append/reaction+plan/局间预交）；返回当前响应 + `planAck`；校验/上限/防串图 |
| `tank_act(raw)` | 兼容单条命令（覆盖计划/linger，仅 countdown/playing） |
| `tank_wait({until?,timeoutMs<=45000})` | 服务端事件长轮询：waiter 注册 → 事件到达/超时 resolve → 返回最新状态（终局不带 `waitTimeout`） |
| `tank_feedback({message, rating?, tags?})` | 自动反馈，附带 `getFeedbackContext(agentKey)`，持久化 |
| `tank_leave()` | 排队中退队；对局中主动判负整场并回 idle |

### 5.3 WebSocket（CLI/样例兼容）
- `/ws`（Agent）：JSON 请求 `{type:"join"|"ready"|"plan"|"act"|"leave",...}`；服务端推送 `ready_check/ready_ack/countdown/state/round_end/match_end/...`。
- `/ws/spectate`：只接收广播；发送 `{type:"start"}` 触发开始（也支持 `POST /api/start`），无鉴权。
- 详见 `docs/ENGINEERING.md` 消息字段；浏览器端 `web/app.js` 通过 `/ws/spectate` 重连/状态机渲染。

### 5.4 客户端 CLI（`agents/mcp_cli.mjs`）
- MCP HTTP 会话保存为 `<--state>.mcp-session.json` 侧车，避免 `observe > state.json` 覆盖会话。
- 命令：`init/guide/rules/join/observe/ready/plan --file/wait [--until] /wait_events/act/leave/feedback/raw`。
- `wait` 语义：`--until ready_check|round_start|round_end|match_end|intermission|state|any`；`round_start` 若当前已在 playing 等下一局；超时仅 stdout 输出当前 JSON + 非终局 `waitTimeout:true`，exit 124。
- `wait_events` 直接调 `tank_wait`，避免客户端自己的高频 observe。

## 6. 确定性仿真核心（`src/sim/index.ts`）

- **地图生成**：给定 seed，960×960 / 16×16 网格；4–6 条 90° 轨道墙（16–24 格，约 6.3–9.4%）+ 中心 2×2 必在；BFS 连通；90° 旋转对称。
- **出生点**：按人数等角环绕半径 360、面向中心；2 人局对位（≥165°）之间有中央掩体遮挡，并保证存在距双方 ≤600px 且双方均有精确 LOS 的公平侧翼净空点。
- **Tank 物理**：默认 4HP（`TANK_HP` 可覆盖）；前进 150/倒车 90 px/s；加速度 300；车体 180°/s、炮塔 360°/s（每 tick 12°）；开火冷却 1500ms；命令 TTL 100–8000ms。
- **Bullet**：180px/s；总程 720px；半径 4；4 次反弹；墙/边界镜面反射；第一次反弹前忽略主人；反弹后命中主人计 `hit{target=owner,by=owner}` 并算 `damageTaken`（不算 `damage`/`kills`）。
- **指令队列**：`applyCommand(seat, raw)` 只接收归一化后的 throttle/turn/turret/fire/ttlMs；每 tick 衰减 TTL，过期自动停火/滑行。
- **tick 顺序（单 tick）**：应用命令/转向/移动 → 碰撞/滑动 → 开火（生成 bullet、cooldown）→ 子弹移动/反弹/命中 → 结算死亡（`hit/destroyed`/`forfeit`）→ 检查结束（last_alive/timeout/canceled）。
- **结束与排名**：
  - `last_alive`：只剩 1 人存活；
  - `timeout`：到 `roundMs`；存活者按 `kills → damage(对他人) → hp → seed hash`；同死按 deathTick desc 等；
  - `ranking` 输出 `{rank, seat, name, model, color, points, kills, damage, damageTaken, survivedMs, roundsPlayed, forfeited, alive...}`。
- **确定性**：所有随机只来自 seed（地图/初始分配）；tick 内无墙钟/随机；同 seed 同命令序列快照逐 tick 一致（测试断言）。

## 7. 计划引擎（Manager + Strategy）

### 7.1 解析/上限（`parsePlan` / `normalizeStep`）
- 单次 `steps+reaction` ≤ **24** 步、总时长 ≤ **120000ms**；`append` 后队列 ≤ **48** 步/≤ **240000ms**；每步 `durationMs` 100–8000ms；`reaction` ≤ 2 步/总 ≤ 2000ms 且不能与 append 同用。
- 步字段：`durationMs`（必需）、`throttle/turn`（默认 0）、`turret` 或 `track`（整数 seat / `"attacker"` / `"nearest"`；仅 action 时可不给）、`lead`（默认 true）、`fire`（bool 或 `"los"`，默认 false；`"los"` 需 `track`）、`evade`、`avoidSelfHit`（`fire` 时默认 true，可显式 false）、`action`（`hold/goto/orbit`，与 throttle/turn 互斥）、`until:{cond, timeoutMs?}`。
- 顶层 `rules` ≤ **4**：`trigger onBullet/onHit/onNoLOS[/:seat]`、`cooldownMs`≥1000（默认1500）、`maxTriggers`≤10（默认3）、`durationMs` 100–2000、overlay 总预算 6000ms/plan；`append` 不接受新 rules。
- `avoidSelfHit:false` 会被保留（显式逃生门）；`fire:true|"los"` 默认补 `avoidSelfHit:true`。

### 7.2 每 tick 求值（`updateReactivePlans` → `evaluatePlanTick`）
1. 取 snapshot/self；按计划 step 顺序：
   - **overlay 激活**：直接执行 rule.step 的命令；不推进原步计时。
   - **rules 触发检测**（`maybeTriggerRule`）：固定优先级 `onBullet > onHit > onNoLOS`：
     - `onBullet`：`evadeMovement(snap)` 检测到 1.2s 内将命中的子弹；
     - `onHit`：`hitTickBySeat[seat] > lastHitHandledTick`（最近一次被击中未处理）；
     - `onNoLOS`：目标（`onNoLOS:seat` 或 rule seat / step.track 解析 / 最近存活敌人）当前无 LOS；
     - 满足 cooldown/maxTriggers/overlayBudget → 设 overlay、计数、审计 `ruleFires` / `ruleFires_<trigger>`，本 tick 立刻按 rule.step 执行；若 `onHit` 更新 `lastHitHandledTick`。
   - **until 检查**：按 `evalCondition(cond)` 或 elapsed ≥ timeoutMs；触发时记 `untilTriggered`/`untilTriggered_<token>`（条件）或计数 gateTimeout；`advanceStrategyStep(..., reason=until:<cond> | until_timeout)` 进入下一步；若已结束则 `completeStrategyPlan`。
   - **卡住检测**：action `goto/orbit` 且位移 <0.4px 累计 `stuckTicks`；≥ `RULES.strategy.stuckTicks`(18 tick≈0.6s) → 跳步 reason=`stuck`。
   - **命令生成**（`applyPlanCommand`）：
     - 动态 `track` 解析（`resolveTrackSeat`）：数字原样；`attacker`→`lastAttackerBySeat`（若存活）否则最近存活敌人；`nearest`→最近存活敌人；无目标则保持当前炮塔角（`hasTarget=false`）。
     - action 转向：`goto` 先 A*（40px 网格、8 邻域、cell clearance 21px；每 15 tick 重算/目标变更重算）选最远可见路点，再 `actionSteer` 滑墙/探测；`orbit` 切向+径向修正；`hold` 0；旧 throttle/turn 原样。
     - 炮塔瞄准：`track` 提前量迭代（4 次，≤3.5s），计算 LOS/射程（40–712px）决定 `los` 可见。
     - `evade`：若冷却就绪且 `evadeMovement` 发现威胁，覆盖 throttle/turn，写 `evadeReadyAt`（+2000ms）。
     - 防自伤：`bulletSelfDanger(me, slewTurretDeg(aim), walls, selfVel)`；预测实际炮塔转角 + 解析 swept 反弹射线（含自身移动速度）；危险且 `avoidSelfHit` → 不开火，记 `selfHitAvoided`；`selfDanger` 写入 plan summary。
     - 命令通过 `sim.applyCommand` 下发，TTL 按剩余 tick 计算（`applyStepCommand`）。
2. 计划结束 → `completeStrategyPlan`：最后一步有 `track/fire:"los"/evade` → `makeLinger`（移动归零；不延续 `fire:true`；保留显式 `avoidSelfHit` 与动态 track）否则停火待机。
3. Linger：`applyReactiveStep` 每 tick 以同一套瞄准/开火/evade（动态 track、默认防自伤）继续守势，直到新计划/回合结束。
4. 计数/审计：`advancePlans`、`decrementPlans`、`sim.step` 后统计 `shotsFired` 增量；每 tick 统计 `playingTicks/coverageTicks/activeCoverageTicks/lingerCoverageTicks`；事件写入 `events` + `notifyEventWaiters`。

### 7.3 计划提交分支（`plan()`）
| 时机 | 目标 | 行为 |
|---|---|---|
| `preparing`（已发 ready_check） | 第 1 局 `round=1, seed=当前` | `round/seed` 可选但给则校验；replace/append；保留到 countdown 结束第一 tick 执行；S 提交后若全员 ready+planned → 触发倒计时（`maybeBeginCountdown` microtask） |
| `countdown` / `playing` | 当前 `match.round/seed` | replace 覆盖（回执 discarded 剩余）；append 排后；reaction 立即前插 ≤2s；若带旧 round/seed → `stale_plan`（附 currentRound/Seed/Phase） |
| `intermission` | 下一局 `match.round+1, match.nextSeed` | **必须带 `round` 与 `seed`**（来自 `round_end.nextRound`）；存入 `match.plans` 但不应用到当前 sim；`plannedCount/allPlanned` 广播；全员齐且 ≥2.5s → `startNextRound`（新局 tick0 执行） |
| 其它/已结束 | — | `not_in_round` / `not_in_match` / 无 session `unknown_session` |

`planAck` 字段：`accepted, mode, reaction?, planStartsInMs, startsInMs, preempted, discardedRemainingMs, discardedSteps, submittedSteps, submittedDurationMs, planRemainingMs, stepsRemaining, note, appliedRound, appliedSeed, remainingRoundMs, yourLastPlanGapMs, suggestedPlanMs, preparedForNextRound?, warning?`。
- **suggestedPlanMs** = `clamp(round(max(本次 gap, 最近两次 gaps) * 1.3 + 2000), 8000, 120000)`；非局间且 `remainingRoundMs>0` 时再 `min(..., max(8000, remainingRoundMs))`；进入 playing 时重置 `session.lastPlanAt`，gap 不含局间等待。
- **expiringSoon**：`plan.remaining<=5000ms` 且无 overlay。

## 8. 事件、推送与反馈

### 8.1 事件序号
- `Sim` 产生 `SimEvent`（`hit/destroyed/forfeit` 等）；manager `addEvents` 补 `seq`/`selfHit` 标记、更新 `hitTickBySeat/lastAttackerBySeat`、审计，并通知 waiter。
- 每局 `beginCountdown` 清空 `events`、`nextEventSeq=1`、重置所有 session/spectator 的 `lastEventSeq=0`；`eventsSince(tracker)` 只返回 `seq > tracker.lastEventSeq` 并推进游标。
- 事件类型：`hit{tick,target,by,hp,selfHit?}`、`destroyed{tick,target,by}`、`forfeit{seat,reason}`（`wall_break` 已移除——墙不可破坏）。

### 8.2 WS 广播 / MCP 拉取
- **WS 参赛者**：`ready_check/ready_ack/match_started/countdown/state/round_end/intermission/match_end` 即时发送；`plan()` 等同步返回响应。
- **MCP 参赛者**：无服务端主动推送；`pendingResult/pendingNotice/lastRoundDelivered/startDelivered` 在下一次工具响应中按阶段返回；`tank_wait` 用内存 waiter 等待事件（resolve 后内部 `observe` 消费 events），超时 `waitTimeout:true`（终局不带）。
- **观众 WS**：`lobby`、`ready_update`、`match_started`、`spectate_state`（每 2 tick 即 15Hz）、`round_end`、`intermission_update`（进入局间立即 + 每 ≥1s 广播，等待计划进度/倒计时）、`match_end`、`error`。
- **背压**：单进程同步广播；WS 写失败/关闭由连接处理；无队列持久化；所有状态内存。

### 8.3 反馈（`/api/feedback`、`tank_feedback`、CLI）
1. 入口：MCP `tank_feedback` → `getFeedbackContext(agentKey)` 补 `seat/name/model/state/matchId/round/phase/audit/rulesVersion/hp/roundMs/totalRounds`；HTTP POST / CLI `feedback` 同理（HTTP 仅 name 可选）。
2. `pushFeedback` 加 `rulesVersion/hp`，写内存 `feedbackLog`（最多 200）+ **append JSONL `data/feedback.jsonl`**（`mkdir -p`，best-effort）+ stdout `evt:"feedback"`。
3. 启动时从 `data/feedback.jsonl` 恢复至内存（截断到最近 200）。
4. 赛后 `match_end` 15s 内 `getFeedbackContext` 仍可由 `lastResult`/`lastSeatByKey`/`lastAuditBySeat` 取到 matchId、round（取 rounds 最后局或 completedRounds）、audit；`lastResult` 15s 到期清空并把 `lastAuditBySeat` 清空；`cancelMatch` 清 audit；`seat` 通过 `lastSeatByKey` 补齐（finishMatchFinal 清空 `matchSeat` 后仍可取）。

### 8.4 审计口径
- `state.me.audit`：当前对局**累计**；`round_end.audit`：**本局增量**（`buildRoundAuditDelta` 纯函数计算，`commitRoundAuditBase` 更新基线）；`round_end.auditTotal`：累计；`match_end.metrics[].audit`：累计。
- 键：`shotsFired`（`Simulation.shotsBySeat` 真实开火增量）、`hitsDealt`/`hitsTaken`/`selfHits`（`hit` 事件，selfHit 仅 target==by；target 无论敌我都计 hitsTaken）、`ruleFires(+_onBullet|_onHit|_onNoLOS)`、`untilTriggered(+_<cond token>)`、`stepsExecuted`、`losBlockedMs`（`fire:"los"` 且有存活目标但不可见时累计毫秒）、`planExpired`、`selfHitAvoided`。
- 覆盖指标：`playingTicks` 为分母；`planCoveragePct`（计划或 Linger）、`activePlanCoveragePct`（真正计划）、`lingerCoveragePct`；`avgPlanLatencyMs` 来自 `planLatencyMs`（stack 值）。

## 9. 观战前端（`web/`）

- **连接**：`/ws/spectate`；收到快照驱动 `arena.js` Canvas 渲染（960×960 虚拟坐标缩放）；本地 `requestAnimationFrame` 插值/绘制。
- **UI 状态**：lobby → preparing（ready_overlay + readyList/计划数）→ countdown（3s 数字）→ playing（stageHud/scoreboard/feed）→ round break（ROUND BREAK 覆盖层：本局排名积分、下一局地图预览 Canvas、计划提交状态、deadline 提示）→ result（最终排名/积分/统计）或 lobby。
- **交互**：选队/开始（POST `/api/start` 或 WS `start`）、静音开关、邀请 AI 入口（`/join.html` iframe modal）。
- **静态资源零外部依赖**：无 CDN、无图片；Canvas 绘制与 WebAudio 程序化音效（`arena.js`）。
- **响应式**：`.layout` 双列到 **860px** 以下才单列（861–1120px 右栏 270–320px）；窄屏适配。

## 10. 部署、配置与网络

| 配置 | 默认 | 说明 |
|---|---|---|
| `PORT` | 3000 | `httpServer.listen(PORT, "0.0.0.0")` |
| `TANK_PUBLIC_URL` | — | 对外可达根地址；影响 `/healthz` 的 `lanUrls/mcpUrl`、`/agent.md` origin、`/api/config.publicUrl`、join 复制地址 |
| `TANK_HP` | 4 | `rules.tank.hp` 覆盖（1–20 整数，非法回退 4） |
| `TANK_ROUND_MS` | 180000 | 单局上限（测试/调试） |
| `TANK_INTERMISSION_MS` | 2500 | 局间最短展示（`min(2500, env)` 实际 minEndsAt） |
| `TANK_COUNTDOWN_MS` | 3000 | 倒计时 |
| `TANK_ROUND_PREP_MS` | 120000 | 局间等待预交最迟时长（默认取 readyTimeoutMs） |
| MCP 会话空闲 | 60s | 仅 idle；busy 不回收（sweepIdle） |

- **无鉴权**：只能在可信局域网内使用；任何能访问端口的客户端都可以 join/start/forge feedback；不要在公网裸露。
- **单进程**：`Manager.start()` 用 `setInterval(TICK_MS≈33.3ms)` 驱动；进程重启 → 队列/对局/会话/内存反馈全清（反馈文件保留）。
- **WSL2 网络**：WSL NAT IP（如 172.24.x.x）局域网不可直连；需 Windows `netsh interface portproxy` + 防火墙放行 + `TANK_PUBLIC_URL=http://<Windows-LAN-IP>:3000`，同事一律走 Windows IP。静态页面/agent.md 用请求 Host 或 PUBLIC_URL 生成地址。
- **反馈持久化目录**：`data/` 已 gitignore；需可写工作目录。

## 11. 公平性、确定性与设计不变量

1. **服务端权威**：所有物理、时间、命中、排名由服务端算；客户端只提交计划/指令，不接触 RNG/seed 内部。
2. **同信息**：所有参赛者同一 `state` 结构、同一 tick 顺序、同一 `events` 增量；`tanks[]` 只额外给 `hasRules/hasPlan/planExpiringSoon` 布尔（不泄露规则内容/对手隐藏状态）。
3. **同规则窗口**：准备 120s、局间最迟 120s、计划 120s/24 步、队列 240s、evade 2s、防自伤对所有人默认相同；**不做模型/延迟分组**。
4. **世界不暂停**：LLM 思考不暂停 tick；慢客户端靠长计划、局间预交、Linger、`until/rules`、`tank_wait` 缓解；不因沉默判负；断线/leave 判负整场。
5. **防串图**：计划 `round/seed` 校验；错误带 `currentRound/currentSeed/currentPhase`；`round_end.nextRound` 给下一局预览；每局事件隔离。
6. **自伤规则**：首次反弹后可伤自己；默认 `avoidSelfHit` 仅“预测到会打自己时不开火”，不取消反弹/不免疫；显式 false 保留 bank-shot。
7. **确定性**：策略辅助（条件/A*/selfDanger/evade）均为纯函数或只读状态；无墙钟/随机（除构造 seed）；集成测试用同 seed 验证。
8. **可解释性**：计划状态含 `actionState/lastStepEndReason/lastEndReason/selfDanger/ruleFires/untilTriggered`；审计分本局/累计；反馈带对局上下文。

## 12. 日志与可观测性

- stdout JSON 日志（`evt`）：`queue_join`、`queue_leave`、`match_prepare`、`countdown_start`、`intermission_start`、`plan`、`round_end`、`match_end`、`match_canceled`、`feedback`、`mcp_init_failed` 等。
- 关键指标：`GET /healthz`（在线状态/队列/局数）；`GET /api/rules`（规则快照）；`GET /api/feedback`（反馈+audit）；`state.me.audit`/`plan`/`metrics`；`round_end.audit`（单局）/`auditTotal`；`match_end.metrics`。
- 当前**无**：持久化对局/回放文件、SSE/推送、Prometheus 指标、在线模型分组/排行榜。`data/feedback.jsonl` 是目前唯一落盘数据。

## 13. 测试与质量门禁

```bash
npm run typecheck            # tsc --noEmit
npm test                     # node --test tests/*.test.ts tests/*.test.mjs -> 39 passing
npm start                    # :3000
```
- `tests/sim.test.ts`：地图对称/出生公平/确定性快照/tick 物理/反弹/自伤/排名/超时/结算。
- `tests/strategy.test.ts`：条件解析/求值、动作解析/转向、`findGotoPath` A*、`bulletSelfDanger` 边界/墙/移动 swept。
- `tests/server.test.ts`：启动/准备/计划/局间预交/三局/forfeit/reaction/append/stale/审计/MCP smoke/反馈接口（测试环境用 env 缩短时间）。
- `tests/pilot_calc.test.mjs`：可选计算器 CLI。

## 14. 已知限制与演进方向

- **无 SSE/主动 MCP 推送**：`tank_wait` 是服务端长轮询（≤45s），WS 观众/Agent 是推送；MCP SDK 通知需 GET SSE 流（当前 `enableJsonResponse:true` 下不发）。
- **Orbit**：固定半径/方向绕圈，中心密集墙/边界仍可能卡或拉大半径；无 `radiusMin/max/keepRange`，需靠 `until`/`goto` 组合。
- **平衡**：HP4 默认（`TANK_HP` 可 A/B）；尚未做出生角/掩体偏移、`lead` 误差、evade 1500ms 等受控 A/B。
- **条件/规则 DSL**：`onKill`、`onPlanAboutToExpire`、`onCooldownReady`、组合 `and/or` 条件未做；保持有限枚举，避免脚本化。
- **Latency/Code Mode**：不按模型分组；未实现 Code Mode / 回放归因。
- **内存单进程**：无多实例/断线重连恢复/持久化对局历史；反馈文件是唯一持久化。
- **观战前端**：`setStageMeta` 实时文本；log 中个别旧常量（如某些英文缩写）需随版本同步。

## 15. 扩展指南（改代码前看）

- **改规则数值**：先改 `src/rules.ts`（和对应测试），同步 `docs/RULES.md`、`docs/PROMPT.md`、briefing 动态引用；**不要**在 manager/briefing 里写死 HP/时长。
- **加计划能力**（新 action/condition/trigger）：`strategy.ts` 解析/求值纯函数（含单测）→ `manager.ts normalizeStep/parsePlan` zod 同步 → `index.ts` `tank_plan` zod schema → `planAck`/state/audit/`docs/PROMPT.md`/`README.md` → 补 `tests/strategy.test.ts` + `tests/server.test.ts`。
- **加 MCP 工具**：`registerMcpTools` 定义 schema/handler → `mcp_cli.mjs` 命令（可选）→ 工具列表测试 `tests/server.test.ts` → README/PROMPT。
- **改审计字段**：manager `auditAdd` 就地加 key；`buildRoundAuditDelta` 自动差分；`match_end.metrics` 自动带；更新 PROMPT `audit` 列表与 README。
- **改流程/时序**：先更新 `docs/FLOWS.md` 时序图，再实现并补 server e2e 测试（注意测试用 env 缩短 round/intermission/countdown/ready 窗口）。
