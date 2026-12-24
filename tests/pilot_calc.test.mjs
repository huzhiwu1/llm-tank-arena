import test from "node:test";
import assert from "node:assert/strict";
import {
  ARENA,
  buildMap,
  pointClear,
  segmentClear,
  hasLOS,
  findPath,
  traceBullet,
  intercept,
  simulateOwnPlan,
} from "../agents/pilot_calc.mjs";

function makeGrid(extra = []) {
  const g = Array.from({ length: 16 }, () => Array(16).fill("."));
  for (const [c, r] of extra) g[r][c] = "#";
  return g.map((row) => row.join(""));
}
const CENTER = [[7, 7], [8, 7], [7, 8], [8, 8]];
const CENTER_GRID = makeGrid(CENTER);

test("geometry: buildMap/pointClear/segmentClear/hasLOS exact clearances", () => {
  const empty = buildMap(makeGrid());
  assert.equal(empty.W, ARENA);
  assert.equal(pointClear(empty, 20, 20, 20), true);
  assert.equal(pointClear(empty, 19, 20, 20), false);
  assert.equal(segmentClear(empty, 100, 100, 900, 900, 20), true);

  const map = buildMap(CENTER_GRID);
  assert.equal(map.walls.length, 4);
  assert.equal(pointClear(map, 390, 450, 20), true);
  assert.equal(pointClear(map, 405, 450, 20), false);
  assert.equal(hasLOS(map, { x: 225, y: 225 }, { x: 735, y: 735 }, 6), false);

  const m2 = buildMap(makeGrid([[8, 2]])); // wall x480..540,y120..180
  assert.equal(hasLOS(m2, { x: 400, y: 186 }, { x: 600, y: 186 }, 6), false);
  assert.equal(hasLOS(m2, { x: 400, y: 187 }, { x: 600, y: 187 }, 6), true);
});

test("findPath: A* routes around center walls with clearance, no corner cutting", () => {
  const map = buildMap(CENTER_GRID);
  const res = findPath(map, { x: 225, y: 225 }, { x: 735, y: 735 });
  assert.ok(res);
  assert.ok(res.nodes > 2 && res.lengthPx > 740);
  for (const p of res.path) assert.equal(pointClear(map, p.x, p.y, 16), true);
  for (let i = 1; i < res.path.length; i++) {
    const a = res.path[i - 1], b = res.path[i];
    assert.equal(segmentClear(map, a.x, a.y, b.x, b.y, 16), true);
  }

  const corner = buildMap(makeGrid([[8, 7], [7, 8]]));
  assert.equal(segmentClear(corner, 450, 450, 510, 510, 20), false);
  const around = findPath(corner, { x: 450, y: 450 }, { x: 510, y: 510 });
  assert.ok(around && around.lengthPx > 110);
});

test("traceBullet: specular wall bounce, 1200px range, 4-bounce cap, self danger", () => {
  const map = buildMap(makeGrid([[7, 5], [8, 5]])); // wall y300..360
  // Shoot up into wall from below -> reflects back; bounces once, passes near self.
  const t = traceBullet(map, { x: 480, y: 450 }, 270, { maxDistance: 1200 });
  assert.ok(t.bounces >= 1);
  assert.equal(t.segments.length >= 2, true);
  assert.equal(t.selfDanger, true);
  assert.ok(t.minSelfDistancePx !== null && t.minSelfDistancePx <= 21);
  // Direction away from the wall toward left boundary: bounces then returns through origin line -> danger.
  const t2 = traceBullet(map, { x: 480, y: 450 }, 180, { maxDistance: 1200 });
  assert.equal(typeof t2.totalDistancePx, "number");
  assert.ok(t2.totalDistancePx <= 1200);
  // Bounce cap: small boxed area with many walls? Use maxBounces=0 and maxDistance large -> stops on first wall.
  const t3 = traceBullet(map, { x: 480, y: 450 }, 270, { maxBounces: 0 });
  assert.equal(t3.bounces, 0);
  assert.equal(t3.endReason, "bounces");
});

test("intercept: stationary and moving target lead math", () => {
  const still = intercept({ x: 100, y: 300 }, { x: 300, y: 300, hullDeg: 0, speed: 0 });
  assert.ok(Math.abs(still.bearingDeg) < 1e-9);
  assert.ok(Math.abs(still.timeSec - 200 / 240) < 0.01);

  const moving = intercept({ x: 100, y: 300 }, { x: 300, y: 300, hullDeg: 90, speed: 150 });
  assert.ok(moving.bearingDeg > 0 && moving.bearingDeg < 60, `bearing ${moving.bearingDeg}`);
  assert.ok(moving.aimY > 300);
  const predY = 300 + 150 * moving.timeSec;
  assert.ok(Math.abs(moving.aimY - predY) < 4);
});

test("simulateOwnPlan: pure own-tank preview (movement, shots, cooldown, walls, self risk)", () => {
  const state = {
    wallGrid: makeGrid(),
    me: { x: 480, y: 450, hullDeg: 0, turretDeg: 0, speed: 0, cooldownMs: 0 },
  };
  const plan = {
    steps: [
      { durationMs: 1000, throttle: 1, turn: 0, turret: 0, fire: false },
      { durationMs: 4000, throttle: 0, turn: 0, turret: 270, fire: true },
    ],
  };
  const sim = simulateOwnPlan(state, plan);
  assert.equal(sim.approx, true);
  assert.ok(sim.durationMs >= 4900 && sim.durationMs <= 5100);
  assert.ok(sim.samples.length > 10);
  assert.ok(sim.final.x > 560, `moved right from 480 to ${sim.final.x}`);
  // Cooldown 1500ms over 4s firing -> shots at ~0,1.5,3.0s => 2-3 shots; check >=2 and spacing.
  assert.ok(sim.shots.length >= 2, `shots ${sim.shots.length}`);
  if (sim.shots.length >= 2) assert.ok(sim.shots[1].tMs - sim.shots[0].tMs >= 1400);

  // Self-danger plan: shoot up into center wall from below at close range.
  const state2 = {
    wallGrid: CENTER_GRID,
    me: { x: 480, y: 520, hullDeg: 0, turretDeg: 270, speed: 0, cooldownMs: 0 },
  };
  const sim2 = simulateOwnPlan(state2, {
    steps: [{ durationMs: 500, throttle: 0, turn: 0, turret: 270, fire: true }],
  });
  assert.ok(sim2.shots.length >= 1);
  assert.equal(sim2.shots[0].selfDanger, true);
  assert.equal(sim2.selfDangerShots, 1);
});
