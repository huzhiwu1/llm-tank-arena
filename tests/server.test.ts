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

  has(pred: (m: AnyMsg) => boolean): boolean {
    return this.buffer.some(pred);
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
        const types = this.buffer.map((b) => b.type);
        reject(new Error(`timeout waiting for ws message; buffered types=${JSON.stringify(types)}`));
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

function assertReadyCheck(msg: AnyMsg, expected: { seat?: number; total?: number } = {}): void {
  assert.equal(msg.type, "ready_check");
  assert.equal(msg.phase, "preparing");
  assert.equal(msg.rulesVersion, "1.1");
  assert.equal(msg.rules.arena.width, 960);
  assert.equal(msg.rules.bullet.speed, 240);
  assert.equal(msg.rules.tank.fireCooldownMs, 1500);
  assert.equal(msg.rules.command.ttlMsDefault, 4000);
  assert.equal(msg.rules.command.ttlMsMax, 8000);
  assert.equal(msg.rules.silenceForfeit, false);
  assert.equal(msg.readyTimeoutMs, 30000);
  assert.equal(typeof msg.serverTimeMs, "number");
  assert.ok(msg.readyDeadlineAtMs > msg.serverTimeMs);
  assert.ok(Array.isArray(msg.walls) && msg.walls.length > 0);
  assert.equal(msg.walls.every((w: AnyMsg) => w.type === "steel" && w.hp === -1), true);
  assert.equal(Array.isArray(msg.wallGrid), true);
  assert.equal(msg.wallGrid.length, 16);
  assert.equal(msg.wallGrid.every((r: string) => typeof r === "string" && r.length === 16), true);
  assert.equal(typeof msg.spawn.x, "number");
  assert.equal(typeof msg.spawn.hullDeg, "number");
  assert.equal(typeof msg.briefing.objective, "string");
  assert.equal(typeof msg.briefing.controls, "string");
  assert.equal(typeof msg.briefing.rules, "string");
  assert.ok(msg.briefing.rules.includes("240 px/s"));
  assert.ok(msg.briefing.rules.includes("自伤"));
  assert.equal(typeof msg.briefing.timeAndInfo, "string");
  assert.equal(typeof msg.briefing.readyAction, "string");
  assert.ok(msg.briefing.controls.includes("1500ms"));
  if (expected.seat !== undefined) assert.equal(msg.seat, expected.seat);
  if (expected.total !== undefined) assert.equal(msg.total, expected.total);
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
  if (child) {
    child.kill("SIGTERM");
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => child!.once("exit", () => resolve(true))),
      delay(1500).then(() => false),
    ]);
    if (!exited) child.kill("SIGKILL");
  }
});

test("WS lifecycle: queue, duplicate name, start → ready_check → all ready → countdown → state → forfeit → rejoin", async () => {
  const rulesRes = await fetch(`${base}/api/rules`);
  assert.equal(rulesRes.status, 200);
  const rules = (await rulesRes.json()) as AnyMsg;
  assert.equal(rules.rulesVersion, "1.1");
  assert.equal(rules.arena.width, 960);
  assert.equal(rules.arena.cols, 16);
  assert.equal(rules.wall.indestructible, true);
  assert.equal(rules.wall.reflect, "specular");
  assert.equal(rules.bullet.speed, 240);
  assert.equal(rules.bullet.selfHitBeforeFirstBounce, false);
  assert.equal(rules.tank.fireCooldownMs, 1500);
  assert.equal(rules.command.ttlMsDefault, 4000);
  assert.equal(rules.command.ttlMsMax, 8000);
  assert.equal(rules.silenceForfeit, false);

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

  const b = await startAgent("Alice", "model-b");
  assert.equal(b.queued.type, "queued");
  assert.equal(b.queued.name, "Alice#2", "duplicate name should get #2 suffix");
  assert.equal(b.queued.position, 2);

  const lobby2 = await spec.next((m) => m.type === "lobby" && m.size === 2);
  assert.equal(lobby2.canStart, true);

  // click Start -> preparing phase (NOT started yet)
  spec.send({ type: "start" });

  const readyA = await a.ws.next((m) => m.type === "ready_check");
  const readyB = await b.ws.next((m) => m.type === "ready_check");
  assertReadyCheck(readyA, { seat: 0, total: 2 });
  assertReadyCheck(readyB, { seat: 1, total: 2 });
  assert.notEqual(readyA.name, undefined);
  assert.equal(readyA.players.length, 2);
  assert.equal(readyA.readyCount, 0);

  const readySpec0 = await spec.next((m) => m.type === "ready_update");
  assert.equal(readySpec0.phase, "preparing");
  assert.equal(readySpec0.readyCount, 0);
  assert.equal(readySpec0.total, 2);
  assert.equal(readySpec0.players.length, 2);
  assert.equal(readySpec0.players.every((p: AnyMsg) => p.ready === false), true);
  assert.ok(readySpec0.remainingMs > 0);

  // A confirms first: partial ready, no countdown yet
  a.ws.send({ type: "ready" });
  const ackA = await a.ws.next((m) => m.type === "ready_ack");
  assert.equal(ackA.seat, 0);
  assert.equal(ackA.readyCount, 1);
  assert.equal(ackA.total, 2);
  assert.equal(ackA.allReady, false);
  const readySpec1 = await spec.next((m) => m.type === "ready_update" && m.readyCount === 1);
  assert.equal(readySpec1.players[0].ready, true);
  assert.equal(readySpec1.players[1].ready, false);
  await delay(120);
  assert.equal(b.ws.has((m) => m.type === "match_started"), false, "must not start until everyone confirms");

  // B confirms: all ready -> microtask starts 3s countdown
  b.ws.send({ type: "ready" });
  const ackB = await b.ws.next((m) => m.type === "ready_ack" && m.seat === 1);
  assert.equal(ackB.readyCount, 2);
  assert.equal(ackB.total, 2);
  assert.equal(ackB.allReady, true);

  const matchedA = await a.ws.next((m) => m.type === "match_started");
  const matchedB = await b.ws.next((m) => m.type === "match_started");
  assert.equal(matchedA.phase, "countdown");
  assert.equal(matchedA.rulesVersion, "1.1");
  assert.equal(matchedA.players.length, 2);
  assert.equal(Array.isArray(matchedA.walls), true);
  assert.equal(matchedA.wallGrid.length, 16);
  assert.equal(typeof matchedA.spawn.x, "number");
  assert.ok(matchedA.startsInMs > 0 && matchedA.startsInMs <= 3000);
  assert.equal(typeof matchedA.serverTimeMs, "number");
  assert.equal(matchedA.seat, 0);
  assert.equal(matchedB.seat, 1);

  const specStart = await spec.next((m) => m.type === "match_started");
  assert.equal(specStart.phase, "countdown");
  assert.equal(specStart.players.length, 2);
  assert.equal(specStart.spawns.length, 2);
  assert.equal(Array.isArray(specStart.walls), true);

  // pre-command during countdown: response is countdown (with time info) or state
  a.ws.send({ type: "act", throttle: 0, turn: 0, turret: 90, fire: false, ttlMs: 1500 });
  const preA = await a.ws.next((m) => m.type === "countdown" || m.type === "state" || m.type === "error");
  assert.notEqual(preA.type, "error");
  if (preA.type === "countdown") {
    assert.equal(typeof preA.serverTimeMs, "number");
    assert.equal(typeof preA.startsInMs, "number");
  }

  // invalid command should return error and not kill the server
  a.ws.send({ type: "act", throttle: "bad" });
  const bad = await a.ws.next((m) => m.type === "error" || m.type === "state");
  assert.equal(bad.type, "error");
  assert.equal(bad.code, "invalid_command");

  const stateA = await a.ws.next((m) => m.type === "state", 7000);
  assert.equal(stateA.phase, "playing");
  assert.equal(stateA.rulesVersion, "1.1");
  assert.equal(stateA.me.seat, 0);
  assert.equal(stateA.me.name, "Alice");
  assert.equal(stateA.me.damage, 0);
  assert.equal(stateA.me.damageTaken, 0);
  assert.equal(stateA.me.kills, 0);
  assert.equal(typeof stateA.me.command.ttlRemainingMs, "number");
  assert.equal(typeof stateA.me.command.turretTargetDeg, "number");
  assert.equal(typeof stateA.me.sinceLastCommandMs, "number");
  assert.ok(stateA.me.sinceLastCommandMs >= 0);
  assert.equal(typeof stateA.serverTimeMs, "number");
  assert.equal(typeof stateA.time.serverTimeMs, "number");
  assert.equal(typeof stateA.time.lastTickAtMs, "number");
  assert.equal(stateA.time.tick, stateA.tick);
  assert.ok(Math.abs(stateA.time.tickMs - 1000 / 30) < 1e-6);
  assert.equal(typeof stateA.elapsedMs, "number");
  assert.equal(stateA.wallGrid.length, 16);
  assert.equal(stateA.tanks.length, 1);
  assert.equal(stateA.tanks[0].seat, 1);
  assert.equal(typeof stateA.tanks[0].damageTaken, "number");
  assert.equal(typeof stateA.tanks[0].command.ttlRemainingMs, "number");
  assert.equal(Array.isArray(stateA.bullets), true);
  assert.equal(Array.isArray(stateA.events), true);
  assert.ok(stateA.remainingMs <= 90000 && stateA.remainingMs > 0);

  const stateB = await b.ws.next((m) => m.type === "state", 7000);
  assert.equal(stateB.me.seat, 1);
  assert.equal(stateB.me.name, "Alice#2");

  const specState = await spec.next((m) => m.type === "spectate_state", 7000);
  assert.equal(specState.tanks.length, 2);
  assert.equal(specState.phase, "playing");
  assert.equal(typeof specState.serverTimeMs, "number");
  assert.equal(specState.wallGrid.length, 16);

  // B disconnects mid-match -> forfeit -> match_end, A is sole non-forfeited -> winner
  b.ws.close();
  const endA = await a.ws.next((m) => m.type === "match_end", 4000);
  assert.equal(endA.reason, "forfeit");
  assert.equal(endA.ranking.length, 2);
  assert.equal(endA.ranking[0].seat, 0);
  assert.equal(endA.ranking[0].rank, 1);
  assert.equal(endA.ranking[0].name, "Alice");
  assert.equal(typeof endA.durationMs, "number");
  assert.ok(endA.durationMs < 10000, "durationMs only counts playing ticks");
  assert.equal(typeof endA.endedAtMs, "number");
  assert.equal(typeof endA.ranking[1].damageTaken, "number");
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
  a.ws.send({ type: "leave" });
  await a.ws.next((m) => m.type === "idle");

  const lobbyEmpty = await spec.next((m) => m.type === "lobby" && m.size === 0);
  assert.equal(lobbyEmpty.canStart, false);
  spec.close();
  a.ws.close();
});

test("preparing: HTTP manual start, leave during preparing cancels + requeues; countdown cancel on close", async () => {
  const spec = await startSpectator();
  const c = await startAgent("Carol");
  const d = await startAgent("Dave");
  assert.equal(c.queued.type, "queued");
  assert.equal(d.queued.type, "queued");

  const startRes = await fetch(`${base}/api/start`, { method: "POST" });
  assert.equal(startRes.status, 200);
  const started = (await startRes.json()) as AnyMsg;
  assert.equal(started.ok, true);

  // second start while preparing/running -> 409 match_running
  const again = await fetch(`${base}/api/start`, { method: "POST" });
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as AnyMsg).code, "match_running");

  const readyC = await c.ws.next((m) => m.type === "ready_check");
  const readyD = await d.ws.next((m) => m.type === "ready_check");
  assertReadyCheck(readyC, { seat: 0, total: 2 });
  assertReadyCheck(readyD, { seat: 1, total: 2 });
  const specReady = await spec.next((m) => m.type === "ready_update");
  assert.equal(specReady.readyCount, 0);
  assert.equal(specReady.total, 2);

  // Carol leaves during preparing -> only 1 non-forfeited -> cancel + Dave requeued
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
  assert.equal(((await one.json()) as AnyMsg).code, "not_enough_players");

  // Carol joins again -> HTTP start -> both ready -> countdown
  c.ws.send({ type: "join", name: "Carol" });
  await c.ws.next((m) => m.type === "queued");
  const start2 = await fetch(`${base}/api/start`, { method: "POST" });
  assert.equal(start2.status, 200);
  await c.ws.next((m) => m.type === "ready_check");
  await d.ws.next((m) => m.type === "ready_check");

  c.ws.send({ type: "ready" });
  await c.ws.next((m) => m.type === "ready_ack");
  d.ws.send({ type: "ready" });
  await d.ws.next((m) => m.type === "ready_ack" && m.allReady === true);
  await c.ws.next((m) => m.type === "match_started");
  await d.ws.next((m) => m.type === "match_started");

  // close both during 3s countdown -> cancel, no crash
  c.ws.close();
  d.ws.close();
  await spec.next((m) => m.type === "match_canceled", 3000);

  await delay(150);
  const health = (await (await fetch(`${base}/healthz`)).json()) as AnyMsg;
  assert.equal(health.ok, true);
  spec.close();
});

test("MCP smoke: prompt/rules, join → ready_check → tank_ready → countdown → state with time/damage info", async () => {
  const spec = await startSpectator();

  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  const client = new Client({ name: "test-mcp-client", version: "0.0.1" });
  await client.connect(transport);

  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "tank_act",
    "tank_guide",
    "tank_join",
    "tank_leave",
    "tank_observe",
    "tank_ready",
    "tank_rules",
  ]);

  const instructions = client.getInstructions();
  assert.equal(typeof instructions, "string");
  assert.ok(instructions!.includes("tank_join"));
  assert.ok(instructions!.includes("tank_ready"));

  const prompts = await client.listPrompts();
  assert.ok(prompts.prompts.some((p) => p.name === "tank_playbook"));
  const promptRes = await client.getPrompt({ name: "tank_playbook" });
  assert.ok(JSON.stringify(promptRes.messages).includes("tank_join"));

  const resourceRes = await client.readResource({ uri: "tank://playbook" });
  assert.ok(JSON.stringify(resourceRes.contents).includes("tank_act"));

  const guideRaw = await client.callTool({ name: "tank_guide", arguments: {} });
  const guideText = (guideRaw as any)?.content?.[0]?.text;
  assert.equal(typeof guideText, "string");
  assert.ok(guideText.includes("tank_act") && guideText.includes("tank_ready"));

  const parse = (res: any): AnyMsg => {
    const text = res?.content?.[0]?.text;
    assert.equal(typeof text, "string", `unexpected tool result: ${JSON.stringify(res)}`);
    return JSON.parse(text) as AnyMsg;
  };

  const rules = parse(await client.callTool({ name: "tank_rules", arguments: {} }));
  assert.equal(rules.rulesVersion, "1.1");
  assert.equal(rules.bullet.speed, 240);
  assert.equal(rules.tank.fireCooldownMs, 1500);
  assert.equal(typeof rules.playbook, "string");
  assert.ok(String(rules.playbook).includes("tank_ready"));
  assert.ok(String(rules.playbook).includes("sinceLastCommandMs"));

  const joined = parse(await client.callTool({ name: "tank_join", arguments: { name: "McpBot", model: "mcp-test" } }));
  assert.equal(joined.type, "queued");
  assert.equal(joined.position, 1);

  const w = await startAgent("WsPeer", "ws-test");
  assert.equal(w.queued.type, "queued");

  const started = await fetch(`${base}/api/start`, { method: "POST" });
  assert.equal(started.status, 200);
  const wsReadyCheck = await w.ws.next((m) => m.type === "ready_check");
  assertReadyCheck(wsReadyCheck, { seat: 1, total: 2 });

  // MCP first call after Start: ready_check (map/spawn/rules/time briefing)
  const mcpCheck = parse(await client.callTool({ name: "tank_observe", arguments: {} }));
  assertReadyCheck(mcpCheck, { seat: 0, total: 2 });

  // MCP confirms ready first
  const mcpAck = parse(await client.callTool({ name: "tank_ready", arguments: {} }));
  assert.equal(mcpAck.type, "ready_ack");
  assert.equal(mcpAck.seat, 0);
  assert.equal(mcpAck.readyCount, 1);
  assert.equal(mcpAck.total, 2);
  assert.equal(mcpAck.allReady, false);

  // WS peer confirms ready -> all ready -> countdown
  w.ws.send({ type: "ready" });
  const wsAck = await w.ws.next((m) => m.type === "ready_ack" && m.seat === 1);
  assert.equal(wsAck.allReady, true);
  await w.ws.next((m) => m.type === "match_started");
  await spec.next((m) => m.type === "match_started");

  // MCP next call returns deferred match_started (countdown)
  const mcpStarted = parse(await client.callTool({ name: "tank_observe", arguments: {} }));
  assert.equal(mcpStarted.type, "match_started");
  assert.equal(mcpStarted.phase, "countdown");
  assert.equal(mcpStarted.seat, 0);
  assert.equal(mcpStarted.wallGrid.length, 16);
  assert.equal(mcpStarted.rulesVersion, "1.1");

  // Poll until playing state arrives (3s countdown)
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
  assert.equal(observed.me.damage, 0);
  assert.equal(observed.me.damageTaken, 0);
  assert.equal(typeof observed.me.command.ttlRemainingMs, "number");
  assert.equal(typeof observed.me.sinceLastCommandMs, "number");
  assert.equal(typeof observed.serverTimeMs, "number");
  assert.equal(typeof observed.time.lastTickAtMs, "number");
  assert.equal(observed.time.silenceForfeit, false);
  assert.equal(observed.wallGrid.length, 16);
  assert.equal(observed.tanks.length, 1);
  assert.equal(observed.tanks[0].name, "WsPeer");
  assert.equal(typeof observed.tanks[0].damageTaken, "number");

  // act returns state with command accepted
  const acted = parse(
    await client.callTool({
      name: "tank_act",
      arguments: { throttle: 1, turn: 0, turret: 45, fire: true, ttlMs: 4000 },
    }),
  );
  assert.equal(acted.type, "state");
  assert.equal(acted.me.command.fire, true);
  assert.ok(acted.me.command.ttlRemainingMs > 0 && acted.me.command.ttlRemainingMs <= 4000);

  // leave -> forfeit own tank -> WS peer receives match_end
  const left = parse(await client.callTool({ name: "tank_leave", arguments: {} }));
  assert.equal(left.type, "idle");
  const endW = await w.ws.next((m) => m.type === "match_end", 3000);
  assert.equal(endW.ranking.length, 2);
  assert.equal(endW.ranking[0].name, "WsPeer");
  await spec.next((m) => m.type === "match_end", 3000);

  const after = parse(await client.callTool({ name: "tank_observe", arguments: {} }));
  assert.equal(after.type, "idle");

  await client.close();
  w.ws.close();
  spec.close();
});
