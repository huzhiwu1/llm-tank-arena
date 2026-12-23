import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

type AnyMsg = Record<string, any>;

class WsClient {
  ws: WebSocket;
  buffer: AnyMsg[] = [];
  waiters: Array<{ pred: (m: AnyMsg) => boolean; resolve: (m: AnyMsg) => void }> = [];
  closed = false;

  private constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (data) => {
      let msg: AnyMsg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      const idx = this.waiters.findIndex((w) => w.pred(msg));
      if (idx >= 0) {
        const w = this.waiters.splice(idx, 1)[0]!;
        w.resolve(msg);
      } else {
        this.buffer.push(msg);
      }
    });
    this.ws.on("close", () => {
      this.closed = true;
    });
  }

  static async connect(url: string): Promise<WsClient> {
    const c = new WsClient(url);
    await new Promise<void>((resolve, reject) => {
      c.ws.once("open", () => resolve());
      c.ws.once("error", (err) => reject(err));
    });
    return c;
  }

  send(msg: AnyMsg): void {
    this.ws.send(JSON.stringify(msg));
  }

  next(pred: (m: AnyMsg) => boolean, timeoutMs = 6000): Promise<AnyMsg> {
    const idx = this.buffer.findIndex(pred);
    if (idx >= 0) return Promise.resolve(this.buffer.splice(idx, 1)[0]!);
    return new Promise<AnyMsg>((resolve, reject) => {
      const waiter = {
        pred,
        resolve: (m: AnyMsg) => {
          clearTimeout(timer);
          resolve(m);
        },
      };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`timeout waiting for ws message; buffered=${JSON.stringify(this.buffer.slice(-5))}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

let child: ChildProcess | null = null;
let stderr = "";
let stdout = "";
let port = 0;
let base = "";
let wsBase = "";

async function waitHealth(timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await delay(100);
  }
  throw new Error(`server did not become healthy. stderr=${stderr.slice(-2000)} stdout=${stdout.slice(-2000)}`);
}

async function startSpectator(): Promise<WsClient> {
  const s = await WsClient.connect(`${wsBase}/ws/spectate`);
  await s.next((m) => m.type === "lobby");
  return s;
}

async function startAgent(name: string, model?: string): Promise<{ ws: WsClient; queued: AnyMsg }> {
  const ws = await WsClient.connect(`${wsBase}/ws`);
  await ws.next((m) => m.type === "welcome");
  ws.send({ type: "join", name, model });
  const queued = await ws.next((m) => m.type === "queued" || m.type === "error");
  return { ws, queued };
}

before(async () => {
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["src/server/index.ts"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d: Buffer) => {
    stdout += d.toString();
  });
  child.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString();
  });
  await waitHealth();
});

after(async () => {
  try {
    await fetch(`${base}/api/start`, { method: "POST" }).catch(() => {});
  } catch {
    // ignore
  }
  if (child) {
    child.kill("SIGTERM");
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => child!.once("exit", () => resolve(true))),
      delay(1500).then(() => false),
    ]);
    if (!exited) child.kill("SIGKILL");
  }
});

test("WS lifecycle: queue, duplicate name, manual start, countdown, state, disconnect forfeit, rejoin", async () => {
  const rulesRes = await fetch(`${base}/api/rules`);
  assert.equal(rulesRes.status, 200);
  const rules = (await rulesRes.json()) as AnyMsg;
  assert.equal(rules.rulesVersion, "1.0");
  assert.equal(rules.arena.width, 720);
  assert.equal(rules.maxPlayers, 12);

  const health = (await (await fetch(`${base}/healthz`)).json()) as AnyMsg;
  assert.equal(health.ok, true);
  assert.equal(health.activeMatch, false);
  assert.equal(health.queueSize, 0);

  const spec = await startSpectator();

  const a = await startAgent("Alice", "model-a");
  assert.equal(a.queued.type, "queued");
  assert.equal(a.queued.name, "Alice");
  assert.equal(a.queued.position, 1);
  assert.equal(a.queued.queueSize, 1);
  assert.equal(typeof a.queued.color, "string");

  const b = await startAgent("Alice", "model-b");
  assert.equal(b.queued.type, "queued");
  assert.equal(b.queued.name, "Alice#2", "duplicate name should get #2 suffix");
  assert.equal(b.queued.position, 2);
  assert.equal(b.queued.queueSize, 2);

  const lobby2 = await spec.next((m) => m.type === "lobby" && m.size === 2);
  assert.equal(lobby2.canStart, true);
  assert.equal(lobby2.queue.length, 2);
  assert.equal(lobby2.active, null);

  // observer setup: agent act during countdown (pre-send command)
  spec.send({ type: "start" });

  const matchedA = await a.ws.next((m) => m.type === "match_started");
  const matchedB = await b.ws.next((m) => m.type === "match_started");
  assert.equal(matchedA.phase, "countdown");
  assert.equal(matchedA.players.length, 2);
  assert.equal(matchedA.rulesVersion, "1.0");
  assert.equal(Array.isArray(matchedA.walls), true);
  assert.equal(typeof matchedA.spawn.x, "number");
  assert.equal(typeof matchedA.spawn.hullDeg, "number");
  assert.equal(matchedA.seat, 0);
  assert.equal(matchedB.seat, 1);
  assert.notEqual(matchedA.seed, undefined);

  const specStart = await spec.next((m) => m.type === "match_started");
  assert.equal(specStart.players.length, 2);
  assert.equal(specStart.spawns.length, 2);
  assert.equal(Array.isArray(specStart.walls), true);

  // pre-command during countdown; response should be countdown (or state if already playing)
  a.ws.send({ type: "act", throttle: 0, turn: 0, turret: 90, fire: false, ttlMs: 1500 });
  const preA = await a.ws.next((m) => m.type === "countdown" || m.type === "state" || m.type === "error");
  assert.notEqual(preA.type, "error");

  // invalid command should not kill the server
  a.ws.send({ type: "act", throttle: "bad" });
  const bad = await a.ws.next((m) => m.type === "error" || m.type === "state");
  if (bad.type === "error") assert.equal(bad.code, "invalid_command");

  const stateA = await a.ws.next((m) => m.type === "state", 7000);
  assert.equal(stateA.phase, "playing");
  assert.equal(stateA.me.seat, 0);
  assert.equal(stateA.me.name, "Alice");
  assert.equal(stateA.tanks.length, 1);
  assert.equal(stateA.tanks[0].seat, 1);
  assert.equal(Array.isArray(stateA.bullets), true);
  assert.equal(Array.isArray(stateA.events), true);
  assert.equal(typeof stateA.remainingMs, "number");
  assert.ok(stateA.remainingMs <= 90000 && stateA.remainingMs > 0);

  const stateB = await b.ws.next((m) => m.type === "state", 7000);
  assert.equal(stateB.me.seat, 1);
  assert.equal(stateB.me.name, "Alice#2");

  const specState = await spec.next((m) => m.type === "spectate_state", 7000);
  assert.equal(specState.tanks.length, 2);
  assert.equal(specState.phase, "playing");

  // B disconnects mid-match -> forfeit -> match_end, A is sole non-forfeited -> winner
  b.ws.close();
  const endA = await a.ws.next((m) => m.type === "match_end", 4000);
  assert.equal(endA.reason, "forfeit");
  assert.equal(endA.ranking.length, 2);
  assert.equal(endA.ranking[0].seat, 0);
  assert.equal(endA.ranking[0].rank, 1);
  assert.equal(endA.ranking[0].name, "Alice");
  assert.match(String(endA.matchId), /^m_/);

  const endSpec = await spec.next((m) => m.type === "match_end", 4000);
  assert.equal(endSpec.matchId, endA.matchId);
  assert.equal(endSpec.reason, "forfeit");

  const lobbyAfter = await spec.next((m) => m.type === "lobby" && m.active === null);
  assert.equal(lobbyAfter.canStart, false);

  // A is idle; observe returns pending match_end; rejoin is explicit
  a.ws.send({ type: "observe" });
  const obsEnd = await a.ws.next((m) => m.type === "match_end" || m.type === "idle", 2000);
  assert.equal(obsEnd.type, "match_end");
  a.ws.send({ type: "join", name: "Alice", model: "model-a" });
  const requeued = await a.ws.next((m) => m.type === "queued");
  assert.equal(requeued.position, 1);
  assert.equal(requeued.queueSize, 1);
  a.ws.send({ type: "leave" });
  await a.ws.next((m) => m.type === "idle");

  // queue should be empty again
  const lobbyEmpty = await spec.next((m) => m.type === "lobby" && m.size === 0);
  assert.equal(lobbyEmpty.canStart, false);
  spec.close();
  a.ws.close();
});

test("countdown cancel and requeue; /api/start manual start via HTTP", async () => {
  const spec = await startSpectator();
  const c = await startAgent("Carol");
  const d = await startAgent("Dave");
  assert.equal(c.queued.type, "queued");
  assert.equal(d.queued.type, "queued");

  // HTTP manual start
  const startRes = await fetch(`${base}/api/start`, { method: "POST" });
  assert.equal(startRes.status, 200);
  const started = (await startRes.json()) as AnyMsg;
  assert.equal(started.ok, true);

  // second start while running -> 409 match_running
  const again = await fetch(`${base}/api/start`, { method: "POST" });
  assert.equal(again.status, 409);
  const againBody = (await again.json()) as AnyMsg;
  assert.equal(againBody.code, "match_running");

  await c.ws.next((m) => m.type === "match_started");
  await d.ws.next((m) => m.type === "match_started");
  await spec.next((m) => m.type === "match_started");

  // Carol leaves during countdown -> only 1 non-forfeited -> cancel + Dave requeued
  c.ws.send({ type: "leave" });
  await c.ws.next((m) => m.type === "idle");
  const cancelD = await d.ws.next((m) => m.type === "match_canceled", 3000);
  assert.equal(cancelD.reason, "not_enough_players");
  const requeuedD = await d.ws.next((m) => m.type === "queued", 3000);
  assert.equal(requeuedD.name, "Dave");
  assert.equal(requeuedD.queueSize, 1);

  const cancelSpec = await spec.next((m) => m.type === "match_canceled", 3000);
  assert.equal(cancelSpec.reason, "not_enough_players");

  // cannot start with only one waiting
  const one = await fetch(`${base}/api/start`, { method: "POST" });
  assert.equal(one.status, 409);
  const oneBody = (await one.json()) as AnyMsg;
  assert.equal(oneBody.code, "not_enough_players");

  // Carol joins again -> start again; close both during countdown -> cancel, no crash
  c.ws.send({ type: "join", name: "Carol" });
  await c.ws.next((m) => m.type === "queued");
  const start2 = await fetch(`${base}/api/start`, { method: "POST" });
  assert.equal(start2.status, 200);
  await c.ws.next((m) => m.type === "match_started");
  await d.ws.next((m) => m.type === "match_started");

  c.ws.close();
  d.ws.close();
  await spec.next((m) => m.type === "match_canceled", 3000);

  // server still healthy after abrupt disconnects
  await delay(150);
  const health = (await (await fetch(`${base}/healthz`)).json()) as AnyMsg;
  assert.equal(health.ok, true);
  spec.close();
});

test("MCP smoke: tools/list, join, rules, lazy match_started, act/observe, leave", async () => {
  const spec = await startSpectator();

  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  const client = new Client({ name: "test-mcp-client", version: "0.0.1" });
  await client.connect(transport);

  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["tank_act", "tank_guide", "tank_join", "tank_leave", "tank_observe", "tank_rules"]);

  // 完整 prompt 通过 MCP 标准能力自动下发：initialize instructions / prompt / resource
  const instructions = client.getInstructions();
  assert.equal(typeof instructions, "string");
  assert.ok(instructions!.includes("tank_join"), "server instructions should carry playbook");
  assert.ok(instructions!.includes("tank_act"), "server instructions should carry loop guidance");

  const prompts = await client.listPrompts();
  assert.ok(prompts.prompts.some((p) => p.name === "tank_playbook"), "prompt tank_playbook registered");
  const promptRes = await client.getPrompt({ name: "tank_playbook" });
  assert.ok(JSON.stringify(promptRes.messages).includes("tank_join"));

  const resourceRes = await client.readResource({ uri: "tank://playbook" });
  assert.ok(JSON.stringify(resourceRes.contents).includes("tank_act"));

  const guideRaw = await client.callTool({ name: "tank_guide", arguments: {} });
  const guideText = (guideRaw as any)?.content?.[0]?.text;
  assert.equal(typeof guideText, "string");
  assert.ok(guideText.includes("tank_act") && guideText.includes("15"));

  const parse = (res: any): AnyMsg => {
    const text = res?.content?.[0]?.text;
    assert.equal(typeof text, "string", `unexpected tool result: ${JSON.stringify(res)}`);
    return JSON.parse(text) as AnyMsg;
  };

  const rules = parse(await client.callTool({ name: "tank_rules", arguments: {} }));
  assert.equal(rules.rulesVersion, "1.0");
  assert.equal(rules.bullet.speed, 420);
  assert.equal(typeof rules.playbook, "string", "tank_rules also embeds playbook");
  assert.ok(String(rules.playbook).includes("tank_join"));

  const joined = parse(await client.callTool({ name: "tank_join", arguments: { name: "McpBot", model: "mcp-test" } }));
  assert.equal(joined.type, "queued");
  assert.equal(joined.position, 1);
  assert.equal(joined.name, "McpBot");

  // second agent over WS so we can start
  const w = await startAgent("WsPeer", "ws-test");
  assert.equal(w.queued.type, "queued");

  const started = await fetch(`${base}/api/start`, { method: "POST" });
  assert.equal(started.status, 200);
  await w.ws.next((m) => m.type === "match_started");

  // first MCP call after match start returns deferred match_started
  const actResult = parse(
    await client.callTool({
      name: "tank_act",
      arguments: { throttle: 0, turn: 0, turret: 90, fire: false, ttlMs: 1500 },
    }),
  );
  assert.equal(actResult.type, "match_started");
  assert.equal(actResult.seat, 0);
  assert.equal(actResult.rulesVersion, "1.0");
  assert.equal(Array.isArray(actResult.walls), true);
  assert.equal(typeof actResult.spawn.x, "number");

  // poll observe until playing state arrives
  let observed: AnyMsg = { type: "countdown" };
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    observed = parse(await client.callTool({ name: "tank_observe", arguments: {} }));
    if (observed.type === "state") break;
    await delay(200);
  }
  assert.equal(observed.type, "state", `expected state, got ${JSON.stringify(observed)}`);
  assert.equal(observed.phase, "playing");
  assert.equal(observed.me.seat, 0);
  assert.equal(observed.tanks.length, 1);
  assert.equal(observed.tanks[0].name, "WsPeer");

  // act returns state with command accepted
  const acted = parse(
    await client.callTool({
      name: "tank_act",
      arguments: { throttle: 1, turn: 0, turret: 45, fire: true, ttlMs: 1200 },
    }),
  );
  assert.ok(acted.type === "state" || acted.type === "error", `unexpected: ${JSON.stringify(acted)}`);
  if (acted.type === "error") assert.notEqual(acted.code, "invalid_command");

  // leave -> forfeit own tank -> WS peer receives match_end
  const left = parse(await client.callTool({ name: "tank_leave", arguments: {} }));
  assert.equal(left.type, "idle");
  const endW = await w.ws.next((m) => m.type === "match_end", 3000);
  assert.equal(endW.ranking.length, 2);
  assert.equal(endW.ranking[0].name, "WsPeer");
  await spec.next((m) => m.type === "match_end", 3000);

  // after leaving, the MCP session is idle (leaving forfeits the match and clears pending results)
  const after = parse(await client.callTool({ name: "tank_observe", arguments: {} }));
  assert.equal(after.type, "idle");

  await client.close();
  w.ws.close();
  spec.close();
});
