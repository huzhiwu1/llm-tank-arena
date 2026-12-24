import test from "node:test";
import assert from "node:assert/strict";
import {
  ARENA,
  TILE,
  NAV_CLEAR,
  buildMap,
  pointClear,
  segmentClear,
  hasLOS,
  findPath,
  chooseFlankWaypoint,
  steerTo,
  leadAim,
  selfRisk,
  planAssistedAct,
} from "../agents/pilot_helpers.mjs";

function makeGrid(extra = []) {
  const g = Array.from({ length: 16 }, () => Array(16).fill("."));
  for (const [c, r] of extra) g[r][c] = "#";
  return g.map((row) => row.join(""));
}

const CENTER = [
  [7, 7],
  [8, 7],
  [7, 8],
  [8, 8],
];
const CENTER_GRID = makeGrid(CENTER);

function meState(over = {}) {
  return {
    seat: 0,
    name: "Me",
    x: 225,
    y: 225,
    hullDeg: 45,
    turretDeg: 45,
    speed: 0,
    hp: 3,
    cooldownMs: 0,
    alive: true,
    forfeited: false,
    kills: 0,
    damage: 0,
    damageTaken: 0,
    ...over,
  };
}

function enemyState(over = {}) {
  return {
    seat: 1,
    name: "Enemy",
    x: 735,
    y: 735,
    hullDeg: 225,
    turretDeg: 225,
    speed: 0,
    hp: 3,
    cooldownMs: 0,
    alive: true,
    forfeited: false,
    kills: 0,
    damage: 0,
    damageTaken: 0,
    ...over,
  };
}

// --- map & geometry ---------------------------------------------------------

test("buildMap/pointClear/segmentClear/hasLOS: exact wall clearance and corner grazing", () => {
  const empty = buildMap(makeGrid());
  assert.equal(empty.W, ARENA);
  assert.equal(empty.walls.length, 0);
  assert.equal(pointClear(empty, 20, 20, 20), true);
  assert.equal(pointClear(empty, 19, 20, 20), false, "arena border clearance");
  assert.equal(segmentClear(empty, 100, 100, 900, 900, 20), true);
  assert.equal(segmentClear(empty, 10, 100, 900, 900, 20), false, "endpoint too close to border");

  const map = buildMap(CENTER_GRID);
  assert.equal(map.walls.length, 4);
  assert.equal(pointClear(map, 480, 480, 10), false, "center cell is wall");
  assert.equal(pointClear(map, 390, 450, 20), true, "adjacent cell center 30px from wall");
  assert.equal(pointClear(map, 405, 450, 20), false, "15px from wall insufficient");
  assert.equal(hasLOS(map, { x: 225, y: 225 }, { x: 735, y: 735 }, 6), false, "center cover blocks diagonal");

  // Parallel LOS grazing a wall's inflated boundary: exact segment test, not sampling.
  const wallGrid = makeGrid([[8, 2]]); // x 480..540, y 120..180
  const m2 = buildMap(wallGrid);
  assert.equal(hasLOS(m2, { x: 400, y: 186 }, { x: 600, y: 186 }, 6), false, "touching inflated wall counts blocked");
  assert.equal(hasLOS(m2, { x: 400, y: 187 }, { x: 600, y: 187 }, 6), true, "1px outside inflated wall is clear");
});

// --- A* navigation ----------------------------------------------------------

test("findPath: routes around center cover with clearance, no wall crossing", () => {
  const map = buildMap(CENTER_GRID);
  const res = findPath(map, { x: 225, y: 225 }, { x: 735, y: 735 });
  assert.ok(res, "path exists around center block");
  assert.ok(res.path.length > 2);
  for (const p of res.path) {
    assert.equal(pointClear(map, p.x, p.y, 16), true, `path point clear at ${p.x},${p.y}`);
  }
  for (let i = 1; i < res.path.length; i++) {
    const a = res.path[i - 1];
    const b = res.path[i];
    assert.equal(segmentClear(map, a.x, a.y, b.x, b.y, 16), true, "each path segment keeps tank clearance");
  }
  const straight = Math.hypot(735 - 225, 735 - 225);
  let len = 0;
  for (let i = 1; i < res.path.length; i++) len += Math.hypot(res.path[i].x - res.path[i - 1].x, res.path[i].y - res.path[i - 1].y);
  assert.ok(len > straight + 15, `detour around center cover (len=${len}, straight=${straight})`);
});

test("findPath: refuses diagonal corner cutting through touching walls", () => {
  const grid = makeGrid([
    [8, 7], // x 480..540, y 420..480
    [7, 8], // x 420..480, y 480..540
  ]);
  const map = buildMap(grid);
  const from = { x: 450, y: 450 };
  const to = { x: 510, y: 510 };
  assert.equal(pointClear(map, from.x, from.y, 20), true);
  assert.equal(pointClear(map, to.x, to.y, 20), true);
  // Direct diagonal passes exactly through the shared wall corner (480,480).
  assert.equal(segmentClear(map, from.x, from.y, to.x, to.y, 20), false);
  const res = findPath(map, from, to);
  assert.ok(res, "reachable around the corner");
  let len = 0;
  for (let i = 1; i < res.path.length; i++) {
    const a = res.path[i - 1];
    const b = res.path[i];
    assert.equal(segmentClear(map, a.x, a.y, b.x, b.y, 16), true);
    len += Math.hypot(b.x - a.x, b.y - a.y);
  }
  assert.ok(len > Math.hypot(60, 60) + 20, `must go around, path len=${len}`);
});

test("findPath returns null for unreachable goal", () => {
  const grid = Array.from({ length: 16 }, () => Array(16).fill("."));
  // Sealed 1x1 pocket around column 1, row 1? Minimal: make full grid walls except two isolated cells.
  const sealed = Array.from({ length: 16 }, (_, r) =>
    Array.from({ length: 16 }, (_, c) => ((c === 2 && r === 2) || (c === 10 && r === 10) ? "." : "#")).join(""),
  );
  const map = buildMap(sealed);
  assert.equal(findPath(map, { x: 150, y: 150 }, { x: 630, y: 630 }), null);
  assert.ok(grid.length === 16);
});

// --- flank waypoint ---------------------------------------------------------

test("chooseFlankWaypoint returns a reachable position with clear LOS to enemy", () => {
  const map = buildMap(CENTER_GRID);
  const me = { x: 225, y: 225 };
  const enemy = { x: 735, y: 735 };
  const flank = chooseFlankWaypoint(map, me, enemy);
  assert.ok(flank, "flank waypoint exists");
  assert.ok(pointClear(map, flank.goal.x, flank.goal.y, 18));
  assert.equal(hasLOS(map, flank.goal, enemy, 6), true);
  assert.ok(flank.path.length > 0);
  for (let i = 1; i < flank.path.length; i++) {
    const a = flank.path[i - 1];
    const b = flank.path[i];
    assert.equal(segmentClear(map, a.x, a.y, b.x, b.y, 16), true);
  }
});

// --- steering ---------------------------------------------------------------

test("steerTo: heading error -> turn sign, throttle bands, arrival deadband", () => {
  const map = buildMap(makeGrid());
  const me = { x: 480, y: 480, hullDeg: 0 };
  const ahead = steerTo(map, me, { x: 700, y: 480 });
  assert.equal(ahead.arrived, false);
  assert.ok(Math.abs(ahead.turn) < 1e-9);
  assert.equal(ahead.throttle, 1);

  const right = steerTo(map, me, { x: 480, y: 700 }); // desired 90deg (down), clockwise
  assert.ok(right.turn > 0.9, `turn right ${right.turn}`);
  assert.equal(right.throttle, 0);

  const left = steerTo(map, me, { x: 480, y: 260 }); // desired 270deg, negative turn
  assert.ok(left.turn < -0.9);
  assert.equal(left.throttle, 0); // 90° off: turn in place band

  const behind = steerTo(map, me, { x: 260, y: 480 }); // 180° off: reverse
  assert.equal(behind.throttle, -0.5);

  const at = steerTo(map, me, { x: 492, y: 480 });
  assert.equal(at.arrived, true);
  assert.equal(at.throttle, 0);
});

test("steerTo: wall probe blocks head-on throttle and picks a side", () => {
  // Wall directly ahead of a tank at (450,450) heading right.
  const grid = makeGrid([
    [8, 7],
    [9, 7],
  ]);
  const map = buildMap(grid);
  const me = { x: 450, y: 450, hullDeg: 0 };
  const st = steerTo(map, me, { x: 700, y: 450 });
  assert.ok(st.throttle <= 0.35, `head-on probe must not push forward; got ${st.throttle}`);
  assert.notEqual(st.turn, 0);
});

// --- aiming -----------------------------------------------------------------

test("leadAim: stationary target on +x; moving target ahead of its current position", () => {
  const me = { x: 100, y: 300, turretDeg: 0 };
  const still = leadAim(me, { x: 300, y: 300, hullDeg: 0, speed: 0 });
  assert.ok(Math.abs(still.bearing) < 1e-9);
  assert.ok(Math.abs(still.x - 300) < 1e-9);
  assert.equal(still.errDeg < 1e-9, true);

  const tgt = { x: 300, y: 300, hullDeg: 90, speed: 150 }; // moving +y
  const aim = leadAim(me, tgt);
  assert.ok(aim.bearing > 0 && aim.bearing < 60, `lead bearing ${aim.bearing}`);
  assert.ok(aim.y > 300, "aims below current target");
  assert.ok(Math.abs(aim.t * 240 - Math.hypot(aim.x - me.x, aim.y - me.y)) < 5, "t roughly matches distance/240");
  // Check convergence: predicted target position at t is within a couple px of aim point.
  const px = tgt.x + Math.cos((tgt.hullDeg * Math.PI) / 180) * tgt.speed * aim.t;
  const py = tgt.y + Math.sin((tgt.hullDeg * Math.PI) / 180) * tgt.speed * aim.t;
  assert.ok(Math.hypot(px - aim.x, py - aim.y) < 3, `lead residual ${Math.hypot(px - aim.x, py - aim.y)}`);
});

// --- self-risk --------------------------------------------------------------

test("selfRisk: shot bouncing off a wall back through me is flagged; enemy in line is safe", () => {
  const map = buildMap(makeGrid([[7, 5], [8, 5]])); // wall y 300..360, x 420..540
  const me = { x: 480, y: 450 };
  assert.equal(selfRisk(map, me, 270, []), true, "shoot up into wall -> bounces back into me");
  assert.equal(selfRisk(map, me, 270, [{ x: 480, y: 400, alive: true }]), false, "enemy absorbs the shot first");
  // Direction with an enemy at the predicted aim point (safe even when not on current position).
  assert.equal(selfRisk(map, me, 180, [{ x: 300, y: 450, alive: true }]), false);
});

// --- planner ----------------------------------------------------------------

test("planAssistedAct: blocked LOS -> no fire, navigates flank around center cover", () => {
  const state = {
    me: meState(),
    tanks: [enemyState()],
    wallGrid: CENTER_GRID,
  };
  const plan = planAssistedAct(state, { mode: "engage", target: "nearest", ttlMs: 8000 });
  assert.equal(plan.debug.los, false);
  assert.equal(plan.action.fire, false);
  assert.equal(plan.debug.targetSeat, 1);
  assert.ok(plan.action.throttle >= -1 && plan.action.throttle <= 1);
  assert.ok(plan.action.turn >= -1 && plan.action.turn <= 1);
  assert.ok(plan.action.turret >= 0 && plan.action.turret < 360);
  assert.equal(plan.action.ttlMs, 8000);
  assert.ok(plan.debug.pathNodes > 0);
  assert.ok(["flank", "direct"].includes(plan.debug.goalKind));
});

test("planAssistedAct: clear LOS & aligned turret -> holds and fires, deterministic", () => {
  const grid = makeGrid();
  const state = {
    me: meState({ x: 300, y: 300, hullDeg: 0, turretDeg: 0, speed: 0 }),
    tanks: [enemyState({ x: 500, y: 300, hullDeg: 180, turretDeg: 180, speed: 0 })],
    wallGrid: grid,
  };
  const opt = { mode: "engage", target: "nearest", ttlMs: 99999, fireDeg: 10 };
  const plan = planAssistedAct(state, opt);
  assert.equal(plan.debug.los, true);
  assert.equal(plan.debug.goalKind, "hold");
  assert.equal(plan.action.throttle, 0);
  assert.equal(plan.action.turn, 0);
  assert.ok(Math.abs(plan.action.turret) < 1);
  assert.equal(plan.action.fire, true);
  assert.equal(plan.action.ttlMs, 8000, "ttl clamped to max 8000");
  assert.deepEqual(planAssistedAct(state, opt), plan, "deterministic for identical state/opts");
});

test("planAssistedAct: no fire when turret is misaligned or target absent; ttl clamped", () => {
  const state = {
    me: meState({ x: 300, y: 300, hullDeg: 180, turretDeg: 180 }),
    tanks: [enemyState({ x: 500, y: 300 })],
    wallGrid: makeGrid(),
  };
  const mis = planAssistedAct(state, { mode: "engage", target: 1, ttlMs: 5 });
  assert.ok(mis.debug.aimErrDeg > 20);
  assert.equal(mis.action.fire, false);
  assert.equal(mis.action.ttlMs, 100, "ttl clamped to min 100");

  const noTarget = planAssistedAct(
    { me: meState({ x: 300, y: 300 }), tanks: [], wallGrid: makeGrid() },
    { mode: "engage" },
  );
  assert.equal(noTarget.action.fire, false);
  assert.equal(noTarget.debug.reason, "no_target");

  const retreat = planAssistedAct(
    { me: meState({ x: 300, y: 300 }), tanks: [enemyState({ x: 500, y: 300 })], wallGrid: makeGrid() },
    { mode: "retreat" },
  );
  assert.equal(retreat.action.fire, false);
  assert.equal(retreat.debug.goalKind, "retreat");
  assert.ok(retreat.action.throttle > 0 || retreat.action.turn !== 0);
});

test("planAssistedAct: own shot cannot hit self when aiming through clear line at enemy", () => {
  const state = {
    me: meState({ x: 480, y: 450, hullDeg: 270, turretDeg: 270 }),
    tanks: [enemyState({ x: 480, y: 200, hullDeg: 90, turretDeg: 90 })],
    wallGrid: makeGrid([[7, 5], [8, 5]]), // wall between at y300..360? this blocks LOS to enemy
  };
  const blocked = planAssistedAct(state, { mode: "engage" });
  assert.equal(blocked.debug.los, false);
  assert.equal(blocked.action.fire, false);

  // Remove wall, enemy above, direct line -> fire allowed and selfRisk false.
  const clear = { ...state, wallGrid: makeGrid() };
  const ok = planAssistedAct(clear, { mode: "engage" });
  assert.equal(ok.debug.los, true);
  assert.equal(ok.action.fire, true);
  assert.equal(ok.debug.selfRisk, false);
});
