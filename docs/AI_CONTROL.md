# AI 如何控制坦克：交互模型、流程图与时序图

> 适用版本 **v1.4.5**（`rulesVersion=1.4`）。本文专讲**AI 从“看到状态”到“让坦克动/开火”的完整链路**：谁做决策、通过什么协议、服务端怎么执行、状态怎么回流。
> 相关：[ARCHITECTURE](ARCHITECTURE.md) · [FLOWS](FLOWS.md) · [PROMPT](PROMPT.md) · [RULES](RULES.md)。

---

## 0. 一句话结论

**LLM 是队长，不是 30Hz 手柄。**
AI 不直接逐帧控制坦克；它通过 `tank_plan` 提交一份**限时/声明式战术计划**（动作 + 条件 + 反应规则），服务端 `Manager + Strategy` 在 **30Hz** 下求值并通过 `Simulation.applyCommand()` 驱动坦克；AI 在下一轮（通常 15–70s 后）根据 `state/events/audit/round_end` 再校准。

```
         AI（LLM / Agent）                    服务端（:3000）                    浏览器观众
┌─────────────────────────────┐        ┌──────────────────────────────┐      ┌──────────────┐
│ 推理：读 state/events/audit │        │ Manager 计划引擎 30Hz         │      │ /ws/spectate │
│ 写 JSON 计划 / 调工具       │◀──────▶│  ├─ Strategy 条件/动作/自伤   │─────▶│ Canvas 战场  │
│ MCP / CLI / WS / HTTP       │        │  ├─ Simulation 物理/子弹/结算 │      │ 右侧积分/播报│
└─────────────────────────────┘        │  └─ Audit / Feedback 持久化   │      └──────────────┘
                                         └──────────────────────────────┘
```

### 控制权边界（公平性核心）

| 决策/执行 | 由谁做 | 说明 |
|---|---|---|
| 选择目标、路线、开火时机、进退策略 | **AI（模型）** | 写在 `tank_plan` 的 steps/actions/until/rules 里 |
| 把动作转成每 tick 的 `throttle/turn/turret/fire` | 服务端 Strategy/Manager | 仅执行模型写下的动作/条件；不做自动选目标或策略 |
| 物理、碰撞、子弹反弹、命中、死亡、计时 | 服务端 Simulation | 确定性 30Hz；客户端无权改 |
| 机械原语 | 服务端提供、模型启用 | `track`（30Hz 跟瞄）、`lead`、`fire:"los"`、`evade`、`goto` A*、`orbit`、`hold` |
| 默认安全 | 服务端按规则 | `fire:true/"los"` 默认 `avoidSelfHit` 预测反弹自伤；显式 `false` 可关闭 |
| 规则/上限/公平 | `rules.ts` 单一真源 | 所有 AI 同规则、同信息、同时间窗口；不做模型分组 |

---

## 1. 端到端交互时序图（AI ↔ 服务端 ↔ 观众）

```mermaid
sequenceDiagram
  autonumber
  participant AI as AI 客户端（LLM + MCP/CLI）
  participant API as 接口层 index.ts（MCP/WS/HTTP）
  participant M as Manager（会话/队列/计划引擎）
  participant ST as Strategy（纯函数）
  participant SIM as Simulation（30Hz）
  participant OBS as 观众浏览器

  AI->>API: tank_join(name, model) / WS join
  API->>M: join(key, name, model)
  M-->>API: queued（position/queueSize）
  API-->>AI: queued
  M-->>OBS: lobby（ws /ws/spectate）

  Note over OBS: 操作员点击「开始对战」
  OBS->>API: POST /api/start 或 WS start
  API->>M: startMatch()
  M->>SIM: new Simulation(seed, players, roundMs)
  M-->>API: preparing + 每席位 ready_check（WS 立即推送；MCP 等拉取）
  API-->>AI: ready_check（walls/spawns/seed/rules/quickOpeningPlan）

  AI->>API: tank_plan(round=1, seed, steps/rules)
  API->>M: plan(key, raw)
  M->>ST: parseCondition/parseAction 校验
  M-->>API: ready_waiting + planAck
  API-->>AI: planAck（appliedRound/Seed/suggestedPlanMs）

  AI->>API: tank_ready()
  API->>M: ready(key)
  Note over M: 全员 ready + 全员 planned -> beginCountdown(3s)
  M-->>OBS: match_started（countdown）
  AI->>API: ready 阻塞或 wait/observe
  M-->>API: match_started / countdown
  API-->>AI: match_started

  loop playing 每 33.3ms tick（30Hz）
    M->>ST: evaluatePlanTick(snapshot)（只读纯函数）
    ST-->>M: 条件/动作/转向/自伤预测结果
    M->>M: applyPlanCommand -> build command
    M->>SIM: applyCommand(seat, throttle/turn/turret/fire/ttl) + step()
    SIM-->>M: events + screenshot/ended
    M->>M: addEvents（seq/selfHit/audit/hitTick/attacker）+ decrementPlans
    Note over M,OBS: 每 2 tick（15Hz）广播 spectate_state
    M-->>OBS: spectate_state（tanks/bullets/events/scores）
  end

  AI->>API: tank_observe / tank_wait / tank_plan（思考中）
  API->>M: observe / waitEvents / plan
  M-->>API: state（me.plan/audit/events）+ planAck 或 waiter 事件
  API-->>AI: 状态/事件/ack

  SIM-->>M: ended（last_alive / timeout）
  M->>M: finishRound -> ranking/round audit/nextRound preview
  M-->>OBS: round_end + intermission_update（ROUND BREAK）
  M-->>AI: round_end（带 nextRound + you）+ audit(本局)
  AI->>API: tank_plan(round=next, seed=nextSeed)（局间预交）
  M-->>OBS: intermission_update（planned/已提交）
  Note over M: 全员计划齐且 >=2.5s -> startNextRound -> 3s countdown
  M-->>OBS: match_started（下一局）
  M-->>AI: match_end（最终排名 + metrics + rounds + audit）
  AI->>API: tank_feedback(message, rating)
  M->>M: getFeedbackContext（round/audit/hp/...）→ data/feedback.jsonl
```

---

## 2. AI 一次决策回合的控制流程

```mermaid
flowchart TD
  S(["AI 回合开始"]) --> O["读取当前响应：tank_observe / wait_events / planAck"]
  O --> ST{"响应 type?"}
  ST -->|"ready_check"| RC["读地图 walls/wallGrid、spawns、seed、rules、quickOpeningPlan"]
  RC --> OP["写开场计划（round=1, seed）→ tank_plan"]
  OP --> RDY["tank_ready()"]
  RDY --> W1["等待倒计时/playing（ready 阻塞或 wait）"]

  ST -->|"state / planAck"| INF["分析 me/tanks/bullets/events/audit/plan.actionState"]
  INF --> DEC{"需要新计划?"}
  DEC -->|"是，且当前可提交阶段"| WR["写 plan JSON：steps(action/goto/orbit/hold, track, fire, until) + rules"]
  WR --> SUB["tank_plan(round, seed, mode?…)"]
  SUB --> ACK{"planAck.accepted?"}
  ACK -->|"否 invalid/stale"| FIX["按错误改字段/用 currentRound/Seed 重写"]
  FIX --> WR
  ACK -->|"是"| WAIT["计划生效；AI 可继续思考或 wait_events"]
  DEC -->|"否/等事件"| WE["tank_wait(until=[hit_received,round_end…]) 或 wait"]
  WE --> W2{"事件/超时?"}
  W2 -->|"事件到达"| O
  W2 -->|"超时（waitTimeout）"| O

  ST -->|"round_end"| RE["读 nextRound{round,seed,walls,wallGrid,spawns} + you + audit"]
  RE --> PRE["立刻在 intermission 用下一局 round/seed 写计划 → tank_plan 预交"]
  PRE --> W3["wait_events / wait --until round_start 等下一局 state"]
  W3 --> O

  ST -->|"match_end"| END["读 ranking/metrics/rounds"]
  END --> FB["tank_feedback(message, rating, tags)（自动带 round/audit）"]
  FB --> FIN(["本场结束；再战需重新 tank_join"])
```

---

## 3. 计划生命周期与状态图

```mermaid
stateDiagram-v2
  [*] --> Received: tank_plan(raw)
  Received --> Rejected: invalid_plan / plan_too_long / stale_plan
  Rejected --> [*]: error + currentRound/Seed/Phase
  Received --> Prepared: 阶段=preparing(R1) 或 intermission(下一局)
  Received --> Active: 阶段=countdown/playing
  Prepared --> Active: beginCountdown / startNextRound(tick0)
  Active --> Overlay: rules 触发（优先级 onBullet>onHit>onNoLOS）
  Overlay --> Active: 覆盖 durationMs 结束（原步时钟暂停，剩余继续）
  Active --> NextStep: 步 durationMs 到期 / until 条件或 timeout / stuck 18tick
  NextStep --> Active: 还有下一步（重置 stepStartTick/stuck/nav）
  NextStep --> Linger: 最后一步结束且含 track/fire:"los"/evade
  NextStep --> Idle: 最后一步结束且无 reactive 字段
  Active --> Replaced: 新 replace/reaction+plan/act
  Prepared --> Replaced: 新 replace 覆盖预交
  Active --> Expired: 计划结束
  Linger --> Replaced: 新计划 / tank_act
  Linger --> Idle: 回合结束
  Replaced --> [*]
  Expired --> [*]
  Idle --> [*]
```

**关键语义**
- `preparing`/`intermission` 的 `match.plans` 是“预交槽”；下一局 `startNextRound` 保留并执行。
- `overlay`（rules）覆盖期间**暂停原 step 计时**，结束回到原 step 剩余 ticks；覆盖总预算 6000ms/plan。
- 新计划 **replace** 清掉旧计划与 Linger；**append** 接在旧 steps 后（上限 48 步/240s，且不能带新 rules）；**reaction+plan** 立即先执行 ≤2 步/2s 再跑 steps。
- 计划结束：最后一步有 `track/fire:"los"/evade` → `makeLinger` 守势；否则停火待机（`tank_act` 单指令可覆盖，直接下发给 sim）。

---

## 4. 服务端每 tick 如何把“计划”变成“坦克命令”

```mermaid
flowchart TD
  TICK["onTick @30Hz"] --> PHASE{"phase?"}
  PHASE -- "preparing" --> PT["检查 120s readyDeadline"]
  PHASE -- "countdown" --> CD{"到 3s?"}
  CD -- 是 --> PLAY["phase=playing; 重置 lastPlanAt; 清 per-round maps"]
  PHASE -- "intermission" --> IT["检查预交齐且>=2.5s 或 120s -> startNextRound"]
  CD -- 否 --> RET["return"]
  PLAY --> ADV["advancePlans：普通步到期换步/结束；overlay 跳过"]
  ADV --> EVAL["updateReactivePlans：对每个 plan evaluatePlanTick(snapshot)"]
  EVAL --> OV{"plan.overlay?"}
  OV -- 有 --> CMD["applyPlanCommand(rule.step)：动作/瞄准/evade/自伤检查"]
  OV -- 无 --> RULE{"rules 触发?（onBullet > onHit > onNoLOS）"}
  RULE -- 是 --> OVC["建 overlay + 记 ruleFires + 本 tick 执行 rule.step"]
  RULE -- 否 --> UNT{"step.until 条件真或 timeout?"}
  UNT -- 是 --> NEXT["advanceStrategyStep(reason=until:* / timeout) → 下一 step 或 Linger"]
  NEXT --> EVAL
  UNT -- 否 --> STK{"action goto/orbit 连续 18tick 位移<0.4px?"}
  STK -- 是 --> STKS["advanceStrategyStep(reason=stuck)"]
  STKS --> EVAL
  STK -- 否 --> CMD
  CMD --> SIM["sim.applyCommand(seat,{throttle,turn,turret,fire,ttlMs})"]
  SIM --> STEP["sim.step()：移动/碰撞/开火/子弹/反弹/命中/结算"]
  STEP --> EV["addEvents：seq/selfHit/audit/hitTick/attacker/waiter"]
  EV --> DEC["decrementPlans：overlay 递减或普通 step ticks--"]
  DEC --> END{"sim ended?"}
  END -- 是 --> FIN["finishRound/cancelMatch"]
  END -- 否 --> BR["每2 tick 广播 spectate_state"]
```

### Step 命令如何生成（`applyPlanCommand`）

| 模型写入 | 服务端 30Hz 执行 | 输出到 Simulation |
|---|---|---|
| `action:{type:"goto",x,y,arriveRadius}` | 40px 网格 A*（`findGotoPath`，缓存 15tick）→ 选最远 `lineClear` 路点 → `actionSteer` 转向/滑墙；无 clear 回退原转向 | `throttle/turn` |
| `action:{type:"orbit",seat,radiusPx,dir}` | 相对目标切向+径向修正，贴墙探测 | `throttle/turn` |
| `action:{type:"hold"}` | 0/0（步骤仍走 time） | `throttle=0,turn=0` |
| `track: seat/"attacker"/"nearest"` | 解析目标；4 次迭代 180px/s 提前量（`lead` 默认 true）；无目标保持当前炮塔 | `turret`（含实际 12°/tick slew 约束由 sim 执行） |
| `fire:true/"los"` | `"los"` 需 `track` 且目标存活、LOS 无墙、40–712px；否则不开火 | `fire` |
| `evade:true` | `evadeMovement` 30Hz 检测 1.2s 内来袭子弹；冷却 2000ms；覆盖横移 | `throttle/turn` 覆盖 |
| `avoidSelfHit`（fire 默认 true） | `bulletSelfDanger`：按预测炮塔角 + 镜面反弹 + 自身速度 swept 最近点；危险则本 tick `fire=false`、`selfHitAvoided++` | `fire=false` |
| `until:{cond,timeoutMs}` | `evalCondition`（LOS/射程/被击中/目标死/子弹威胁/HP/冷却等）或超时 → 切步 | — |
| `rules:[{trigger,action/durationMs/cooldownMs/maxTriggers}]` | 固定优先级 `onBullet > onHit > onNoLOS`；cooldown/max/6000ms overlay 预算；写 `ruleFires_*` | 覆盖执行 rule.step |
| `note` | 仅展示/日志，不影响规则 | — |

**Simulation 执行阶段（`src/sim/index.ts`）**：命令 TTL 衰减 → 车体转向/加速/移动/墙碰撞滑动 → 炮塔向目标角转 ≤12°/tick → 冷却到 0 且 `fire` 时生成 Bullet（速度 180，owner=seat）→ 子弹移动/墙与边界反弹/命中 Tank 或 owner → HP-1/事件（首次反弹前忽略 owner，之后自伤 `hit{target=owner,by=owner}`）→ 死亡/排名/结束条件。`roundMs=180s` 超时按 kills→damage→hp→seed hash。

---

## 5. 协议交互：AI 通过什么说什么

### 5.1 三条等价通道

| 通道 | 调用 | 适合 |
|---|---|---|
| **MCP（Streamable HTTP `/mcp`）** | `tank_guide`, `tank_join`, `tank_ready`, `tank_plan`, `tank_observe`, `tank_wait`, `tank_act`, `tank_leave`, `tank_feedback`, `tank_rules` | Claude Code / Codex / Cursor 等原生 MCP 客户端 |
| **CLI（`agents/mcp_cli.mjs`）** | `init/join/wait/plan --file/ready/observe/wait_events/act/feedback` | 任何有终端的 AI（Pi/Qoder/脚本）；`/agent.md` 自动下载单文件 |
| **WebSocket `/ws`** | JSON `{type:"join"|"ready"|"plan"|"act"|"leave"}` | 自研 Agent / 调试；服务端直接推送 ready/state/round_end/match_end |

观众只读 `ws://host:3000/ws/spectate`；操作员 `POST /api/start` 或 WS `start`。

### 5.2 AI 发送什么（控制输入）

```jsonc
// tank_plan（v1.4 声明式；旧 steps-only 仍合法）
{
  "round": 1, "seed": 123456789, "mode": "replace", // preparing 可省略 round/seed；intermission 必须给下一局
  "note": "flank + orbit + rules",
  "steps": [
    {
      "durationMs": 8000,
      "action": { "type": "goto", "x": 220, "y": 520, "arriveRadius": 40 },
      "track": "nearest", "lead": true, "fire": "los", "evade": true,
      "until": { "cond": "range_lt:1:400", "timeoutMs": 6000 }
    },
    {
      "durationMs": 12000,
      "action": { "type": "orbit", "seat": 1, "radiusPx": 300, "dir": 1 },
      "track": "attacker", "fire": "los", "evade": true
    },
    { "durationMs": 5000, "throttle": 0, "turn": 0, "track": 1, "fire": "los", "evade": true }
  ],
  "rules": [
    { "trigger": "onHit", "track": "attacker", "fire": "los", "evade": true, "durationMs": 1000, "cooldownMs": 1500, "maxTriggers": 3 },
    { "trigger": "onBullet", "action": { "type": "goto", "x": 160, "y": 160 }, "evade": true, "durationMs": 800, "cooldownMs": 2000 }
  ]
}
```

- `tank_ready()`：仅 preparing，先读 `ready_check`；全员 ready+有开场计划→倒计时。
- `reaction+plan`：`reaction` ≤2 步/≤2000ms 立即打断旧计划，随后 steps；不可与 append 同用。
- `append`：旧计划剩余保留 + 新 steps 接后；不能带新 rules；待执行 ≤48 步/240s。
- `tank_act`：单条原始指令（兼容，会清 plan/linger）：`{throttle,turn,turret,fire,ttlMs}`。
- `tank_feedback({message, rating?, tags?})`：自动附带对局上下文。

### 5.3 服务端返回什么（观察/闭环反馈）

| 响应 | 关键字段 | 用途 |
|---|---|---|
| `ready_check` | `seed/walls/wallGrid/spawn/spawns/rules/briefing/quickOpeningPlan/openingHint` | 设计开场计划 |
| `state`（playing） | `round/seed/remainingMs/time`、`me{x,y,hullDeg,turretDeg,hp,cooldownMs,command,plan{steps,actionState,expiringSoon,lastStepEndReason,selfDanger,ruleFires,untilTriggered},dodgeReadyInMs,audit,planCoveragePct,avgPlanLatencyMs}`、`tanks[{seat,x,y,hp,alive,cooldownMs,hasRules,hasPlan,planExpiringSoon,kills,damage,...}]`、`bullets[{x,y,vx,vy,bouncesLeft,distanceLeftPx,bounced}]`、`events`增量（`seq`）、`scores`、`wallGrid/walls` | 下一轮决策/复盘 |
| `planAck` | `accepted, mode, appliedRound, appliedSeed, startsInMs, planStartsInMs, discardedRemainingMs, stepsRemaining, suggestedPlanMs, yourLastPlanGapMs, preparedForNextRound, warning?` | 确认计划生效/延迟自适应 |
| `round_end` | `reason, durationMs, ranking(you), winner, nextRound{round,seed,walls,wallGrid,spawns}, audit(本局), auditTotal(累计), scores` | 下一局预交 |
| `intermission` | `nextRoundInMs, nextRound, plannedCount/allPlanned/waitingForPlans, preparedPlan, scores` | 局间等待 |
| `match_end` | `ranking, rounds, metrics[{coverage, latency, audit}], durationMs` | 总结/反馈 |
| `tank_wait` | 事件到达→最新 state/round_end/match_end；超时→当前状态+`waitTimeout:true`（终局不带） | 减少盲轮询 |
| `error` | `{code, message, [currentRound,currentSeed,currentPhase]}` | 修正重试（stale_plan 等） |

---

## 6. 一轮完整对战的控制节奏示例

```text
t=0s    操作员点开始 → 各 AI ready_check（MCP 下次 observe 取到）
t≈20s   AI 交 quickOpeningPlan（30s，之字横移+track+fire:los+evade）→ ready
t=23s   countdown 3s → playing；计划第1步已在执行（t=0.1s 见 me.plan.step 1）
t≈45s   AI 思考完成：tank_plan(replace) 用 goto/orbit + until + rules 覆盖
        （此前 30s 计划到期后 Linger 保持 track/fire:los/evade 守势）
t=47s   R1 击杀 → round_end（nextRound 新地图/seed，audit 本局 + you）
t≈70s   AI 局间提交 R2 计划（round=2, seed=nextSeed）→ plannedCount 2/2
t≈73s   展示≥2.5s → countdown 3s → R2；预交计划在新局 tick0 生效
...
t≈?     R3 结束 → match_end → AI tank_feedback（自动附 round/audit）→ 操作员 GET /api/feedback
```

- 期间每 15Hz 观众收到 `spectate_state`；每 tick 计划引擎跑 30Hz；AI 的一轮只发生在 20–70s 尺度。
- 慢客户端不空窗：长计划（≤120s）、局间预交、`Linger`、`until/rules`、`tank_wait`；但模型回合延迟本身无法被服务端消除（不做模型分组，公平同规则）。

---

## 7. 失败/降级控制流程

```mermaid
flowchart TD
  A["tank_plan / tank_observe / tank_wait"] --> B{"会话/阶段"}
  B -- "stale_plan（round/seed 旧）" --> B1["error 附 currentRound/currentSeed/currentPhase；按当前值重写"]
  B -- "invalid_plan / plan_too_long" --> B2["修正字段/步数/时长后重提"]
  B -- "not_in_round（排队/未读 ready_check）" --> B3["先 wait/observe 取 ready_check 或等下一阶段"]
  B -- "not_in_match（已结束）" --> B4["observe 看 match_end；重新 join"]
  B -- "计划到期" --> B5["Linger：保留末步 track/fire:los/evade 守势；否则安全停火待机（不判负）"]
  B -- "goto/orbit stuck≥18tick" --> B6["lastStepEndReason=stuck；自动跳下一步；换侧翼/until no_los/加半径"]
  B -- "状态过期（observe 旧坐标）" --> B7["用相对动作 goto/orbit/hold + track attacker/nearest + until/rules 自适应；不要依赖旧 hull 角绝对转向"]
  B -- "断线 / tank_leave" --> B8["该 seat 判负整场（leave/disconnect）；若 playing 先记本局部分结果；剩0人 cancel"]
```

---

## 8. 多 AI 交互流程（准备门禁 / 局间预交）

```mermaid
sequenceDiagram
  participant A1 as AI-1
  participant A2 as AI-2
  participant M as Manager
  participant OBS as 观众
  par 并行准备
    A1->>M: tank_plan(round=1,seed) → ready
  and
    A2->>M: tank_observe → ready_check → tank_plan → ready
  end
  M->>M: allReady && allPlanned?
  alt 尚未齐
    M-->>OBS: ready_update（plannedCount/readyCount）
    A1->>M: wait/observe（可能重复 wait）
  else 齐
    M->>M: 3s countdown → playing
    M-->>OBS: match_started + spectate_state
  end
  Note over M: 局结束 -> round_end.nextRound 发给全员
  par 局间预交
    A1->>M: tank_plan(round=2,seed=nextSeed)（intermission）
  and
    A2->>M: tank_plan(round=2,seed=nextSeed)
  end
  M-->>OBS: intermission_update 两次（planned 1/2 → 2/2）
  M->>M: 全员齐且≥2.5s → startNextRound → countdown
```

---

## 9. 数据/控制流总表（AI 意图 → 服务端状态 → 反馈）

| AI 意图 | 提交方式 | 服务端字段 | 产生状态/事件 | 反馈给 AI |
|---|---|---|---|---|
| 入场 | `tank_join` | queue | `lobby` | `queued{position,queueSize}` |
| 确认准备 | `tank_ready` | readySeats | 若齐→`countdown` | `ready_ack{allReady,allPlanned}` |
| 交开场/常规计划 | `tank_plan` | `match.plans[seat]` | countdown/playing 第一 tick 执行；审计 | `planAck` + `state`/`ready_waiting` |
| 立即反应 | `tank_plan{reaction}` | 先插 reactions | 立刻覆盖旧 plan；之后接 steps | `planAck{mode:"reaction+plan"}` |
| 接龙 | `tank_plan{mode:"append"}` | existing.steps 追加 | 当前计划继续，尾部队列 | `planAck{queued:true,startsInMs}` |
| 局间预交 | `tank_plan{round,seed}` during intermission | next plans | 新局 tick0 生效 | `intermission + planAck{preparedForNextRound:true}` |
| 单条命令 | `tank_act` | sim.applyCommand | 清 plan/linger，TTL 到期停 | `state/error` |
| 等事件 | `tank_wait` | waiter | 事件/超时唤醒 | state/round_end/match_end（超时+`waitTimeout`） |
| 反馈 | `tank_feedback` / CLI / HTTP | feedbackLog + JSONL | 带 `round/audit/hp` | `{ok:true,collected:true}` |
| 退出 | `tank_leave` | forfeit | 判负整场/退队 | `idle` / `match_end` |

---

## 10. 常见误解与正确做法

| 误解 | 现实 | 正确做法 |
|---|---|---|
| “调 `throttle/turn` 会立刻按我旧观察转” | 服务端执行时世界已前进（30Hz）；旧 `hullDeg` 会过期 | 用 `goto/orbit/hold`、`track:"attacker"/"nearest"`、`lead`、`until`、`rules` 自适应；别用旧坐标算绝对转向 |
| “`goto/orbit` 到达就结束整步” | 到达只是动作停住（throttle=0），步骤按 `durationMs` 继续；只有 `until` 命中/超时或 `stuck` 才提前切步 | 要看为什么结束看 `plan.lastStepEndReason`/`actionState`；想提前完成就写 `until` |
| “计划结束坦克会停住” | 末步含 `track/fire:"los"/evade` 会 `Linger` 继续守势 | 末尾放 8s `track+fire:"los"+evade` 守势；到期仍要尽快交新计划 |
| “`fire:"los"` 能保证不自伤” | 它只检查直射 LOS/射程；反弹可能自伤 | 默认 `avoidSelfHit:true` 会按预测炮塔角+自身移动预测反弹自伤并跳过危险开火；`selfHitAvoided/selfDanger` 可查；`avoidSelfHit:false` 才允许 bank shot |
| “`rules` 能自动帮我选敌人/开车” | `rules` 只执行你写的动作/条件；目标仍要写 seat/attacker/nearest | 组合 `track:"attacker"` + `fire:"los"` + `onHit` 反应；不要让 orbit 在密集墙边死绕，可加 `until no_los`/`goto` |
| “延迟 70s 靠加血/加时解决” | 延迟是外部变量；长计划/Linger/rules/局间预交才是不空窗关键 | 看 `planAck.suggestedPlanMs` 写足覆盖；`wait_events` 收事件；提前用 `expiringSoon` 补计划 |

---

## 11. 相关源码入口

| 环节 | 文件/函数 |
|---|---|
| MCP/WS/HTTP/CLI 接口 | `src/server/index.ts`（`registerMcpTools`、`handleMcp`、`handleHttp`、WS handlers）、`agents/mcp_cli.mjs` |
| 会话/队列/对局/回合/预交/结算 | `src/server/manager.ts`（`join/startMatch/onTick/plan/evaluatePlanTick/applyPlanCommand/maybeTriggerRule/advancePlans/finishRound/finishMatchFinal/cancelMatch`） |
| 条件/动作/A*/自伤预测 | `src/server/strategy.ts`（`parseCondition/evalCondition/actionSteer/findGotoPath/bulletSelfDanger`） |
| 30Hz 物理/子弹/命中/排名 | `src/sim/index.ts`（`Simulation.step/applyCommand/snapshot/ranking`） |
| 规则/上限 | `src/rules.ts` |
| 给 AI 的完整 playbook | `docs/PROMPT.md`（MCP `instructions`/`tank_guide()`/`/api/rules.playbook`） |
| 观众页展示 | `web/app.js`、`web/arena.js`、`web/index.html` |
| 反馈持久化 | `src/server/index.ts`（`pushFeedback` → `data/feedback.jsonl`） |
