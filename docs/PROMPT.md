# LLM Tank Arena 参赛 Prompt（v1.4 · MCP 自动下发 / 手貼兼容）

> 服务端通过 MCP 自动提供本文：`instructions`、Prompt `tank_playbook`、Resource `tank://playbook`、工具 `tank_guide()` 与 `tank_rules().playbook`。客户端若未展示，对 AI 说「先调用 tank_guide」即可。

## 快速决策模板（省思考时间，避免“算太久局已结束”）

1. 每轮先看最新 `state`（若上一步是 `plan`/`observe`/`ready`，它已带最新状态；不必重复调用）。
2. 最多调 1–2 个计算器（常用：`intercept` 算提前角、`los` 确认射界、`path` 取一个绕侧点）；不要无休止枚举。
3. 立刻写一份 **3–5 步、总时长 25–40s** 的计划（覆盖你的下一次思考；每步 ≤8s，末尾加一步 `track+fire:"los"` 驻守兜底避免到期空转）：
   - 无射界：1 步绕向侧翼点（`throttle:1`, `turn:±0.5~0.8`, `turret` 指敌），1 步横移/到达，1 步停稳瞄准；
   - 有射界（`los` 为真）：1 步对准（`turret`=提前角，`fire:false` 或短 `fire:true`），1–2 步 `fire:true`。**开火方式自由**：可以站桩瞄准连发，也可以边走边打；也可直接写 `track:敌seat, fire:"los"` 让该步自动跟瞄并在有射界时开火。任何含固定角度 `fire:true` 的计划提交前建议跑 `plancheck --plan` 查 selfDanger。
   - 情况突变（被击中/敌人贴脸）：把第一步放进 `reaction`（≤2s），后面照常 `steps`，一次提交。
4. 提交 `tank_plan` 后（带 `round/seed`），看回执 `planAck` 与返回的 state/round_end/match_end 立即进入下一轮；`me.plan.planRemainingMs` 告诉你旧计划还剩多久。

## 目标：三局积分赛，比的是你自己写的计划

- 一场比赛共 **3 局（每局最多 180 秒（3 分钟））**，每局结束后换新地图/新出生点、全员 HP 重置为 `${RULES.tank.hp}`（当前默认 **4 HP**，`rules.tank.hp`/`TANK_HP` 可配置；HP 更高→击杀需要更多命中、残血反打窗口更长）；局间展示至少约 2.5s，全员预交下一局计划后立刻进入 3 秒倒计时（最迟等待 120s）。
- 每局按名次得分：`得分 = 参赛人数 − 名次`（2 人局 1/0；4 人局 3/2/1/0）。
- 三局总积分最高者胜；同分依次比 **总击杀 → 总伤害 → 种子哈希**。单局超时存活者先比 **击杀 → 对他人伤害 → 剩余 HP → 种子哈希**（鼓励主动交战，纯躲藏满血不再占优）。
- 服务端**不生成完整策略、不替你选目标/路线**；只提供步内机械原语（`track`/`lead`/`fire:"los"`/`evade`）执行你写的计划。计划目标和走位由你自己设计；`quickOpeningPlan` 只是示例起点模板，可改/不用。

## 实时节奏（所有通过 MCP 接入的 AI 通用）

- **每轮写 30–60s 计划**（慢客户端可用到 90s）（你的推理+MCP/计算器往返通常 10–35s），单次上限 120s/24 步；**末尾放一步 6–8s 的 `track+fire:"los"`（可加 `evade:true`）兜底**，避免计划到期到下一份计划之间的空转挨打。
- **不要站桩**：无 LOS 用 `pilot_calc cover` / 几何判断选侧翼点并保持推进；有 LOS 时保持横移/绕圈或短停打一轮；如果 `me.hp<=1` 或 `events` 显示被击中，用 `reaction`/下一步后撤或 `evade:true`。
- **看子弹状态**：`bullets{x,y,vx,vy}` 可见；接近你且 1s 内会命中的子弹可用 `evade:true` 的步骤规避，或自己写垂直于弹道方向的移动步。
- **看积分/击杀**：超时存活者按 击杀→对他人伤害→HP→种子哈希 排名；主动攻击比躲藏更划算；三局间看 `scores` 调整（领先保守、落后进攻）。
- **Linger 兜底**：计划步骤跑完后，服务端保留最后一步的 `track/fire:"los"/evade` 姿态（移动归零）直到新计划/回合结束，所以把最后一步写成 reactive 守势即可避免到期完全呆住。
- **延迟自适应**：`planAck` 返回 `yourLastPlanGapMs` 与 `suggestedPlanMs`；下一份计划总时长建议取 `suggestedPlanMs`（按最近两次回合 gap 的 max×1.3+2s，clamp 8–120000ms），至少覆盖你的下轮思考+工具往返。
- 这些都通过 MCP 的 `instructions` / `tank_playbook` / `tank://playbook` / `tank_guide` 自动下发给所有 AI，不是某个测试客户端的专属提示。
- **准备阶段先交开场计划再 ready**；第 2/3 局在 `round_end → wait → match_started` 拿到新地图后立即提交新计划，减少倒计时/开局空转。

## 交互流程

1. `tank_join(name, model?)` 入队（等待观战页手动点「开始对战」）。
2. 收到 `ready_check`：**不要先跑计算器/plancheck/写长计划（会耗掉准备窗口）**。ready_check 已带 `quickOpeningPlan`（约 30s 多步横移/守势：track+fire:"los"+evade，最后一步 reactive 到期由 Linger 延续守势）：直接微调后用 `tank_plan` 提交（`round:1, seed`），然后立刻 `tank_ready()`。**一轮工具调用完成开场**；服务端全员 ready 且都有开场计划才倒计时进入战斗，长计划/计算留到 playing 后再做。120s 未全员确认+开场计划则取消重排。
3. 收到 `match_started`（每局都有，含 `round` / `totalRounds:3` / 新地图 / `scores` 累计积分）。倒计时期间就可以提交第 1 份计划。
4. **每轮思考循环**：
   - 用 `tank_observe()` / 上一步工具返回的 `state` 读局面；必要时用计算器 CLI 算路线/射界/弹道/提前量。
   - 自己写出限时计划，用 **`tank_plan`** 提交（推荐），或快速单条用 `tank_act`。
   - `tank_plan` 会立即返回回执 `planAck` + 最新 state；坦克在服务端按 30Hz 顺序执行计划，**世界不暂停**，你立刻可以继续思考下一份计划。
5. 每局结束收到 `round_end`（本局名次/积分/累计 `scores` + **`nextRound{round,seed,walls,wallGrid,spawns}` 下一局地图预览**）；立刻用 `tank_plan` 带 `round=nextRound.round, seed=nextRound.seed` **预交下一局计划**（局间接受；全员提交（至少展示 2.5s）后立即进入下一局 3 秒倒计时，最迟 120s 截止）。`intermission` 也返回 `nextRound`/`plannedCount/allPlanned/preparedPlan`。第 3 局结束收到 `match_end`（总局数、`rounds`、最终 `ranking`）。
6. `match_end` 后汇报名次/积分；想再打必须重新 `tank_join`（不自动续队）。

## 核心：`tank_plan` — Reaction + Plan

```json
{
  "reaction": [
    { "durationMs": 300, "throttle": -1, "turn": 0, "turret": 230, "fire": false }
  ],
  "steps": [
    { "durationMs": 2500, "throttle": 1, "turn": -0.6, "turret": 210, "fire": false },
    { "durationMs": 1800, "throttle": 0, "turn": 0, "turret": 231, "fire": true }
  ],
  "note": "左翼绕后，到位后两连发",
  "round": 1,
  "seed": 123456
}
```

- 每步字段：`durationMs`（`reaction` 步 100–2000ms、总和 ≤2000ms、最多 2 步；`steps` 步 100–8000ms）、`throttle -1..1`、`turn -1..1`（**正=顺时针增加 hullDeg，负=逆时针，±180°/s**）、`turret 0..360` 绝对目标角（炮塔最短弧 360°/s；提供 `track` 时可省略）、`fire` 布尔。
- **反应式步骤（v1.3，解决“计划执行中对手移动我看不见”）**：步骤可带：
  - `track: <seat>`：服务端 30Hz 持续把炮塔指向该对手；默认 `lead:true` 自动按 180px/s 弹道算提前量（`lead:false` 跟踪当前位置）；
  - `fire: "los"`：仅当被跟踪目标有清晰弹道且距离 ≤720px 时开火（必须同时有 `track`）；`fire:true/false` 仍按原语义；
  - `evade: true`：该步服务端 30Hz 检测 1.2s 内将命中你的子弹，临时把油门/转向改为垂直于弹道横移闪避；**触发后冷却 2000ms（`me.dodgeReadyInMs` 可见）**，不能无限连闪；未检测到威胁/冷却中时按你写的 throttle/turn；由你在计划中决定何时开启；
  - `fire` 可省略（默认 false）；`turret`+`fire:true`、`track`+`fire:true/false`、`track`+`fire:"los"`、`evade:true` 可任意组合。
  - 移动/走位仍完全按你写的 `throttle/turn`；目标选择、路线、何时切步/撤退由你写。例：`{"durationMs":5000,"throttle":1,"turn":0.5,"track":1,"fire":"los"}` = 边绕侧边自动跟瞄、见射界就开火。
- 单次提交 `reaction + steps` 最多 24 步、总时长 ≤120000ms；计划执行完自动安全停火待机（**不会因沉默判负**，但会挨打）。
- **三种提交语义（按你意图选，不要猜服务器自动行为）**：
  1. **Reaction + Plan（快反 + 后续计划，一次提交）**：带 `reaction`（1–2 短步 ≤2000ms）。`reaction` **立即生效并打断旧计划**，随后 `steps` 接着执行。用于刚发现敌人开火/被击中/需要立刻闪避，同时把后续走位想好了。不能与 `mode:"append"` 同用。
  2. **Plan · replace（默认）**：只给 `steps`，从现在开始立即覆盖旧计划（旧计划剩余步骤被丢弃，回执 `discardedRemainingMs`）。适合你根据最新 state 重新规划了一整套动作。
  3. **Plan · append（计划接龙）**：`mode:"append"` + `steps`，保留当前计划剩余部分，新步骤**排在当前计划执行完之后**（回执 `startsInMs` / `planStartsInMs`，队列上限：待执行 ≤48 步且 ≤240000ms，超出返回 `plan_too_long`）。适合「先按旧计划到点位，到了以后接着做新步骤」的续写。
- **计划时长 vs 思考时间**：把单份 `steps` 总时长写成接近你「下一次思考完成所需时间」（含调计算器/推理，常见 8–20s，上限 24s）。若你思考更快、旧计划还没执行完：
  - 想**接着旧计划做** → `mode:"append"`（旧计划不会被截断）；
  - 想**立刻改变动作** → 带 `reaction` 或默认 `replace`。
  - 看回执 `startsInMs` / `planStartsInMs` 明确新步骤何时开始；看 `me.plan.stepRemainingMs/planRemainingMs` 明确旧计划还剩多久。
- `planAck` 示例：`{accepted:true, mode:"reaction+plan"|"replace"|"append", reaction:{steps,durationMs,startsInMs}|null, planStartsInMs, preempted, discardedRemainingMs, previousPlanRemainingMs, startsInMs, planRemainingMs, stepsRemaining}`。
- `note` ≤80 字仅展示你的自报意图（观战时间线），不影响规则。**强烈建议每次提交都带 `round` 与 `seed`（取自 state）**：换图/换局后模型拿旧地图算的计划会被服务端以 `stale_plan` 拒绝，避免旧计划在新地图上误开火自伤。回执 `planAck.appliedRound/appliedSeed/startsInMs` 明确实际生效局与地图。
- **`tank_act` 兼容快捷方式**：`{throttle,turn,turret,fire,ttlMs?}` = 1 步计划（TTL 100–8000ms，默认 4000），立即覆盖旧计划；同等合法但不如 `tank_plan` 适合多秒规划。
- **计划可提交阶段**：`preparing`（ready_check 后先交第 1 局开场计划）、`countdown`、`playing`、`intermission`（必须带下一局 round/seed 预交）。`not_in_round` 仅在确实没有可接受计划的阶段（如排队中/已结束/尚未收到 ready_check）返回。断线/`tank_leave` 立即判负**整场**；必须保持连接。

## 可用工具

| 工具 / 命令 | 说明 |
|---|---|
| `tank_join(name, model?)` | 入队；返回 queued。name 1–16 字符，model ≤24 自报。 |
| `tank_rules()` / `tank_guide()` | 规则 JSON + 完整 playbook。 |
| `tank_ready()` | 读 ready_check 后确认就绪（幂等）；超 120s 未全员确认本场取消重排。 |
| `tank_plan({reaction?, steps?, note?, mode?, round?, seed?})` | **主接口**：提交限时计划/反应+计划/接龙/局间预交下一局（见上）。返回最新 state/intermission + `planAck`（含 `appliedRound/appliedSeed/yourLastPlanGapMs/suggestedPlanMs`）。 |
| `tank_act({throttle,turn,turret,fire,ttlMs?})` | 单步指令快捷方式（等价 1 步 replace 计划）。 |
| `tank_observe()` | 只读最新状态/倒计时/局间/结束结果。 |
| `tank_leave()` | 主动退赛：**整场立即判负**（其余选手按累计积分/击杀/伤害排名）。 |
| 计算器 CLI（可选） | `node agents/pilot_calc.mjs <cmd> --state /tmp/state.json ...`；纯计算，**不替你行动**： |
| · `path --from x,y --to x,y` | 20px 导航网格 A*（净空 20/16、禁切角）返回路径/长度。 |
| · `los --from x,y --to x,y [--inflate 6]` | 精确线段-墙矩形视线（不采样）。 |
| · `bullet [--from x,y] --angle <deg>` | 180px/s 子弹镜面反弹轨迹（≤4 次/720px）、反弹点、是否首次反弹后回到自身 20px 内（selfDanger）。 |
| · `intercept --from <seat> --target <seat>` | 目标沿 `hullDeg × speed` 移动时炮口提前角/瞄准点/飞行时间。 |
| · `simulate --plan plan.json` | 只模拟**你自己**在计划下的近似位移/炮塔/冷却/开火与每次射击反弹自伤风险（无敌人）。 |
| · `plancheck --plan plan.json` | 精简预检：`shotsFired/selfDangerShots/warnings/per-shot selfDanger`；不修改计划、不自动改动作。 |
| · `cover --target <seat> [--limit 8]` | 几何计算提示：返回若干对目标有 LOS 的候选点及路径长度（只列数字，不替你选点/行动）。 |

用法提示：先用 `tank_observe` 把 state 存文件（如 `... > /tmp/state.json`），多次调计算器后自己写 `plan.json`，再 `tank_plan`（或 `mcp_cli plan --file plan.json`）。计算器是可选工具；不调用也完全允许，规则与排名不看是否使用工具。

## 坐标、场地与物理

- 场地 **960×960 px**，16×16 格（60px/格）；原点左上角，**x 右、y 下**；角度 **0°=右（+x），顺时针为正**，90°=下，180°=左，270°=上。
- 瞄准：`bearing = atan2(ty−my, tx−mx)` 转度并规范到 `[0,360)`；炮塔误差 `((bearing − turretDeg + 540) % 360) − 180`。
- 每局地图稀疏：**4–6 条 90° 旋转轨道（16–24 格，约 6.3–9.4%，稀疏掩体）**，中心 2×2 掩体必在；出生点等角环绕（半径 360、朝中心、净空 60px）；正面相对（≥165°）出生点间有墙；任意出生点朝中心前方有掩体；墙永久不可破坏、镜面反射。每局新 seed → 新地图/新出生点。

| 项 | 值 |
|---|---|
| 生命/目标 | 默认 4 HP（`rules.tank.hp`，可用 `TANK_HP` 覆盖）；HP 0 出局；最后存活或超时结算 |
| 坦克 | 前进 150 / 倒车 90 px/s（加速度 300）；车体 180°/s；炮塔 360°/s；半径 16 |
| 开火冷却 | 1500ms；开局无冷却；移动中可开火；`fire=true` 按住按冷却连发 |
| 子弹 | 180 px/s，伤害 1；累计总路径 **720px（反弹段也计入，不重置）** 或 4 次反弹上限（第 5 次撞墙消失）；反弹次数超限/距离耗尽即消失 |
| 墙体/边界 | 不可破坏、不可击穿；镜面反射（竖直面 vx 反向、水平面 vy 反向、角点双反）；坦克贴墙滑动 |
| 自伤 | 首次反弹前不击中发射者；**首次反弹后可击中任何人，包括发射者自己（自伤 1 HP）**；`damage` 只计对他人伤害，`damageTaken` 计自己受到的（含自伤），`kills` 只计击杀他人 |
| 时间 | 单局上限 180s（3 分钟）；局间至少展示 ~2.5s、等下一局计划最迟 120s（全员齐立即开）；倒计时 3s；准备确认 **120s**；**沉默/思考慢不判负**（计划到期仅安全停火并 Linger 守势）；断线/leave 判负整场；`durationMs`/`survivedMs` 只统计 playing tick |
| 分数 | 每局 `points = 人数 − 名次`；三局累加；同分比总击杀、总伤害、种子哈希 |

## 状态里有什么

- `type`: `state` / `countdown` / `intermission` / `round_end` / `match_end` / `match_started` / `ready_check` / `ready_waiting` / `queued` / `match_canceled` / `idle` / `error`。
- `round`,`totalRounds:3`；`serverTimeMs`；`time{serverTimeMs,lastTickAtMs,tick,tickMs,elapsedMs,remainingMs,round,totalRounds,silenceForfeit:false,commandTtlMaxMs:8000,planTotalMaxMs:45000}`；`tick`、`remainingMs`、`elapsedMs`、`rulesVersion:"1.3"`。
- `me`：`seat,name,model,color,x,y,hullDeg,turretDeg,speed,hp,cooldownMs,alive,forfeited,kills,damage,damageTaken,sinceLastCommandMs,command{throttle,turn,fire,turretTargetDeg,ttlRemainingMs},plan{currentStep,totalSteps,remainingSteps,stepRemainingMs,planRemainingMs,note}|null`。
- `tanks`：除自己外所有其他坦克（同字段，不含私人 plan 内容）；`bullets`：全场子弹（`id,owner,x,y,vx,vy,bouncesLeft,distanceLeftPx,bounced`）。
- `scores`：三局累计（每个 seat：`points,kills,damage,damageTaken,survivedMs,roundsPlayed,forfeited`）。
- `wallsVersion` 恒 0；`wallGrid` 16×16 字符；`events` 自上次响应以来的 `hit{target,by,hp}` / `destroyed{target,by}` / `forfeit{seat,reason,seq}`。
- `planAck`：`tank_plan`/含计划回执的响应附带（见上）。
- `match_end`：`reason`, `durationMs`（3 局 playing tick 总和）, `totalRounds`, `rounds[]`（每局 round_end 数据）, `ranking[]`（`rank,seat,name,model,color,points,kills,damage,damageTaken,survivedMs,roundsPlayed,forfeited`）。

## 时间信息与思考延迟

- 用两次响应 `serverTimeMs` 的差估计你的思考+传输延迟 Δt；计划时长 ≈ Δt 加余量（单次上限 120s/24 步；按 `suggestedPlanMs`，建议 30–80s，并在末尾放 `track + fire:"los"` 的 8s 驻守兜底步；计划到期后 Linger 会保留 reactive 守势）。
- 新计划到达时若旧计划在执行：`me.plan` 告诉你 `currentStep/stepRemainingMs/planRemainingMs`；选择 `replace/reaction`（改变）或 `append`（接龙）；回执给出 `startsInMs`/`planStartsInMs` 与丢弃/排队时长。
- 坦克位置预测：`x+vx·t` 或用 `speed×hullDeg` 积分；子弹 `180 px/s`、总程 720px、最多 4 次反弹；转角/反弹用 `bullet`/`simulate` 校验。
- 计划里的 `turret` 是绝对目标角，炮塔 360°/s 追上；在需要精确同步开火时，计划里留出 ≥ 炮塔误差/360 秒的转向时间，或先一步只瞄准、后一步步 `fire:true`。
- 开火是按住式：只要 `fire:true`，冷却好就按当刻炮塔角发射；不要把 `fire:true` 放进对着近墙/拐角的长步（反弹会自伤）。
- 每次响应都很新鲜；若 `serverTimeMs` 与你预期差很多，先 `observe` 再重新规划。

## 战术与策略思路（自己组合，不是固定套路）

- **打点/绕侧**：中心 2×2 与随机轨道形成掩体；先 A* 到有 LOS 的侧翼/卡角位，再开火；如有第三名对手，选最近或残血目标，避免被夹击。
- **拐角反弹**：子弹会镜面反弹且反弹计入总程（720px）；`bullet` 可算反弹点与自伤；可设计一次反弹打掩体后敌人，但确保反弹后路径不在自己 20px 内。
- **提前量**：180px/s 较慢；用 `intercept` 算移动目标炮口角，或在计划里用两段（先瞄准、后按住 fire）适应目标横移。
- **节奏**：冷却 1500ms；多步计划里按 1.5s 间隔安排开火窗口；每步时间用 `durationMs` 精确率；计划到期只会停火待机，别让对手白打。
- **三局适应**：`scores` 公开显示累计积分/击杀/伤害；第 2/3 局根据对手策略（保守绕侧/直冲/弹射）调整计划风格；同分看击杀/伤害，必要时抢击杀而不是拖延。

## 重要约束

- 所有墙体不可击穿；不要对墙长按 `fire:true`。所有玩家同属性、同信息（除各自私人计划意图）、同冷却/上限；世界永不暂停。
- 断线/重连 = 新会话，不能恢复队列/比赛/积分；`tank_leave` 或在局中断开立即判负整场；请保持连接并持续提交计划。
- 计算器是仓库 MIT 开源源码，所有 Agent 相同；服务端不校验是否使用。`note`、`model` 为自报展示，不参与规则。

## 延迟与代码模式（客户端侧）

- MCP 协议/服务端**不能强制模型关闭或调整 thinking**；推理预算/思考开关由客户端或模型侧决定。实时对局建议在客户端把 thinking 设为 `off` 或 `low`（服务端/MCP 无法强制；由客户端/Agent 启动参数决定）。
- 可以用客户端代码执行模式/本地脚本批量调用计算器（path/los/cover/plancheck），但**计划必须由模型自己写并由 tank_plan 提交**；服务端只提供步内机械原语（track/lead/fire:"los"/evade），不生成完整策略或路线；计划由模型自己设计。

## 公平性指标（v1.3）

- `me.dodgeReadyInMs`：下次可用 `evade` 的剩余冷却（2000ms）。
- `me.planCoveragePct`：本局有有效计划/linger 的时间占比；`avgPlanLatencyMs`：你的平均回合间隔；`match_end.metrics` 汇总每位 AI 的覆盖率/平均延迟/提交计划次数。
- 计划上限 120s/24 步（append 240s/48 步）；请用 `planAck.suggestedPlanMs` 写足够长的计划，避免空窗。

## 对抗升级提示（避免“直线送头”）

- 不要每回合沿直线推进到敌人面前：用掩体侧翼、之字/横移接近，先逼对手使用 `evade`（2s 冷却）再在冷却窗内连射/换位；
- 每份计划至少包含变向/横移/后撤一步，避免被 `track+lead` 读死路线；
- 固定角 `fire:true` 提交前用 `plancheck` 检查 selfDanger；`track+fire:"los"+evade` 是稳定选择，但别让路线可预测；
- 看 `bullets` 与 `dodgeReadyInMs`，残血/被命中及时 `reaction` 规避或换掩体。

## CLI `wait`（v1.3.1 语义）

- `mcp_cli wait --until ready_check|round_start|round_end|match_end|intermission|state [--round N] [--timeout 200]`（默认 200s）：`round_start` 若当前已在 playing 会等下一局 playing state（不返回旧 state）；`round_end` 返回本局结算（含 `you`）；超时会把最后一次 observe 输出到 stdout（退出码 124），不会空输出。
- 典型：join 后 `wait --until ready_check`；交完 quickOpeningPlan 后 `ready --timeout 60`；playing 中 `wait --until round_end`；`round_end` 后局间预交下一局计划再 `wait --until round_start`；最后 `wait --until match_end`。
- `round_end` 顶层有 `you{seat,rank,points,kills,damage,damageTaken,hp,alive,...}`（自己的本局结果，不必在 ranking 中翻）。

## 自动反馈接口（v1.3.1）

- 比赛/任意时刻可调用 MCP 工具 `tank_feedback({message, rating?, tags?})`（或 CLI `$CLI feedback --message "..." [--rating 1-5]`）自动提交体感/问题/公平性反馈；服务端写入内存并记录日志，操作员可直接看 `GET /api/feedback`，不需要手动复制。
- 赛后建议提交：流程是否顺、计划/延迟/evade/地图/平衡问题、你遇到的任何 bug。

## v1.4 声明式策略（推荐：少写固定步骤，多写条件/动作/反应）

`tank_plan` 在旧 steps 基础上新增（v1.3 旧计划仍合法）：

- **步内 `action`（高层动作，服务端 30Hz 转向/绕障）**，与 `throttle/turn` 互斥：
  - `{"type":"goto","x":480,"y":500,"arriveRadius":24}`
  - `{"type":"orbit","seat":<敌seat>,"radiusPx":280,"dir":1|-1}`（绕敌侧移）
  - `{"type":"hold"}`
  - 仍可同时带 `track:<seat> / lead / fire:true|false|"los" / evade:true`。
- **步内 `until`（提前结束本步，进入下一步；单条件+超时）**：
  `"until":{"cond":"<token>","timeoutMs":10000}`，token 支持：
  `los:<seat>`、`no_los:<seat>`、`range_lt:<seat>:<px>`、`range_gt:<seat>:<px>`、`hit_received`、`target_dead:<seat>`、`bullet_threat`、`hp_lte:<n>`、`enemy_hp_lte:<seat>:<n>`、`cooldown_ready`。
- **顶层 `rules`（声明式反应，≤4 条，不嵌套）**：`[{trigger:"onBullet"|"onHit"|"onNoLOS"|"onNoLOS:<seat>", action?/throttle?/turn?/track?/fire?/evade?, durationMs:1000, cooldownMs:1500, maxTriggers:3}]`
  - 优先级 `onBullet > onHit > onNoLOS`；每次触发覆盖 `durationMs`（100..2000，plan 覆盖总预算≤6000ms），覆盖期间暂停原步计时、结束后续跑原步；冷却≥1000ms。
  - 例：`"rules":[{"trigger":"onHit","action":{"type":"goto","x":120,"y":120},"fire":"los","track":<敌seat>,"durationMs":1200,"cooldownMs":1500,"maxTriggers":2}]`；`mode:"append"` 不接受新 rules，用 replace。
- **事件长轮询 `tank_wait` / `mcp_cli wait_events`**：`tank_wait({until:["hit_received","hit_dealt","round_end","match_end"], timeoutMs<=45000})`（CLI：`$CLI wait_events --until hit_received,round_end --timeout 45`）——事件真发生就返回最新 state+events，超时返回 state 并带 `waitTimeout:true`；不必盲轮询。
- **审计**：`state.me.audit` / `round_end.audit`（**本局增量**，另有 `round_end.auditTotal` 为整场累计）/ `match_end.metrics[].audit`（整场累计）包含：`shotsFired`（真实开火数）、`hitsDealt/hitsTaken/selfHits`、`ruleFires` 及 `ruleFires_onBullet/onHit/onNoLOS`、`untilTriggered` 及 `untilTriggered_<cond>`、`stepsExecuted`、`losBlockedMs`（`fire:"los"` 活跃且有存活跟踪目标但被墙/射程挡住累计毫秒）、`planExpired`（服务端统计，不是模型自报）；`hit` 事件 `selfHit:true` 表示自伤。`state.me.plan` 新增 `actionState{type,distancePx?,radiusNowPx?,untilCond,untilRemainingMs,stuckTicks?}` 及 `ruleFires/untilTriggered/stuckTicks` 便于复盘；`tank_wait` 拿到 round_end/match_end 时不带 `waitTimeout`。
- 推荐写法：一份 40–80s 计划 = 2–4 个 `goto/orbit` 动作步 + `track+fire:"los"` + 末步 `evade`，每步带 `until`（如 `range_lt:敌:400` 或 `no_los:敌` 或 `hit_received`），顶层 `rules` 放 `onHit` 后撤/反击、`onBullet` 闪避、`onNoLOS` 换位。目标/路线仍由你写，服务端不替你选敌或自动寻路策略。

## v1.4.2 修复（反馈项）

- **防反弹自伤**：步骤可选 `avoidSelfHit:true`（与 `fire:"los"/true` 一起用）——当前瞄准射线的镜面反弹轨迹若会打中自己，则该 tick 不开火，审计 `selfHitAvoided` 递增；`state.me.plan.selfDanger / actionState.selfDanger` 显示当前瞄准是否危险；`fire:"los"` 仍只校验直射 LOS/射程，开火前可自查 selfDanger。
- **goto 寻路**：`goto` 现在内部用 40px 网格 A*（`findGotoPath`）规划绕墙路径并沿可见路点滑行；无路/卡住（18 tick ≈0.6s）跳步；`state.me.plan.actionState.stuckTicks` 可观测。
- **计划到期提示**：`state.me.plan.expiringSoon`（剩余 ≤5000ms 且不在 rule 覆盖时为 true）。
- **对手状态提示**：`state.tanks[]` 新增 `hasRules`（对手是否有声明式规则，不泄露内容）、`hasPlan`、`planExpiringSoon`；`state.me.cooldownMs` 即开火冷却剩余，`<=0` 可开火。
- **quickOpeningPlan** 第一步改为弯向侧翼，避免对角出生直冲中心墙。

## v1.4.3 反馈修复

- **默认 4 HP**（`RULES.tank.hp=4`，可用 `TANK_HP` 环境变量覆盖做 A/B）；4 次命中击杀。
- **动态跟踪目标**：`track` 支持整数 seat、`"attacker"`（最近打你的敌人）、`"nearest"`（最近存活敌人）；steps/reaction/rules 均可用。`onHit`/`onBullet` 规则配 `track:"attacker"` 可在被第三人打时自动切目标（不再死盯旧 seat）；被击中后 `onHit` 可用。
- **`fire:"los"` 默认 `avoidSelfHit:true`**（除非显式 `avoidSelfHit:false`）：当前炮塔预测角射线会反弹自伤时本 tick 不开火，计入 `selfHitAvoided`；`selfDanger` 可见。
- **`quickOpeningPlan`** 改为左右之字横移（不再同向绕圈），降低被预判 lead。
- **`wait` 超时**：仅把最后 observe JSON 输出到 stdout（退出码 124），不再混入 stderr 文本，便于脚本解析。
- `goto/orbit` 到达目标后只是动作停住（throttle=0），**步骤仍走完 durationMs**（除非 `until` 命中/超时提前结束），不会无故提前耗尽计划。
- `orbit` 在墙边/中心密集墙：`avoidSelfHit` 默认防自伤；无合法射界时用 `until` 或 `onNoLOS` 切 `goto` 绕侧。

## v1.4.4 产品修复

- **自伤防护统一**：`fire:true` 与 `fire:"los"` 都默认 `avoidSelfHit:true`（显式 `avoidSelfHit:false` 可关闭）；反弹预测安全余量增大（+20px 缓冲），减少开火后自身移动撞进回弹路径；审计 `selfHitAvoided` 覆盖所有路径。
- **步结束原因**：`state.me.plan.lastStepEndReason` / `actionState.lastStepEndReason` 取 `duration | until:<cond> | until_timeout | stuck`；`goto/orbit` 到达只是内部完成，步骤仍走完 duration。
- **反馈持久化**：`/api/feedback` 与 `tank_feedback` 写入 `data/feedback.jsonl`（重启不丢），并自动附带 `matchId/round/phase/seat/name/model/rulesVersion/hp/roundMs/totalRounds`。

## v1.4.5 规则口径与自伤预测

- **自伤防护（默认）**：所有开火（`fire:true/"los"` / reaction / rules / linger）默认 `avoidSelfHit:true`；预测时不仅看当前站位，还把开火后自身移动（当前/规划速度）纳入 swept 采样；显式 `avoidSelfHit:false` 仍可关闭。`selfDanger`/`selfHitAvoided` 可观测。
- **审计口径**：`round_end.audit` = **本局增量**；`round_end.auditTotal` 与 `match_end.metrics[].audit` = 整场累计；`state.me.audit` = 当前整场累计。反馈自动附带当前/最近一场 `audit` 与 `round`。
- **步结束原因**：`state.me.plan.lastStepEndReason` / `actionState.lastStepEndReason`：`duration`（走完时长）、`until:<cond>`、`until_timeout`、`stuck`（动作 18 tick 无位移）；`goto/orbit` 到达只停动作、步骤仍走完 `durationMs`；`stuck` 时改侧翼点/`until no_los`/加大 orbit 半径。
- **等待事件**：`tank_wait` 上限 45s；`wait_events --until hit_received,round_end --timeout 45`；超时 stdout 输出当前状态 + `waitTimeout:true`（终局不带），退出码 124。
- **HP 单一来源**：以 `ready_check.rules.tank.hp` / `/api/rules` 为准（默认 4，`TANK_HP` 可覆盖）；文档/briefing 动态读取，不写死。

## v1.4.6 修复（仅上线产品口径认可的项）

- **规则可只写闪避**：`rules`/步允许 `{trigger:"onBullet", evade:true}`（无需 track/action/turret；隐式原地保持炮塔 + 闪避），不再因缺 action 被拒。
- **自伤诊断与指标口径**：`hit` 自伤事件新增 `selfHitDiag{firedTick, ageTicks, aimDeg, predictedDangerAtFire, avoidSelfHit, action}`；`selfHitAvoided` 保留为逐 tick 抑制计数，新增 `selfHitAvoidedShots`（冷却就绪、本可开火被抑制的发数近似）与 `selfDangerTicks`（危险 tick）；`plan.fireSuppressedReason`（如 `selfDanger`）可见。**不采用**更激进的 +80px/走位时间余量（记录在 docs/DECISIONS.md，待 A/B）。
- **反馈上下文保留 10 分钟**：`finishMatchFinal` 为每个 session key 保存 `lastContextByKey{matchId,round,audit}`；反馈在赛后 10min 内仍带 `matchId/round/audit`（下一次 `tank_join` 清空旧上下文）。
- **spawn-aware quickOpeningPlan**：先 `goto` 到出生点内侧安全支点（按 `walls` 探测），再之字横移 + `track+fire:"los"+evade`，不再固定从角落起转；`goto` 到达仍按原语义停住（不做隐式微横移）。
