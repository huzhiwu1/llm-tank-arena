#!/usr/bin/env node
// Node 24 sample agent for LLM Tank Arena — built-in WebSocket, zero npm dependencies.
//
// Run:  node agents/ws_agent.mjs
// Env:  TANK_WS (default ws://127.0.0.1:3000/ws), AGENT_NAME (NodeBot), AGENT_MODEL (node-sample),
//       REJOIN=1 to auto re-join the queue after match_end (default: print result and exit 0).
// Args: --ws=... --name=... --model=... override the env vars.

const arg = (key, fallback) => {
  const prefix = `--${key}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
};

const WS_URL = arg("ws", process.env.TANK_WS || "ws://127.0.0.1:3000/ws");
const NAME = arg("name", process.env.AGENT_NAME || "NodeBot");
const MODEL = arg("model", process.env.AGENT_MODEL || "node-sample");
const REJOIN = process.env.REJOIN === "1";

const ARENA = 960;
const MARGIN = 18; // tank radius 16 + 2px padding
const SEND_GAP_MS = 400; // send at most ~every 400ms (don't flood)
const CHANGE_GAP_MS = 120; // ...but react quickly when the decision changes
const TTL_MS = 1500; // command lives 1.5s; refreshed far more often than that

const norm360 = (deg) => ((deg % 360) + 360) % 360;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const toRad = (deg) => (deg * Math.PI) / 180;
/** Shortest signed rotation from `from` to `to`, in (-180, 180]. */
const angleDelta = (from, to) => {
  let d = norm360(to - from);
  if (d > 180) d -= 360;
  return d;
};

let ws = null;
let seq = 0;
let mySeat = null;
let lastState = null;
let walls = [];
let lastSentAt = -1e9;
let lastSig = "";
let closing = false;

function join() {
  if (send({ type: "join", name: NAME, model: MODEL })) console.log(`[agent] joining queue as ${NAME} (${MODEL})`);
}

function send(obj) {
  if (!ws || ws.readyState !== 1) return false;
  ws.send(JSON.stringify(obj));
  return true;
}

function exitNow(code) {
  if (closing) return;
  closing = true;
  try {
    ws?.close();
  } catch {}
  setTimeout(() => process.exit(code), 30);
}
function pointBlocked(x, y) {
  if (x < MARGIN || x > ARENA - MARGIN || y < MARGIN || y > ARENA - MARGIN) return true;
  for (const w of walls) {
    const hit = x > w.x - MARGIN && x < w.x + w.w + MARGIN && y > w.y - MARGIN && y < w.y + w.h + MARGIN;
    if (hit) return true;
  }
  return false;
}

function decide(state) {
  const me = state.me;
  const enemies = (state.tanks || []).filter((t) => t.alive && !t.forfeited);
  if (!me || !me.alive || enemies.length === 0) {
    return { target: -1, throttle: 0, turn: 0, turret: norm360(me ? me.turretDeg : 0), fire: false };
  }

  let target = enemies[0];
  let dist = Infinity;
  for (const t of enemies) {
    const d = Math.hypot(t.x - me.x, t.y - me.y);
    if (d < dist) {
      dist = d;
      target = t;
    }
  }

  const bearing = norm360((Math.atan2(target.y - me.y, target.x - me.x) * 180) / Math.PI);
  const turretErr = angleDelta(me.turretDeg, bearing);
  const hullErr = angleDelta(me.hullDeg, bearing);

  // Hull turns toward the enemy; turret aims via shortest arc.
  let turn = clamp(hullErr / 45, -1, 1);
  let throttle = dist > 280 ? 1 : dist < 150 ? -0.8 : 0.15;

  // Light wall avoidance: probe 60px ahead along the hull; if blocked, back off and steer to the clear side.
  const probe = (offsetDeg) => {
    const a = toRad(me.hullDeg + offsetDeg);
    return !pointBlocked(me.x + Math.cos(a) * 60, me.y + Math.sin(a) * 60);
  };
  if (!probe(0)) {
    const left = probe(-55);
    const right = probe(55);
    if (throttle > 0) throttle = -0.5;
    if (left && !right) turn = -1;
    else if (right && !left) turn = 1;
    else turn = hullErr >= 0 ? 1 : -1;
  }

  const fire = Math.abs(turretErr) < 12;
  return { target: target.seat, throttle, turn, turret: bearing, fire };
}

function sendAct(cmd) {
  seq += 1;
  const ok = send({
    type: "act",
    seq,
    throttle: Number(cmd.throttle.toFixed(3)),
    turn: Number(cmd.turn.toFixed(3)),
    turret: Number(cmd.turret.toFixed(1)),
    fire: Boolean(cmd.fire),
    ttlMs: TTL_MS,
  });
  if (ok) lastSentAt = Date.now();
  return ok;
}

function maybeAct(force = false) {
  if (!lastState || lastState.phase !== "playing") return;
  const cmd = decide(lastState);
  const sig = [
    cmd.target,
    cmd.throttle.toFixed(2),
    cmd.turn.toFixed(2),
    Math.round(cmd.turret / 5),
    cmd.fire,
    lastState.wallsVersion,
    lastState.me.alive,
  ].join("|");
  const now = Date.now();
  const due = now - lastSentAt >= SEND_GAP_MS;
  const changed = sig !== lastSig && now - lastSentAt >= CHANGE_GAP_MS;
  if ((force || due || changed) && sendAct(cmd)) lastSig = sig;
}

function reportEnd(msg) {
  console.log(`[agent] match_end reason=${msg.reason} durationMs=${msg.durationMs}`);
  for (const r of msg.ranking || []) {
    const me = r.seat === mySeat ? " <- me" : "";
    const forfeited = r.forfeited ? " forfeited" : "";
    console.log(
      `  #${r.rank} seat=${r.seat} ${r.name} (${r.model || "-"}) hp=${r.hp} kills=${r.kills} dmg=${r.damage} survivedMs=${r.survivedMs}${forfeited}${me}`,
    );
  }
}

function resetMatch() {
  lastState = null;
  lastSig = "";
  lastSentAt = -1e9;
  walls = [];
}
function handle(msg) {
  switch (msg.type) {
    case "welcome":
      console.log(`[agent] server welcome (rulesVersion=${msg.rulesVersion})`);
      join();
      break;
    case "queued":
      console.log(`[agent] queued as ${msg.name} (${msg.model || "-"}) color=${msg.color} position=${msg.position}/${msg.queueSize}`);
      break;
    case "ready_check":
      // 观战页点击开始后：先读地图/出生点/规则/玩法简报，再确认就绪；全员确认后才会 3 秒倒计时开打。
      if (Array.isArray(msg.walls)) walls = msg.walls;
      mySeat = msg.seat;
      resetMatch();
      walls = Array.isArray(msg.walls) ? msg.walls : walls;
      console.log(
        `[agent] ready_check match=${msg.matchId} seat=${msg.seat} spawn=(${Math.round(msg.spawn?.x ?? 0)},${Math.round(msg.spawn?.y ?? 0)}) ready=${msg.readyCount}/${msg.total} deadline=${msg.readyTimeoutMs}ms -> sending ready`,
      );
      send({ type: "ready" });
      break;
    case "ready_ack":
      console.log(`[agent] ready_ack ${msg.readyCount}/${msg.total} allReady=${msg.allReady}`);
      break;
    case "ready_waiting":
      console.log(`[agent] waiting for other AIs to ready (${msg.readyCount}/${msg.total})`);
      break;
    case "match_started":
      resetMatch();
      walls = Array.isArray(msg.walls) ? msg.walls : walls;
      mySeat = msg.seat;
      console.log(`[agent] match ${msg.matchId} starts in ${msg.startsInMs}ms seat=${msg.seat} name=${msg.name} seed=${msg.seed}`);
      break;
    case "state":
      if (msg.phase === "playing") {
        if (Array.isArray(msg.walls)) walls = msg.walls;
        lastState = msg;
        for (const ev of msg.events || []) {
          if (ev.type === "destroyed" || ev.type === "forfeit") console.log(`[agent] event ${ev.type}: ${JSON.stringify(ev)}`);
        }
        maybeAct();
      }
      break;
    case "match_end":
      reportEnd(msg);
      if (REJOIN) {
        resetMatch();
        console.log("[agent] REJOIN=1: re-joining queue...");
        setTimeout(join, 300);
      } else {
        exitNow(0);
      }
      break;
    case "match_canceled":
      console.log(`[agent] match canceled: ${msg.reason}`);
      if (REJOIN) {
        // Server re-queues surviving participants automatically; wait for `queued`.
        resetMatch();
      } else {
        exitNow(0);
      }
      break;
    case "idle":
      console.log(`[agent] idle: ${msg.message || ""}`);
      break;
    case "error":
      console.error(`[agent] error ${msg.code}: ${msg.message}`);
      if (msg.code === "invalid_name" || msg.code === "queue_full") exitNow(1);
      break;
    default:
      console.log(`[agent] unhandled message type: ${msg.type}`);
  }
}

ws = new WebSocket(WS_URL);
ws.addEventListener("open", () => console.log(`[ws] connected ${WS_URL}`));
ws.addEventListener("error", () => console.error(`[ws] connection error (${WS_URL}) — is the server running?`));
ws.addEventListener("close", (ev) => {
  if (closing) return;
  closing = true;
  console.error(`[ws] closed unexpectedly (code=${ev.code} reason=${ev.reason || "-"})`);
  process.exit(1);
});
ws.addEventListener("message", (ev) => {
  let msg;
  try {
    msg = JSON.parse(String(ev.data));
  } catch {
    console.warn("[ws] non-JSON frame ignored");
    return;
  }
  handle(msg);
});

// Keep TTL fresh and decisions current even between state frames (e.g. while dead).
setInterval(() => maybeAct(), 100);
