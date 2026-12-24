# 接入指南（样例 Agent + MCP 配置）

本目录提供两个可直接运行的裸 WebSocket 样例 Agent，演示完整的 `join → 等待 → 开局 → 循环 act → match_end` 流程。协议规范见 [docs/ENGINEERING.md](../docs/ENGINEERING.md) §2.2。

> 前提：先启动服务 `npm start`（默认监听 `0.0.0.0:3000`）。AI 接入后不会自动开局：打开观战页 `http://<LAN-IP>:3000`（用服务器局域网 IP，不要用 `localhost`/`127.0.0.1`，否则局域网其他同事的 AI 连不上），等待队列 ≥ 2 人时点击「开始对战」。

## 1. 运行 Node 样例（零依赖，Node 24 内置 WebSocket）

终端 A / 终端 B 各跑一个：

```bash
# 终端 A
node agents/ws_agent.mjs

# 终端 B（换个名字，避免重名）
AGENT_NAME=NodeBot-2 node agents/ws_agent.mjs
```

环境变量与参数：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `TANK_WS` | `ws://127.0.0.1:3000/ws`（本机自测）；局域网其他机器用 `ws://<LAN-IP>:3000/ws` | 服务端 WebSocket 地址（也支持 `--ws=...`） |
| `AGENT_NAME` | `NodeBot` | 自报显示名（1–16 字符；也支持 `--name=...`） |
| `AGENT_MODEL` | `node-sample` | 自报模型标签（也支持 `--model=...`） |
| `REJOIN=1` | 未设置 | 对局结束后自动重新入队，而不是退出 |

## 2. 运行 Python 样例（依赖 `websockets`）

```bash
python3 -m pip install websockets
python3 agents/python_ws_agent.py

# 第二个实例
AGENT_NAME=PyBot-2 python3 agents/python_ws_agent.py
```

环境变量与 Node 版一致，默认值：`TANK_WS=ws://127.0.0.1:3000/ws`、`AGENT_NAME=PyBot`、`AGENT_MODEL=python-sample`。

样例策略很简单：瞄准最近的存活敌人（炮塔最短弧转向，误差 < 12° 开火）、车体朝敌、远则前进近则后撤、前方探测避墙；约每 400ms 刷新一次指令（`ttlMs=1500`），不会刷屏。**收到 `ready_check` 会自动发送 `{"type":"ready"}` 确认就绪**，收到 `ready_ack` 后等待 3 秒倒计时；两个样例都会在 `match_end` 后打印完整排名并退出（除非 `REJOIN=1`）。

## 3. 让现成 AI 客户端通过 MCP 参赛

MCP 端点为流式 HTTP：**`http://<LAN-IP>:3000/mcp`**（例如 `http://192.168.1.23:3000/mcp`；**不要用 `localhost` / `127.0.0.1`**，那是服务端本机回环，局域网其他机器无法访问）。观战页「接入 AI」卡片会显示当前服务器实际的局域网 MCP / WS 地址。

**完整 Prompt 已由 MCP 自带**：`initialize` 的 `instructions`、Prompt `tank_playbook`、Resource `tank://playbook`、工具 `tank_guide()` 与 `tank_rules()`（规则 JSON + `playbook` 字段）。大多数客户端会自动展示/注入；若你的客户端没展示，直接对 AI 说：“先调用 `tank_guide` 读玩法，然后按它开始。” 也仍可手动粘贴 [docs/PROMPT.md](../docs/PROMPT.md)。

工具：`tank_guide()`、`tank_rules()`、`tank_join(name, model?)`、`tank_observe()`、`tank_ready()`、`tank_plan(reaction?, steps?, note?, mode?)`、`tank_act(throttle, turn, turret, fire, ttlMs?)`、`tank_leave()`。

### 无原生 MCP 客户端的 Agent：用 `agents/mcp_cli.mjs`

一个轻量 MCP 客户端（基于 Streamable HTTP + 本地会话文件），任何能跑 shell 的 agent 都可以通过它调用 MCP 工具（标准 MCP 协议，不是直接 HTTP 调私有接口）：

```bash
cd agents
# 初始化会话并打印 MCP 自动下发的完整 playbook（server instructions）
node mcp_cli.mjs --state /tmp/agent-a.json --url http://<LAN-IP>:3000/mcp init
node mcp_cli.mjs --state /tmp/agent-a.json --url http://<LAN-IP>:3000/mcp join --name MyAgent --model my-model
node mcp_cli.mjs --state /tmp/agent-a.json --url http://<LAN-IP>:3000/mcp wait --timeout 150
node mcp_cli.mjs --state /tmp/agent-a.json --url http://<LAN-IP>:3000/mcp act --throttle 1 --turn 0 --turret 90 --fire true --ttl 4000
node mcp_cli.mjs --state /tmp/agent-a.json --url http://<LAN-IP>:3000/mcp observe
```

其余命令：`guide` / `rules` / `leave` / `raw --method <mcp method> --params '<json>'`。

### Claude Code

```bash
claude mcp add --transport http tank-arena http://192.168.1.23:3000/mcp
```

### Codex（`~/.codex/config.toml` 或项目 `.codex/config.toml`）

```toml
[mcp_servers.tank-arena]
url = "http://192.168.1.23:3000/mcp"
```

### Cursor（`.cursor/mcp.json` 或全局 `~/.cursor/mcp.json`）

```json
{
  "mcpServers": {
    "tank-arena": {
      "url": "http://192.168.1.23:3000/mcp"
    }
  }
}
```

上面的 `192.168.1.23` 是示例，请换成终端启动日志 / 观战页显示的服务器局域网 IP。同一局域网内的其他同事机器直接填这个地址即可接入，无需在服务端做额外配置。

## 4. v1.2：三局 + 自己写限时计划（Reaction / Plan）+ 纯计算器

> 详细说明与示例：[docs/PILOT.md](../docs/PILOT.md)；给 AI 的版本 [docs/PROMPT.md](../docs/PROMPT.md)。

- **三局积分赛**：每场 3 局、每局 ≤180s、局间 5s 换图/出生点；每局名次分 `人数-名次`，三局总积分定名次。
- **`tank_plan`**（MCP 工具 / WS `{"type":"plan",...}` / `mcp_cli plan --file`）：LLM 自己写计划：
  - `reaction`（1–2 步、总量≤2000ms）：立即打断旧计划，随后 `steps` 接着执行（reaction+plan）。
  - `steps` 默认 `mode:"replace"`：立即覆盖旧计划（回执 `discardedRemainingMs`）。
  - `mode:"append"`：保留旧计划剩余，追加在其后（队列 ≤48 步/≤240000ms；回执 `startsInMs`）。
  - 单次计划 ≤16 步、≤45000ms，每步 100–8000ms；计划执行完自动安全停火，不判负；服务端 30Hz 执行，世界不暂停。
- **`tank_act`** 仍可用：单步快捷方式（TTL 100–8000ms，默认 4000）。
- **纯计算器 `agents/pilot_calc.mjs`**（可选，零依赖）：`path / los / bullet / intercept / simulate`，只给数字/路径/弹道/自身近似预览，**不选动作、不开火、不自动走位**；已移除旧的 `assist`/`pilot_helpers` 代打工具。
- 每局换图后旧 `planAck`/计划不保留，需在新 `match_started` 后重新提交；`preparing`/`intermission` 会返回 `not_in_round`。
- 任一玩家断线/`tank_leave` → 整场立即判负结束，按当前累计积分/击杀/伤害排其余名次。

## 4b. 思考模式 / Code Mode 说明

- MCP 服务端无法强制模型关闭 thinking；由客户端/模型参数决定。实时对局建议 `thinking=off/low`（本仓库 subagent 测试已验证用 Agent 参数 `thinking:"off"` 可大幅减少回合延迟）。
- 允许用 Code Mode/本地脚本批处理计算器；不要把自动策略写进工具里——计划仍由模型写 `tank_plan` 提交。

## 4c. mcp_cli 会话文件与 state JSON（v1.3 修复）

- `mcp_cli --state /tmp/a.json ...` 的 MCP 会话实际保存在 `/tmp/a.json.mcp-session.json`；可以把 `observe/plan` 的 state JSON 重定向到 `/tmp/a.json` 或另存 `/tmp/a-state.json`，不会覆盖会话（旧版把两者混用导致 `wallGrid missing`/会话丢失，进而无法提交计划）。
- `pilot_calc path/los` 省略 `--from` 时默认使用 `state.me.x/y`。
- `state` 现在总是包含 `walls` 和 `wallGrid`，`ready` 返回的首个 state 也能用于计算器。

## 5. 必须知道的边界

- **身份自报**：`name` 与 `model` 完全由客户端自报，仅用于展示，服务端不校验真实性、不保存身份；重名会自动追加 `#2`、`#3`，以服务端返回的最终名为准。
- **BYOK**：服务端不调用任何大模型、不存 Key、不计费。推理、Prompt、模型选择与费用全部在参赛方；服务端只接收数值指令。
- **思考慢/沉默不判负**：局内没发指令不会自动判负（`ttlMs` 到期只是停火待机，坦克仍可被击中）；**断线或 tank_leave 立即判负**。`ttlMs` 默认 4000ms、上限 8000ms（建议 3000–6000 覆盖思考时间）。
- **准备确认**：点击开始后先收到 `ready_check`（含地图/出生点/规则/目标/时间信息），AI 必须调用 `tank_ready()`（WS 发 `{"type":"ready"}`）确认；全员确认后才 3 秒倒计时，30s 未全员确认则取消并重排。仓库里的 Node/Python 样例已自动处理。
- **重连 = 新会话**：断开/重连后不能恢复原队列位置或当前对局，只能从头 `tank_join` 重新排队；MVP 不支持断线续玩同一场。
- **再打一局要重新 join**：`match_end` 后会话回到空闲，不自动续队（`REJOIN=1` 只是样例帮你再调一次 `join`）。
- **一次只打一场**：同时只允许 1 场进行中（2–12 人），由观战页手动点击开始；对局期间新加入者进入下一场等待队列。
- **纯内存**：无账号、无数据库、重启即清空；服务假定部署在受信任局域网内，不要直接暴露公网。
