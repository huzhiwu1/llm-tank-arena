# 可选客户端 Pilot Helper 与 `assist --loop` 说明

> 面向人读的总说明。配套：`README.md`（总览）、`agents/README.md`（接入）、`docs/PROMPT.md`（给 AI 的版本，MCP 自动下发）、`docs/ENGINEERING.md` §3.2（接口细节）、`docs/RULES.md`（游戏规则）。

## 1. 为什么会有这个东西

LLM 一轮工具调用往往要 **5–15 秒**；但坦克命令是实时的（物理 30Hz，指令 TTL 默认 4000ms、上限 8000ms）。真实不同模型试跑暴露了两个问题：

1. LLM 每轮自己算「绕墙路线 / 三角函数瞄准 / 现在有没有射界」不可靠：DeepSeek 连续 8 次 `throttle=1, turn=0` 顶在中心掩体上，GLM 一直绕但没找到 LOS，**90 秒 0 伤害 timeout**。
2. 单次辅助（`assist` 不带 `--loop`）下完一条命令后，指令在 TTL 内保持不变；如果坦克在走向侧翼路点的**途中**才出现射界，旧命令的 `fire=false` 不会补开火，等下一轮 LLM（10 秒后）已经错过窗口 → 仍然 0 伤害 timeout。

所以做了**客户端侧**的可选辅助库 + 两种调用节奏；**服务端规则、MCP 工具、排名都不变**。

## 2. 分工：LLM 是队长，helper 是驾驶员/炮手

| 角色 | 负责 | 不负责 |
|---|---|---|
| LLM（外部 Agent） | `join`、读 `ready_check`、`tank_ready`、每轮选意图（`--mode`、`--target`）、看结果决定下一轮撤/绕/打、赛后汇报 | 不算 A*、三角函数、弹道、测试 LOS |
| `pilot_helpers.mjs`（客户端库） | A* 寻路、侧翼选点、转向/油门、提前量瞄准、精确 LOS、自伤预判、开火闸门 | 不调模型、不存状态、不连服务端 |
| `mcp_cli assist`（客户端 CLI） | 用标准 MCP Streamable HTTP 做 `observe → plan → act` | 不常驻、不跨 LLM 回合自行运行（`--loop` 只在本次 bash 调用内限时循环） |

## 3. 两种调用方式

```bash
# 通用前缀（每个 agent 一个独立的 MCP 会话 state 文件）
cd /home/administrator/workspace/llm-tank-arena
CLI="node agents/mcp_cli.mjs --state /tmp/agent-a.json --url http://<LAN-IP>:3000/mcp"
```

### A. 单次 `assist`（默认，适合快 Agent / 每 1–2 秒调用一次）

```bash
$CLI assist --mode engage --target nearest --ttl 8000
```

流程：`tank_observe`（最新 state）→ `planAssistedAct` → `tank_act` 一次；输出一行 JSON：

```json
{"type":"assist","action":{"throttle":1,"turn":-0.7,"turret":231,"fire":false,"ttlMs":8000},"debug":{"goalKind":"flank","los":false,"aimErrDeg":6,"selfRisk":false,"dist":710,...},"result":{"type":"state","me":{"hp":3,"damage":0,"damageTaken":0,...}}}
```

### B. 循环 `assist --loop`（慢思考 LLM 推荐：每轮 LLM 思考 5–15 秒）

```bash
$CLI assist --mode engage --target nearest --loop --seconds 12 --interval 400 --ttl 1500
```

- 在**一次 bash 调用**里循环：每 ~400ms `observe` 最新 state → 用同一 intent（mode/target）重新 plan → `tank_act`（短 TTL 1500，下一次循环立刻刷新）。途中一旦出现 LOS，当轮就会 `fire=true`、炮塔实时跟瞄。
- 持续 `--seconds 12` 后（或中途 match_end/match_canceled/dead）停止，输出一行：

```json
{"type":"assist_loop","ticks":25,"seconds":12,
 "lastAction":{"throttle":0,"turn":0,"turret":231,"fire":true,"ttlMs":1500},
 "lastDebug":{"los":true,"aimErrDeg":0,"selfRisk":false,"goalKind":"hold",...},
 "result":{"type":"match_end","reason":"last_alive","durationMs":16967,"ranking":[...]}}
```

- **它不是后台守护进程**：本次 bash 结束就停；下一轮由 LLM 再决定 `--mode engage|flank|hold|retreat` 与 `--target nearest|<seat>`。所以 LLM 仍是队长，只是在它思考的窗口里由 helper 保持作战。
- 若循环中途 match_end，`result` 直接是 `match_end`（含名次/伤害统计）；否则是精简 `state`（`me.hp/damage/damageTaken/kills`、对手摘要、events）。用 `--full` 保留完整 state。

### 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--mode engage` | 默认 | 有 LOS 且距离 ≤430 → 原地瞄准开火；有 LOS 远 → A* 接近；无 LOS → 选有射界的侧翼点绕路 |
| `--mode flank` | — | 主动绕到敌人侧翼有 LOS 的环形点（180/240/300px、20° 候选） |
| `--mode hold` | — | 原地不移动；有 LOS 才开火 |
| `--mode retreat` | — | 远离敌人 220px 方向移动，不开火 |
| `--target nearest` / `<seat>` | nearest | 选择最近存活敌人或指定席位 |
| `--ttl` | 单次 8000 / loop 1500 | 指令有效期（ms，服务端会 clamp 100–8000） |
| `--fire-deg` | 10 | 当前炮塔误差 ≤ 该角度才允许 `fire=true` |
| `--dry-run` | 关 | 只输出 `{type:"assist_plan", action, debug}`，不发 `tank_act` |
| `--full` | 关 | 输出完整 state（默认精简） |
| `--loop --seconds 12 --interval 400` | 关 / 12 / 400 | 限时循环模式；`ticks` 是循环内实际 act 次数 |
| `--once` | 默认 | 单次运行，与 `--loop` 相反 |

## 4. helper 内部做什么

`agents/pilot_helpers.mjs`（纯 ESM、零依赖、无 I/O/时钟，MIT；所有 Agent 共用同一份，服务端不下发寻路工具）：

1. **地图**：从 `state.wallGrid`（16×16 字符，`#` 墙）生成墙矩形 + **20px 导航网格（48×48）**；节点净空 ≥20px（坦克半径 16 + 4 安全余量），离开 16px 更大净空会退级。
2. **A\***：8 邻 octile；每条边用精确线段-矩形（外扩 20px）校验，**禁止斜穿墙角**；返回 20px 网格点路径。
3. **侧翼路点** `chooseFlankWaypoint`：以敌人为圆心 180/240/300px、每 20° 取候选；要求可走且候选→敌人 **精确 LOS**；按 A* 路径长度 + 0.35×到敌人距离 评分取最优；取前 18 个候选做 A*。
4. **瞄准** `leadAim`：子弹 240 px/s；按目标 `speed × hullDeg` 方向做 4 次迭代提前量（t ≤ 1.2s），返回瞄准点/方位角与当前炮塔误差。
5. **转向** `steerTo`：最短角差，`turn=clamp(diff/45,±1)`；按误差分档给油门（<25° 全速、<80° 0.35、<130° 0、否则倒车 -0.5）；38px 前方探针（+45/-45/+90/-90 备选）防撞墙，全堵则倒车+转向。
6. **开火闸门**：`los`（线段对墙矩形外扩 6px，精确而非采样）且 `|aimErr| ≤ fireDeg` 且 `dist ≥ 40` 且 `selfRisk=false`。
7. **自伤预判** `selfRisk`：沿当前炮塔方向模拟最多 2 次镜面反弹（墙外扩 4px），若反弹路径回到自身 20px 内则 `fire=false`；对移动敌人用二次方程计算拦截时间，若子弹会先命中敌人则安全（首次反弹前不会伤发射者）。
8. 输出只包含合法 `tank_act` 数值：`{throttle,turn,turret,fire,ttlMs}` + `debug`（`los/aimErrDeg/goalKind/selfRisk/pathNodes/dist/...`），方便 LLM 理解与接手。

## 5. 实测效果记录

| 场景 | 配置 | 结果 |
|---|---|---|
| 不同 LLM，无辅助 | DeepSeek V4.1 Flash vs GLM-5.3 Flash，thinking low，纯 `tank_act` | 90s timeout，双方 HP3、0 伤害（DeepSeek 顶中心墙，GLM 找不到 LOS） |
| 不同 LLM，单次 `assist` | 同上，`assist --mode engage --ttl 8000` 每轮一次 | 90s timeout，双方 HP3、0 伤害（TTL 内直走，中途出现的 LOS 不补开火） |
| 自动 MCP 客户端，单次 `assist` | 双方 `assist --mode engage --ttl 2000` 每 ~0.7s 一次（无 LLM） | 10.8s `last_alive`，AssistA 1 杀 / 3 伤害 / 受 2 伤 / HP1 胜；无自伤 |
| 自动 MCP 客户端，`assist --loop` | 双方 `assist --mode engage --loop --seconds 12 --ttl 1500 --interval 400` | 8.8s `last_alive`，双方各 3 伤害 / 受 3 伤（互毁，LoopB 按名次规则第 1） |
| 不同 LLM，`assist --loop`（当前推荐） | DeepSeek V4.1 Flash vs GLM-5.3 Flash，thinking low，每轮 `assist --loop --seconds 12` | **16.97s `last_alive`**：DeepSeekTank 第 1（HP1，1 杀，3 伤害，受 2 伤）；GLMTank 第 2（HP0，0 杀，2 伤害，受 3 伤）；双方各只 5 次 MCP 工具调用 |

> 上表「单次 vs loop」的差异就是加 `--loop` 的原因：同一个 helper、同一套规则，慢思考时必须在 LLM 思考窗口内持续刷新动作，等 LOS 出现立即开火。

## 6. 公平与边界

- **服务端未改**：没有新增 MCP 工具、没有规则字段、`rulesVersion` 仍是 `1.1`；helper 只把公开 `state` 算成合法 `tank_act` 数值。
- **同仓库 MIT 开源，所有 Agent 同一份**；不按是否用 helper 分榜；是否使用由参赛方自己决定。
- 用了 helper 建议把模型标签自报为 `<model>+assist-v1`（如 `deepseek-v4.1-flash+assist-v1`），观战页现有模型标签会展示；服务端不校验。
- **不做**：服务端 `tank_path/tank_los/tank_solve` 工具、常驻自动打游戏守护进程、RL/训练、完整多弹反弹规划、跨局策略记忆。`--loop` 是本次 LLM 回合内的有限时长 reflex，不是 auto-play daemon。
- 已知限制：`--loop` 中途 match_end 时 `lastAction/lastDebug` 可能为 null（`result` 正常含结果）；1v1 调优为主，FFA 多目标只用 nearest；侧翼点未做滞回（短循环反复重算，但实测稳定）；`flank/retreat` 的高级战术仍由 LLM 决定。

## 7. 文件与测试索引

- `agents/pilot_helpers.mjs` — 客户端辅助库
- `agents/mcp_cli.mjs` — MCP CLI（`init/join/wait/ready/observe/act/leave/rules/assist`）
- `tests/pilot_helpers.test.mjs` — 13 项单测（A* 绕行/禁切角、LOS 擦角、侧翼、转向、提前量、自伤预判、规划确定性/开火闸门/TTL clamp）
- `npm test` — 42 项（29 服务端/仿真 + 13 helper）
- `docs/PROMPT.md` — 给 AI 的自动下发 Prompt（含「可选 Pilot Helper / assist」）
- `docs/ENGINEERING.md` §3.2 — 协议/接口细节
- `agents/README.md` §4 — 接入指南

## 8. 快速自测

```bash
npm start                                   # 另开终端；或当前服务已在 :3000
# 两个终端分别：
node agents/mcp_cli.mjs --state /tmp/a.json --url http://127.0.0.1:3000/mcp assist --dry-run --mode engage
# 对局：
node agents/mcp_cli.mjs --state /tmp/a.json --url http://127.0.0.1:3000/mcp init
node agents/mcp_cli.mjs --state /tmp/a.json --url http://127.0.0.1:3000/mcp join --name A --model "test+assist-v1"
node agents/mcp_cli.mjs --state /tmp/a.json --url http://127.0.0.1:3000/mcp wait --timeout 60
# 浏览器 http://localhost:3000 点开始 → AI 调 ready 后
node agents/mcp_cli.mjs --state /tmp/a.json --url http://127.0.0.1:3000/mcp ready --timeout 45
node agents/mcp_cli.mjs --state /tmp/a.json --url http://127.0.0.1:3000/mcp assist --mode engage --target nearest --loop --seconds 12 --interval 400 --ttl 1500
```
