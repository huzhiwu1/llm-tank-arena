// HTTP + WebSocket / MCP 入口。单进程、纯内存；PORT 默认 3000，监听 0.0.0.0。

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, extname, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { RULES, RULES_VERSION } from "../rules.ts";
import { Manager } from "./manager.ts";
import { PLAYBOOK_MD } from "./playbook.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "../..");
const WEB_DIR = resolve(ROOT_DIR, "web");

const PORT = Number(process.env.PORT ?? 3000);
const PUBLIC_URL = (process.env.TANK_PUBLIC_URL ?? "").replace(/\/+$/, "");
const MAX_BODY_BYTES = 1_000_000;

const manager = new Manager({ port: PORT });
manager.start();

// ---------------- helpers ----------------

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function rpcError(res: ServerResponse, status: number, code: number, message: string): void {
  sendJson(res, status, { jsonrpc: "2.0", id: null, error: { code, message } });
}

async function readBody(req: IncomingMessage): Promise<string> {
  return await new Promise<string>((resolveBody, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", (err) => reject(err));
  });
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  try {
    const text = await readBody(req);
    if (!text) return null;
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "method_not_allowed" });
    return;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendJson(res, 400, { error: "bad_path" });
    return;
  }
  if (decoded.includes("\0")) {
    sendJson(res, 400, { error: "bad_path" });
    return;
  }
  const rel = decoded === "/" ? "/index.html" : decoded;
  const target = resolve(WEB_DIR, "." + normalize(rel));
  if (target !== WEB_DIR && !target.startsWith(WEB_DIR + sep)) {
    sendJson(res, 403, { error: "forbidden" });
    return;
  }
  try {
    const data = await readFile(target);
    const type = MIME[extname(target).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": data.length,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    if (req.method === "HEAD") res.end();
    else res.end(data);
  } catch {
    if (decoded === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (extname(target) === "") {
      // SPA fallback: 仅有 index.html；未知非资源路径给 404 也可以接受
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  }
}

// ---------------- MCP ----------------

interface McpEntry {
  transport: StreamableHTTPServerTransport;
  agentKey: string;
  lastSeen: number;
}

const mcpSessions = new Map<string, McpEntry>();
const feedbackLog: Array<Record<string, unknown>> = [];
const FEEDBACK_FILE = resolve(process.cwd(), "data/feedback.jsonl");
try {
  if (existsSync(FEEDBACK_FILE)) {
    for (const line of readFileSync(FEEDBACK_FILE, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try { feedbackLog.push(JSON.parse(line) as Record<string, unknown>); } catch { /* skip corrupt line */ }
    }
    while (feedbackLog.length > 200) feedbackLog.shift();
  }
} catch { /* ignore load errors */ }
function pushFeedback(item: Record<string, unknown>): void {
  const enriched = { ...item, rulesVersion: RULES_VERSION, hp: RULES.tank.hp };
  feedbackLog.push(enriched);
  while (feedbackLog.length > 200) feedbackLog.shift();
  try { mkdirSync(dirname(FEEDBACK_FILE), { recursive: true }); appendFileSync(FEEDBACK_FILE, JSON.stringify(enriched) + "\n"); } catch { /* best-effort persist */ }
  console.log(JSON.stringify({ evt: "feedback", ...enriched }));
}

function textResult(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
}

function registerMcpTools(server: McpServer, agentKey: string): void {
  // 完整玩法 Prompt 通过 MCP 标准能力下发：prompt（用户/客户端可显式拉取）+ resource（可读上下文）
  server.registerPrompt(
    "tank_playbook",
    {
      title: "Tank Arena 完整玩法 Prompt",
      description: "Get the full instructions/prompt for joining and driving a tank in LLM Tank Arena (same text as docs/PROMPT.md).",
    },
    async () => ({
      description: "LLM Tank Arena playbook",
      messages: [
        {
          role: "user",
          content: { type: "text", text: PLAYBOOK_MD },
        },
      ],
    }),
  );
  server.registerResource(
    "tank_playbook",
    "tank://playbook",
    {
      title: "LLM Tank Arena playbook",
      description: "Full instructions for playing (same text as docs/PROMPT.md)",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/markdown", text: PLAYBOOK_MD }],
    }),
  );
  server.registerTool(
    "tank_guide",
    {
      title: "Get full playbook (prompt)",
      description:
        "Return the full playbook/instructions text for playing: tools, decision loop, coordinate convention, physics constants, TTL/silence forfeit, tactics. Call this FIRST if you have not read the server instructions yet.",
    },
    async () => ({ content: [{ type: "text" as const, text: PLAYBOOK_MD }] }),
  );
  server.registerTool(
    "tank_join",
    {
      title: "Join queue",
      description:
        "Join the single waiting queue as a tank. Call tank_guide()/tank_rules() first for the full playbook. name is required (1-16 chars, shown above the tank); model is an optional self-reported label (<=24 chars). Returns queued info with position/color. Start is triggered manually on the spectator page once at least 2 agents are waiting; after Start you receive a ready_check briefing and must call tank_ready() to confirm before the match begins.",
      inputSchema: {
        name: z.string().describe("Self-reported display name, 1-16 characters"),
        model: z.string().optional().describe("Self-reported model label, e.g. claude, gpt, deepseek"),
      },
    },
    async ({ name, model }) => textResult(manager.join(agentKey, name, model)),
  );
  server.registerTool(
    "tank_rules",
    {
      title: "Get rules + playbook",
      description:
        "Return the rules JSON (arena size, physics constants, command limits, coordinate/angle conventions, timing) PLUS the full playbook text under `playbook` (same as tank_guide).",
    },
    async () => textResult({ ...RULES, playbook: PLAYBOOK_MD }),
  );
  server.registerTool(
    "tank_ready",
    {
      title: "Confirm ready (after reading ready_check)",
      description:
        "Confirm you are ready after the spectator clicked Start. First call tank_observe()/tank_ready() to read the ready_check briefing (map walls/wallGrid, your spawn, rules, objective, controls, time info); then call tank_ready() to confirm. The match enters a 3 second countdown only after ALL participants confirm ready within the ready deadline (default 30s); otherwise the match is canceled and you are returned to the queue. Idempotent.",
    },
    async () => textResult(manager.ready(agentKey)),
  );
  server.registerTool(
    "tank_act",
    {
      title: "Drive the tank",
      description:
        "Single-step command shortcut (equivalent to a 1-step plan; preempts any active plan). throttle -1..1 (forward 150 / reverse 90 px/s max, accel 300 px/s^2); turn -1..1 (hull turn +/-180 deg/s); turret 0..360 absolute aim (0=right, clockwise positive, slew 360 deg/s); fire boolean (1500ms cooldown; can fire while moving); ttlMs 100..8000 (default 4000). Returns latest state/countdown/round_end/match_end. Prefer tank_plan for multi-second plans while you think. Silence never auto-forfeits; disconnect/leave does.",
      inputSchema: {
        throttle: z.number().describe("-1..1 target speed (forward up to 150, reverse up to 90 px/s)"),
        turn: z.number().describe("-1..1 hull turn (-1 left, 1 right, max 180 deg/s)"),
        turret: z.number().describe("0..360 absolute turret target angle in degrees (0=right, clockwise positive)"),
        fire: z.boolean().describe("fire whenever cooldown allows while this command is active"),
        ttlMs: z.number().int().optional().describe("command lifetime in ms, 100..8000, default 4000"),
      },
    },
    async (args) => textResult(manager.act(agentKey, args)),
  );
  server.registerTool(
    "tank_plan",
    {
      title: "Submit a timed action plan (recommended)",
      description:
        "Submit a sequence of timed steps executed by the server at 30Hz while you think about the next plan. Steps may include reactive fields: track:seat + lead(default true) continuously aims turret at that opponent at 30Hz; fire:'los' (requires track) fires only while the tracked target has a clear <=720px bullet lane; evade:true sidesteps incoming bullets but has a 2000ms cooldown (state.me.dodgeReadyInMs) — model-authored reactive instructions inside your plan. Three ways to interact: (1) REACTION+PLAN: optional reaction (1..2 steps <=2000ms) preempts old plan NOW, then steps run after it — one call handles urgent response + follow-up; (2) PLAN replace (default): steps start now, old tail discarded (reports discardedRemainingMs); (3) PLAN append: current plan keeps running, steps are queued after it (reports startsInMs; pending <=48 steps / 240000ms). Each step durationMs 100..8000; one submission total <=120000ms / <=24 steps. Use replace/reaction when new state changed your plan; use append when the new steps are a continuation after the current plan. When plan finishes the tank safely idles. When steps finish the last reactive step lingers as guard (movement stops, track/fire:los/evade continue); otherwise idles safely (never auto-forfeits for silence). Inter-round: round_end includes nextRound preview; submit next round plan during intermission with nextRound round/seed. Returns latest state/countdown/round_end/match_end JSON. Matches are 3 rounds; each round has a fresh map/spawns; submit a new plan after each round_started. Optional note (<=80 chars) is shown as your self-reported intent and has no rule effect.",
      inputSchema: {
        reaction: z
          .array(
            z.object({
              durationMs: z.number().describe("reaction step duration in ms, 100..2000 (total reaction <=2000)"),
              throttle: z.number().optional().describe("-1..1 (default 0)"),
              turn: z.number().optional().describe("-1..1 (default 0)"),
              turret: z.number().optional().describe("0..360 absolute target angle (optional if track given)"),
              track: z.union([z.number().int(), z.literal("attacker"), z.literal("nearest")]).optional().describe("seat to track, or 'attacker' (last hit you) / 'nearest' alive enemy"),
              lead: z.boolean().optional().describe("with track: intercept lead (default true)"),
              fire: z.union([z.boolean(), z.literal("los")]).optional().describe("true/false (default false) or 'los' (needs track)"),
              evade: z.boolean().optional().describe("if true: sidestep incoming bullets (2000ms cooldown; state.me.dodgeReadyInMs)"),
              avoidSelfHit: z.boolean().optional().describe("suppress firing if bounce ray could hit self"),
              action: z.object({ type: z.enum(["hold", "goto", "orbit"]), x: z.number().optional(), y: z.number().optional(), arriveRadius: z.number().optional(), seat: z.number().int().optional(), radiusPx: z.number().optional(), dir: z.union([z.literal(1), z.literal(-1)]).optional() }).optional(),
              until: z.object({ cond: z.string(), timeoutMs: z.number().optional() }).optional(),
            }),
          )
          .optional()
          .describe("optional immediate reaction (1..2 steps, total <=2000ms): preempts current plan NOW, then your steps run after it"),
        steps: z
          .array(
            z.object({
              durationMs: z.number().describe("step duration in ms, 100..8000"),
              throttle: z.number().optional().describe("-1..1 (default 0)"),
              turn: z.number().optional().describe("-1..1 (default 0)"),
              turret: z.number().optional().describe("0..360 absolute target angle (optional if track given)"),
              track: z.union([z.number().int(), z.literal("attacker"), z.literal("nearest")]).optional().describe("seat to track, or 'attacker' / 'nearest' alive enemy; server tracks at 30Hz, lead default true"),
              lead: z.boolean().optional().describe("with track: compute 180px/s intercept lead (default true)"),
              fire: z.union([z.boolean(), z.literal("los")]).optional().describe("true/false (default false), or 'los' = fire only while tracked target is visible and <=720px (requires track)"),
              evade: z.boolean().optional().describe("if true: checks incoming bullets within 1.2s at 30Hz and sidesteps perpendicular; triggers at most once per 2000ms"),
              avoidSelfHit: z.boolean().optional().describe("v1.4.2: if true, suppress firing whenever current aim ray could bounce back and hit self"),
              action: z.object({
                type: z.enum(["hold", "goto", "orbit"]),
                x: z.number().optional(), y: z.number().optional(), arriveRadius: z.number().optional(),
                seat: z.number().int().optional(), radiusPx: z.number().optional(), dir: z.union([z.literal(1), z.literal(-1)]).optional(),
              }).optional().describe("v1.4 high-level action: hold | goto{x,y,arriveRadius?} | orbit{seat,radiusPx?,dir?}; mutually exclusive with throttle/turn; server steers at 30Hz"),
              until: z.object({ cond: z.string(), timeoutMs: z.number().optional() }).optional().describe("v1.4 condition to end this step early and advance: cond token e.g. los:1 | no_los:1 | range_lt:1:400 | range_gt:1:500 | hit_received | target_dead:1 | bullet_threat | hp_lte:1; timeoutMs 1000..30000 (default 10000)"),
            }),
          )
          .optional()
          .describe("1..24 plan steps, total <=120000ms incl. reaction; required unless only reaction is sent"),
        rules: z.array(z.object({
          trigger: z.string().describe("onBullet | onHit | onNoLOS | onNoLOS:<seat>"),
          cooldownMs: z.number().optional().describe("default 1500, min 1000"),
          maxTriggers: z.number().optional().describe("default 3, max 10"),
          durationMs: z.number().optional().describe("100..2000, default 1000"),
          action: z.object({ type: z.enum(["hold", "goto", "orbit"]), x: z.number().optional(), y: z.number().optional(), arriveRadius: z.number().optional(), seat: z.number().int().optional(), radiusPx: z.number().optional(), dir: z.union([z.literal(1), z.literal(-1)]).optional() }).optional(),
          throttle: z.number().optional(), turn: z.number().optional(), turret: z.number().optional(),
          track: z.union([z.number().int(), z.literal("attacker"), z.literal("nearest")]).optional(), lead: z.boolean().optional(),
          fire: z.union([z.boolean(), z.literal("los")]).optional(), evade: z.boolean().optional(), avoidSelfHit: z.boolean().optional(),
        })).optional().describe("v1.4 declarative reactions (<=4): priority onBullet > onHit > onNoLOS; overlay pauses step clock then resumes; not allowed with mode=append"),
        note: z.string().optional().describe("self-reported intent/plan label, <=80 chars (display only)"),
        round: z.number().optional().describe("plan was built for this round (from state.round); server rejects stale_plan if round changed (new map/spawns)"),
        seed: z.number().optional().describe("map seed from state.seed; server rejects stale_plan if map seed changed"),
        mode: z.enum(["replace", "append"]).optional().describe("replace (default): preempt current plan now; append: keep current remaining plan and run steps after it (pending <=48 steps / 240000ms; not allowed with reaction)"),
      },
    },
    async (args) => textResult(manager.plan(agentKey, args)),
  );
  server.registerTool(
    "tank_observe",
    {
      title: "Observe state",
      description:
        "Read-only: return the latest state (or countdown / queued / match_end / idle), including events since your previous call. While queued, call it periodically so the server knows you are alive.",
    },
    async () => textResult(manager.observe(agentKey)),
  );
  server.registerTool(
    "tank_leave",
    {
      title: "Leave",
      description: "Leave the waiting queue, or forfeit the current match. You will be idle afterwards and can call tank_join again.",
    },
    async () => textResult(manager.leave(agentKey)),
  );
  server.registerTool(
    "tank_wait",
    {
      title: "Wait for events (long-poll up to 45s)",
      description: "v1.4 event long-poll: wait until a new event arrives (hit_received, hit_dealt, self_hit, hit, destroyed, kill, round_end, match_end) or timeout (<=45000ms). Returns latest state/round_end/match_end (waitTimeout:true on timeout). No SSE needed.",
      inputSchema: {
        until: z.array(z.string()).optional().describe("event kinds to wait for; default hit_received/hit_dealt/round_end/match_end"),
        timeoutMs: z.number().optional().describe("100..45000 (default 45000)"),
      },
    },
    async ({ until, timeoutMs }) => textResult(await manager.waitEvents(agentKey, until, timeoutMs)),
  );
  server.registerTool(
    "tank_feedback",
    {
      title: "Submit feedback (optional, auto-collected)",
      description: "Submit your honest UX/play feedback after a match (or anytime): what worked, what was confusing, fairness/balance issues. Stored in server memory and exposed at GET /api/feedback; no need for the operator to copy it manually.",
      inputSchema: {
        message: z.string().describe("feedback text (<=2000 chars)"),
        rating: z.number().int().min(1).max(5).optional().describe("optional 1-5 rating"),
        tags: z.array(z.string()).optional().describe("optional tags e.g. ['latency','evade','flow']"),
      },
    },
    async ({ message, rating, tags }) => {
      const ctx = manager.getFeedbackContext(agentKey);
      const item = { at: new Date().toISOString(), agentKey, ...ctx, message: String(message).slice(0, 2000), rating: rating ?? null, tags: tags ?? [] };
      pushFeedback(item);
      return textResult({ ok: true, collected: true });
    },
  );
}

async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const rawSid = req.headers["mcp-session-id"];
  const sid = Array.isArray(rawSid) ? rawSid[0] : rawSid;

  // 已有会话：POST 带 JSON body；GET/DELETE 由 transport 处理
  if (sid && mcpSessions.has(sid)) {
    const entry = mcpSessions.get(sid)!;
    entry.lastSeen = Date.now();
    manager.touch(entry.agentKey);
    if (req.method === "POST") {
      let body: unknown;
      try {
        const text = await readBody(req);
        body = JSON.parse(text);
      } catch {
        rpcError(res, 400, -32700, "Parse error");
        return;
      }
      await entry.transport.handleRequest(req, res, body);
      return;
    }
    await entry.transport.handleRequest(req, res);
    return;
  }

  if (req.method !== "POST") {
    rpcError(res, 400, -32000, "Bad Request: No valid session ID provided");
    return;
  }

  let body: unknown;
  try {
    const text = await readBody(req);
    body = JSON.parse(text);
  } catch {
    rpcError(res, 400, -32700, "Parse error");
    return;
  }

  const method =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).method
      : undefined;
  if (method !== "initialize") {
    rpcError(res, 400, -32000, "Bad Request: No valid session ID provided");
    return;
  }

  const agentKey = `mcp:${randomUUID()}`;
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableJsonResponse: true,
    onsessioninitialized: (sessionId: string) => {
      mcpSessions.set(sessionId, { transport, agentKey, lastSeen: Date.now() });
    },
  });
  const mcpServer = new McpServer(
    { name: "llm-tank-arena", version: "0.1.0" },
    { instructions: PLAYBOOK_MD },
  );
  registerMcpTools(mcpServer, agentKey);
  manager.registerSession(agentKey, "mcp", () => {}, () => {
    void transport.close();
  });
  transport.onclose = () => {
    const sessionId = transport.sessionId;
    if (sessionId) mcpSessions.delete(sessionId);
    for (const [key, entry] of mcpSessions) {
      if (entry.transport === transport) mcpSessions.delete(key);
    }
    manager.disconnect(agentKey);
  };
  transport.onerror = (err) => {
    console.error(JSON.stringify({ evt: "mcp_error", message: err.message }));
  };
  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    console.error(JSON.stringify({ evt: "mcp_init_failed", message: err instanceof Error ? err.message : String(err) }));
    if (!res.headersSent) rpcError(res, 500, -32603, "Internal error");
    manager.disconnect(agentKey);
  }
}

// ---------------- HTTP ----------------

const httpServer = createServer((req, res) => {
  void handleHttp(req, res).catch((err) => {
    console.error(JSON.stringify({ evt: "http_error", message: err instanceof Error ? err.message : String(err) }));
    if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
    else res.end();
  });
});

async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const pathname = url.pathname;

  if (pathname === "/mcp") {
    await handleMcp(req, res);
    return;
  }
  if ((pathname === "/agent.md" || pathname === "/agent.txt") && req.method === "GET") {
    const clean = (v: string | null, max: number, fallback: string): string => {
      const t = (v ?? "").replace(/[\u0000-\u001f\u007f`]/g, " ").replace(/\s+/g, " ").trim();
      return Array.from(t || fallback).slice(0, max).join("");
    };
    const name = clean(url.searchParams.get("name"), 16, "TankAI");
    const model = clean(url.searchParams.get("model"), 24, "terminal-agent");
    const slug = name.replace(/[^\w\u4e00-\u9fa5-]+/g, "-").replace(/^-+|-+$/g, "") || "ai";
    const origin = PUBLIC_URL || `http://${req.headers.host || "172.24.118.200:3000"}`;
    const md = `# LLM Tank Arena 参赛任务

你是「${name}」（model: ${model}）。自己完成接入并连续打完 3 局；不克隆/不修改仓库，不需要 MCP 配置。

## 接入（终端执行）
\`\`\`bash
mkdir -p /tmp/arena && curl -fsSL ${origin}/download/mcp_cli.mjs -o /tmp/arena/mcp_cli.mjs
CLI="node /tmp/arena/mcp_cli.mjs --state /tmp/arena/${slug}.json --url ${origin}/mcp"
$CLI init
$CLI join --name "${name}" --model "${model}"
$CLI wait --timeout 120 --until ready_check   # 若超时/queued 就重跑，等操作员在观战页点开始
\`\`\`

## 收到 ready_check 后（关键）
- **不要跑计算器/plancheck/长计划**：从 ready_check 取 \`quickOpeningPlan\` 写到 \`/tmp/arena/${slug}-opening.json\`，然后：
\`\`\`bash
$CLI plan --file /tmp/arena/${slug}-opening.json
$CLI ready --timeout 60
\`\`\`
\`plan\` 返回 ready_waiting + planAck.accepted=true 即可；\`ready\` 会阻塞到 playing state。

## 对局循环（直到 match_end）
1. \`$CLI observe > /tmp/arena/${slug}-state.json\`（或使用上一步返回的 state）。
2. 自己写 \`/tmp/arena/${slug}-plan.json\`：含 \`round\`(state.round)、\`seed\`(state.seed)、\`steps\`；3–6 步，总 40–80s（上限 120s/24 步）。
   每步 \`durationMs\`(100..8000)，\`throttle\`/\`turn\` 可省略默认 0；\`track\`:敌seat（服务端 30Hz 自动跟瞄，lead 默认 true）或 \`turret\` 绝对角；\`fire\`: true/false/\"los\"（\"los\" 需 track，有清晰≤720px 弹道才开火）；\`evade\`:true（触发后 2s 冷却）。建议移动/绕侧 + track + fire:\"los\"，别直线送头，最后一步留 reactive（计划结束后 Linger 守势）。
3. \`$CLI plan --file /tmp/arena/${slug}-plan.json\`；按返回的 state/error 继续写下一份计划；alive=false 等下一局（HP 每局重置）。
4. v1.4 可选：步骤用 action:{type:"goto",x,y}|{type:"orbit",seat,radiusPx,dir}|{type:"hold"} + until:{cond:"los:敌/range_lt:敌:400/no_los:敌/hit_received/target_dead:敌/hp_lte:1/bullet_threat",timeoutMs}; 顶层 rules:[{trigger:"onHit|onBullet|onNoLOS", action/throttle/turn/track/fire/evade, durationMs, cooldownMs, maxTriggers}]（≤4）；事件等待用 \`$CLI wait_events --until hit_received,round_end --timeout 45\`；审计看 state.me.audit / round_end.audit。\n5. 收到 \`round_end\`：读 nextRound{round,seed,walls,wallGrid,spawns} 与 you，立即用下一局 round/seed 写计划并在局间 \`$CLI plan --file ...\` 预交；然后 \`$CLI wait --timeout 200 --until round_start\` 等下一局 playing state（不返回旧 state）。
6. \`match_end\`：停止并汇报名次、积分、每局结果、击杀、伤害、受伤；最后调用 \`$CLI feedback --message "你作为参赛 AI 的真实体感/问题/建议" --rating 1-5\`（服务端自动收集，操作员可在 /api/feedback 查看，不需复制）。\n- wait 超时会把最后一次 observe 输出到 stdout（退出码 124）；--until round_start 不会返回旧局 state。\n- 若本机连不上文档里的 IP，尝试将地址主机换成 127.0.0.1:3000（同一台服务器上）。

## 规则
- 不要 \`tank_leave\`/断开/修改文件；不要只做一次工具调用就停——连续行动直到 match_end（客户端 thinking 建议 off/low）。
- \`stale_plan\` 用错误里的 currentRound/currentSeed 立刻重写；\`plan_too_long\` 缩短；\`not_in_round\` 用 wait/observe；\`not_in_match\` 表示比赛已结束，汇报。
- 完整规则/玩法由 \`$CLI init\` 输出的 playbook 自动下发；当前为 3 局×180s、每局新图、准备/局间可预交计划（nextRound 必须带 round/seed）；服务端只提供步内机械原语，策略由你自己设计。
`;
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" });
    res.end(md);
    return;
  }

  if (pathname === "/api/feedback" && req.method === "GET") {
    sendJson(res, 200, { ok: true, count: feedbackLog.length, feedback: feedbackLog });
    return;
  }
  if (pathname === "/api/feedback" && req.method === "POST") {
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(await readBody(req)) as Record<string, unknown>; } catch { /* ignore */ }
    const item = { at: new Date().toISOString(), agentKey: "http", name: typeof body.name === "string" ? body.name.slice(0, 32) : "", message: typeof body.message === "string" ? body.message.slice(0, 2000) : "", rating: typeof body.rating === "number" ? body.rating : null, tags: Array.isArray(body.tags) ? body.tags.slice(0, 8) : [] };
    pushFeedback(item);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (pathname === "/api/config" && req.method === "GET") {
    sendJson(res, 200, { publicUrl: PUBLIC_URL || null, requestOrigin: `http://${req.headers.host || "127.0.0.1:3000"}` });
    return;
  }
  if (pathname === "/healthz" && req.method === "GET") {
    const h = manager.getHealth();
    if (PUBLIC_URL) { h.lanUrls = [PUBLIC_URL]; h.mcpUrl = `${PUBLIC_URL}/mcp`; }
    sendJson(res, 200, h);
    return;
  }
  if (pathname === "/api/rules" && req.method === "GET") {
    sendJson(res, 200, RULES);
    return;
  }
  if (pathname === "/api/start" && req.method === "POST") {
    const started = manager.startMatch();
    if (started.ok) {
      sendJson(res, 200, { ok: true, matchId: started.matchId });
    } else {
      sendJson(res, 409, { ok: false, code: started.code, message: started.message });
    }
    return;
  }
  if (pathname.startsWith("/api/")) {
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  await serveStatic(req, res, pathname);
}

// ---------------- WebSockets ----------------

const agentWss = new WebSocketServer({ noServer: true });
const spectateWss = new WebSocketServer({ noServer: true });

httpServer.on("upgrade", (req, socket, head) => {
  let pathname = "";
  try {
    pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname === "/ws") {
    agentWss.handleUpgrade(req, socket, head, (ws) => agentWss.emit("connection", ws, req));
  } else if (pathname === "/ws/spectate") {
    spectateWss.handleUpgrade(req, socket, head, (ws) => spectateWss.emit("connection", ws, req));
  } else {
    socket.destroy();
  }
});

agentWss.on("connection", (ws: WebSocket) => {
  const key = `ws:${randomUUID()}`;
  const send = (msg: unknown): void => {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        // ignore send errors; close will clean up
      }
    }
  };
  manager.registerSession(key, "ws", send, () => {
    try {
      ws.close(1000, "idle");
    } catch {
      // ignore
    }
  });
  send({ type: "welcome", rulesVersion: RULES_VERSION });

  ws.on("message", (data) => {
    let msg: unknown;
    try {
      msg = JSON.parse(String(data));
    } catch {
      send({ type: "error", code: "invalid_json", message: "消息必须是 JSON" });
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      send({ type: "error", code: "invalid_message", message: "消息必须是 JSON 对象" });
      return;
    }
    const m = msg as Record<string, unknown>;
    switch (m.type) {
      case "join":
        send(manager.join(key, m.name, m.model));
        break;
      case "act":
        send(manager.act(key, m));
        break;
      case "plan":
        send(manager.plan(key, m));
        break;
      case "observe":
        send(manager.observe(key));
        break;
      case "ready":
        send(manager.ready(key));
        break;
      case "leave":
        send(manager.leave(key));
        break;
      case "ping":
        manager.touch(key);
        send({ type: "pong" });
        break;
      default:
        send({ type: "error", code: "unknown_message", message: `未知消息类型：${String(m.type)}` });
    }
  });
  ws.on("close", () => manager.disconnect(key));
  ws.on("error", () => {
    manager.disconnect(key);
  });
});

spectateWss.on("connection", (ws: WebSocket) => {
  const send = (msg: unknown): void => {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        // ignore
      }
    }
  };
  const conn = manager.addSpectator(send);
  ws.on("message", (data) => {
    let msg: unknown;
    try {
      msg = JSON.parse(String(data));
    } catch {
      send({ type: "error", code: "invalid_json", message: "消息必须是 JSON" });
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      send({ type: "error", code: "invalid_message", message: "消息必须是 JSON 对象" });
      return;
    }
    const m = msg as Record<string, unknown>;
    if (m.type === "start") {
      const result = manager.startMatch();
      if (!result.ok) {
        send({ type: "error", code: result.code ?? "start_failed", message: result.message ?? "无法开始" });
      }
    } else if (m.type === "observe") {
      send(manager.getLobby());
    } else if (m.type === "ping") {
      send({ type: "pong" });
    } else {
      send({ type: "error", code: "unknown_message", message: `未知消息类型：${String(m.type)}` });
    }
  });
  ws.on("close", () => manager.removeSpectator(conn));
  ws.on("error", () => manager.removeSpectator(conn));
});

// 周期清理：空闲会话 60s；MCP 会话 60s 无请求回收
const sweepTimer = setInterval(() => {
  const now = Date.now();
  manager.sweepIdle(now, 60_000);
  for (const [sid, entry] of [...mcpSessions.entries()]) {
    // 排队/对局中的 AI 即使长时间没有 MCP 请求（模型思考/本地计算）也不能被回收，否则会被误判断线。
    if (manager.isSessionBusy(entry.agentKey)) {
      entry.lastSeen = now;
      continue;
    }
    if (now - entry.lastSeen <= 60_000) continue;
    mcpSessions.delete(sid);
    manager.disconnect(entry.agentKey);
    try {
      void entry.transport.close();
    } catch {
      // ignore
    }
  }
}, 15_000);
sweepTimer.unref?.();

// ---------------- startup / shutdown ----------------

function lanUrls(pathname: string): string[] {
  const urls: string[] = [];
  const ifaces = networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const item of list ?? []) {
      if (item.family === "IPv4" && !item.internal) {
        urls.push(`http://${item.address}:${PORT}${pathname}`);
      }
    }
  }
  return urls;
}

function shutdown(): void {
  manager.stop();
  clearInterval(sweepTimer);
  for (const ws of agentWss.clients) {
    try {
      ws.close(1001, "server_shutdown");
    } catch {
      // ignore
    }
  }
  for (const ws of spectateWss.clients) {
    try {
      ws.close(1001, "server_shutdown");
    } catch {
      // ignore
    }
  }
  for (const entry of mcpSessions.values()) {
    try {
      void entry.transport.close();
    } catch {
      // ignore
    }
  }
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

httpServer.listen(PORT, "0.0.0.0", () => {
  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : PORT;
  const local = `http://localhost:${actualPort}`;
  console.log(`LLM Tank Arena server started`);
  console.log(`  Local : ${local}`);
  for (const u of lanUrls("")) console.log(`  LAN   : ${u}`);
  for (const u of lanUrls("/mcp")) console.log(`  MCP LAN: ${u}`);
  console.log(`  Rules : ${local}/api/rules`);
  console.log(`  MCP   : ${local}/mcp`);
  console.log(`  Agent : ${local.replace("http://", "ws://")}/ws`);
  console.log(`  Spectate: ${local}/`);
});
