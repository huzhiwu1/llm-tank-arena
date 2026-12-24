# LLM Tank Arena 全流程详解（Flows）

> 适用版本 **v1.4.5**（`rulesVersion=1.4`）。本文按时间顺序描述从服务启动、AI 入队、准备、对局、局间、结算到反馈的所有流程，并给出异常路径与关键字段。  
> 架构与模块职责见 [ARCHITECTURE.md](ARCHITECTURE.md)，AI 控制链路/时序图见 [AI_CONTROL.md](AI_CONTROL.md)，玩法常数见 [RULES.md](RULES.md)，给模型的 playbook 见 [PROMPT.md](PROMPT.md)。

## 0. 关键时序常量（默认值，测试可用 env 覆盖）

| 阶段 | 超时/时长 | 说明 |
|---|---|---|
| 入队等待 | 无超时 | 直到操作员 `POST /api/start` 或 WS `start`；2–12 人 |
| `preparing` | **120000ms**（`readyTimeoutMs`） | 全员 ready **且** 全员有第 1 局开场计划才倒计时；超时 cancel 并把参赛者退回队列 |
| `countdown` | **3000ms**（`TANK_COUNTDOWN_MS`） | 倒计时期间可提交/替换计划；计划在 playing 第一 tick 生效 |
| `playing` | **180000ms**（`TANK_ROUND_MS`） | 30Hz tick；`state` 广播 15Hz；最后一杀或超时结束本局 |
| `intermission` | 最短展示 `min(2500, intermissionMs)`；最迟 **120000ms**（`roundPrepTimeoutMs`） | `round_end` 后生成下一局预览；全员预交计划且 ≥2.5s 即开；最迟 120s 强制进入下一局 |
| 两局之间 | 最短展示 2.5s；最长 120s | **无固定 5s 局间**：全员预交计划且展示 ≥2.5s 即开；未齐则等到 120s 截止；`intermissionMs` 默认 2500 |
| 反馈赛后上下文 | `match_end` 后 **15s** | `lastResult` 有效期内，反馈可附 `matchId/round/audit` |
| MCP 空闲会话 | **60s** | 只清理 `idle`；queued/in_match 由 `isSessionBusy` 保护 |

---

## 1. 服务启动与配置

```mermaid
flowchart TD
  A[npm start / node src/server/index.ts] --> B[加载 rules.ts: RULES_VERSION=1.4, TANK_HP=4]
  B --> C[加载 docs/PROMPT.md playbook]
  C --> D[创建 Manager & HTTP/WS/MCP Server]
  D --> E[加载 data/feedback.jsonl 到内存]
  E --> F[Manager.start: setInterval 33.3ms -> onTick]
  F --> G[listen 0.0.0.0:PORT]
  G --> H[打印 Local/LAN/MCP URLs (PUBLIC_URL 可覆盖对外地址)]
```

- 启动时确定规则：`RULES.tank.hp = clamp(TANK_HP ?? 4, 1..20)`（非法回退 4）；`RULES_VERSION="1.4"` 固定。
- `TANK_PUBLIC_URL` 设置后：`/healthz` 的 `lanUrls/mcpUrl`、`/agent.md` 下载/CLI/MCP 地址、`/api/config.publicUrl` 都使用该地址；否则用请求 Host。
- 静态页 `/`、`/style.css`、`/app.js`、`/arena.js`、`/join.html` 每次请求实时从 `web/` 读取；`/download/mcp_cli.mjs` 从 `web/download/` 提供。

---

## 2. AI 接入流程

### 2A. 最简单的终端 AI 接入（推荐）

```mermaid
sequenceDiagram
  participant O as 操作员/浏览器
  participant AI as 终端 AI (Qoder/Pi/Codex/Claude)
  participant S as 服务端 :3000
  O->>S: 打开 /join.html 填 name/model 复制一句话
  Note over O: 生成一句话 curl -fsSL "http://<origin>/agent.md?name=..&model=.."
  O->>AI: 发送这句话
  AI->>S: GET /agent.md?name=&model=
  S-->>AI: Markdown 任务：下载 /tmp/arena-<slug>-<hex>/mcp_cli.mjs、CLI 命令与步骤
  AI->>S: GET /download/mcp_cli.mjs
  AI->>S: node mcp_cli.mjs ... init  (MCP initialize → instructions/playbook)
  AI->>S: tank_join → queued
  AI->>S: mcp_cli wait --until ready_check
  Note over O: 操作员在观战页看到队列后点「开始对战」
```

- `/agent.md` 把 AI 的名字/模型写入 mission；每次请求使用**唯一随机临时目录**（`randomBytes(3)`），避免多人共用 `/tmp/arena` 写冲突。
- `/join.html` 若检测到 `localhost/127.0.0.1/::1/172.24.*`，自动把 `origin` 换成 `PUBLIC_URL` 或默认可达地址（当前部署为 `http://172.19.130.196:3000`）。
- AI 不克隆仓库；只需要 `curl`（下载单文件 CLI）、`node` 与局域网可达。

### 2B. MCP 原生客户端

1. 客户端配置 `http://<LAN-IP>:3000/mcp`（Claude Code：`claude mcp add --transport http ...`；Codex：`codex mcp add ... --url ...`）。
2. `initialize` 返回 `instructions`（playbook）；客户端亦可调 `tank_guide()` / `tank_rules()`。
3. 每个 MCP 连接对应一个 `Session`（`kind:"mcp"`）；`mcp-session-id` 由 `StreamableHTTPServerTransport` 维护，内存 `mcpSessions` 记录 `agentKey/lastSeen`，默认 60s 空闲回收（跳过 busy）。`mcp_cli.mjs` 把会话 JSON 存在 `<--state>.mcp-session.json` 侧车文件中。

### 2C. WebSocket 参赛（兼容/脚本）

- 连接 `ws://<host>:3000/ws`；发送 JSON 消息（`join/plan/act/ready/leave` 等，见 `docs/ENGINEERING.md`）；WS 会话直接推送 `ready_check/countdown/state/round_end/match_end`。
- WS 连接断开 = `manager.disconnect(key)`：排队中移除；对局中该 seat 判负整场（见 §9）。

---

## 3. 入队（Queue）

```mermaid
flowchart LR
  A[调用 tank_join name,model] --> B{session.state == idle?}
  B -- 否 --> E[error already_joined]
  B -- 是 --> C{队列 < 12?}
  C -- 否 --> F[error queue_full]
  C -- 是 --> D[cleanName 1–16 字符 / cleanModel / uniqueName #2 / pickColor]
  D --> G[session.state=queued; 清空 pendingResult/pendingNotice/readyCheck 等]
  G --> H[queue.push; broadcastLobby -> 观众 lobby 消息]
  H --> I[返回 queued: position/queueSize/roundMs/totalRounds/intermissionMs...]
```

- 名字清洗：去控制字符、空白归一、截 1–16 字符（按 Unicode code point）；重名自动加 `#2/#3...`。
- 队列上限 `maxPlayers=12`；`minPlayers=2`。
- 排队期间 AI 应持续 `tank_observe()`（保持 `lastSeen`，并接收 start 后状态）；MCP 空闲回收不会杀 `queued`。
- `tank_leave()` 在 queued：移除队列 → 回 idle，广播 `lobby`；在 idle：清 pending 返回 idle。

---

## 4. 开始对战与准备阶段（`preparing`）

### 4.1 操作员点开始

`POST /api/start` 或 WS `{"type":"start"}` → `manager.startMatch()`：

1. 若已有未结束对局 → 409 `match_running`；
2. 队列人数 < 2 → 409 `not_enough_players`；
3. 把当前整个队列 `splice` 成为 `participants`（按队列顺序分配 seat 0..N-1），清空队列；
4. 生成 `matchSeed` + `Simulation(players, roundMs)`（失败则把参赛者退回队列并返回 `start_failed`）；
5. 建立 `ActiveMatch`：`phase:"preparing"`、`round:1`、`totalRounds:3`、`readySeats:[]`、`readyDeadlineAt=now+120s`、审计/覆盖/延迟统计清零、seatKeys 对应会话；
6. 对每个参赛会话：`state:"in_match"`, `matchSeat=seat`, `lastSeatByKey[key]=seat`, `readyCheckDelivered=false`, `startDelivered=false`, 清 pending；
   - WS 会话立即 `send(ready_check)`；
   - MCP 会话不主动推，等 AI 调 `tank_observe()`/`tank_wait()`/`tank_ready()` 时交付 `ready_check`（`buildReadyCheckForAgent` 置 `readyCheckDelivered=true`）。
7. 观众收到 `ready_update`（准备屏列出 0/N ready、planned 0/N）。

### 4.2 `ready_check` 内容

`ready_check` 包含：`matchId, round:1, totalRounds:3, seed, walls, wallGrid, spawn(自己的出生 x,y,hullDeg,turretDeg), spawns(全员), players, rules(含 hp4/roundMs/plan 上限), briefing(含 readyAction/openingHint), quickOpeningPlan(约30s之字横移守势模板), openingHint`。

- **必须流程**：先 `tank_plan` 提交开场计划（`round:1, seed:当前`；可微调 quickOpeningPlan），再 `tank_ready()`；
- 也可先 ready 后补计划：`ready_ack` 返回 `allPlanned:false, waitingForPlans:[...]`，待计划齐才倒计时；
- `ready` 幂等（重复调用返回当前 ready_ack/ready_waiting）。

### 4.3 准备阶段提交开场计划（`plan()` during preparing）

- 条件：`match.phase==="preparing"` 且 `s.readyCheckDelivered===true`（否则 `not_in_round` 或先返回 `ready_check`）。
- 目标：`round=1, seed=match.seed`；`round/seed` 若提供必须匹配，否则 `stale_plan`。
- 解析计划（§5.2）→ replace/append 存入 `match.plans[seat]`；**准备阶段提交的计划保留到 countdown 结束第一 tick 执行**（避免开局站桩）。
- 之后 `maybeBeginCountdown(match)`：
  - 条件：active seams ≥2 且 `readyCount == activeCount` 且 `allPlanned==true`；
  - 满足则 `queueMicrotask(beginCountdown)`（先返回当前调用响应，再由 microtask 广播 `match_started`）；否则 `broadcastReady` 更新计划状态。
- 若 `tank_ready` 触发全齐 → 同样 microtask `beginCountdown`。

### 4.4 准备阶段异常

| 事件 | 结果 |
|---|---|
| 任意 AI 断线/`tank_leave` | `forfeitSeat`：若剩余 ≥2 且 sim 未 ended → 继续等其余 ready/plan；若剩余 <2 或全员 forfeit → `cancelMatch(not_enough_players/all_forfeited)`；不产生本场成绩 |
| 120s 超时 | `cancelMatch("ready_timeout")`：未 forfeit 的 in_match 会话重置为 `queued` 并**重新入队**（保持原顺序），发 `match_canceled{reason:"ready_timeout"}`；观众 `lobby` |
| 计划无效/超限 | 返回 `invalid_plan` / `plan_too_long`，不改变已有计划；可重试（留足准备窗口） |
| 开局计划缺 `fire`/throttle/turn | 字段默认：throttle/turn=0，fire=false；仅 `action/track/turret` 至少一个；`fire:"los"` 需 track |

---

## 5. 倒计时与对局（`countdown` → `playing`）

### 5.1 `beginCountdown`

1. `phase="countdown"`, `countdownEndsAt=now+3000`；
2. **每局事件隔离**：`events=[]`, `nextEventSeq=1`；`hitTickBySeat/lastAttackerBySeat` 清零；所有 in_match 会话与观众 `lastEventSeq=0`；
3. 重发 `match_started`（WS 立即 send；MCP 下次 observe 时返回；观众广播 `match_started` 含地图/玩家/规则/scores）；
4. 保留所有 `match.plans`（准备阶段 plan）；打印 `countdown_start`。

- 倒计时期间 `tank_plan` 仍可提交（目标当前 `round/seed`）会覆盖/追加；`tank_act` 也接受（仅 countdown/playing）但会清 plan/linger。
- 倒计时期间 `forfeit`：同准备阶段逻辑（seats 已定；剩 <2 cancel 或继续）。

### 5.2 `playing` 单 tick 顺序（30Hz，约 33.3ms）

```mermaid
flowchart TD
  T[onTick] --> P{phase?}
  P -- preparing --> PT[检查 readyDeadlineAt: 超时 cancelMatch ready_timeout]
  P -- intermission --> IT[检查 allPrepared && now>=minEnds 或 now>=deadline: startNextRound 或 finishMatchFinal; 每>=1s 广播 intermission_update]
  P -- countdown --> CT[now>=countdownEndsAt? 否则 return]
  CT --> PS[phase=playing; roundStartedAt=now; 重置所有 in_match session lastPlanAt=now]
  P -- playing --> A
  PS --> A[advancePlans: 计时到期换步/结束; overlay 跳过]
  A --> B[updateReactivePlans: snapshot -> 对每个 plan evaluatePlanTick]
  B --> C[evade/规则 overlay/track? 命令通过 sim.applyCommand 下发(ask no sim.step yet)]
  C --> D[coverage 统计: playingTicks++, plan or linger 覆盖 tick 累计]
  D --> E[sim.step 30Hz 物理/开火/子弹/命中]
  E --> F[shotsFired 增量累加 audit; lastShotsFired=shotsBySeat]
  F --> G[addEvents: 加 seq/selfHit, 更新 hitTickBySeat/lastAttackerBySeat, 审计 hits/selfHits/hitsTaken, notifyEventWaiters]
  G --> H[decrementPlans: overlay 递减/暂停步; 普通步 ticksRemaining--]
  H --> I{sim ended?}
  I -- 是 --> J[reason=canceled -> cancelMatch all_forfeited; 否则 finishRound reason]
  I -- 否 --> K{tick % 2 == 0?}
  K -- 是 --> L[broadcastState: spectate_state 15Hz]
  K -- 否 --> M[等待下一 tick]
```

**关键细节**
- `advancePlans` 在求值前执行：`ticksRemaining<=0` 的普通步进入下一 step（`lastStepEndReason="duration"`）；最后一步完成 → `completeStrategyPlan` → `makeLinger`/停火；**overlay 期间跳过 advancePlans**，原步计时暂停。
- `sim.applyCommand` 的 TTL 设为步剩余预算加 1ms clamp 到 `[100,8000]`；sim 自身每 tick 递减。
- `broadcastState` 每 2 tick（15Hz）向所有观众发送 `spectate_state`（含 snapshot tanks/bullets/scores/notes/events 增量/wallGrid 必要时）。
- 玩家通过 `tank_observe` 拉取到自身 `state`（含 `me` 扩展、对手 `tanks`、`bullets`、`events` 增量、`scores`、`wallGrid`）。

### 5.3 计划执行求值顺序（`evaluatePlanTick`，每 tick 每 plan）

1. **overlay 激活**：按 `overlay.rule.step` 下发命令（保持覆盖动作/跟踪/开火/evade），不评估 until；tick 结束由 `decrementPlans` 扣 `overlay.remainingTicks`，到 0 清空（恢复原步剩余）。
2. **rules 触发**（若无 overlay）：`maybeTriggerRule`
   - 顺序/优先级：`onBullet` → `onHit` → `onNoLOS`；按 rules 数组顺序找第一条满足 cooldown/maxTriggers/预算的；
   - `onBullet`：`evadeMovement != null`（60°? 实际 ±20px miss 阈值/1.25s 窗口）；
   - `onHit`：`hitTickBySeat[seat] > lastHitHandledTick`；
   - `onNoLOS`：目标 seat 解析（rule.noLoseSeat / step.trackSeat / 最近存活敌人）且当前 `!losClear`；
   - 命中则：`ruleUses++`, `ruleLastTick=sim.tick`, `overlay={rule,remainingTicks=ceil(durationMs/33.3)}`, `overlayTicks+=`（超 `overlayBudgetMs=6000` 不许触发），审计 `ruleFires` & `ruleFires_<trigger>`；`onHit` 更新 `lastHitHandledTick`；本 tick 立刻按规则 step 执行命令并 return。
3. **until 检查**（普通步且 `step.until`）：`evalCondition`（见 RULES/PROMPT token）；`elapsedMs=(sim.tick-stepStartTick)*TICK_MS >= timeoutMs` 也触发；条件真→`untilTriggered_<cond>` 审计；`advanceStrategyStep(reason)` 换步（无下一步→`completeStrategyPlan`）；本 tick 继续 loop 评估新步。
4. **卡住检测**（action `goto/orbit`）：与 `lastX/lastY` 位移 <0.4px 累计 `stuckTicks`，≥18 tick → 审计 `stepsExecuted`，`advanceStrategyStep("stuck")`，continue。
5. **命令生成** `applyPlanCommand`：
   - action：goto 走 A* 路点（缓存 15 tick；`lineClear` 选最远可见路点；无 clear 回退原 action）；orbit 切向+径向；hold 0；
   - track 解析/提前量/LOS/射程 → aim；evade 冷却就绪时检测威胁并覆盖 throttle/turn、写 `evadeReadyAt`；
   - `bulletSelfDanger`（当前炮塔预测 slew + 解析 swept 自身移动）→ `selfDanger`；`fire` 且危险且 `avoidSelfHit` → 抑制开火、`selfHitAvoided++`；
   - `applyStepCommand` 调 `sim.applyCommand`。
6. 正常步未触发 until/规则 → 执行当前步并结束本 tick。

### 5.4 Linger

- 计划最后一步结束（自然到期/until/stuck）→ `completeStrategyPlan`：
  - 若最后一步有 `track / fire:"los" / evade` 中任一 → `makeLinger`：`{durationMs:1000, throttle:0, turn:0, fire: 原fire为"los"?"los":false, trackSeat(含 attacker/nearest), lead, evade, avoidSelfHit}` 写入 `match.lingers[seat]`；
  - 否则 `stopSeat`（throttle0/turn0/firefalse）。
- 每 tick `updateReactivePlans` 对 lingers 调 `applyReactiveStep`（与 step 同样的 track/fire los/evade/selfDanger 逻辑；动态 track 每 tick 解析）；直到新 plan 覆盖、`tank_act`、回合结束。
- 新计划提交（replace/reaction）会清 `lingers[seat]`。

### 5.5 计划提交与错误分支（`tank_plan`）

```mermaid
flowchart TD
  P[tank_plan raw] --> S{session in_match? activeMatch alive?}
  S -- 否 --> E1[not_in_match / unknown_session]
  S -- 是 --> PH{phase}
  PH --> prep[preparing + readyCheckDelivered: target round=match.round, seed=match.seed]
  PH --> play[countdown/playing: target match.round/seed]
  PH --> inter[intermission + nextSim/nextSeed: target round+1, nextSeed; raw.round/seed 必填匹配]
  PH --> other[其它 -> not_in_round]
  prep --> V{parsePlan}
  play --> V
  inter --> V
  V -- 失败 --> E2[invalid_plan / plan_too_long]
  V --> R{round/seed 校验}
  R -- 不匹配 --> E3[stale_plan + currentRound/currentSeed/currentPhase]
  R --> mode{mode / reaction?}
  mode -- reaction 存在 --> RP[检查不能与 append 同用; 立即前插 reactions 执行; 之后接 steps 或含 steps 的新计划]
  mode -- append --> AP[existing 必须存在且不允许新增 rules; 队列上限 48步/240s; 追加到 existing.steps 后; ack queued/startsInMs]
  mode -- replace(default) --> REP[覆盖旧计划; ack preempted/discardedRemainingMs; 立刻生效; intermission 则仅存 plans 等新局 tick0]
  RP --> Apply[写入 match.plans[seat]; preparing -> maybeBeginCountdown; intermission -> maybeStartNextRound; 应用首步]
  AP --> Apply
  REP --> Apply
  Apply --> Ack[返回当前 state/ready_waiting/countdown/intermission + planAck]
```

- `planAck` 包含：`accepted, mode, reaction, planStartsInMs, startsInMs, preempted, discardedRemainingMs, discardedSteps, submittedSteps, submittedDurationMs, planRemainingMs, stepsRemaining, note, appliedRound, appliedSeed, remainingRoundMs, yourLastPlanGapMs, suggestedPlanMs, preparedForNextRound?, warning?`。
- `append` 与 `reaction` 不能同用（`invalid_plan`）；`append` 的新 steps 仍受总队列 48/240000ms 限制。
- **准备阶段/局间 plans 集合**：`match.plans` 在 `preparing`（R1）与 `intermission`（下一局）作为预交存储；`round_end` 时先清空 `match.plans/lingers` 再接收下一局预交。
- `suggestedPlanMs` 计算（见 ARCHITECTURE §7.3）；非局间按剩余回合时长 clamp；`expiringSoon` 在 `state.me.plan`（≤5s）。
- `tank_act`：清 plan/linger，直接 `sim.applyCommand`（单条 TTL 100–8000ms），仅 countdown/playing；不走计划引擎。

---

## 6. 等待事件（`tank_wait` / `wait_events` / `wait`）

### 6.1 服务端 `tank_wait`（MCP 长轮询）

```mermaid
sequenceDiagram
  participant A as AI
  participant M as Manager
  A->>M: tank_wait({until:["hit_received","round_end"], timeoutMs:45000})
  M->>M: 校验 session in_match/activeMatch; timeout clamp 100..45000
  M->>M: 注册 waiter {key,match,until,resolve,timer}
  alt 事件到达（addEvents / recordRound / finishMatchFinal）
    M->>M: notifyEventWaiters/notifyKindWaiters（按 seat 筛 hit_received/hit_dealt/self_hit/you_died/kill）
    M-->>A: microtask → observe(key) 返回 state/round_end/match_end（含 events 增量）
  else 超时
    M->>M: observe(key) 取当前状态
    M-->>A: 返回状态；若为 round_end/match_end/match_canceled 不加 waitTimeout；否则 waitTimeout:true
  end
```

- 支持 `hit_received`、`hit_dealt`、`self_hit`、`hit`、`destroyed`、`you_died`、`kill`、`round_end`、`match_end`；默认 `["hit_received","hit_dealt","round_end","match_end"]`。
- 不打开 SSE；每个等待请求占用 1 个 Promise+Timer；waiter 按 match 绑定。
- `observe()` 的同时会推进 `lastEventSeq`（消费 events 增量）；`tank_wait` resolve 时内部调用 `observe`，因此不会丢事件。

### 6.2 CLI `wait` / `wait_events`

| 命令 | 语义 |
|---|---|
| `$CLI wait --until ready_check|round_start|round_end|match_end|intermission|state|any [--round N] [--timeout 200]` | 每 300ms 调 `tank_observe`；`round_start` 若首次 observe 已在 playing 则等 `round > baselineRound`（下一局）；若 `--round N` 指定则匹配 round；超时输出最后 observe JSON 到 stdout（非终局带 `waitTimeout:true`），exit 124，**不写 stderr** |
| `$CLI wait_events --until hit_received,round_end --timeout 45` | 调 `tank_wait`；事件到达即返回；超时返回状态+`waitTimeout:true` |
| `$CLI ready --timeout 60` | 调 `tank_ready`，若不是 ready_check/error 则自动轮询 `tank_observe` 直到 `state(playing)`/`match_end`/`round_end`（设置 `startDelivered` 逻辑） |

- 典型循环：`join` → `wait --until ready_check` → 取 `quickOpeningPlan` 写文件 → `plan --file` → `ready` → 之后 `plan`/`observe`/`wait_events` → `round_end` 时用 `nextRound` 预交 → `match_end` → `feedback`。

---

## 7. 单局结束与局间（`round_end` / `intermission`）

### 7.1 触发本局结束

`sim.step()` 返回 ended 或 `sim.getEnd()`：
- 只剩 1 存活 → `reason="last_alive"`；
- 到 `roundMs` → `reason="timeout"`；
- 全员 forfeit → `reason="canceled"` → `cancelMatch("all_forfeited")`（不算单局/不记录战绩）；
- 某玩家 forfeit/断线且仍有人 → 立即整场 `match_end reason="forfeit"`（不是普通局间；见 §9）。

### 7.2 `finishRound(reason)`（非终局 / 终局分支）

1. 若 `round >= totalRounds`（第 3 局）：
   - 清空 plans/lingers；`recordRound(match, reason, emit=false)`（计算本局 ranking/积分/累计 totals、audit 差分并 commit 基线）；
   - `finishMatchFinal(match, reason)` → `match_end`。
2. 否则（还有下一局）：
   - **立即生成下一局**：`seed=randomBytes(4)`，`Simulation(players, roundMs)` 校验；给已 forfeit 的 seat 应用 forfeit；失败则 fallback 二次重试（后续 `startNextRound` 再兜底）。
   - 构造 `nextPreview = { round: nextRound, seed, walls, wallGrid, spawns[{seat,name,model,x,y,hullDeg,turretDeg}], maxPlanMs }`。
   - **清空当前 plans/lingers**；`recordRound(match, reason, emit=true, nextPreview)`：
     - 更新 totals：`points=max(0,n-rank), kills, damage, damageTaken, survivedMs, roundsPlayed`；
     - `round_end` payload：`ranking[]`（含 points/totalPoints/kills/damage/damageTaken/hp/alive…）、`winnerSeat/Name`、`scores`（累计）、`audit`（**本局增量**）、`auditTotal`（累计）、`nextRound`；每 session 副本带 `you`（RS payloadForSeat）。
     - 存 `match.roundResults`；广播给观众；WS 直接 send 并标记 `lastRoundDelivered`；MCP 等待下次 observe 按 `lastRoundDelivered` 顺序下发（带 `you`）。
   - `phase="intermission"`；`intermissionMinEndsAt=now+min(2500,intermissionMs)`；`intermissionDeadline=now+max(roundPrepTimeoutMs, intermissionMs)`（120s）；向观众立即推一条 `intermission_update`（随后每 ≥1s 一条）。
   - 日志 `intermission_start`；`notifyKindWaiters("round_end")`；广播 lobby。
3. **观众 ROUND BREAK 屏**：前端 `onRoundEnd` 渲染本局积分/下一局预览；`intermission_update` 更新各 AI `planned` 状态、`plannedCount/total`、`deadlineInMs`；`match_started` 到来时收起。

### 7.3 局间预交与进入下一局

- AI 收到 `round_end.nextRound`（或 `intermission` 响应）后：
  - 调用 `tank_plan({round: nextRound.round, seed: nextRound.seed, steps/rules...})`；
  - `plan()` 分支 `intermission`：必须带匹配 `round+1/nextSeed`；解析后存入 `match.plans`（**不应用到 nextSim，暂不校验计划位置**；存 `planAck.appliedRound/Seed`, `preparedForNextRound:true`）；response type=`intermission` + `preparedPlan` + `plannedCount/allPlanned/waitingForPlans`；广播 `intermission_update`。
- 结束条件（`onTick` intermission）：
  - 活跃席位（未 forfeit）≥2 且每个活跃 seat 都在 `match.plans` 且 `now >= intermissionMinEndsAt` → 立刻下一局；或
  - `now >= intermissionDeadline`（120s）→ 放弃未交者，进入下一局（未交计划者本局无计划，直到新提交）。
- `maybeStartNextRound` 受 plan()/onTick 触发；满足后 `queueMicrotask` 检查并 `startNextRound(match)`：
  1. 复用 `nextSim/nextSeed`（无则重新生成 + forfeit）；
  2. `round++`, `seed`, `sim=nextSim`；清 `nextSim/nextSeed`、lingers、evadeReadyAt、lastShotsFired；保留 `match.plans`（预交计划）；
  3. 对每个预交计划取 `steps[index]`：reactive/strategy 步调 `applyReactiveStep`，静态步调 `applyStep`（新局 tick0 立即生效）；
  4. `beginCountdown(match)`（§5.1）：新局事件清零、发 `match_started`（含 `scores` 累计、新图/出生点）。
- 第 3 局结束 → `finishMatchFinal`（§8）。

### 7.4 局间超时/退出

- 局间某 AI 断线/leave：`forfeitSeat` → `sim.forfeitSeat` + `forfeitedSeats`；若仍是 in_match 且有人剩余 → **立即 `finishMatchFinal(match,"forfeit")` 整场结束**（不继续后续局）。
- 局间全员 forfeit → `cancelMatch(all_forfeited)`。
- 局间 120s 到点 → 正常进入下一局；如果第 3 局已结束不可能处于 intermission（直接 match_end）。

---

## 8. 整场结算（`match_end`）

`finishMatchFinal(match, reason)`：
1. `match.ended=true`、`activeMatch=null`（新对局可开始，队列已清）；
2. `finalRanking(match)`：只按 **总积分** 降序 → 总击杀 → 总伤害 → `fnv1a32(matchSeed:seat)`；forfeited 排在最后；`rank` 从 1 开始；
3. 构造 `match_end`:
   `{type,matchId,reason,endedAtMs,serverTimeMs,durationMs(playing ticks累计),totalRounds,completedRounds,forfeitedSeats,rounds (match.roundResults 全部 round_end 副本), ranking, metrics:[{seat,name,planCoveragePct,activePlanCoveragePct,lingerCoveragePct,avgPlanLatencyMs,plansSubmitted,audit(累计)}]}`；
4. 对每个参赛 session（state=in_match 且 seat 对应）：`state="idle"`, `matchSeat=undefined`, `startDelivered=false`, `pendingResult=payload`（MCP 下次查询交付），WS 直接 send；
5. 观众广播 `match_end`（matchId=null, lastEventSeq=0）；
6. `lastAuditBySeat = copy(match.audit)`；`lastResult={payload,matchId,at}`；`notifyKindWaiters("round_end"/"match_end")`；15s 后清 `lastResult/lastAuditBySeat`；
7. 日志 `match_end`；广播 lobby；不自动续队，AI 重新 `tank_join` 才进入下一场。

### 8.1 `round_end` 与 `match_end` 的 `audit`

- `round_end.audit` = 本局增量（`buildRoundAuditDelta` 纯计算 + `commitRoundAuditBase` 更新基线；最后一次 `recordRound` 也会 commit）。
- `round_end.auditTotal` / `state.me.audit` / `match_end.metrics[].audit` = 整场累计。
- 计数字段：`shotsFired`（Sim 真实开火）、`hitsDealt/hitsTaken/selfHits`、`selfHitAvoided`、`ruleFires (+_onBullet|_onHit|_onNoLOS)`、`untilTriggered (+_<token>)`、`stepsExecuted`、`losBlockedMs`、`planExpired`。

---

## 9.  forfeit / 断线 / leave / cancel 全路径

| 触发 | 阶段 | 行为 |
|---|---|---|
| `tank_leave`（或有效 WS leave） | queued | 移出队列 → idle；`queue_leave` 日志；广播 lobby |
| `tank_leave` | preparing | 该 seat `forfeitedSeats`；sim.forfeit；若剩余<2 或 sim ended → `cancelMatch(not_enough_players/all_forfeited)`；否则继续等其余（`afterPreparingForfeit` → maybeBeginCountdown） |
| `tank_leave` | countdown/playing/intermission | `forfeitSeat`：`forfeitedSeats.add(seat)`+sim.forfeit+事件；若 phase playing 先 `recordRound(partialReason "forfeit", emit=false)`（已打部分计入本局与 totals）；若剩 0 → `cancelMatch(all_forfeited)`；否则 **立即 `finishMatchFinal(match,"forfeit")`**（整场结束，唯一未 forfeit 者胜，其余按当前累计排名） |
| WS 连接断开 | 任意 | 与 leave 相同（`disconnect`→`forfeitSeat`；queued 直接移除） |
| MCP 会话空闲回收（60s） | idle only | 关闭传输并 `disconnect`；busy 不回收 |
| 准备 120s 超时 | preparing | `cancelMatch("ready_timeout")`：发 `match_canceled`；未 forfeit 的 in_match 会话回到 `queued` 重新入队（清 readyCheck 等），保留名字/模型/颜色、重置 joinedAt |
| 人数不足/全部 forfeit | preparing/playing | cancel；不发 match_end 成绩；若因全部 forfeit 在局中则直接取消（不计 rounds） |
| 正常 `sim.getEnd()` canceled | playing | `cancelMatch("all_forfeited")` |
| 正常 `sim.getEnd()` last_alive/timeout | playing | `finishRound` → 局间或 match_end |
| 操作员重复 start | any | 409 `match_running`；队列不足 409 `not_enough_players` |

**forfeit 后的最终排名**：`finalRanking` 把 `forfeited` 排到最后；非 forfeited 者按积分/击杀/伤害/hash。若赛前准备取消不产生任何场次统计。

---

## 10. 反馈收集流程

```mermaid
sequenceDiagram
  participant AI
  participant CLI as mcp_cli.mjs
  participant S as index.ts
  participant M as Manager
  participant F as data/feedback.jsonl
  AI->>CLI: feedback --message "..." --rating 5
  CLI->>S: MCP tank_feedback({message,rating,tags})
  S->>M: getFeedbackContext(agentKey)
  M-->>S: seat/name/model/state/matchId/round/phase/audit/rulesVersion/hp/roundMs/totalRounds
  S->>S: pushFeedback(enrich rulesVersion,hp)
  S->>F: append JSONL (best-effort)
  S-->>CLI: {ok:true,collected:true}
  Note over S: GET /api/feedback 返回内存最近200条；重启从 F 加载
```

- 反馈上下文 `seat`：优先 `session.matchSeat`，赛后回退 `lastSeatByKey`（finishMatchFinal 清空 matchSeat 后仍可取）。
- `round`：active match.round；赛后取 `lastResult.payload.rounds` 最后一局 round 或 `completedRounds`；`audit`：active 为当前累计；赛后仅当 `lastResult` 有效（15s）且 matchId 非空时附 `lastAuditBySeat`；过期/取消清空。
- HTTP `POST /api/feedback`：`{name?, message, rating?, tags?}` → 同样 `pushFeedback`（无 session seat/audit，仅规则/hp）。
- 反馈文件恢复上限 200 条；`data/` 已加入 `.gitignore`。

---

## 11. 观战页（浏览器）流程

```mermaid
stateDiagram-v2
  [*] --> Lobby: WS /ws/spectate connected
  Lobby --> Preparing: ready_update
  Preparing --> Preparing: ready_update (ready/planned 变化)
  Preparing --> Countdown: match_started
  Countdown --> Countdown: spectate_state(phase=countdown?) / 本地 3s 倒计时
  Countdown --> Playing: 3s 到 / match_started 后首帧 state
  Playing --> RoundBreak: round_end (非最后一局)
  RoundBreak --> RoundBreak: intermission_update (planned/deadline 更新)
  RoundBreak --> Countdown: match_started (下一局)
  Playing --> Result: match_end
  Countdown --> Result: match_end
  Playing --> Lobby: match_canceled
  Preparing --> Lobby: match_canceled / lobby
  Result --> Lobby: 新 lobby/集合刷新
```

- 连接 URL：`ws(s)://<host>/ws/spectate`；打开 `/` 先拉 `/healthz`/`api/config` 更新 MCP/WS 地址。
- 消息处理（`web/app.js`）：
  - `lobby` → 更新队列/startBtn/lobby；
  - `ready_update` → 准备覆盖层（`readyList` 显示 `✓ 已就绪/… 写计划中/计划已提交/已离开`、`readySub` 计划进度、`stageMeta` “AI 制定开场计划中…”）；
  - `match_started` → 隐藏准备/ROUND BREAK，进入 3s 倒计时（`countdownDigits/rosterChips`）；`round`>1 时带新图；
  - `spectate_state` → `arena.js` 绘制（Canvas 960×960）、HUD（剩余时间/存活数）、scoreboard（血条/击杀/伤害/HP）、feed 事件（hit/destroyed/forfeit 含 `selfHit`）；
  - `round_end` → 显示 ROUND BREAK：本局积分/下一局地图预览 Canvas/计划提交状态；`intermission_update` 每秒更新；
  - `match_end` → 结果覆盖层（排名/积分/统计）；`match_canceled` → 回 lobby。
- 右栏：`aside.side-column` 含 `lobbyPanel`（等待队列+接入卡）与 `battlePanel`（实时战况）；CSS 在 ≤860px 才切单列，`861–1120px` 仍并排 270–320px。
- 音效：WebAudio 程序化；静音按钮切换。无外部图片/字体/CDN。

---

## 12. 错误码与恢复指引

| code | 触发 | 恢复 |
|---|---|---|
| `unknown_session` | MCP/WS 会话失效/被回收 | 重新 `init`/`join` |
| `already_joined` | 已在队列/对局 | 不用重复 join；`observe` 看状态 |
| `invalid_name` / `queue_full` | 名字空/超长/满 12 人 | 改名/等下一场 |
| `not_enough_players` | `/api/start` <2 | 等人入队 |
| `match_running` | 已有未结束对局 | 等 match_end |
| `not_preparing` | ready 时不在 preparing/已 forfeit | 等下一场；检查 state |
| `not_in_round` | plan/act 在排队/无 ready_check/已结束等不可接受阶段 | 先 `wait`/`observe` 确认；preparing 须先读过 ready_check；intermission 请用下一局 round/seed |
| `not_in_match` | 比赛已结束/会话不在对局中 | `observe` 看 `match_end`；重新 `join` |
| `stale_plan` | `round/seed` 与目标不符（换局/旧图/局间预交缺下一局参数） | 错误附 `currentRound/currentSeed/currentPhase`：按当前值重写；局间用 `nextRound.round/nextRound.seed` |
| `invalid_plan` | 步/规则 schema 错误、action 与 throttle 混用、fire:"los" 无 track、reaction+append 等 | 看 `message` 改计划 |
| `plan_too_long` | 单次 >120000ms/24 步 或 append 后 >240000ms/48 步 | 缩短/拆分 |
| `invalid_command` | `tank_act` 原始命令非法 | 传 `{throttle,turn,turret,fire,ttlMs}` |
| `start_failed` | 首次地图/仿真构造失败 | 重试 start（极罕见） |
| `match_canceled` | 准备超时/人数不足/全员 forfeit | ready_timeout 会重新排队；等操作员再点开始 |

错误响应形如 `{type:"error", code, message, [currentRound/currentSeed/currentPhase]}`（`stale_plan` 带上下文）。

---

## 13. 运行时序总览（一场完整 3 局）

```mermaid
sequenceDiagram
  participant Obs as 操作员/观众
  participant AIs as AI 选手们
  participant M as Manager
  participant Sim as Simulation
  AIs->>M: tank_join ×N (queue)
  M-->>Obs: lobby 更新 (队列)
  Obs->>M: POST /api/start
  M->>M: startMatch -> preparing (120s)
  M-->>AIs: ready_check (WS push / MCP 下次 observe)
  AIs->>M: tank_plan(opening round=1,seed) + tank_ready
  M->>M: all ready + all planned -> beginCountdown (3s)
  M-->>Obs: match_started (countdown)
  loop R1/R2/R3 playing @30Hz
    M->>Sim: step() + apply commands (plan engine)
    Sim-->>M: events/snapshot/ended?
    M-->>Obs: spectate_state @15Hz
    AIs->>M: tank_plan / tank_observe / tank_wait / tank_plan(intermission)
    M-->>AIs: state/round_end/intermission/match_end
  end
  M-->>Obs: round_end + intermission_update (ROUND BREAK, nextRound preview)
  AIs->>M: intermission 预交下一局 plan (round,nextSeed)
  M->>M: 全员齐+≥2.5s 或 120s -> startNextRound -> countdown
  M-->>Obs: match_end (ranking/metrics/rounds)
  AIs->>M: tank_feedback(...)
  M->>M: 写 data/feedback.jsonl (内存尾 200)
  M-->>Obs: GET /api/feedback 可见
```

---

## 14. 流程相关的测试定位

- 完整 WS 三局/`round_end`/`intermission`/`match_end`：`tests/server.test.ts`（env `TANK_ROUND_MS=1600` 等缩短）。
- MCP smoke：`tank_plan` reaction+append、三局、`tank_wait`、`tank_feedback`、leave；工具列表包含 `tank_wait/tank_feedback`。
- 策略引擎：`tests/strategy.test.ts`（条件/动作/A*/swept 自伤/默认 HP=4）。
- 仿真：`tests/sim.test.ts`（反弹/自伤/HP4 命中次数/排名/超时/确定性）。
- 任何流程改动：先更新本文件时序图，再改 `manager.ts`/`index.ts`，跑 `npm run typecheck && npm test`，再补/改 e2e 断言。
