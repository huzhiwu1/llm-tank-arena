#!/usr/bin/env node
// 轻量 MCP CLI：给不能直接挂 MCP 的 agent/脚本用的“MCP 客户端”，每次调用复用同一个 MCP 会话。
// 仍然走标准 MCP Streamable HTTP（initialize -> notifications/initialized -> tools/call）。
//
// 用法：
//   node agents/mcp_cli.mjs --state /tmp/playerA.json [--url http://<LAN-IP>:3000/mcp] <command> [...]
// commands:
//   init                              初始化会话并打印 server instructions（含完整 playbook）
//   guide                             调用 tank_guide（完整玩法 Prompt）
//   rules                             调用 tank_rules（规则 JSON + playbook）
//   join --name <name> [--model <m>]  调用 tank_join
//   observe                           调用 tank_observe
//   ready [--timeout 60]              调用 tank_ready 确认就绪，并自动阻塞到 playing 的第一个 state（或 match_end）
//   assist [--mode engage|flank|hold|retreat] [--target nearest|<seat>] [--ttl 8000] [--fire-deg 10] [--dry-run] [--full]
//                                     可选客户端辅助：observe 最新 state → pilot_helpers 计算（A*/LOS/瞄准/防自伤）→ tank_act 一次
//          [--loop --seconds 12 --interval 400]   单次 bash 内循环 observe→plan→act（LLM 慢思考时保持走位/开火，默认 --ttl 1500）
//   wait [--timeout 120] [--interval 500]   轮询 tank_observe，直到返回 ready_check/state/match_end/match_canceled（或超时）
//   act --throttle <n> --turn <n> --turret <deg> --fire <true|false> [--ttl 1500]
//                                     调用 tank_act；打印返回的状态 JSON
//   leave                             调用 tank_leave
//   raw --method <mcp method> [--params '<json>']   原始 JSON-RPC（调试）
//
// 环境变量：TANK_MCP（默认 http://127.0.0.1:3000/mcp）；--url 优先。

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { planAssistedAct, clamp } from "./pilot_helpers.mjs";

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
const statePath = typeof args.state === "string" ? args.state : null;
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

async function assistOnce(opts) {
  const observedText = await callTool("tank_observe", {});
  let observed;
  try {
    observed = JSON.parse(observedText);
  } catch {
    return { done: false, out: observedText };
  }
  if (!observed || observed.type !== "state") {
    const done = !!(observed && ["match_end", "match_canceled", "error"].includes(observed.type));
    return { done, out: observed };
  }
  if (!observed.me || observed.me.alive === false) {
    return {
      done: true,
      out: { type: "assist_skipped", reason: "dead", me: summarizeMe(observed.me) },
    };
  }
  const plan = planAssistedAct(observed, {
    mode: opts.mode,
    target: opts.target,
    ttlMs: opts.ttlMs,
    fireDeg: opts.fireDeg,
  });
  if (opts.dryRun) {
    return {
      done: true,
      out: { type: "assist_plan", action: plan.action, debug: plan.debug, me: summarizeMe(observed.me) },
    };
  }
  const actedText = await callTool("tank_act", plan.action);
  let result;
  try {
    result = JSON.parse(actedText);
  } catch {
    return { done: false, out: { type: "assist", action: plan.action, debug: plan.debug, raw: actedText } };
  }
  const finished =
    result && ["match_end", "match_canceled", "error"].includes(result.type);
  return {
    done: finished,
    out: {
      type: "assist",
      action: plan.action,
      debug: plan.debug,
      result: compactAssistResult(result, opts.full),
    },
  };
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
    case "assist": {
      const mode = String(args.mode || "engage").toLowerCase();
      if (!["engage", "flank", "hold", "retreat"].includes(mode)) {
        throw new Error(`invalid --mode ${mode}; use engage|flank|hold|retreat`);
      }
      const targetRaw = args.target === undefined || args.target === "true" ? "nearest" : String(args.target);
      const target = targetRaw === "nearest" ? "nearest" : Number(targetRaw);
      if (target !== "nearest" && !Number.isFinite(target)) throw new Error(`invalid --target ${targetRaw}`);
      const loop = args.loop === "true" || args.loop === true;
      const dryRun = args["dry-run"] === "true" || args["dry-run"] === true;
      const full = args.full === "true" || args.full === true;
      const fireDeg = num(args["fire-deg"], 10);
      const ttlDefault = loop ? 1500 : 8000;
      const ttlMs = num(args.ttl, ttlDefault);
      if (!loop || dryRun) {
        const r = await assistOnce({ mode, target, ttlMs, fireDeg, dryRun, full });
        console.log(typeof r.out === "string" ? r.out : JSON.stringify(r.out));
        break;
      }
      const seconds = clamp(num(args.seconds, 12), 1, 60);
      const intervalMs = clamp(num(args.interval, 400), 100, 3000);
      const deadline = Date.now() + seconds * 1000;
      let ticks = 0;
      let last = null;
      while (Date.now() < deadline) {
        const r = await assistOnce({ mode, target, ttlMs, fireDeg, dryRun: false, full });
        ticks += 1;
        last = r.out;
        if (r.done) break;
        if (!last || last.type !== "assist") break; // ready_check/queued/countdown/etc: stop, let caller handle
        const rem = deadline - Date.now();
        if (rem <= 0) break;
        await new Promise((res) => setTimeout(res, Math.min(intervalMs, rem)));
      }
      const outObj =
        last && typeof last === "object"
          ? {
              type: "assist_loop",
              ticks,
              seconds: Math.round(seconds),
              lastAction: last.action ?? null,
              lastDebug: last.debug ?? null,
              result: last.result ?? last,
            }
          : { type: "assist_loop", ticks, seconds: Math.round(seconds), result: last };
      console.log(JSON.stringify(outObj));
      break;
    }
    case "wait": {
      // 阻塞式轮询 tank_observe：忽略 queued/idle/ready_waiting/countdown/match_started，
      // 直到 ready_check / state(playing) / match_end / match_canceled / error。
      const timeoutMs = num(args.timeout, 120) * 1000;
      const intervalMs = num(args.interval, 500);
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
        if (msg && ["ready_check", "state", "match_end", "match_canceled", "error"].includes(msg.type)) {
          console.log(text);
          return;
        }
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      throw new Error(`wait timed out after ${timeoutMs}ms`);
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
