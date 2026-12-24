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
  private constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (data) => {
      let msg: AnyMsg;
      try { msg = JSON.parse(String(data)); } catch { return; }
      const idx = this.waiters.findIndex((w) => w.pred(msg));
      if (idx >= 0) { const w = this.waiters.splice(idx, 1)[0]!; w.resolve(msg); }
      else this.buffer.push(msg);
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
  send(msg: AnyMsg): void { this.ws.send(JSON.stringify(msg)); }
  has(pred: (m: AnyMsg) => boolean): boolean { return this.buffer.some(pred); }
  next(pred: (m: AnyMsg) => boolean, timeoutMs = 6000): Promise<AnyMsg> {
    const where = (new Error().stack ?? "").split("\n").slice(2, 4).join(" | ");
    const idx = this.buffer.findIndex(pred);
    if (idx >= 0) return Promise.resolve(this.buffer.splice(idx, 1)[0]!);
    return new Promise<AnyMsg>((resolve, reject) => {
      const waiter = { pred, resolve: (m: AnyMsg) => { clearTimeout(timer); resolve(m); } };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`timeout waiting ws msg; buffered types=${JSON.stringify(this.buffer.map((b) => b.type).slice(-8))}; where=${where}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
  close(): void { try { this.ws.close(); } catch { /* ignore */ } }
}

let child: ChildProcess | null = null;
let port = 0;
let base = "";
let wsBase = "";

async function waitHealth(timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const res = await fetch(`${base}/healthz`); if (res.ok) return; } catch { /* retry */ }
    await delay(80);
  }
  throw new Error("server did not become healthy");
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
function assertReadyCheck(msg: AnyMsg, total = 2): void {
  assert.equal(msg.type, "ready_check");
  assert.equal(msg.rulesVersion, "1.4");
  assert.equal(msg.round, 1);
  assert.equal(msg.totalRounds, 3);
  assert.equal(msg.rules.maxRounds, 3);
  assert.equal(msg.rules.intermissionMs, 220); // test env override
  assert.equal(msg.rules.roundMs, 1600);
  assert.equal(msg.rules.plan.totalMaxMs, 120000);
  assert.equal(msg.rules.plan.queueMaxMs, 240000);
  assert.equal(msg.rules.plan.queueMaxSteps, 48);
  assert.equal(msg.rules.plan.reactionMaxMs, 2000);
  assert.equal(msg.rules.bullet.speed, 180);
  assert.equal(msg.rules.bullet.maxDistancePx, 720);
  assert.equal(msg.rules.tank.fireCooldownMs, 1500);
  assert.equal(msg.rules.silenceForfeit, false);
  assert.equal(msg.wallGrid.length, 16);
  assert.equal(msg.players.length, total);
  assert.equal(typeof msg.briefing.plan, "string");
  assert.ok(msg.briefing.plan.includes("tank_plan"));
  assert.ok(msg.briefing.plan.includes("reaction"));
  assert.ok(msg.briefing.plan.includes("append"));
  assert.ok(msg.briefing.calculators.includes("pilot_calc"));
  assert.ok(msg.briefing.objective.includes("三局"));
  assert.equal(typeof msg.spawn.x, "number");
  assert.ok(msg.serverTimeMs > 0 && msg.readyDeadlineAtMs > msg.serverTimeMs);
}

before(async () => {
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["src/server/index.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      TANK_ROUND_MS: "1600",
      TANK_INTERMISSION_MS: "220",
      TANK_COUNTDOWN_MS: "350",
    },
    stdio: ["ignore", "pipe", "pipe"],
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

const sampleStep = { durationMs: 400, throttle: 0, turn: 0, turret: 45, fire: false };

test("WS full 3-round match: ready → plan replace/append/reaction → round_end/intermission → match_end totals", async () => {
  const rulesRes = await fetch(`${base}/api/rules`);
  assert.equal(rulesRes.status, 200);
  const rules = (await rulesRes.json()) as AnyMsg;
  assert.equal(rules.rulesVersion, "1.4");
  assert.equal(rules.maxRounds, 3);
  assert.equal(rules.plan.reactionMaxSteps, 2);
  assert.equal(rules.plan.stepMaxMs, 8000);
  assert.equal(rules.plan.totalMaxMs, 120000);
  assert.equal(rules.plan.queueMaxSteps, 48);
  assert.equal(rules.plan.queueMaxMs, 240000);
  assert.equal(rules.bullet.speed, 180);

  const health = (await (await fetch(`${base}/healthz`)).json()) as AnyMsg;
  assert.equal(health.ok, true);
  assert.equal(health.totalRounds, 3);

  const spec = await startSpectator();
  const a = await startAgent("Alice", "model-a");
  const b = await startAgent("Alice", "model-b");
  assert.equal(a.queued.position, 1);
  assert.equal(b.queued.name, "Alice#2");
  await spec.next((m) => m.type === "lobby" && m.size === 2);

  spec.send({ type: "start" });
  const readyA = await a.ws.next((m) => m.type === "ready_check");
  const readyB = await b.ws.next((m) => m.type === "ready_check");
  assertReadyCheck(readyA, 2);
  assertReadyCheck(readyB, 2);
  assert.equal(readyA.seat, 0);
  assert.equal(readyB.seat, 1);

  // Opening plans are submitted during preparing (before/after ready); countdown waits for all ready + all planned.
  a.ws.send({ type: "plan", round: 1, seed: readyA.seed, steps: [{ ...sampleStep, durationMs: 9000 }], note: "round1 opening" });
  const prepPlanA = await a.ws.next((m) => m.type === "ready_waiting" && m.planAck);
  assert.equal(prepPlanA.planAck.accepted, true);
  assert.equal(prepPlanA.planAck.mode, "replace");
  assert.equal(prepPlanA.planAck.appliedRound, 1);
  assert.equal(prepPlanA.planAck.appliedSeed, readyA.seed);
  assert.equal(prepPlanA.planAck.note, "round1 opening");
  b.ws.send({ type: "plan", round: 1, seed: readyB.seed, steps: [{ durationMs: 9000, throttle: 0, turn: 0.2, turret: 45, fire: false }] });
  const prepPlanB = await b.ws.next((m) => m.type === "ready_waiting" && m.planAck);
  assert.equal(prepPlanB.planAck.accepted, true);

  a.ws.send({ type: "ready" });
  const ackA = await a.ws.next((m) => m.type === "ready_ack");
  assert.equal(ackA.allReady, false);
  b.ws.send({ type: "ready" });
  const ackB = await b.ws.next((m) => m.type === "ready_ack");
  assert.equal(ackB.allReady, true);
  assert.equal(ackB.allPlanned, true);
  const startedA = await a.ws.next((m) => m.type === "match_started");
  const startedB = await b.ws.next((m) => m.type === "match_started");
  assert.equal(startedA.round, 1);
  assert.equal(startedA.totalRounds, 3);
  assert.equal(startedA.wallGrid.length, 16);
  assert.ok(startedA.startsInMs > 0 && startedA.startsInMs <= 3000);
  assert.equal(startedB.round, 1);
  const specStart = await spec.next((m) => m.type === "match_started");
  assert.equal(specStart.round, 1);
  assert.equal(specStart.totalRounds, 3);
  assert.equal(specStart.players.length, 2);

  // During countdown: reaction+plan (immediate reaction + follow-up plan)
  a.ws.send({
    type: "plan",
    reaction: [{ durationMs: 150, throttle: -1, turn: 0, turret: 200, fire: false }],
    steps: [{ durationMs: 250, throttle: 1, turn: 0.5, turret: 200, fire: false }],
    note: "react+plan",
  });
  const reactResp = await a.ws.next((m) => (m.type === "countdown" || m.type === "state") && m.planAck);
  assert.equal(reactResp.planAck.mode, "reaction+plan");
  assert.equal(reactResp.planAck.reaction.steps, 1);
  assert.equal(reactResp.planAck.preempted, true);
  assert.ok(reactResp.planAck.planStartsInMs > 0);
  assert.equal(reactResp.planAck.discardedRemainingMs >= 0, true);

  // append queues after currently executing plan (B's prepared plan is still running: 9s)
  b.ws.send({ type: "plan", mode: "append", steps: [{ durationMs: 300, throttle: 0, turn: -0.4, turret: 180, fire: false }], note: "append tail" });
  const appendResp = await b.ws.next((m) => (m.type === "state" || m.type === "countdown") && m.planAck);
  assert.equal(appendResp.planAck.mode, "append");
  assert.equal(appendResp.planAck.queued, true);
  assert.ok(appendResp.planAck.startsInMs > 0);
  assert.equal(appendResp.planAck.stepsRemaining, 2);

  // append incompatible with reaction
  a.ws.send({ type: "plan", mode: "append", reaction: [{ durationMs: 150, throttle: 0, turn: 0, turret: 0, fire: false }], steps: [{ durationMs: 200, throttle: 0, turn: 0, turret: 0, fire: false }] });
  const badReactAppend = await a.ws.next((m) => m.type === "error");
  assert.equal(badReactAppend.code, "invalid_plan");

  // invalid plan: missing turret AND track
  a.ws.send({ type: "plan", steps: [{ durationMs: 300, throttle: 0, turn: 0 }] });
  const badPlan = await a.ws.next((m) => m.type === "error");
  assert.equal(badPlan.code, "invalid_plan");

  // invalid plan: submit over max duration
  a.ws.send({ type: "plan", steps: Array.from({ length: 16 }, () => ({ ...sampleStep, durationMs: 8000 })) });
  const tooLong = await a.ws.next((m) => m.type === "error");
  assert.equal(tooLong.code, "plan_too_long");

  // first playing state
  const st1 = await a.ws.next((m) => m.type === "state" && m.round === 1, 4000);
  assert.equal(st1.totalRounds, 3);
  assert.equal(st1.wallGrid.length, 16);
  assert.equal(st1.scores.length, 2);
  assert.equal(st1.me.plan !== null, true);
  assert.equal(typeof st1.me.plan.planRemainingMs, "number");
  assert.equal(typeof st1.time.remainingMs, "number");
  assert.equal(st1.time.round, 1);
  assert.equal(typeof st1.me.damageTaken, "number");
  assert.equal(typeof st1.me.sinceLastCommandMs, "number");
  assert.equal(st1.rulesVersion, "1.4");

  // B sends a quick single-step plan during play too
  b.ws.send({ type: "plan", steps: [{ durationMs: 9000, throttle: 1, turn: 0, turret: 225, fire: false }] });
  const bState = await b.ws.next((m) => m.type === "state" && m.round === 1 && m.me?.plan !== null, 4000);
  assert.equal(bState.me.plan !== null, true);

  // Round 1 timeout → round_end + intermission → round 2 new map
  const r1 = await a.ws.next((m) => m.type === "round_end" && m.round === 1, 5000);
  assert.equal(r1.totalRounds, 3);
  assert.equal(r1.reason, "timeout");
  assert.equal(r1.ranking.length, 2);
  assert.equal(r1.ranking[0].points, 1);
  assert.equal(r1.ranking[1].points, 0);
  assert.deepEqual(r1.scores.map((s: AnyMsg) => s.points).sort(), [0, 1]);
  assert.ok(r1.nextRound, "round_end carries nextRound preview map/seed/spawns");
  assert.equal(r1.nextRound.round, 2);
  // Inter-round planning: submit next-round plans during intermission using nextRound preview
  a.ws.send({ type: "plan", round: 2, seed: r1.nextRound.seed, steps: [{ durationMs: 9000, throttle: 0, turn: 0.3, turret: 180, fire: false }], note: "r2" });
  const interA = await a.ws.next((m) => m.type === "intermission" && m.planAck);
  assert.equal(interA.planAck.appliedRound, 2);
  assert.equal(interA.planAck.preparedForNextRound, true);
  assert.ok(interA.nextRound && interA.nextRound.seed === r1.nextRound.seed);
  b.ws.send({ type: "plan", round: 2, seed: r1.nextRound.seed, steps: [{ durationMs: 9000, throttle: 0, turn: -0.3, turret: 0, fire: false }], note: "b2" });
  await b.ws.next((m) => m.type === "intermission" && m.planAck);
  await spec.next((m) => m.type === "round_end" && m.round === 1, 5000);
  const specInter = await spec.next((m) => m.type === "match_started" && m.round === 2, 4000);
  assert.equal(specInter.round, 2);

  const start2 = await a.ws.next((m) => m.type === "match_started" && m.round === 2, 4000);
  assert.equal(start2.totalRounds, 3);
  assert.equal(start2.scores.length, 2);
  await b.ws.next((m) => m.type === "match_started" && m.round === 2, 4000);
  const st2 = await a.ws.next((m) => m.type === "state" && m.round === 2 && m.me?.plan?.note === "r2", 4000);
  assert.equal(st2.me.plan.note, "r2");
  await b.ws.next((m) => m.type === "state" && m.round === 2 && m.me?.plan !== null, 4000);

  const r2 = await a.ws.next((m) => m.type === "round_end" && m.round === 2, 5000);
  assert.equal(r2.round, 2);
  assert.equal(r2.ranking.length, 2);
  assert.ok(r2.nextRound && r2.nextRound.round === 3);
  a.ws.send({ type: "plan", round: 3, seed: r2.nextRound.seed, steps: [{ durationMs: 9000, throttle: 0, turn: 0, turret: 90, fire: false }] });
  await a.ws.next((m) => m.type === "intermission" && m.planAck);
  b.ws.send({ type: "plan", round: 3, seed: r2.nextRound.seed, steps: [{ durationMs: 9000, throttle: 0, turn: 0, turret: 270, fire: false }] });
  await b.ws.next((m) => m.type === "intermission" && m.planAck);
  const start3 = await a.ws.next((m) => m.type === "match_started" && m.round === 3, 4000);
  assert.equal(start3.round, 3);
  await b.ws.next((m) => m.type === "match_started" && m.round === 3, 4000);
  await a.ws.next((m) => m.type === "state" && m.round === 3 && m.me?.plan !== null, 4000);
  await b.ws.next((m) => m.type === "state" && m.round === 3 && m.me?.plan !== null, 4000);

  const endA = await a.ws.next((m) => m.type === "match_end", 5000);
  const endB = await b.ws.next((m) => m.type === "match_end", 5000);
  assert.equal(endA.reason, "timeout");
  assert.equal(endA.totalRounds, 3);
  assert.equal(endA.rounds.length, 3);
  assert.equal(endA.ranking.length, 2);
  assert.equal(endA.ranking[0].rank, 1);
  assert.ok(endA.ranking[0].points >= 2, `winner points ${endA.ranking[0].points}`);
  assert.equal(endA.ranking[0].points + endA.ranking[1].points, 3, "each round 1/0 points, 3 rounds");
  assert.equal(typeof endA.ranking[0].damage, "number");
  assert.equal(typeof endA.ranking[0].damageTaken, "number");
  assert.equal(typeof endA.ranking[0].survivedMs, "number");
  assert.equal(endA.durationMs > 0 && endA.durationMs < 9000, true);
  assert.equal(endA.rounds.every((r: AnyMsg) => r.type === "round_end"), true);
  const specEnd = await spec.next((m) => m.type === "match_end", 5000);
  assert.equal(specEnd.matchId, endA.matchId);
  await spec.next((m) => m.type === "lobby" && m.active === null, 2000);
  spec.close();
  a.ws.close();
  b.ws.close();
});

test("preparing leave cancels+requeues; countdown disconnect ends match as forfeit", async () => {
  const spec = await startSpectator();
  const c = await startAgent("Carol");
  const d = await startAgent("Dave");
  const start = await fetch(`${base}/api/start`, { method: "POST" });
  assert.equal(start.status, 200);
  const again = await fetch(`${base}/api/start`, { method: "POST" });
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as AnyMsg).code, "match_running");
  assertReadyCheck(await c.ws.next((m) => m.type === "ready_check"), 2);
  assertReadyCheck(await d.ws.next((m) => m.type === "ready_check"), 2);

  c.ws.send({ type: "leave" });
  await c.ws.next((m) => m.type === "idle");
  const cancelD = await d.ws.next((m) => m.type === "match_canceled", 3000);
  assert.equal(cancelD.reason, "not_enough_players");
  const requeuedD = await d.ws.next((m) => m.type === "queued", 3000);
  assert.equal(requeuedD.name, "Dave");
  assert.equal(requeuedD.queueSize, 1);
  assert.equal((await fetch(`${base}/api/start`, { method: "POST" })).status, 409);

  c.ws.send({ type: "join", name: "Carol" });
  await c.ws.next((m) => m.type === "queued");
  assert.equal((await fetch(`${base}/api/start`, { method: "POST" })).status, 200);
  const readyC2 = await c.ws.next((m) => m.type === "ready_check");
  const readyD2 = await d.ws.next((m) => m.type === "ready_check");
  c.ws.send({ type: "plan", round: 1, seed: readyC2.seed, steps: [sampleStep] });
  await c.ws.next((m) => m.type === "ready_waiting" && m.planAck);
  d.ws.send({ type: "plan", round: 1, seed: readyD2.seed, steps: [sampleStep] });
  await d.ws.next((m) => m.type === "ready_waiting" && m.planAck);
  c.ws.send({ type: "ready" });
  await c.ws.next((m) => m.type === "ready_ack");
  d.ws.send({ type: "ready" });
  await d.ws.next((m) => m.type === "ready_ack" && m.allReady === true);
  await c.ws.next((m) => m.type === "match_started");
  await d.ws.next((m) => m.type === "match_started");

  // D disconnects during countdown → whole match ends as forfeit; C is rank 1
  d.ws.close();
  const endC = await c.ws.next((m) => m.type === "match_end", 4000);
  assert.equal(endC.reason, "forfeit");
  assert.equal(endC.ranking.length, 2);
  assert.equal(endC.ranking.find((r: AnyMsg) => r.name === "Carol").rank, 1);
  assert.equal(endC.ranking.find((r: AnyMsg) => r.name === "Dave").rank, 2);
  assert.equal(endC.ranking.find((r: AnyMsg) => r.name === "Dave").forfeited, true);
  await spec.next((m) => m.type === "match_end", 3000);
  c.ws.send({ type: "join", name: "Carol" });
  const requeued = await c.ws.next((m) => m.type === "queued");
  assert.equal(requeued.type, "queued");
  c.ws.close();
  spec.close();
});

test("MCP smoke: playbook/rules/tank_plan reaction+append, 3-round result delivery, leave", async () => {
  const spec = await startSpectator();
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  const client = new Client({ name: "test-mcp-client", version: "0.0.1" });
  await client.connect(transport);

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), [
    "tank_act", "tank_feedback", "tank_guide", "tank_join", "tank_leave", "tank_observe", "tank_plan", "tank_ready", "tank_rules", "tank_wait",
  ]);
  const instructions = client.getInstructions();
  assert.ok(instructions && instructions.includes("tank_plan"));
  assert.ok(instructions.includes("reaction"));
  assert.ok(instructions.includes("pilot_calc"));
  const prompts = await client.listPrompts();
  assert.ok(prompts.prompts.some((p) => p.name === "tank_playbook"));
  const promptRes = await client.getPrompt({ name: "tank_playbook" });
  assert.ok(JSON.stringify(promptRes.messages).includes("tank_plan"));
  const resourceRes = await client.readResource({ uri: "tank://playbook" });
  assert.ok(JSON.stringify(resourceRes.contents).includes("tank_plan"));
  const guideText = (await client.callTool({ name: "tank_guide", arguments: {} }) as any).content[0].text;
  assert.ok(String(guideText).includes("tank_plan"));

  const parse = (res: any): AnyMsg => {
    const text = res?.content?.[0]?.text;
    assert.equal(typeof text, "string", `unexpected tool result: ${JSON.stringify(res)}`);
    return JSON.parse(text) as AnyMsg;
  };
  const rules = parse(await client.callTool({ name: "tank_rules", arguments: {} }));
  assert.equal(rules.rulesVersion, "1.4");
  assert.equal(rules.plan.totalMaxMs, 120000);
  assert.equal(rules.plan.queueMaxMs, 240000);
  assert.equal(rules.maxRounds, 3);
  assert.ok(String(rules.playbook).includes("tank_plan"));
  assert.ok(String(rules.playbook).includes("reaction"));

  const joined = parse(await client.callTool({ name: "tank_join", arguments: { name: "McpBot", model: "mcp-test" } }));
  assert.equal(joined.type, "queued");
  const w = await startAgent("WsPeer", "ws-test");
  assert.equal((await fetch(`${base}/api/start`, { method: "POST" })).status, 200);
  const wsReady = await w.ws.next((m) => m.type === "ready_check");
  assertReadyCheck(wsReady, 2);
  const mcpReady = parse(await client.callTool({ name: "tank_observe", arguments: {} }));
  assertReadyCheck(mcpReady, 2);
  // opening plans during preparing (gate: all ready + all planned before countdown)
  w.ws.send({ type: "plan", round: 1, seed: wsReady.seed, steps: [{ durationMs: 9000, throttle: 0, turn: 0.1, turret: 0, fire: false }] });
  await w.ws.next((m) => m.type === "ready_waiting" && m.planAck);
  const mcpPrepPlan = parse(await client.callTool({ name: "tank_plan", arguments: { round: 1, seed: mcpReady.seed, steps: [{ durationMs: 2000, throttle: 0, turn: 0, track: 1, fire: "los" }] } }));
  assert.equal(mcpPrepPlan.planAck.accepted, true);
  assert.equal(mcpPrepPlan.planAck.appliedRound, 1);

  const ack = parse(await client.callTool({ name: "tank_ready", arguments: {} }));
  assert.equal(ack.type, "ready_ack");
  w.ws.send({ type: "ready" });
  await w.ws.next((m) => m.type === "ready_ack" && m.allReady === true);
  await w.ws.next((m) => m.type === "match_started");
  await spec.next((m) => m.type === "match_started");

  // MCP first plan during countdown: reaction + steps
  const plan1 = parse(await client.callTool({
    name: "tank_plan",
    arguments: {
      reaction: [{ durationMs: 150, throttle: 0, turn: 0.5, turret: 225, fire: false }],
      steps: [{ durationMs: 2500, throttle: 1, turn: 0, turret: 225, fire: false }],
      note: "mcp reaction+plan",
    },
  }));
  assert.equal(plan1.planAck.accepted, true);
  assert.equal(plan1.planAck.mode, "reaction+plan");
  assert.equal(plan1.planAck.planStartsInMs > 0, true);
  const plan2 = parse(await client.callTool({
    name: "tank_plan",
    arguments: {
      mode: "append",
      steps: [{ durationMs: 2000, throttle: 0, turn: -0.5, turret: 45, fire: false }],
      note: "mcp append",
    },
  }));
  assert.equal(plan2.planAck.mode, "append");
  assert.ok(plan2.planAck.startsInMs > 0);
  assert.equal(plan2.planAck.stepsRemaining >= 2, true);

  // Poll until final match_end; must see round_end, round2 match_started, round_end, round3 match_started
  const seen: string[] = [];
  let end: AnyMsg | null = null;
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const msg = parse(await client.callTool({ name: "tank_observe", arguments: {} }));
    if (["round_end", "match_started", "intermission", "match_end"].includes(msg.type)) {
      seen.push(msg.type + (msg.round ? `:${msg.round}` : ""));
    }
    if (msg.type === "round_end") {
      assert.equal(msg.ranking.length, 2);
      if (msg.nextRound) {
        // WS peer also pre-submits its next-round plan during intermission
        await w.ws.next((m) => m.type === "round_end" && m.round === msg.round, 3000);
        w.ws.send({ type: "plan", round: msg.nextRound.round, seed: msg.nextRound.seed, steps: [{ durationMs: 9000, throttle: 0, turn: -0.2, turret: 90, fire: false }] });
        const wPrep = await w.ws.next((m) => m.type === "intermission" && m.planAck, 3000);
        assert.equal(wPrep.planAck.accepted, true);
      }
    }
    if (msg.type === "match_started" && msg.round > 1) {
      // submit a small plan for the new round (if not already prepared during intermission)
      await client.callTool({ name: "tank_plan", arguments: { steps: [{ durationMs: 9000, throttle: 0, turn: 0.2 * msg.round, turret: 180, fire: false }] } });
    }
    if (msg.type === "intermission" && msg.nextRound && !msg.preparedPlan) {
      // inter-round preparation: pre-submit next round plan with nextRound preview
      const prep = parse(await client.callTool({
        name: "tank_plan",
        arguments: { round: msg.nextRound.round, seed: msg.nextRound.seed, steps: [{ durationMs: 9000, throttle: 0, turn: 0.2 * msg.nextRound.round, turret: 180, fire: false }] },
      }));
      assert.equal(prep.planAck.accepted, true);
      assert.equal(prep.planAck.preparedForNextRound, true);
    }
    if (msg.type === "match_end") { end = msg; break; }
    await delay(120);
  }
  assert.ok(end, `match_end not observed; seen=${JSON.stringify(seen)}`);
  assert.equal(end!.totalRounds, 3);
  assert.equal(end!.rounds.length, 3);
  assert.equal(end!.ranking.length, 2);
  assert.equal(typeof end!.ranking[0].points, "number");
  assert.ok(seen.some((s) => s.startsWith("round_end:1")));
  assert.ok(seen.some((s) => s.startsWith("round_end:2")));
  assert.ok(seen.some((s) => s === "match_started:2"));
  assert.ok(seen.some((s) => s === "match_started:3"));
  await spec.next((m) => m.type === "match_end", 3000);

  const idle = parse(await client.callTool({ name: "tank_leave", arguments: {} }));
  assert.equal(idle.type, "idle");
  await client.close();
  w.ws.close();
  spec.close();
});
