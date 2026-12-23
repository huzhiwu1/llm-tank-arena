import test from "node:test";
import assert from "node:assert/strict";

import { Simulation, fnv1a32 } from "../src/sim/index.ts";
import { RULES, ROUND_TICKS, TICK_MS, SILENCE_TICKS } from "../src/rules.ts";
import type { PlayerInfo, SimEvent, SimSnapshot, Wall, WallType } from "../src/types.ts";

const DT = 1 / RULES.tickHz;

// --- helpers ---------------------------------------------------------------

function makePlayers(n: number): PlayerInfo[] {
  const players: PlayerInfo[] = [];
  for (let seat = 0; seat < n; seat++) {
    players.push({
      seat,
      name: `P${seat}`,
      model: `model-${seat}`,
      color: `#${(seat + 1).toString(16).repeat(6).slice(0, 6)}`,
    });
  }
  return players;
}

interface TankInternals {
  seat: number;
  name: string;
  model: string;
  color: string;
  x: number;
  y: number;
  hullDeg: number;
  turretDeg: number;
  turretTargetDeg: number;
  speed: number;
  hp: number;
  cooldownTicks: number;
  alive: boolean;
  forfeited: boolean;
  kills: number;
  damage: number;
  deathTick: number | null;
  throttle: number;
  turn: number;
  fire: boolean;
  cmdTick: number;
  ttlTicks: number;
  lastValidCommandTick: number;
}

interface BulletInternals {
  id: number;
  owner: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  bounceCount: number;
  traveled: number;
  bounced: boolean;
}

interface SimInternals {
  tanks: TankInternals[];
  bullets: BulletInternals[];
  nextBulletId: number;
}

function internals(sim: Simulation): SimInternals {
  return sim as unknown as SimInternals;
}

function tankOf(sim: Simulation, seat: number): TankInternals {
  const t = internals(sim).tanks.find((tk) => tk.seat === seat);
  if (!t) throw new Error(`missing tank for seat ${seat}`);
  return t;
}

function clearWalls(sim: Simulation): void {
  sim.walls.splice(0, sim.walls.length);
}

function placeTank(sim: Simulation, seat: number, x: number, y: number, hullDeg: number, turretDeg?: number): TankInternals {
  const t = tankOf(sim, seat);
  const td = turretDeg === undefined ? hullDeg : turretDeg;
  t.x = x;
  t.y = y;
  t.hullDeg = hullDeg;
  t.turretDeg = td;
  t.turretTargetDeg = td;
  t.speed = 0;
  t.throttle = 0;
  t.turn = 0;
  t.fire = false;
  t.cmdTick = -1e9;
  t.ttlTicks = 0;
  return t;
}

function injectBullet(
  sim: Simulation,
  b: {
    owner: number;
    x: number;
    y: number;
    vx: number;
    vy: number;
    bounceCount?: number;
    traveled?: number;
    bounced?: boolean;
  },
): BulletInternals {
  const st = internals(sim);
  const bullet: BulletInternals = {
    id: st.nextBulletId++,
    owner: b.owner,
    x: b.x,
    y: b.y,
    vx: b.vx,
    vy: b.vy,
    bounceCount: b.bounceCount ?? 0,
    traveled: b.traveled ?? 0,
    bounced: b.bounced ?? false,
  };
  st.bullets.push(bullet);
  return bullet;
}

function normDeg(deg: number): number {
  let r = deg % 360;
  if (r < 0) r += 360;
  if (r >= 360) r -= 360;
  return r;
}

function angleDiff(a: number, b: number): number {
  let d = (a - b) % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return Math.abs(d);
}

function pointRectDistance(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = px < x0 ? x0 - px : px > x1 ? px - x1 : 0;
  const dy = py < y0 ? y0 - py : py > y1 ? py - y1 : 0;
  return Math.hypot(dx, dy);
}

function hashSeat(seed: number, seat: number): number {
  return fnv1a32(`${seed}:${seat}`);
}

function expectedSpawnForSeat(seed: number, n: number, seat: number): { k: number; x: number; y: number; hullDeg: number } {
  const seats: number[] = [];
  for (let s = 0; s < n; s++) seats.push(s);
  seats.sort((a, b) => {
    const ha = hashSeat(seed, a);
    const hb = hashSeat(seed, b);
    if (ha !== hb) return ha - hb;
    return a - b;
  });
  const k = seats.indexOf(seat);
  const angleDeg = RULES.spawn.firstAngleDeg + (k * 360) / n;
  const rad = (angleDeg * Math.PI) / 180;
  return {
    k,
    x: RULES.arena.width / 2 + RULES.spawn.radius * Math.cos(rad),
    y: RULES.arena.height / 2 + RULES.spawn.radius * Math.sin(rad),
    hullDeg: normDeg(angleDeg + 180),
  };
}

function bfsReachableFromCenter(sim: Simulation): Set<number> {
  const cols = RULES.arena.cols;
  const rows = RULES.arena.rows;
  const blocked = new Array<boolean>(cols * rows).fill(false);
  for (const w of sim.walls) {
    const c = Math.round(w.x / RULES.arena.tile);
    const r = Math.round(w.y / RULES.arena.tile);
    blocked[r * cols + c] = true;
  }
  const centerC = Math.floor(RULES.arena.width / 2 / RULES.arena.tile);
  const centerR = Math.floor(RULES.arena.height / 2 / RULES.arena.tile);
  const start = centerR * cols + centerC;
  const visited = new Set<number>();
  if (blocked[start]) return visited;
  const queue = [start];
  visited.add(start);
  while (queue.length > 0) {
    const cur = queue.shift() as number;
    const c = cur % cols;
    const r = Math.floor(cur / cols);
    const nbs = [
      c > 0 ? cur - 1 : -1,
      c < cols - 1 ? cur + 1 : -1,
      r > 0 ? cur - cols : -1,
      r < rows - 1 ? cur + cols : -1,
    ];
    for (const nb of nbs) {
      if (nb < 0 || blocked[nb] || visited.has(nb)) continue;
      visited.add(nb);
      queue.push(nb);
    }
  }
  return visited;
}

// --- 1. spawn geometry / map ------------------------------------------------

test("spawn geometry for N=2,3,4,7,12: radius, spacing, facing, clearance, connectivity", () => {
  for (const n of [2, 3, 4, 7, 12]) {
    const seed = 123456 + n;
    const sim = new Simulation({ seed, players: makePlayers(n) });

    assert.equal(sim.players.length, n);
    assert.equal(sim.tick, 0);
    assert.equal(sim.wallsVersion, 0);

    // expected angular set: firstAngle + k*360/N
    const expectedAngles: number[] = [];
    for (let k = 0; k < n; k++) expectedAngles.push(normDeg(RULES.spawn.firstAngleDeg + (k * 360) / n));

    const actualAngles: number[] = [];
    const spawns: { x: number; y: number }[] = [];
    for (let seat = 0; seat < n; seat++) {
      const sp = sim.spawnOf(seat);
      const exp = expectedSpawnForSeat(seed, n, seat);
      assert.ok(Math.abs(sp.x - exp.x) < 1e-9, `N=${n} seat=${seat} x`);
      assert.ok(Math.abs(sp.y - exp.y) < 1e-9, `N=${n} seat=${seat} y`);
      assert.ok(angleDiff(sp.hullDeg, exp.hullDeg) < 1e-9, `N=${n} seat=${seat} hullDeg`);
      assert.ok(angleDiff(sp.turretDeg, sp.hullDeg) < 1e-9, `N=${n} seat=${seat} turret`);

      const cx = RULES.arena.width / 2;
      const cy = RULES.arena.height / 2;
      const radius = Math.hypot(sp.x - cx, sp.y - cy);
      assert.ok(Math.abs(radius - RULES.spawn.radius) < 1e-9, `N=${n} radius`);

      const radialAngle = normDeg((Math.atan2(sp.y - cy, sp.x - cx) * 180) / Math.PI);
      actualAngles.push(radialAngle);

      // facing center
      const facing = normDeg((Math.atan2(cy - sp.y, cx - sp.x) * 180) / Math.PI);
      assert.ok(angleDiff(sp.hullDeg, facing) < 1e-9, `N=${n} seat=${seat} facing center`);

      // inside arena (with tank radius margin)
      const R = RULES.tank.radius;
      assert.ok(sp.x >= R && sp.x <= RULES.arena.width - R, `N=${n} spawn x inside`);
      assert.ok(sp.y >= R && sp.y <= RULES.arena.height - R, `N=${n} spawn y inside`);

      spawns.push({ x: sp.x, y: sp.y });
    }

    // angular spacing: each spawn angle appears in expected set exactly once
    const sortedActual = actualAngles.slice().sort((a, b) => a - b);
    const sortedExpected = expectedAngles.slice().sort((a, b) => a - b);
    assert.equal(sortedActual.length, sortedExpected.length);
    for (let i = 0; i < sortedActual.length; i++) {
      assert.ok(angleDiff(sortedActual[i], sortedExpected[i]) < 1e-6, `N=${n} angle ${i}`);
    }

    // spawn clear area has no wall (distance from spawn point to every wall rect >= 60)
    for (const sp of spawns) {
      for (const w of sim.walls) {
        const d = pointRectDistance(sp.x, sp.y, w.x, w.y, w.x + w.w, w.y + w.h);
        assert.ok(d >= RULES.spawn.clearRadiusPx - 1e-6, `N=${n} spawn clearance`);
      }
    }

    // all spawns connected to center region
    const reachable = bfsReachableFromCenter(sim);
    for (const sp of spawns) {
      const c = Math.floor(sp.x / RULES.arena.tile);
      const r = Math.floor(sp.y / RULES.arena.tile);
      const idx = r * RULES.arena.cols + c;
      assert.ok(reachable.has(idx), `N=${n} spawn cell ${idx} reachable`);
    }
  }
});

test("spawnOf is deterministic and returns a defensive copy", () => {
  const seed = 555;
  const a = new Simulation({ seed, players: makePlayers(4) });
  const b = new Simulation({ seed, players: makePlayers(4) });
  for (let seat = 0; seat < 4; seat++) {
    assert.deepEqual(a.spawnOf(seat), b.spawnOf(seat));
  }
  const sp = a.spawnOf(0);
  sp.x = 9999;
  assert.notEqual(a.spawnOf(0).x, 9999);
  assert.throws(() => a.spawnOf(99));
});

test("map generation: 90-degree orbits, 5-7 orbits, brick/steel typing, wall rect shape", () => {
  const seed = 4242;
  const n = 2;
  const sim = new Simulation({ seed, players: makePlayers(n) });
  const tile = RULES.arena.tile;
  const cols = RULES.arena.cols;
  const walls = sim.walls;

  assert.ok(walls.length <= 28, `walls count ${walls.length} <= 28`);
  assert.ok(walls.length > 0);

  const cellToWall = new Map<number, Wall>();
  for (const w of walls) {
    assert.equal(w.w, tile);
    assert.equal(w.h, tile);
    assert.equal(w.x % tile, 0);
    assert.equal(w.y % tile, 0);
    assert.ok(w.type === "brick" || w.type === "steel");
    if (w.type === "brick") assert.equal(w.hp, RULES.wall.brickHp);
    const c = w.x / tile;
    const r = w.y / tile;
    cellToWall.set(r * cols + c, w);
  }

  const spawns = [0, 1].map((seat) => sim.spawnOf(seat));
  const isFarFromSpawns = (c: number, r: number): boolean => {
    const x0 = c * tile;
    const y0 = r * tile;
    for (const sp of spawns) {
      if (pointRectDistance(sp.x, sp.y, x0, y0, x0 + tile, y0 + tile) < RULES.spawn.clearRadiusPx) return false;
    }
    return true;
  };

  const orbitKeyOf = (cell: number): number => {
    const cells: number[] = [];
    let cur = cell;
    for (let i = 0; i < 4; i++) {
      cells.push(cur);
      const c = cur % cols;
      const r = Math.floor(cur / cols);
      cur = c * cols + (cols - 1 - r);
    }
    return Math.min(...cells);
  };

  const orbitTypes = new Map<number, WallType>();
  for (const [cell, w] of cellToWall) {
    const key = orbitKeyOf(cell);
    const prev = orbitTypes.get(key);
    if (prev) assert.equal(prev, w.type, "orbit must be one wall type");
    else orbitTypes.set(key, w.type);

    // Orbit closure: rotate 90deg and require the wall to exist if the cell is far from spawns.
    const c = cell % cols;
    const r = Math.floor(cell / cols);
    let nc = cols - 1 - r;
    let nr = c;
    for (let i = 0; i < 3; i++) {
      const ncell = nr * cols + nc;
      if (isFarFromSpawns(nc, nr)) {
        const mate = cellToWall.get(ncell);
        assert.ok(mate, "orbit mate must exist when not cleared by spawns");
        assert.equal(mate.type, w.type);
      }
      const tc = nc;
      const tr = nr;
      nc = cols - 1 - tr;
      nr = tc;
    }
  }

  assert.ok(orbitTypes.size >= 5 && orbitTypes.size <= 7, `orbit count ${orbitTypes.size}`);
  const brickOrbits = [...orbitTypes.values()].filter((t) => t === "brick").length;
  const steelOrbits = [...orbitTypes.values()].filter((t) => t === "steel").length;
  assert.ok(brickOrbits > steelOrbits, "brick majority ~60/40");
  assert.equal(brickOrbits, Math.round(orbitTypes.size * 0.6));
});

// --- 2. determinism ---------------------------------------------------------

test("determinism: same seed + players + command script => identical snapshots; different seed differs", () => {
  function run(seed: number, ticks: number): { snapshots: SimSnapshot[]; events: SimEvent[][] } {
    const sim = new Simulation({ seed, players: makePlayers(4) });
    const snapshots: SimSnapshot[] = [];
    const events: SimEvent[][] = [];
    for (let t = 0; t < ticks; t++) {
      if (t % 10 === 0) {
        for (let seat = 0; seat < 4; seat++) {
          sim.applyCommand(seat, {
            throttle: seat % 2 === 0 ? 0.7 : -0.4,
            turn: (seat - 1.5) / 2,
            turret: (t * 7 + seat * 90) % 360,
            fire: t % 20 === 0,
            ttlMs: 1500,
          });
        }
      }
      if (t === 63) sim.applyCommand(1, { throttle: 1, turn: -1, turret: 123, fire: true, ttlMs: 5000 });
      const res = sim.step();
      events.push(res.events);
      snapshots.push(sim.snapshot({ includeWalls: true }));
    }
    return { snapshots, events };
  }

  const a = run(2024, 200);
  const b = run(2024, 200);
  assert.equal(a.snapshots.length, 200);
  for (let i = 0; i < 200; i++) {
    assert.deepEqual(a.snapshots[i], b.snapshots[i], `snapshot tick ${i}`);
    assert.deepEqual(a.events[i], b.events[i], `events tick ${i}`);
  }

  const c = new Simulation({ seed: 2025, players: makePlayers(4) });
  const d = new Simulation({ seed: 2024, players: makePlayers(4) });
  assert.notDeepEqual(c.snapshot({ includeWalls: true }), d.snapshot({ includeWalls: true }));
});

// --- 3. driving & steering --------------------------------------------------

test("driving: acceleration limits, forward 150 / reverse 90 caps", () => {
  const sim = new Simulation({ seed: 7, players: makePlayers(2) });
  clearWalls(sim);
  const t0 = placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 100, 0, 0);

  const acc = sim.applyCommand(0, { throttle: 1, turn: 0, turret: 0, fire: false, ttlMs: 5000 });
  assert.equal(acc.accepted, true);
  sim.step();
  assert.ok(Math.abs(t0.speed - RULES.tank.accel * DT) < 1e-9, `first tick speed ${t0.speed}`);
  assert.ok(Math.abs(t0.x - (360 + RULES.tank.accel * DT * DT)) < 1e-9);

  for (let i = 0; i < 25; i++) sim.step();
  assert.ok(Math.abs(t0.speed - RULES.tank.speedFwd) < 1e-9);
  assert.ok(t0.speed <= RULES.tank.speedFwd + 1e-9);

  // reverse from rest
  placeTank(sim, 0, 360, 360, 0, 0);
  const rev = sim.applyCommand(0, { throttle: -1, turn: 0, turret: 0, fire: false, ttlMs: 5000 });
  assert.equal(rev.accepted, true);
  sim.step();
  assert.ok(Math.abs(t0.speed + RULES.tank.accel * DT) < 1e-9, `first reverse speed ${t0.speed}`);
  for (let i = 0; i < 25; i++) sim.step();
  assert.ok(Math.abs(t0.speed + RULES.tank.speedBack) < 1e-9);
  assert.ok(t0.speed >= -RULES.tank.speedBack - 1e-9);
});

test("steering: hull turn 180deg/s, turret slew 360deg/s shortest path, clamping", () => {
  const sim = new Simulation({ seed: 8, players: makePlayers(2) });
  clearWalls(sim);
  const t0 = placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 100, 0, 0);

  // applyCommand clamping
  const res = sim.applyCommand(0, { throttle: 9, turn: 9, turret: -30, fire: false, ttlMs: 99999 });
  assert.equal(res.accepted, true);
  assert.equal(t0.throttle, 1);
  assert.equal(t0.turn, 1);
  assert.ok(angleDiff(t0.turretTargetDeg, 330) < 1e-9);
  assert.equal(t0.ttlTicks, 150); // 5000ms clamp

  // Use throttle 0 / turn 1 to test hull rotation 6 deg/tick = 180 deg/s
  placeTank(sim, 0, 360, 360, 0, 0);
  sim.applyCommand(0, { throttle: 0, turn: 1, turret: 0, fire: false, ttlMs: 5000 });
  sim.step();
  assert.ok(angleDiff(t0.hullDeg, 6) < 1e-9, `hull after 1 tick ${t0.hullDeg}`);
  for (let i = 0; i < 29; i++) sim.step();
  assert.ok(angleDiff(t0.hullDeg, 180) < 1e-9, `hull after 30 ticks ${t0.hullDeg}`);

  // turn negative normalizes into [0,360)
  placeTank(sim, 0, 360, 360, 0, 0);
  sim.applyCommand(0, { throttle: 0, turn: -1, turret: 0, fire: false, ttlMs: 5000 });
  sim.step();
  assert.ok(angleDiff(t0.hullDeg, 354) < 1e-9);
  assert.ok(t0.hullDeg >= 0 && t0.hullDeg < 360);

  // turret shortest path: 350 -> target 10 is +20, not -340
  placeTank(sim, 0, 360, 360, 0, 0);
  t0.turretDeg = 350;
  t0.turretTargetDeg = 350;
  sim.applyCommand(0, { throttle: 0, turn: 0, turret: 10, fire: false, ttlMs: 5000 });
  sim.step();
  assert.ok(angleDiff(t0.turretDeg, 2) < 1e-9, `turret after 1 tick ${t0.turretDeg}`);
  sim.step();
  assert.ok(angleDiff(t0.turretDeg, 10) < 1e-9, `turret reaches target ${t0.turretDeg}`);

  // 360 deg/s rate check: 0 -> 90 moves 12 deg/tick
  placeTank(sim, 0, 360, 360, 0, 0);
  sim.applyCommand(0, { throttle: 0, turn: 0, turret: 90, fire: false, ttlMs: 5000 });
  sim.step();
  assert.ok(angleDiff(t0.turretDeg, 12) < 1e-9);
  sim.step();
  assert.ok(angleDiff(t0.turretDeg, 24) < 1e-9);
});

test("TTL expiry resets inputs but preserves turret target", () => {
  const sim = new Simulation({ seed: 9, players: makePlayers(2) });
  clearWalls(sim);
  const t0 = placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 100, 0, 0);

  const cmdTick = sim.tick;
  const r = sim.applyCommand(0, { throttle: 1, turn: 1, turret: 90, fire: true, ttlMs: 100 });
  assert.equal(r.accepted, true);
  assert.equal(t0.ttlTicks, 3); // ceil(100*30/1000)
  assert.equal(t0.cmdTick, cmdTick);

  // ticks cmdTick, cmdTick+1, cmdTick+2: inputs active
  for (let i = 0; i < 3; i++) {
    const before = sim.tick;
    sim.step();
    assert.equal(before - cmdTick < 3, true);
    assert.equal(t0.throttle, 1, `throttle active on tick ${before}`);
    assert.equal(t0.turn, 1);
  }
  assert.equal(sim.tick, cmdTick + 3);

  const turretBeforeExpiryTick = t0.turretDeg;
  sim.step(); // executes tick cmdTick+3: TTL expired at tick start
  assert.equal(t0.throttle, 0);
  assert.equal(t0.turn, 0);
  assert.equal(t0.fire, false);
  assert.equal(t0.turretTargetDeg, 90);
  assert.equal(t0.cmdTick, cmdTick);
  // turret keeps slewing toward its retained target
  assert.ok(angleDiff(t0.turretDeg, Math.min(turretBeforeExpiryTick + 12, 90)) < 1e-9);
  // speed decays naturally toward 0 rather than snapping
  assert.ok(t0.speed > 0);
});

test("applyCommand validation: illegal commands rejected and do not reset silence timer", () => {
  const sim = new Simulation({ seed: 10, players: makePlayers(2) });
  clearWalls(sim);
  const t0 = tankOf(sim, 0);
  const t1 = tankOf(sim, 1);
  placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 100, 0, 0);

  const invalidInputs: unknown[] = [
    null,
    undefined,
    42,
    "cmd",
    [],
    {},
    { throttle: 1, turn: 0, turret: 0 }, // missing fire
    { throttle: 1, turn: 0, fire: false }, // missing turret
    { turn: 0, turret: 0, fire: false }, // missing throttle
    { throttle: NaN, turn: 0, turret: 0, fire: false },
    { throttle: Infinity, turn: 0, turret: 0, fire: false },
    { throttle: 0, turn: Infinity, turret: 0, fire: false },
    { throttle: 0, turn: 0, turret: -Infinity, fire: false },
    { throttle: 0, turn: 0, turret: 0, fire: "yes" },
    { throttle: 0, turn: 0, turret: 0, fire: false, ttlMs: "1500" },
    { throttle: 0, turn: 0, turret: 0, fire: false, ttlMs: NaN },
    { throttle: 0, turn: 0, turret: 0, fire: false, ttlMs: Infinity },
  ];
  for (const raw of invalidInputs) {
    const r = sim.applyCommand(0, raw);
    assert.equal(r.accepted, false);
    assert.equal(typeof r.error, "string");
  }
  assert.equal(t0.lastValidCommandTick, 0);
  assert.equal(t0.cmdTick, -1e9);

  // invalid seat
  assert.equal(sim.applyCommand(99, { throttle: 0, turn: 0, turret: 0, fire: false }).accepted, false);

  // legal clamping / defaults / modulo
  sim.tick = 7;
  const ok = sim.applyCommand(0, {
    throttle: -3,
    turn: 4,
    turret: 730,
    fire: true,
    ttlMs: 50,
  });
  assert.equal(ok.accepted, true);
  assert.equal(t0.throttle, -1);
  assert.equal(t0.turn, 1);
  assert.ok(angleDiff(t0.turretTargetDeg, 10) < 1e-9); // 730 mod 360
  assert.equal(t0.ttlTicks, 3); // ttlMs clamps 50 -> 100
  assert.equal(t0.lastValidCommandTick, 7);
  assert.equal(t0.cmdTick, 7);

  // ttlMs default 1500 => 45 ticks; high clamp 5000 => 150 ticks
  sim.applyCommand(0, { throttle: 0, turn: 0, turret: 360, fire: false });
  assert.equal(t0.ttlTicks, 45);
  assert.ok(angleDiff(t0.turretTargetDeg, 0) < 1e-9); // 360 mod 360
  sim.applyCommand(0, { throttle: 0, turn: 0, turret: -10, fire: false, ttlMs: 9000 });
  assert.equal(t0.ttlTicks, 150);
  assert.ok(angleDiff(t0.turretTargetDeg, 350) < 1e-9);
});

test("silence forfeit happens at tick 450 and invalid commands do not extend it", () => {
  const sim = new Simulation({ seed: 11, players: makePlayers(2) });
  clearWalls(sim);
  placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 100, 0, 0);
  const t0 = tankOf(sim, 0);

  // advance to tick 10, then keep seat 1 alive with a valid command
  for (let t = 0; t < 10; t++) {
    const res = sim.step();
    assert.equal(res.ended, false);
  }
  assert.equal(sim.tick, 10);
  assert.equal(
    sim.applyCommand(1, { throttle: 0, turn: 0, turret: 0, fire: false, ttlMs: 5000 }).accepted,
    true,
  );

  // ticks 10..449: seat0 only sends invalid commands, seat1 remains valid until its own silence
  for (let t = 10; t < SILENCE_TICKS; t++) {
    if (t % 50 === 0) {
      const r = sim.applyCommand(0, { throttle: 0, turn: 0, fire: false });
      assert.equal(r.accepted, false);
    }
    const res = sim.step();
    assert.equal(res.ended, false, `should not end before tick 450 (tick ${t})`);
    assert.equal(res.events.some((e) => e.type === "forfeit"), false);
  }
  assert.equal(sim.tick, SILENCE_TICKS);
  assert.equal(t0.forfeited, false);

  // invalid at tick 450 must not reset the timer
  assert.equal(sim.applyCommand(0, { throttle: 0, turn: 0, turret: 0, fire: "no" }).accepted, false);
  assert.equal(t0.lastValidCommandTick, 0);
  const finalRes = sim.step();
  assert.equal(finalRes.ended, true);
  assert.equal(finalRes.reason, "forfeit");
  const forfeits = finalRes.events.filter((e) => e.type === "forfeit");
  assert.deepEqual(forfeits, [{ tick: SILENCE_TICKS, type: "forfeit", seat: 0, reason: "silence" }]);
  assert.equal(t0.forfeited, true);
  assert.equal(t0.alive, false);
  assert.equal(t0.deathTick, SILENCE_TICKS);
});

// --- 4. firing --------------------------------------------------------------

test("firing: 600ms cooldown (18 ticks), constant bullet speed 420 / 14px per tick, self-hit ignored pre-bounce", () => {
  const sim = new Simulation({ seed: 12, players: makePlayers(2) });
  clearWalls(sim);
  const t0 = placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 100, 0, 0);

  const cmd = sim.applyCommand(0, { throttle: 0, turn: 0, turret: 0, fire: true, ttlMs: 5000 });
  assert.equal(cmd.accepted, true);

  let res = sim.step(); // tick 0
  assert.equal(res.events.length, 0);
  let snap = sim.snapshot();
  assert.equal(snap.bullets.length, 1);
  let b = snap.bullets[0];
  assert.equal(b.id, 1);
  assert.equal(b.owner, 0);
  assert.ok(Math.abs(Math.hypot(b.vx, b.vy) - RULES.bullet.speed) < 1e-9);
  assert.ok(Math.abs(b.vx - RULES.bullet.speed) < 1e-9);
  assert.ok(Math.abs(b.vy) < 1e-9);
  assert.ok(Math.abs(b.x - (360 + 14)) < 1e-6);
  assert.ok(Math.abs(b.y - 360) < 1e-9);
  assert.equal(b.bouncesLeft, RULES.bullet.maxBounces);
  assert.equal(b.distanceLeftPx, RULES.bullet.maxDistancePx - 14);
  assert.equal(b.bounced, false);
  assert.equal(snap.tanks[0].cooldownMs, 600);
  assert.equal(snap.tanks[0].hp, 3); // self-hit ignored before first bounce

  let prevX = b.x;
  for (let i = 0; i < 17; i++) {
    res = sim.step(); // ticks 1..17
    snap = sim.snapshot();
    assert.equal(snap.bullets.length, 1, `only one bullet before cooldown expires (step ${i + 1})`);
    b = snap.bullets[0];
    assert.ok(Math.abs(b.x - prevX - 14) < 1e-6, `14px/tick at step ${i + 1}`);
    assert.ok(Math.abs(Math.hypot(b.vx, b.vy) - RULES.bullet.speed) < 1e-9);
    prevX = b.x;
    assert.equal(snap.tanks[0].hp, 3);
  }
  assert.equal(sim.snapshot().tanks[0].cooldownMs, Math.round(1 * TICK_MS));

  // tick 18: cooldown reaches 0 and a second bullet fires
  res = sim.step();
  snap = sim.snapshot();
  assert.equal(snap.bullets.length, 2);
  assert.deepEqual(snap.bullets.map((bb) => bb.id), [1, 2]);
  assert.equal(snap.tanks[0].cooldownMs, 600);
  assert.ok(Math.abs(snap.bullets[1].x - 374) < 1e-6);
  assert.equal(t0.speed, 0);
});

test("self-hit is ignored before first bounce and allowed after first bounce", () => {
  const sim = new Simulation({ seed: 13, players: makePlayers(2) });
  clearWalls(sim);
  const t0 = placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 100, 0, 0);

  // Unbounced bullet passes through its owner (injected 30px to the right, moving left)
  injectBullet(sim, { owner: 0, x: 390, y: 360, vx: -RULES.bullet.speed, vy: 0, bounced: false });
  for (let i = 0; i < 4; i++) {
    const res = sim.step();
    assert.equal(res.events.some((e) => e.type === "hit"), false);
  }
  assert.equal(t0.hp, 3);
  assert.equal(t0.kills, 0);
  assert.equal(t0.damage, 0);

  // Bounced bullet hits its owner
  const sim2 = new Simulation({ seed: 14, players: makePlayers(2) });
  clearWalls(sim2);
  const o0 = placeTank(sim2, 0, 360, 360, 0, 0);
  placeTank(sim2, 1, 100, 100, 0, 0);
  injectBullet(sim2, {
    owner: 0,
    x: 390,
    y: 360,
    vx: -RULES.bullet.speed,
    vy: 0,
    bounced: true,
    bounceCount: 1,
    traveled: 100,
  });
  const res2 = sim2.step();
  assert.deepEqual(res2.events, [{ tick: 0, type: "hit", target: 0, by: 0, hp: 2 }]);
  assert.equal(o0.hp, 2);
  assert.equal(o0.damage, 1);
  assert.equal(o0.kills, 0);
  assert.equal(sim2.snapshot().bullets.length, 0);
});

// --- 5. ricochet / walls ----------------------------------------------------

test("ricochet: vertical/horizontal boundary and steel reflection", () => {
  // vertical boundary (right wall)
  const sim = new Simulation({ seed: 20, players: makePlayers(2) });
  clearWalls(sim);
  placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 620, 0, 0);
  injectBullet(sim, { owner: 1, x: 710, y: 300, vx: RULES.bullet.speed, vy: 0, bounced: false });
  sim.step();
  let snap = sim.snapshot(); // bullet belongs to seat1, tank0 is at 360,300? tank0 at 360,360 not hit
  assert.equal(snap.bullets.length, 1);
  let b = snap.bullets[0];
  assert.ok(b.vx < 0, `vertical wall flips vx: ${b.vx}`);
  assert.ok(Math.abs(b.vy) < 1e-9);
  assert.ok(Math.abs(b.x - 708) < 1e-3, `position after reflection ${b.x}`);
  assert.ok(b.x <= RULES.arena.width - RULES.bullet.radius + 1e-6);
  assert.equal(b.bounced, true);
  assert.equal(b.bouncesLeft, RULES.bullet.maxBounces - 1);

  // horizontal boundary (top wall)
  const sim2 = new Simulation({ seed: 21, players: makePlayers(2) });
  clearWalls(sim2);
  placeTank(sim2, 0, 360, 360, 0, 0);
  placeTank(sim2, 1, 100, 620, 0, 0);
  injectBullet(sim2, { owner: 1, x: 300, y: 10, vx: 0, vy: -RULES.bullet.speed, bounced: false });
  sim2.step();
  snap = sim2.snapshot();
  b = snap.bullets[0];
  assert.ok(b.vy > 0, `horizontal wall flips vy: ${b.vy}`);
  assert.ok(Math.abs(b.vx) < 1e-9);
  assert.ok(Math.abs(b.y - 12) < 1e-3, `position after horizontal reflection ${b.y}`);

  // vertical steel wall face
  const sim3 = new Simulation({ seed: 22, players: makePlayers(2) });
  clearWalls(sim3);
  placeTank(sim3, 0, 360, 360, 0, 0);
  placeTank(sim3, 1, 100, 100, 0, 0);
  sim3.walls.push({ x: 300, y: 300, w: 60, h: 60, type: "steel", hp: -1 });
  injectBullet(sim3, { owner: 1, x: 290, y: 330, vx: RULES.bullet.speed, vy: 0, bounced: false });
  sim3.step();
  snap = sim3.snapshot();
  b = snap.bullets[0];
  assert.ok(b.vx < 0, `vertical steel flips vx: ${b.vx}`);
  assert.ok(Math.abs(b.vy) < 1e-9);
  assert.ok(b.x < 300, `bullet stays left of steel wall: ${b.x}`);
  assert.equal(b.bounced, true);
  assert.equal(b.bouncesLeft, RULES.bullet.maxBounces - 1);

  // horizontal steel wall face (moving up into the bottom face)
  const sim4 = new Simulation({ seed: 23, players: makePlayers(2) });
  clearWalls(sim4);
  placeTank(sim4, 0, 360, 360, 0, 0);
  placeTank(sim4, 1, 100, 100, 0, 0);
  sim4.walls.push({ x: 300, y: 300, w: 60, h: 60, type: "steel", hp: -1 });
  injectBullet(sim4, { owner: 1, x: 330, y: 370, vx: 0, vy: -RULES.bullet.speed, bounced: false });
  sim4.step();
  snap = sim4.snapshot();
  b = snap.bullets[0];
  assert.ok(b.vy > 0, `horizontal steel flips vy: ${b.vy}`);
  assert.ok(Math.abs(b.vx) < 1e-9);
  assert.ok(b.y > 360, `bullet stays below steel wall: ${b.y}`);
  assert.equal(b.bouncesLeft, RULES.bullet.maxBounces - 1);
});

test("max 4 bounces: 4th contact reflects, 5th contact removes the bullet", () => {
  // 4th bounce allowed
  const sim = new Simulation({ seed: 24, players: makePlayers(2) });
  clearWalls(sim);
  placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 620, 0, 0);
  injectBullet(sim, {
    owner: 1,
    x: 10,
    y: 300,
    vx: -RULES.bullet.speed,
    vy: 0,
    bounceCount: RULES.bullet.maxBounces - 1,
    bounced: true,
  });
  sim.step();
  let snap = sim.snapshot();
  assert.equal(snap.bullets.length, 1);
  assert.equal(snap.bullets[0].bouncesLeft, 0);
  assert.ok(snap.bullets[0].vx > 0);

  // 5th contact removes
  const sim2 = new Simulation({ seed: 25, players: makePlayers(2) });
  clearWalls(sim2);
  placeTank(sim2, 0, 360, 360, 0, 0);
  placeTank(sim2, 1, 100, 620, 0, 0);
  injectBullet(sim2, {
    owner: 1,
    x: 10,
    y: 300,
    vx: -RULES.bullet.speed,
    vy: 0,
    bounceCount: RULES.bullet.maxBounces,
    bounced: true,
  });
  sim2.step();
  snap = sim2.snapshot();
  assert.equal(snap.bullets.length, 0);
});

test("max flight distance 1200px removes bullet", () => {
  const sim = new Simulation({ seed: 26, players: makePlayers(2) });
  clearWalls(sim);
  placeTank(sim, 0, 100, 100, 0, 0);
  placeTank(sim, 1, 100, 700, 0, 0);
  injectBullet(sim, { owner: 0, x: 200, y: 360, vx: RULES.bullet.speed, vy: 0, bounced: false });

  // 1200 / 14 = 85.714 ticks => alive after 85 ticks, removed on tick 86
  for (let i = 0; i < 85; i++) {
    sim.step();
    const snap = sim.snapshot();
    assert.equal(snap.bullets.length, 1, `alive after ${i + 1} ticks`);
    assert.ok(snap.bullets[0].distanceLeftPx >= 1);
  }
  assert.equal(sim.snapshot().bullets[0].distanceLeftPx, 10);
  sim.step(); // 86th tick
  assert.equal(sim.snapshot().bullets.length, 0);
});

test("brick walls: hp decrement, bullet gone, hp 0 destruction + wall_break + wallsVersion", () => {
  const sim = new Simulation({ seed: 27, players: makePlayers(2) });
  clearWalls(sim);
  placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 100, 0, 0);
  const wall: Wall = { x: 300, y: 300, w: 60, h: 60, type: "brick", hp: RULES.wall.brickHp };
  sim.walls.push(wall);

  // First hit: hp 2 -> 1, bullet disappears, no wall_break
  injectBullet(sim, { owner: 1, x: 290, y: 330, vx: RULES.bullet.speed, vy: 0, bounced: false });
  let res = sim.step();
  assert.equal(res.events.length, 0);
  assert.equal(wall.hp, 1);
  assert.equal(sim.snapshot().bullets.length, 0);
  assert.equal(sim.wallsVersion, 0);
  assert.equal(sim.walls.includes(wall), true);

  // Second hit: hp 0, wall removed, wallsVersion++, wall_break event with cell top-left px
  injectBullet(sim, { owner: 1, x: 290, y: 330, vx: RULES.bullet.speed, vy: 0, bounced: false });
  res = sim.step();
  assert.deepEqual(res.events, [{ tick: 1, type: "wall_break", x: 300, y: 300 }]);
  assert.equal(sim.wallsVersion, 1);
  assert.equal(sim.walls.includes(wall), false);
  assert.equal(sim.snapshot({ includeWalls: true }).walls?.length, 0);
  assert.equal(sim.snapshot().bullets.length, 0);
});

test("tank-wall sliding: tank does not pass through or overlap walls", () => {
  const sim = new Simulation({ seed: 28, players: makePlayers(2) });
  clearWalls(sim);
  const t0 = placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 100, 0, 0);
  sim.walls.push({ x: 400, y: 340, w: 60, h: 60, type: "steel", hp: -1 });
  sim.applyCommand(0, { throttle: 1, turn: 0, turret: 0, fire: false, ttlMs: 5000 });
  for (let i = 0; i < 40; i++) sim.step();
  const body = { x: 400, y: 340, w: 60, h: 60 };
  const nx = Math.max(body.x, Math.min(t0.x, body.x + body.w));
  const ny = Math.max(body.y, Math.min(t0.y, body.y + body.h));
  const dist = Math.hypot(t0.x - nx, t0.y - ny);
  assert.ok(dist >= RULES.tank.radius - 1e-6, `tank must not overlap wall, dist=${dist} x=${t0.x}`);
  assert.ok(t0.x < 400, `tank stopped/slid before wall, x=${t0.x}`);
});

// --- 6. damage / death / kill attribution ----------------------------------

test("3 hits kill, hit/destroyed events, kill/damage attribution, last_alive", () => {
  const sim = new Simulation({ seed: 30, players: makePlayers(2) });
  clearWalls(sim);
  const t0 = placeTank(sim, 0, 360, 360, 0, 0);
  const t1 = placeTank(sim, 1, 450, 360, 180, 180);
  sim.applyCommand(0, { throttle: 0, turn: 0, turret: 0, fire: true, ttlMs: 5000 });
  sim.applyCommand(1, { throttle: 0, turn: 0, turret: 180, fire: false, ttlMs: 5000 });

  const allEvents: SimEvent[] = [];
  let endedAt = -1;
  let endReason: string | undefined;
  for (let i = 0; i < 200; i++) {
    const res = sim.step();
    allEvents.push(...res.events);
    if (res.ended) {
      endedAt = sim.tick;
      endReason = res.reason;
      break;
    }
  }
  assert.ok(endedAt > 0, "match should end");
  assert.equal(endReason, "last_alive");

  const hits = allEvents.filter((e) => e.type === "hit");
  assert.equal(hits.length, 3);
  assert.deepEqual(
    hits.map((e) => (e.type === "hit" ? { target: e.target, by: e.by, hp: e.hp } : null)),
    [
      { target: 1, by: 0, hp: 2 },
      { target: 1, by: 0, hp: 1 },
      { target: 1, by: 0, hp: 0 },
    ],
  );
  const destroyed = allEvents.filter((e) => e.type === "destroyed");
  assert.equal(destroyed.length, 1);
  assert.deepEqual(destroyed[0], { tick: hits[2].tick, type: "destroyed", target: 1, by: 0 });

  assert.equal(t0.kills, 1);
  assert.equal(t0.damage, 3);
  assert.equal(t0.hp, 3);
  assert.equal(t0.alive, true);
  assert.equal(t1.hp, 0);
  assert.equal(t1.alive, false);
  assert.equal(t1.deathTick, hits[2].tick);

  const snap = sim.snapshot();
  assert.equal(snap.tanks[0].alive, true);
  assert.equal(snap.tanks[1].alive, false);
  assert.equal(snap.tanks[1].hp, 0);
  assert.equal(snap.tanks[0].kills, 1);
  assert.equal(snap.tanks[0].damage, 3);

  const rank = sim.ranking("last_alive");
  assert.equal(rank.length, 2);
  assert.equal(rank[0].seat, 0);
  assert.equal(rank[0].rank, 1);
  assert.equal(rank[0].alive, true);
  assert.equal(rank[1].seat, 1);
  assert.equal(rank[1].rank, 2);
  assert.equal(rank[1].alive, false);
  assert.equal(rank[1].deathTick, hits[2].tick);
});

test("self-kill gives damage but no kill; destroyed by self seat", () => {
  const sim = new Simulation({ seed: 31, players: makePlayers(2) });
  clearWalls(sim);
  const t0 = placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 100, 0, 0);
  t0.hp = 1;
  injectBullet(sim, {
    owner: 0,
    x: 390,
    y: 360,
    vx: -RULES.bullet.speed,
    vy: 0,
    bounced: true,
    bounceCount: 1,
  });
  const res = sim.step();
  assert.equal(res.ended, true);
  assert.equal(res.reason, "last_alive");
  assert.deepEqual(res.events, [
    { tick: 0, type: "hit", target: 0, by: 0, hp: 0 },
    { tick: 0, type: "destroyed", target: 0, by: 0 },
  ]);
  assert.equal(t0.alive, false);
  assert.equal(t0.kills, 0);
  assert.equal(t0.damage, 1);
  const rank = sim.ranking("last_alive");
  assert.equal(rank[0].seat, 1);
  assert.equal(rank[1].seat, 0);
});

test("tank-tank separation pushes overlapping tanks apart deterministically", () => {
  const sim = new Simulation({ seed: 32, players: makePlayers(2) });
  clearWalls(sim);
  const t0 = placeTank(sim, 0, 360, 360, 0, 0);
  const t1 = placeTank(sim, 1, 370, 360, 180, 180);
  sim.step();
  const dist = Math.hypot(t1.x - t0.x, t1.y - t0.y);
  const minDist = RULES.tank.radius * 2;
  assert.ok(dist >= minDist - 1e-6, `separated distance ${dist}`);
  assert.ok(Math.abs(dist - minDist) < 1e-6, `pushed to exactly ${minDist}, got ${dist}`);
  // symmetric half push
  assert.ok(Math.abs(t0.x - 349) < 1e-6, `t0.x=${t0.x}`);
  assert.ok(Math.abs(t1.x - 381) < 1e-6, `t1.x=${t1.x}`);
  assert.ok(Math.abs(t0.y - 360) < 1e-9);
  assert.ok(Math.abs(t1.y - 360) < 1e-9);
});

// --- 7. ranking -------------------------------------------------------------

test("timeout ranking: hp -> kills -> damage -> seed hash, dead after survivors", () => {
  const seed = 13579;
  const sim = new Simulation({ seed, players: makePlayers(5) });
  clearWalls(sim);
  const tanks = internals(sim).tanks;

  const stats: { seat: number; hp: number; kills: number; damage: number; alive: boolean; deathTick: number | null }[] = [
    { seat: 0, hp: 3, kills: 0, damage: 2, alive: true, deathTick: null },
    { seat: 1, hp: 3, kills: 1, damage: 0, alive: true, deathTick: null },
    { seat: 2, hp: 2, kills: 9, damage: 9, alive: true, deathTick: null },
    { seat: 3, hp: 3, kills: 0, damage: 2, alive: true, deathTick: null },
    { seat: 4, hp: 0, kills: 5, damage: 5, alive: false, deathTick: 50 },
  ];
  for (const s of stats) {
    const t = tanks.find((tk) => tk.seat === s.seat);
    assert.ok(t);
    t.hp = s.hp;
    t.kills = s.kills;
    t.damage = s.damage;
    t.alive = s.alive;
    t.forfeited = false;
    t.deathTick = s.deathTick;
  }
  sim.tick = ROUND_TICKS;
  assert.deepEqual(sim.getEnd(), { ended: true, reason: "timeout" });

  const hash0 = hashSeat(seed, 0);
  const hash3 = hashSeat(seed, 3);
  const tieOrder = hash0 < hash3 ? [0, 3] : [3, 0];
  const expected = [1, ...tieOrder, 2, 4];
  const rank = sim.ranking("timeout");
  assert.deepEqual(rank.map((r) => r.seat), expected);
  assert.deepEqual(rank.map((r) => r.rank), [1, 2, 3, 4, 5]);

  const bySeat = new Map(rank.map((r) => [r.seat, r]));
  assert.equal(bySeat.get(1)?.survivedMs, 90000);
  assert.equal(bySeat.get(4)?.survivedMs, Math.round(50 * TICK_MS));
  assert.equal(bySeat.get(4)?.alive, false);
  assert.equal(bySeat.get(4)?.deathTick, 50);
  assert.equal(bySeat.get(1)?.name, "P1");
  assert.equal(bySeat.get(1)?.model, "model-1");
  assert.equal(bySeat.get(1)?.color, makePlayers(5)[1].color);
});

test("simultaneous deaths tiebreak: deathTick desc, then kills desc, damage desc, hash asc", () => {
  const seed = 24680;
  const sim = new Simulation({ seed, players: makePlayers(4) });
  clearWalls(sim);
  const tanks = internals(sim).tanks;
  sim.tick = 100;

  // seat0 survivor; seat3 died later; seat1/2 same tick
  const setAll = (
    seat: number,
    alive: boolean,
    deathTick: number | null,
    kills: number,
    damage: number,
  ) => {
    const t = tanks.find((tk) => tk.seat === seat);
    assert.ok(t);
    t.alive = alive;
    t.forfeited = false;
    t.deathTick = deathTick;
    t.kills = kills;
    t.damage = damage;
    t.hp = alive ? 3 : 0;
  };
  setAll(0, true, null, 0, 0);
  setAll(1, false, 50, 0, 0);
  setAll(2, false, 50, 0, 0);
  setAll(3, false, 60, 0, 0);

  // later death beats earlier death even with fewer kills
  let rank = sim.ranking("last_alive");
  let h1 = hashSeat(seed, 1);
  let h2 = hashSeat(seed, 2);
  let tie = h1 < h2 ? [1, 2] : [2, 1];
  assert.deepEqual(rank.map((r) => r.seat), [0, 3, ...tie]);
  assert.equal(rank[1].deathTick, 60);
  assert.equal(rank[2].survivedMs, Math.round(50 * TICK_MS));
  assert.equal(rank[0].survivedMs, Math.round(100 * TICK_MS));

  // same tick: kills desc beats hash
  setAll(1, false, 50, 2, 0);
  setAll(2, false, 50, 0, 5);
  rank = sim.ranking("last_alive");
  assert.deepEqual(rank.map((r) => r.seat), [0, 3, 1, 2]);

  // equal kills: damage desc
  setAll(1, false, 50, 0, 1);
  setAll(2, false, 50, 0, 3);
  rank = sim.ranking("last_alive");
  assert.deepEqual(rank.map((r) => r.seat), [0, 3, 2, 1]);

  // equal stats: hash asc
  setAll(1, false, 50, 0, 0);
  setAll(2, false, 50, 0, 0);
  h1 = hashSeat(seed, 1);
  h2 = hashSeat(seed, 2);
  tie = h1 < h2 ? [1, 2] : [2, 1];
  rank = sim.ranking("last_alive");
  assert.deepEqual(rank.map((r) => r.seat), [0, 3, ...tie]);
});

test("forfeit standings: unique non-forfeited forced first, others by death/forfeit ordering", () => {
  const seed = 112233;
  const sim = new Simulation({ seed, players: makePlayers(4) });
  clearWalls(sim);
  placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 100, 0, 0);
  placeTank(sim, 2, 600, 100, 0, 0);
  placeTank(sim, 3, 100, 600, 0, 0);

  const ev0 = sim.forfeitSeat(0, "disconnect");
  assert.deepEqual(ev0, { tick: 0, type: "forfeit", seat: 0, reason: "disconnect" });
  assert.equal(sim.getEnd().ended, false);
  assert.equal(sim.forfeitSeat(0, "again"), null);
  assert.equal(sim.forfeitSeat(77, "bad_seat"), null);

  for (let i = 0; i < 5; i++) {
    const res = sim.step();
    assert.equal(res.ended, false);
  }
  assert.equal(sim.tick, 5);

  const ev2 = sim.forfeitSeat(2, "leave");
  assert.deepEqual(ev2, { tick: 5, type: "forfeit", seat: 2, reason: "leave" });
  assert.equal(sim.getEnd().ended, false);
  const ev3 = sim.forfeitSeat(3, "leave");
  assert.deepEqual(ev3, { tick: 5, type: "forfeit", seat: 3, reason: "leave" });
  assert.deepEqual(sim.getEnd(), { ended: true, reason: "forfeit" });

  const h2 = hashSeat(seed, 2);
  const h3 = hashSeat(seed, 3);
  const tie = h2 < h3 ? [2, 3] : [3, 2];
  const rank = sim.ranking("forfeit");
  assert.deepEqual(rank.map((r) => r.seat), [1, ...tie, 0]);
  assert.deepEqual(rank.map((r) => r.rank), [1, 2, 3, 4]);

  assert.equal(rank[0].alive, true);
  assert.equal(rank[0].forfeited, false);
  assert.equal(rank[0].deathTick, null);
  assert.equal(rank[0].survivedMs, Math.round(5 * TICK_MS));
  assert.equal(rank[0].kills, 0);
  assert.equal(rank[0].damage, 0);

  const r0 = rank.find((r) => r.seat === 0);
  assert.equal(r0?.forfeited, true);
  assert.equal(r0?.alive, false);
  assert.equal(r0?.deathTick, 0);
  assert.equal(r0?.survivedMs, 0);
  assert.equal(r0?.kills, 0);
  assert.equal(r0?.damage, 0);

  const rTie = rank.filter((r) => r.seat === 2 || r.seat === 3);
  for (const r of rTie) {
    assert.equal(r.forfeited, true);
    assert.equal(r.alive, false);
    assert.equal(r.deathTick, 5);
    assert.equal(r.survivedMs, Math.round(5 * TICK_MS));
  }
  assert.deepEqual(sim.ranking("canceled"), []);
});

test("forfeitSeat can mark dead tanks and sequential forfeits of all players end canceled", () => {
  // dead tank silence forfeit keeps its original deathTick and yields a forfeit event
  const sim = new Simulation({ seed: 444, players: makePlayers(3) });
  clearWalls(sim);
  placeTank(sim, 0, 360, 360, 0, 0);
  placeTank(sim, 1, 100, 100, 0, 0);
  const dead = placeTank(sim, 2, 500, 360, 180, 180);
  dead.hp = 1;
  injectBullet(sim, { owner: 0, x: 470, y: 360, vx: RULES.bullet.speed, vy: 0, bounced: false });
  let res = sim.step();
  assert.equal(res.ended, false);
  assert.equal(dead.alive, false);
  assert.equal(dead.deathTick, 0);

  for (let t = 1; t <= SILENCE_TICKS; t++) {
    if (t % 100 === 0) {
      for (const seat of [0, 1]) {
        assert.equal(
          sim.applyCommand(seat, { throttle: 0, turn: 0, turret: 0, fire: false, ttlMs: 5000 }).accepted,
          true,
        );
      }
    }
    res = sim.step();
  }
  // step executed tick 450 at t = 450 (loop started at tick 1)
  assert.equal(sim.tick, SILENCE_TICKS + 1);
  assert.equal(dead.forfeited, true);
  assert.equal(dead.deathTick, 0); // preserved
  const deadForfeits = res.events.filter((e) => e.type === "forfeit");
  assert.equal(deadForfeits.length, 1);
  if (deadForfeits[0].type === "forfeit") {
    assert.equal(deadForfeits[0].seat, 2);
    assert.equal(deadForfeits[0].reason, "silence");
  }
  assert.equal(sim.getEnd().ended, false);

  // sequential forfeitSeat calls: active 1 -> forfeit, then active 0 -> canceled
  const simAll = new Simulation({ seed: 445, players: makePlayers(2) });
  assert.deepEqual(simAll.forfeitSeat(0, "disconnect"), {
    tick: 0,
    type: "forfeit",
    seat: 0,
    reason: "disconnect",
  });
  assert.deepEqual(simAll.getEnd(), { ended: true, reason: "forfeit" });
  assert.deepEqual(simAll.forfeitSeat(1, "disconnect"), {
    tick: 0,
    type: "forfeit",
    seat: 1,
    reason: "disconnect",
  });
  assert.deepEqual(simAll.getEnd(), { ended: true, reason: "canceled" });
  assert.deepEqual(simAll.ranking("canceled"), []);
});

// --- 8. end conditions ------------------------------------------------------

test("end conditions: last_alive, canceled when all forfeit, timeout at 2700 ticks, no stepping after ended", () => {
  // last_alive
  {
    const sim = new Simulation({ seed: 40, players: makePlayers(2) });
    clearWalls(sim);
    placeTank(sim, 0, 360, 360, 0, 0);
    const t1 = placeTank(sim, 1, 500, 360, 180, 180);
    t1.hp = 1;
    injectBullet(sim, { owner: 0, x: 470, y: 360, vx: RULES.bullet.speed, vy: 0, bounced: false });
    const res = sim.step();
    assert.equal(res.ended, true);
    assert.equal(res.reason, "last_alive");
    assert.equal(res.events.some((e) => e.type === "destroyed" && e.target === 1 && e.by === 0), true);
    assert.deepEqual(sim.getEnd(), { ended: true, reason: "last_alive" });
    const snapBefore = sim.snapshot({ includeWalls: true });
    const after = sim.step();
    assert.deepEqual(after, { events: [], ended: true, reason: "last_alive" });
    assert.deepEqual(sim.snapshot({ includeWalls: true }), snapBefore);
    const rank = sim.ranking("last_alive");
    assert.equal(rank[0].seat, 0);
    assert.equal(rank[1].seat, 1);
  }

  // canceled when all remaining players forfeit simultaneously (silence at tick 450)
  {
    const sim = new Simulation({ seed: 41, players: makePlayers(2) });
    clearWalls(sim);
    placeTank(sim, 0, 360, 360, 0, 0);
    placeTank(sim, 1, 100, 100, 0, 0);
    for (let t = 0; t < SILENCE_TICKS; t++) {
      const res = sim.step();
      assert.equal(res.ended, false);
    }
    assert.equal(sim.tick, SILENCE_TICKS);
    const res = sim.step(); // executes tick 450
    assert.equal(res.ended, true);
    assert.equal(res.reason, "canceled");
    const forfeits = res.events.filter((e) => e.type === "forfeit");
    assert.equal(forfeits.length, 2);
    for (const f of forfeits) {
      assert.equal(f.tick, SILENCE_TICKS);
      if (f.type === "forfeit") assert.equal(f.reason, "silence");
    }
    assert.deepEqual(sim.getEnd(), { ended: true, reason: "canceled" });
    assert.deepEqual(sim.ranking("canceled"), []);
    const after = sim.step();
    assert.deepEqual(after, { events: [], ended: true, reason: "canceled" });
    assert.equal(sim.tick, SILENCE_TICKS + 1);
  }

  // timeout at 2700 ticks
  {
    const sim = new Simulation({ seed: 42, players: makePlayers(2) });
    clearWalls(sim);
    placeTank(sim, 0, 360, 360, 0, 0);
    placeTank(sim, 1, 100, 100, 0, 0);
    let finalRes: ReturnType<Simulation["step"]> | null = null;
    for (let t = 0; t < ROUND_TICKS; t++) {
      if (t % 100 === 0) {
        for (let seat = 0; seat < 2; seat++) {
          const r = sim.applyCommand(seat, {
            throttle: 0,
            turn: 0,
            turret: 0,
            fire: false,
            ttlMs: 5000,
          });
          assert.equal(r.accepted, true);
        }
      }
      const res = sim.step();
      if (t < ROUND_TICKS - 1) {
        assert.equal(res.ended, false, `no early end at tick ${t}`);
      }
      finalRes = res;
    }
    assert.ok(finalRes);
    assert.equal(finalRes.ended, true);
    assert.equal(finalRes.reason, "timeout");
    assert.equal(sim.tick, ROUND_TICKS);
    assert.deepEqual(sim.getEnd(), { ended: true, reason: "timeout" });
    const snap = sim.snapshot();
    assert.equal(snap.tick, ROUND_TICKS);
    assert.equal(snap.remainingMs, 0);

    const before = sim.snapshot({ includeWalls: true });
    const after = sim.step();
    assert.deepEqual(after, { events: [], ended: true, reason: "timeout" });
    assert.equal(sim.tick, ROUND_TICKS);
    assert.deepEqual(sim.snapshot({ includeWalls: true }), before);

    const rank = sim.ranking("timeout");
    assert.equal(rank.length, 2);
    assert.equal(rank[0].rank, 1);
    assert.equal(rank[1].rank, 2);
  }
});

// --- snapshot ---------------------------------------------------------------

test("snapshot: includeWalls flag, defensive copies, remainingMs, sorted outputs", () => {
  const seed = 50;
  const sim = new Simulation({ seed, players: makePlayers(3) });
  const snapNoWalls = sim.snapshot();
  assert.equal("walls" in snapNoWalls, false);
  assert.equal(snapNoWalls.tick, 0);
  assert.equal(snapNoWalls.remainingMs, RULES.roundMs);
  assert.equal(snapNoWalls.wallsVersion, 0);
  assert.deepEqual(snapNoWalls.tanks.map((t) => t.seat), [0, 1, 2]);
  assert.deepEqual(snapNoWalls.bullets, []);

  const snapWalls = sim.snapshot({ includeWalls: true });
  assert.ok(snapWalls.walls);
  assert.deepEqual(snapWalls.walls, sim.walls);
  const firstWall = snapWalls.walls[0];
  assert.ok(firstWall);
  firstWall.hp = 123456;
  assert.notEqual(sim.walls[0].hp, 123456);

  // defensive tank copy
  snapWalls.tanks[0].hp = 99;
  assert.notEqual(sim.snapshot().tanks[0].hp, 99);

  // remainingMs follows executed ticks
  sim.walls.splice(0, sim.walls.length);
  sim.step();
  const s1 = sim.snapshot();
  assert.equal(s1.tick, 1);
  assert.equal(s1.remainingMs, Math.max(0, Math.round(RULES.roundMs - 1 * TICK_MS)));

  // wallsVersion reflected
  const sim2 = new Simulation({ seed, players: makePlayers(2) });
  clearWalls(sim2);
  placeTank(sim2, 0, 360, 360, 0, 0);
  placeTank(sim2, 1, 100, 100, 0, 0);
  sim2.walls.push({ x: 300, y: 300, w: 60, h: 60, type: "brick", hp: 1 });
  sim2.wallsVersion = 0;
  injectBullet(sim2, { owner: 1, x: 290, y: 330, vx: RULES.bullet.speed, vy: 0, bounced: false });
  sim2.step();
  assert.equal(sim2.wallsVersion, 1);
  assert.equal(sim2.snapshot().wallsVersion, 1);
  assert.deepEqual(sim2.snapshot({ includeWalls: true }).walls, []);
});
