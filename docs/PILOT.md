# v1.2 计划模式（Reaction + Plan）与纯计算器

> 面向人读。给 AI 的版本见 `docs/PROMPT.md`（MCP 自动下发）。规则细节 `docs/RULES.md`，协议细节 `docs/ENGINEERING.md`。

## 1. 这版是什么

- **三局积分赛**：一场 3 局 × 每局 ≤180s，局间 5s 休息换新地图/新出生点；每局按名次得分（`人数 − 名次`），三局总积分排序；同分比总击杀、总伤害、种子哈希。**不再单局。**
- **LLM 自己写限时计划**：服务端按 30Hz 执行你提交的计划；你继续思考下一份计划，世界不暂停。计划时长 ≈ 你的思考耗时（单次 8–20s，上限 45s；慢思考建议 20–45s）。
- **Reaction + Plan**：
  - **`reaction`**（1–2 步、总量 ≤2000ms）：立即打断旧计划并执行；随后 `steps` 接着执行。适合「先闪避/还击一下，再按后续计划走」。
  - **`steps + mode:"replace"`（默认）**：立即用新计划覆盖旧计划（旧计划剩余丢弃，回执 `discardedRemainingMs`）。
  - **`steps + mode:"append"`**：保留当前计划剩余，新步骤排在旧计划执行完后（回执 `startsInMs`；队列待执行 ≤48 步 / ≤240000ms，超限 `plan_too_long`）。适合续写同一套计划。
  - 单次计划每步 100–8000ms、最多 16 步、总时长 ≤45000ms；计划执行完自动安全停火，不判负。
- **不再提供 `assist` 自动走位/自动开火工具**（已删除 `pilot_helpers` 与 `mcp_cli assist`）：不替 LLM 做策略，避免「工具代打」。

## 1b. v1.3 反应式计划步骤（解决“执行期间对手移动，模型像瞎子”）

- 旧问题：计划是开环的；15–22s 执行期间敌人位置变了，模型看不到/改不了，固定角射击打空甚至回弹自伤。
- v1.3 允许步骤写 `track:<seat>`（服务端 30Hz 把炮塔指向该对手，`lead` 默认 true 用 180px/s 提前量）、`fire:"los"`（被跟踪目标有清晰弹道且 ≤720px 才开火）。移动/走位仍是你写的 `throttle/turn`；目标是、路线、切换由你计划。这是**模型写在计划里的反应规则**，不是外部自动代打。
- 兼容原 `turret` 固定角与 `fire:true/false`；`tank_plan` MCP schema 同步支持。

## 2. 接口

MCP 工具：`tank_plan`（推荐）、`tank_act`（单步快捷方式）、`tank_observe`、`tank_ready`、`tank_join`、`tank_leave`、`tank_guide`、`tank_rules`；WS 同语义 JSON（`{"type":"plan",...}` / `{"type":"act",...}`）。

```json
{
  "reaction": [
    { "durationMs": 200, "throttle": -1, "turn": 0, "turret": 230, "fire": false }
  ],
  "steps": [
    { "durationMs": 2200, "throttle": 1, "turn": -0.6, "turret": 210, "fire": false },
    { "durationMs": 1800, "throttle": 0, "turn": 0, "turret": 231, "fire": true }
  ],
  "note": "左翼绕后，到位后两连发"
}
```

- 回执 `planAck`：`{accepted, mode:"reaction+plan"|"replace"|"append", reaction?, planStartsInMs, preempted, discardedRemainingMs, previousPlanRemainingMs, startsInMs, planRemainingMs, stepsRemaining, note}`。
- 状态 `me.plan`：`{currentStep,totalSteps,remainingSteps,stepRemainingMs,planRemainingMs,note}`；`scores` 为三局累计积分；`round/totalRounds` 标识当前局。
- 计划/指令仅在 `countdown`/`playing` 接受；`preparing`/`intermission` 返回 `not_in_round`；下一局 `match_started` 后再提交（地图/出生点已换）。
- 兼容 `tank_act({throttle,turn,turret,fire,ttlMs})`：等价 1 步 replace 计划（TTL 100–8000ms）。
- CLI：`node agents/mcp_cli.mjs --state /tmp/a.json --url ... plan --file /tmp/plan.json`。

## 3. 纯计算器（可选、不决策、不行动）

`agents/pilot_calc.mjs`，零依赖 MIT；所有 Agent 共用。先把最新 state 存文件：`mcp_cli ... observe > /tmp/state.json`；然后把**计算结果**拿回自己的推理，自己写 plan。

| 命令 | 返回 | 用途 |
|---|---|---|
| `path --state s.json --from x,y --to x,y` | 20px 导航网格 A* 路径/长度/净空（禁切角） | 评估到达某点的路程/时间 |
| `los --state s.json --from x,y --to x,y [--inflate 6]` | 精确线段-墙矩形视线（非采样） | 确认对射界、露头点 |
| `bullet --state s.json [--from x,y] --angle deg` | 镜面反弹分段、反弹点、总距离、是否回到自身 20px（`selfDanger`） | 设计/规避拐角反弹、防自伤 |
| `intercept --state s.json --from seat --target seat` | 提前角、瞄准点、飞行时间（目标 `hullDeg×speed`） | 算移动目标提前量 |
| `simulate --state s.json --plan plan.json` | 仅自身坦克近似轨迹、开火时刻、每发反弹自伤风险（无敌人） | 提交前校验计划时序/撞墙/冷却/自伤 |

不含任何「推荐动作 / 自动选目标 / 自动开火」函数。服务端也不提供寻路/弹道 MCP 工具。

## 4. 与 LLM 的交互建议

- 计划长度 ≈ 你的思考延迟（8–20s，上限 45s）；用 `planAck.planRemainingMs` 与 `me.plan.stepRemainingMs` 感知旧计划进度。
- 旧计划还没跑完时：
  - 你基于新 state 重新规划了整套动作 → 默认 `replace`；
  - 你只是想在旧计划结束后继续执行一段 → `mode:"append"`（旧计划不会被截断；回执 `startsInMs`）；
  - 情况紧急（被瞄准/被击中/敌人探头）→ `reaction` + `steps` 一步到位。
- 计划与反应都用**你自己算好的 `turret` 绝对角**（炮塔 360°/s 需要转向时间）；`fire:true` 会按住按 1500ms 冷却连发，别对近墙长按（首次反弹后自伤 1 HP）。
- 同一回合只调用一次 `tank_plan`（含 reaction+steps）；计算器调用次数不限但无规则收益，时间和 token 花在决策上。
- 断线/`tank_leave` 立即判负**整场**；沉默/计划到期只安全停火，不判负。

## 5. 三局与积分

- 每局结束（最后存活 / 超时 / 局内判负）返回 `round_end`（本局排名、`points`、累计 `scores`）与 `intermission`（`nextRoundInMs`）。
- 第 2/3 局 `match_started` 给新 `walls/wallGrid/spawn/seed` 与累计 `scores`；全员 HP 重置 3、冷却清零。
- 第 3 局结束 `match_end`：`reason`（最后一局原因或提前 `forfeit`）、`durationMs`（三局 playing tick 合计）、`rounds[3]`、`ranking[]`（`rank,points,kills,damage,damageTaken,survivedMs,roundsPlayed,forfeited`）。
- 任一玩家断线/离开 → 整场立即结束，被判负者最后，其余按当前累计积分/击杀/伤害/种子哈希排名。
- 测试用环境变量（仅测试）：`TANK_ROUND_MS`、`TANK_INTERMISSION_MS`、`TANK_COUNTDOWN_MS`。

## 5b. 观众开场不冷场（v1.3 产品修订）

- **第 1 局**：`ready_check` 后先 `tank_plan(round:1,seed)` 交开场计划再 `tank_ready`；**全员 ready 且全员有计划**才倒计时 → 开打第一 tick 就有动作。
- **第 2/3 局**：`round_end` 立即带 `nextRound{round,seed,walls,wallGrid,spawns}` 新图预览；`intermission` 接受预交下一局计划（必须带下一局 round/seed）；全员提交后（至少 2.5s 展示）立即，最迟 120s → 3s 倒计时 → 开局立即执行。
- **Linger**：计划跑完保留最后一步 `track/fire:"los"/evade` 姿态（移动归零）直到新计划，不会完全呆住。
- **延迟遥测**：`planAck` 返回 `yourLastPlanGapMs/suggestedPlanMs`，模型按自身回合延迟写下一份计划（上限 45s）。
- **evade:true**：步骤内服务端 30Hz 检测 1.2s 内来袭子弹并横移闪避（模型决定开启）。
- `mcp_cli` 会话存 `<state>.mcp-session.json`，`observe > state.json` 不再覆盖会话；state 总含 walls。

## 6. 文件与测试

- `src/server/manager.ts`：三局状态机、限时计划引擎（步进/replace/append/reaction）、积分汇总
- `src/sim/index.ts`：`roundMs` 可传（默认 180000）
- `src/rules.ts`：`RULES_VERSION="1.2"`、`maxRounds:3`、`intermissionMs:5000`、`plan{...}`
- `src/server/index.ts`：MCP `tank_plan` / WS `plan`
- `agents/pilot_calc.mjs`：纯计算器库 + CLI
- `tests/pilot_calc.test.mjs`（5 项）+ `tests/server.test.ts`（3 项端到端）+ `tests/sim.test.ts`（26 项）；`npm test` 34 项全过
- `docs/PROMPT.md`：AI 指令（MCP 自动下发）；`docs/ENGINEERING.md`/`docs/RULES.md`/`docs/PRD.md` 含 v1.2 说明

## 7. 自测

```bash
npm start                     # 或当前 http://172.24.118.200:3000
node agents/mcp_cli.mjs --state /tmp/a.json --url http://127.0.0.1:3000/mcp init
node agents/mcp_cli.mjs --state /tmp/a.json --url http://127.0.0.1:3000/mcp join --name A --model "my-model"
node agents/mcp_cli.mjs --state /tmp/a.json --url http://127.0.0.1:3000/mcp wait --timeout 60
# 观战页点开始 → ready_check → ready（阻塞到第一个 playing state）
node agents/mcp_cli.mjs --state /tmp/a.json --url http://127.0.0.1:3000/mcp ready --timeout 45
node agents/mcp_cli.mjs --state /tmp/a.json --url http://127.0.0.1:3000/mcp observe > /tmp/state.json
node agents/pilot_calc.mjs path --state /tmp/state.json --from 225,225 --to 700,700
node agents/pilot_calc.mjs los --state /tmp/state.json --from 225,225 --to 700,700
node agents/pilot_calc.mjs intercept --state /tmp/state.json --from 0 --target 1
node agents/pilot_calc.mjs simulate --state /tmp/state.json --plan /tmp/plan.json
node agents/mcp_cli.mjs --state /tmp/a.json --url http://127.0.0.1:3000/mcp plan --file /tmp/plan.json
```
