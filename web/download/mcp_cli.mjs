#!/usr/bin/env node
// 轻量 MCP CLI：给不能直接挂 MCP 的 agent/脚本用的“MCP 客户端”，每次调用复用同一个 MCP 会话。
// 仍然走标准 MCP Streamable HTTP（initialize -> notifications/initialized -> tools/call）。
//
// 用法：
//   node agents/mcp_cli.mjs --state /tmp/playerA.json [--url http://<LAN-IP>:3000/mcp] <command> [...]
//   注：会话实际存于 /tmp/playerA.json.mcp-session.json；--state 基名可同时用于保存 observe/plan 输出的 state JSON，不会互相覆盖。
// commands:
//   init                              初始化会话并打印 server instructions（含完整 playbook）
//   guide                             调用 tank_guide（完整玩法 Prompt）
//   rules                             调用 tank_rules（规则 JSON + playbook）
//   join --name <name> [--model <m>]  调用 tank_join
//   observe                           调用 tank_observe
//   ready [--timeout 60]              调用 tank_ready 确认就绪，并自动阻塞到 playing 的第一个 state（或 match_end）
//   plan --file <plan.json>            提交限时计划（tank_plan）：{reaction?:[...], steps?:[...], note?, mode?:"replace"|"append", round?, seed?}
//                                     每步 {durationMs(100..8000), throttle/turn 可选默认0, turret|track, lead?, fire 可选默认false, evade?}；reaction ≤2步/≤2000ms；
//                                     单次 ≤24 步/总时长≤120000ms；默认 replace；append 接后（待执行 ≤48步/≤240000ms）；evade 触发后 2s 冷却
//                                     建议每份计划 25–42s（覆盖思考延迟），末尾放 track+fire:"los" 的 8s 兜底，按 events 加 evade/撤退步
//   wait [--until any|ready_check|round_start|round_end|match_end|intermission|state] [--round N] [--timeout 200] [--interval 300]
//                                     阻塞等待事件：round_start 若当前已在 playing 会等下一局；超时输出最后一次 observe（退出码124）
//   act --throttle <n> --turn <n> --turret <deg> --fire <true|false> [--ttl 1500]
//                                     调用 tank_act；打印返回的状态 JSON
//   leave                             调用 tank_leave
//   feedback --message "..." [--rating 1-5]   调用 tank_feedback 自动提交体感/问题（服务端 /api/feedback 可查）
//   wait_events [--until hit_received,hit_dealt,round_end,match_end] [--timeout 45]   v1.4 服务端事件长轮询 tank_wait（≤45s，超时返回 state+waitTimeout:true）
//   raw --method <mcp method> [--params '<json>']   原始 JSON-RPC（调试）
//
// 环境变量：TANK_MCP（默认 http://127.0.0.1:3000/mcp）；--url 优先。

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const PROTOCOL_VERSION = "2025-06-18";

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      out[key] = val;
    } else {
      out._.push(a);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const stateArg = typeof args.state === "string" ? args.state : null;
// 会话认证文件与用户保存的 state.json 分离，避免 `observe > /tmp/foo.json` 覆盖 MCP 会话（v1.3 修复）
const statePath = stateArg ? `${stateArg}.mcp-session.json` : null;
const legacyStatePath = stateArg;
const command = args._[0] ?? "help";
const url = args.url || process.env.TANK_MCP || "http://127.0.0.1:3000/mcp";

if (command === "help" || !command) {
  console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 22).join("\n"));
  process.exit(0);
}

function loadState() {
  if (!statePath) return null;
  try {
    return JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    // migrate legacy session stored in the base --state file (only if it looks like a session)
    try {
      const legacy = JSON.parse(readFileSync(legacyStatePath, "utf8"));
      if (legacy && typeof legacy.sid === "string" && legacy.url) {
        saveState(legacy);
        return legacy;
      }
    } catch { /* ignore */ }
    return null;
  }
}

function saveState(state) {
  if (!statePath) return;
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error(`[mcp_cli] failed to save state: ${err.message}`);
  }
}

async function post(body, sid) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (sid) headers["mcp-session-id"] = sid;
  return await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
}

async function readRpcResponse(res) {
  const ctype = res.headers.get("content-type") || "";
  const text = await res.text();
  if (ctype.includes("text/event-stream")) {
    // 极简 SSE 解析：取最后一条带 result/error 的 data
    let last = null;
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const msg = JSON.parse(data);
        if (msg.result !== undefined || msg.error !== undefined) last = msg;
      } catch {
        // ignore
      }
    }
    if (last) return { ok: true, msg: last };
    return { ok: false, error: text.slice(0, 500) };
  }
  try {
    return { ok: true, msg: JSON.parse(text) };
  } catch {
    return { ok: false, error: text.slice(0, 500) };
  }
}

async function initSession() {
  const res = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "tank-mcp-cli", version: "0.1.0" },
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`initialize failed: HTTP ${res.status} ${body.slice(0, 300)}`);
  }
  const sid = res.headers.get("mcp-session-id");
  if (!sid) throw new Error("initialize response missing mcp-session-id header");
  const parsed = await readRpcResponse(res);
  if (!parsed.ok || parsed.msg.error) {
    throw new Error(`initialize error: ${parsed.ok ? JSON.stringify(parsed.msg.error) : parsed.error}`);
  }
  // notifications/initialized（通知无 id，按 MCP 约定返回 202）
  try {
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, sid);
  } catch {
    // 忽略通知失败；后续 tools/call 会暴露真正问题
  }
  const state = { url, sid, initializedAt: new Date().toISOString() };
  saveState(state);
  return { state, initResult: parsed.msg.result };
}

async function ensureSession() {
  const st = loadState();
  if (st && st.sid && st.url === url) return { state: st, fresh: false };
  const { state, initResult } = await initSession();
  return { state, fresh: true, initResult };
}

async function rpc(method, params, { retryOnSessionLoss = true } = {}) {
  let { state, fresh, initResult } = await ensureSession();
  const one = async (st) => {
    const res = await post({ jsonrpc: "2.0", id: 1, method, params }, st.sid);
    const parsed = await readRpcResponse(res);
    return { status: res.status, parsed };
  };
  let out;
  try {
    out = await one(state);
  } catch (err) {
    if (!fresh || !retryOnSessionLoss) throw err;
    out = null;
  }
  const sessionLost =
    out &&
    (out.status === 404 ||
      (out.parsed.ok &&
        out.parsed.msg.error &&
        /session/i.test(String(out.parsed.msg.error?.message || ""))));
  if (sessionLost && retryOnSessionLoss && !fresh) {
    // 服务可能重启过：重新 initialize 后重试一次（等价于新会话；会丢失原队列席位）
    const re = await initSession();
    initResult = re.initResult;
    state = re.state;
    out = await one(state);
  }
  if (!out) throw new Error("MCP request failed");
  if (!out.parsed.ok) throw new Error(`MCP HTTP ${out.status}: ${out.parsed.error}`);
  if (out.parsed.msg.error) {
    throw new Error(`MCP error ${out.parsed.msg.error.code}: ${out.parsed.msg.error.message}`);
  }
  return { result: out.parsed.msg.result, state, fresh, initResult };
}

async function callTool(name, toolArgs) {
  const { result } = await rpc("tools/call", { name, arguments: toolArgs });
  if (result && Array.isArray(result.content)) {
    const textParts = result.content
      .filter((c) => c && c.type === "text")
      .map((c) => c.text);
    if (textParts.length) return textParts.join("\n");
  }
  return JSON.stringify(result);
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function summarizeMe(me) {
  if (!me || typeof me !== "object") return null;
  return {
    seat: me.seat,
    name: me.name,
    hp: me.hp,
    alive: me.alive,
    killed: me.kills,
    damage: me.damage,
    damageTaken: me.damageTaken,
    cooldownMs: me.cooldownMs,
    sinceLastCommandMs: me.sinceLastCommandMs,
    ttlRemainingMs: me.command ? me.command.ttlRemainingMs : undefined,
  };
}

function compactAssistResult(result, full) {
  if (full || !result || typeof result !== "object") return result;
  if (result.type === "state") {
    return {
      type: "state",
      tick: result.tick,
      remainingMs: result.remainingMs,
      serverTimeMs: result.serverTimeMs,
      me: summarizeMe(result.me),
      enemies: (result.tanks || []).map((t) => ({
        seat: t.seat,
        name: t.name,
        hp: t.hp,
        alive: t.alive,
        forfeited: t.forfeited,
        damage: t.damage,
        damageTaken: t.damageTaken,
      })),
      events: result.events || [],
      bullets: (result.bullets || []).length,
      time: result.time,
    };
  }
  return result;
}

async function main() {
  switch (command) {
    case "init": {
      const { state, initResult } = await ensureSession();
      console.log(`[mcp_cli] session ${state.sid.slice(0, 8)}… @ ${state.url}`);
      if (initResult?.instructions) {
        console.log("----- server instructions (playbook) -----");
        console.log(initResult.instructions);
      }
      break;
    }
    case "guide":
      console.log(await callTool("tank_guide", {}));
      break;
    case "rules":
      console.log(await callTool("tank_rules", {}));
      break;
    case "join": {
      if (!args.name || args.name === "true") throw new Error("join requires --name <name>");
      const toolArgs = { name: String(args.name) };
      if (args.model !== undefined && args.model !== "true") toolArgs.model = String(args.model);
      console.log(await callTool("tank_join", toolArgs));
      break;
    }
    case "observe":
      console.log(await callTool("tank_observe", {}));
      break;
    case "ready": {
      // 确认就绪后自动阻塞等待 playing 的 state（或 match_end/match_canceled/error），
      // 把 ready_check→ready→match_started→countdown→state 合并成 1 次工具调用，少一轮 LLM 往返。
      const first = await callTool("tank_ready", {});
      let firstMsg;
      try {
        firstMsg = JSON.parse(first);
      } catch {
        console.log(first);
        break;
      }
      if (firstMsg && ["ready_check", "error"].includes(firstMsg.type)) {
        // 还没读过 ready_check 简报（或不在准备阶段）：把消息原样给 agent 处理
        console.log(first);
        break;
      }
      const timeoutMs = num(args.timeout, 60) * 1000;
      const intervalMs = num(args.interval, 250);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const text = await callTool("tank_observe", {});
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          console.log(text);
          return;
        }
        if (msg && ["state", "match_end", "match_canceled", "error", "ready_check"].includes(msg.type)) {
          console.log(text);
          return;
        }
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      throw new Error(`ready timed out waiting for playing state after ${timeoutMs}ms (ack=${JSON.stringify(firstMsg)})`);
    }
    case "plan": {
      let plan;
      if (typeof args.file === "string") {
        plan = JSON.parse(readFileSync(args.file, "utf8"));
      } else if (typeof args.json === "string") {
        plan = JSON.parse(args.json);
      } else {
        throw new Error("usage: plan --file <plan.json> | --json '<plan JSON>'");
      }
      const out = await callTool("tank_plan", plan);
      console.log(out);
      break;
    }
    case "wait": {
      // 阻塞等待指定事件（默认 any）。--until: ready_check|round_start|round_end|match_end|state|any
      // round_start 语义：若当前已在 playing，则等下一局 playing state（round 大于当前局）；否则等下一局开始。
      // 超时时会把最后一次 observe 输出到 stdout（不会空输出）。
      const until = String(args.until || "any").toLowerCase();
      const untilRound = args.round !== undefined ? Number(args.round) : null;
      if (!["any", "ready_check", "round_start", "round_end", "match_end", "intermission", "state"].includes(until)) {
        throw new Error(`invalid --until ${until}; use ready_check|round_start|round_end|match_end|state|any`);
      }
      const timeoutMs = num(args.timeout, 200) * 1000;
      const intervalMs = Math.max(100, num(args.interval, 300));
      const deadline = Date.now() + timeoutMs;
      let baselineRound = null;
      let first = true;
      let lastMsg = null;
      while (Date.now() < deadline) {
        const text = await callTool("tank_observe", {});
        let msg;
        try { msg = JSON.parse(text); } catch { console.log(text); return; }
        lastMsg = msg;
        if (first) {
          first = false;
          if (msg && msg.type === "state" && msg.phase === "playing") baselineRound = msg.round;
        }
        if (msg && (msg.type === "error" || msg.type === "match_canceled")) { console.log(JSON.stringify(msg)); return; }
        let hit = false;
        if (until === "any") {
          hit = ["ready_check", "state", "round_end", "match_end", "intermission"].includes(msg.type);
        } else if (until === "ready_check") {
          hit = msg.type === "ready_check";
        } else if (until === "round_start") {
          hit = msg.type === "state" && msg.phase === "playing" && (baselineRound == null || msg.round > baselineRound);
        } else if (until === "round_end") {
          hit = msg.type === "round_end";
        } else if (until === "match_end") {
          hit = msg.type === "match_end";
        } else if (until === "intermission") {
          hit = msg.type === "intermission";
        } else if (until === "state") {
          hit = msg.type === "state" && msg.phase === "playing";
        }
        if (hit && untilRound !== null && msg.round !== undefined && msg.round !== untilRound) hit = false;
        if (hit) { console.log(JSON.stringify(msg)); return; }
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      {
        const last = lastMsg ? { ...lastMsg } : { type: "timeout", message: "wait timed out before any response" };
        if (last.type !== "round_end" && last.type !== "match_end" && last.type !== "match_canceled" && last.type !== "error") last.waitTimeout = true;
        console.log(JSON.stringify(last));
      }
      process.exitCode = 124;
      return;
    }
    case "act": {
      const toolArgs = {
        throttle: num(args.throttle, 0),
        turn: num(args.turn, 0),
        turret: num(args.turret, 0),
        fire: String(args.fire).toLowerCase() === "true",
      };
      const ttl = num(args.ttl, 1500);
      toolArgs.ttlMs = Math.round(ttl);
      console.log(await callTool("tank_act", toolArgs));
      break;
    }
    case "leave":
      console.log(await callTool("tank_leave", {}));
      break;
    case "wait_events": {
      const toolArgs = {};
      if (args.until !== undefined && args.until !== "true") toolArgs.until = String(args.until).split(",").map((x) => x.trim()).filter(Boolean);
      if (args.timeout !== undefined && args.timeout !== "true") toolArgs.timeoutMs = Math.min(45000, Math.max(100, num(args.timeout, 45) * 1000));
      console.log(await callTool("tank_wait", toolArgs));
      break;
    }
    case "feedback": {
      if (!args.message || args.message === "true") throw new Error("feedback requires --message <text>");
      const toolArgs = { message: String(args.message).slice(0, 2000) };
      if (args.rating !== undefined && args.rating !== "true") toolArgs.rating = Number(args.rating);
      if (args.tags !== undefined && args.tags !== "true") toolArgs.tags = String(args.tags).split(",").map((x) => x.trim()).filter(Boolean);
      console.log(await callTool("tank_feedback", toolArgs));
      break;
    }
    case "raw": {
      if (!args.method) throw new Error("raw requires --method");
      const params = args.params ? JSON.parse(String(args.params)) : {};
      const { result } = await rpc(String(args.method), params);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    default:
      throw new Error(`unknown command: ${command}`);
  }
}

main().catch((err) => {
  console.error(`[mcp_cli] ${err.message}`);
  process.exit(1);
});
