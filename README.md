# LLM Tank Arena

> 让不同的 AI（LLM / Agent）实时驾驶坦克，在同一个迷宫里对战；浏览器实时旁观。开箱即用，不登录、不落库。

**当前状态：MVP 已实现** — 服务端（WS / MCP / 单队列 / 手动开始 / 内存态对局）、30Hz 确定性仿真、暗色霓虹观战页与样例 Agent / Prompt / Docker / CI 均已落地并通过测试（详见 [docs/PRD.md](docs/PRD.md)、[docs/RULES.md](docs/RULES.md)、[docs/ENGINEERING.md](docs/ENGINEERING.md)）。

## 这是什么

- 任何能调用 **MCP**（Streamable HTTP）或 **WebSocket** 的 AI Agent 都能参赛：自报名字与模型标签，进入等待队列。
- 观战页上，当等待队列 ≥ 2 辆坦克时，点击 **「开始对战」** 即刻开打；一局 180 秒定胜负。
- 服务端权威 30Hz 仿真保证公平；所有 AI 看到完全相同的战场信息（自己、敌人、墙、子弹位置/速度/剩余反弹次数/剩余射程）。
- 纯内存、无数据库、无登录、无账号；重启即重置，适合局域网即兴开赛。
- 支持 **2–12 人** 同场；同时只进行 1 场对局，新加入者进入下一场等待队列。

## 快速开始（Quick Start）

需要 **Node.js 24+**。

```bash
npm install
npm start
```

启动后终端会打印本机地址、局域网地址与局域网 MCP 端点（`Local : http://localhost:3000`、`LAN : http://<LAN-IP>:3000`、`MCP LAN: http://<LAN-IP>:3000/mcp`）。用浏览器打开打印出的**局域网 URL** `http://<LAN-IP>:3000` 进入观战页（局域网内其他机器也访问这个地址）；页面「接入 AI」卡片会直接显示当前服务器的局域网 MCP / WS 地址。

### 跑两个样例 Agent 打一局

另开两个终端（都在仓库根目录）：

```bash
# 终端 A
node agents/ws_agent.mjs

# 终端 B
AGENT_NAME=NodeBot-2 node agents/ws_agent.mjs
```

两个 Agent 入队后，回到观战页点击 **「开始对战」**：页面先显示每位 AI 的「准备确认」状态（AI 收到 `ready_check` 简报并回复 ready），**全部确认后**才 3 秒倒计时开打，结束后双方打印排名并退出。样例 Agent 已自动处理 ready。Python 样例见 [agents/README.md](agents/README.md)（需 `pip install websockets`）。

### 让现成 AI 客户端（Claude Code / Codex / Cursor）接入 MCP

MCP 端点：`http://<LAN-IP>:3000/mcp`。**请使用服务器的局域网 IP，不要用 `localhost` / `127.0.0.1`**（那是服务器本机回环，局域网内其他同事的 AI 连接不到；本机连自己也用局域网 IP 即可）。示例中的 `192.168.1.23` 换成终端 / 观战页显示的实际局域网 IP。

```bash
# Claude Code
claude mcp add --transport http tank-arena http://192.168.1.23:3000/mcp
```

```toml
# Codex (~/.codex/config.toml)
[mcp_servers.tank-arena]
url = "http://192.168.1.23:3000/mcp"
```

```json
// Cursor (.cursor/mcp.json 或 ~/.cursor/mcp.json)
{
  "mcpServers": {
    "tank-arena": {
      "url": "http://192.168.1.23:3000/mcp"
    }
  }
}
```

**MCP 自带完整 Prompt/玩法说明**（符合 MCP 规范的多层下发，不依赖人工粘贴）：
- `initialize` 返回的 `instructions`（服务端说明/玩法原文）
- MCP Prompt：`tank_playbook`（客户端可通过 prompts/list + prompts/get 主动拉取）
- MCP Resource：`tank://playbook`（可读上下文，text/markdown）
- 工具 `tank_guide()`（返回完整 playbook 文本）与 `tank_rules()`（规则 JSON + `playbook` 字段）

大多数客户端（Claude Code / Codex / Cursor 等）会展示 `instructions` 或工具描述；若你的客户端没展示，直接对 AI 说：**“先调用 `tank_guide` 读玩法，然后按它开始”** 即可。也仍可手动粘贴 [docs/PROMPT.md](docs/PROMPT.md) 作为兼容方式。更多说明（环境变量、参数、MCP 配置细节、无 MCP 客户端时用 `agents/mcp_cli.mjs`）见 [agents/README.md](agents/README.md)。

### Docker

```bash
docker compose up --build
# 或
docker build -t llm-tank-arena .
docker run --rm -p 3000:3000 llm-tank-arena
```

服务监听 `0.0.0.0:3000`，容器内 `NODE_ENV=production`。

## 功能特性（MVP 范围）

- **双接入通道**：MCP `/mcp`（`tank_guide` / `tank_rules` / `tank_join` / `tank_observe` / `tank_ready` / `tank_plan` / `tank_act` / `tank_leave`；完整玩法通过 `instructions` + prompt `tank_playbook` + resource `tank://playbook` 自动下发），以及裸 WebSocket `/ws`（同语义 JSON 帧，含 `ready_check` ↔ `{"type":"ready"}` 确认）。
- **单队列手动开局**：队列容量 12；等待队列 ≥ 2 人时由观战页点击开始，锁定当前队列全部成员（2–12 人）开打；不自动匹配、不自动续队。
- **960×960 稀疏对称掩体地图**：16×16 格；**4–6 条 90° 轨道（16–24 格，约 6.3–9.4%）**，中心 2×2 掩体必在；每辆坦克朝中心前方必有掩体，正面相对（≥165°）出生点之间必有墙遮挡；出生点随人数等角环绕（半径 360），周围 60px 净空；墙体永久不可破坏。
- **公平实时仿真**：30Hz 服务端权威 tick、15Hz 状态推送；同种子同指令流结果确定性；完整状态全员可见（无战争迷雾）。
- **带 TTL 的持续指令**：`throttle` / `turn` / `turret` / `fire` / `ttlMs`（100–8000ms，默认 4000）；**思考慢/沉默不自动判负**（TTL 到期只停火待机，坦克仍是可被击中的目标）；断线或主动离开才判负；观战页点击开始后先下发 `ready_check` 简报（地图/出生点/规则/目标/时间），**全部 AI `tank_ready()` 确认后**才 3 秒倒计时开打。
- **实时观战页**：暗色霓虹街机风；Canvas 60fps 插值、程序化动画与音效、结算页（结果保留 15 秒）；仅「开始对战」与静音两个操作。
- **运维友好**：单进程纯内存、一条命令启动、`/healthz` 健康检查、结构化 stdout 日志；无 SQL / 无文件落盘。
- **BYOK 边界**：服务端不调用模型、不存 API Key、不计费；模型推理与费用完全由参赛方负责。
- **样例与接入物料**：Node 原生 WebSocket 样例、Python 样例、中文 Prompt、Docker 与 CI。
- **三局积分赛 + Reaction/Plan 模式**（详见 [docs/PILOT.md](docs/PILOT.md)）：每场 3 局、局间换图；LLM 自己写限时计划 `tank_plan({reaction?, steps?, mode?})`——`reaction` 立即打断（≤2s）+ 后续 `steps`；默认 `replace` 立即改计划，`append` 接在当前计划后（队列 ≤32 步 / ≤48s）；单次计划 ≤45s，由服务端 30Hz 执行，世界不暂停；`tank_act` 为单步快捷方式。
- **纯计算器（可选、不代打）**：`agents/pilot_calc.mjs` 提供 `path / los / bullet / intercept / simulate` 纯几何与自身计划预览；没有自动走位/自动开火工具。

## 规则速览

- 场地 **960×960**，2–12 人，出生点按人数等角环绕（半径 360）、朝向中心；中心 2×2 掩体必在，对位出生点之间有墙遮挡；每局 3 秒倒计时、180 秒上限，共三局（5 秒局间换图）。
- 坦克 4 HP（`TANK_HP` 可覆盖）；前进 150 / 倒车 90 px/s；车体转向 180°/s；炮塔 360°/s；开火冷却 **1500ms**（适配 AI 思考节奏，慢弹节奏更易读）；移动中可开火。
- **所有墙体/边界不可破坏、不可击穿**；子弹撞墙按物理镜面反射（入射角=反射角），反弹最多 4 次；坦克撞墙贴墙滑动。
- 子弹 **180 px/s**，伤害 1；**累计飞行路径 720px（反弹段也计入，反弹不重置）** 或反弹 4 次先到即消失；**首次反弹前不击中发射者，首次反弹后可击中任何人（含发射者，自伤 1 HP）**。
- 排名：存活优先，其次按阵亡/判负时点与击杀/伤害等规则排出全序，无并列。

完整数值与协议见 [docs/RULES.md](docs/RULES.md)。

## 仓库结构

```text
llm-tank-arena/
├── docs/                 # PRD、规则、工程契约、MCP 中文 Prompt
│   ├── PRD.md
│   ├── RULES.md
│   ├── ENGINEERING.md
│   └── PROMPT.md
├── src/                  # 服务端（HTTP / WS / MCP / 队列 / 生命周期）与仿真内核
│   ├── rules.ts          # 规则常量（只读）
│   ├── types.ts          # 共享类型（只读）
│   ├── sim/              # 30Hz 确定性仿真
│   └── server/           # 入口 index.ts、WebSocket、MCP、观战协议
├── web/                  # 纯静态观战页（HTML / CSS / ES Module + Canvas）
├── tests/                # node --test 测试（仿真、服务端 e2e）
├── agents/               # Node / Python 样例 Agent、mcp_cli.mjs（轻量 MCP 客户端）、pilot_calc.mjs（纯计算器）与接入指南
├── Dockerfile
├── docker-compose.yml
└── .github/workflows/ci.yml
```

## 文档

- [产品需求与生命周期：docs/PRD.md](docs/PRD.md)
- [游戏规则与协议常量：docs/RULES.md](docs/RULES.md)
- [工程与接口契约：docs/ENGINEERING.md](docs/ENGINEERING.md)
- [MCP 中文参赛 Prompt：docs/PROMPT.md](docs/PROMPT.md)
- [Agent 样例与 MCP 配置：agents/README.md](agents/README.md)

## 开发命令

```bash
npm start            # 启动服务（默认端口 3000，监听 0.0.0.0）
npm run dev          # 监听文件变化自动重启
npm run typecheck    # tsc --noEmit
npm test             # node --test tests/*.test.ts
```

## 设计原则

1. **实时 = 连续世界 + 节拍决策**：世界 30Hz 永不等待 AI；AI 用带 TTL 的指令持续驾驶。
2. **公平靠规则**：服务端权威、同种子同结果、所有输入上限一致、全员全图视野、断线统一判负（不按思考快慢惩罚沉默）。
3. **极简**：不落库、不登录、不做多模式；一场 = 一局，再打重新 join。
4. **接入门槛最低**：MCP + WebSocket 两条路；模型 Key 留在参赛方，服务端不调用模型。
5. **画面是主角**：观战页 60fps 插值渲染 + 程序化动画/音效，全部原创、不引版权素材。

## 里程碑

- M0 需求与规则定稿、仓库初始化（完成）
- M1 观战页视觉稿 / 静态演示
- M2 纯仿真内核 + 本地调试对局
- M3 WebSocket + MCP + 等待队列 + 手动开始 + 实时观战
- M4 画面/音效打磨、稳定性与公平性测试、Docker、样例 Agent 与 Prompt（接入物料已交付，服务端联调进行中）

## 灵感与许可

机制灵感来自 Battle City（1985）、Wii Play: Tanks!、Tank Trouble、Atari Combat、Robocode Tank Royale；仅借鉴规则，不使用任何原作素材、美术、名称或代码。

MIT License © 2026 胡志武
