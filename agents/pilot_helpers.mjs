// Optional client-side pilot helpers for LLM Tank Arena.
// Pure ESM, zero dependencies, no I/O, no clocks, deterministic.
// Server stays authoritative: these helpers only turn the public `state` JSON into
// lawful `tank_act` numbers. Shared open-source code for every agent.
//
// Rules v1.1 constants (keep in sync with docs/RULES.md / src/rules.ts):
//   arena 960x960, tile 60, tank radius 16, bullet radius 4, bullet speed 240 px/s,
//   max path 1200px, self-damage only AFTER a bullet's first wall bounce.

export const TILE = 60;
export const ARENA = 960;
export const NAV_STEP = 20; // fine navigation grid
export const TANK_RADIUS = 16;
export const BULLET_RADIUS = 4;
export const BULLET_SPEED = 240;
export const BULLET_RANGE = 1200;
export const SAFETY = 4; // extra margin beyond tank radius for nav clearance (16+4=20)
export const NAV_CLEAR = TANK_RADIUS + SAFETY; // 20
export const LOS_INFLATE = BULLET_RADIUS + 2; // 6px: never fire through walls/corners
export const HIT_RADIUS = TANK_RADIUS + BULLET_RADIUS; // 20px

const DEG = Math.PI / 180;

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function normDeg(d) {
  const r = d % 360;
  return r < 0 ? r + 360 : r;
}

/** Shortest signed angle from `from` to `to`, in (-180, 180]. */
export function signedAngle(from, to) {
  let d = (to - from) % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

/** Build wall rects + nav grid from state.wallGrid (16 strings of 16 chars). */
export function buildMap(wallGrid) {
  if (!Array.isArray(wallGrid) || wallGrid.length === 0) {
    throw new Error("wallGrid missing");
  }
  const rows = wallGrid.length;
  const cols = wallGrid[0].length;
  const tile = TILE;
  const W = cols * tile;
  const H = rows * tile;
  const walls = [];
  for (let r = 0; r < rows; r++) {
    const line = String(wallGrid[r]);
    for (let c = 0; c < cols; c++) {
      if (line[c] === "#") walls.push({ x: c * tile, y: r * tile, w: tile, h: tile, c, r });
    }
  }
  return { cols, rows, tile, W, H, walls };
}

function rectsOverlapPoint(w, x, y, inflate) {
  return x >= w.x - inflate && x <= w.x + w.w + inflate && y >= w.y - inflate && y <= w.y + w.h + inflate;
}

function clampNum(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function pointRectDist(x, y, w) {
  const nx = clampNum(x, w.x, w.x + w.w);
  const ny = clampNum(y, w.y, w.y + w.h);
  return Math.hypot(x - nx, y - ny);
}

/** True when point (x,y) is at least `clear` px from every wall and the arena border. */
export function pointClear(map, x, y, clear = NAV_CLEAR) {
  if (x < clear || x > map.W - clear || y < clear || y > map.H - clear) return false;
  for (const w of map.walls) {
    if (rectsOverlapPoint(w, x, y, clear)) return false;
  }
  return true;
}

/** Segment vs axis-aligned rect (expanded by `inflate`), Liang-Barsky. Touching counts as hit. */
export function segmentHitsRect(ax, ay, bx, by, w, inflate = 0) {
  const x0 = w.x - inflate;
  const x1 = w.x + w.w + inflate;
  const y0 = w.y - inflate;
  const y1 = w.y + w.h + inflate;
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  const clip = (p, q) => {
    if (Math.abs(p) < 1e-12) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (!clip(-dx, ax - x0)) return false;
  if (!clip(dx, x1 - ax)) return false;
  if (!clip(-dy, ay - y0)) return false;
  if (!clip(dy, y1 - ay)) return false;
  return t0 <= t1;
}

/** True when the entire segment stays at least `clear` px from all walls and arena border. */
export function segmentClear(map, ax, ay, bx, by, clear = NAV_CLEAR) {
  if (!pointClear(map, ax, ay, clear) || !pointClear(map, bx, by, clear)) return false;
  for (const w of map.walls) {
    if (segmentHitsRect(ax, ay, bx, by, w, clear)) return false;
  }
  return true;
}

/** Exact line-of-fire test: segment must keep `inflate` px (default 6) from walls/border. */
export function hasLOS(map, a, b, inflate = LOS_INFLATE) {
  return segmentClear(map, a.x, a.y, b.x, b.y, inflate);
}

function navGrid(map) {
  if (map._nav) return map._nav;
  const ncols = Math.floor(map.W / NAV_STEP);
  const nrows = Math.floor(map.H / NAV_STEP);
  const free = new Uint8Array(ncols * nrows);
  const nodes = [];
  for (let r = 0; r < nrows; r++) {
    for (let c = 0; c < ncols; c++) {
      const x = c * NAV_STEP + NAV_STEP / 2;
      const y = r * NAV_STEP + NAV_STEP / 2;
      if (pointClear(map, x, y, NAV_CLEAR)) {
        free[r * ncols + c] = 1;
        nodes.push({ x, y, c, r, idx: r * ncols + c });
      }
    }
  }
  map._nav = { ncols, nrows, free, nodes };
  return map._nav;
}

function nearestFreeNode(map, x, y, clearance) {
  const nav = navGrid(map);
  const sorted = nav.nodes
    .map((n) => ({ n, d: (n.x - x) * (n.x - x) + (n.y - y) * (n.y - y) }))
    .sort((a, b) => a.d - b.d);
  for (let i = 0; i < Math.min(sorted.length, 40); i++) {
    const n = sorted[i].n;
    if (segmentClear(map, x, y, n.x, n.y, clearance)) return n;
  }
  return null;
}

class MinHeap {
  constructor() {
    this.a = [];
  }
  get size() {
    return this.a.length;
  }
  push(item) {
    const a = this.a;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].f <= a[i].f) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length && last) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l].f < a[m].f) m = l;
        if (r < a.length && a[r].f < a[m].f) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

/**
 * A* on a 20px navigation lattice with strict tank clearance and no corner cutting.
 * Returns { path: [{x,y}...], clearance } or null when unreachable.
 * Tries clearance 20 first, then 16 for tight spots.
 */
export function findPath(map, from, to, opts = {}) {
  const levels = opts.levels ?? [NAV_CLEAR, TANK_RADIUS];
  for (const clearance of levels) {
    const res = findPathAtClearance(map, from, to, clearance);
    if (res) return res;
  }
  return null;
}

function findPathAtClearance(map, from, to, clearance) {
  const nav = navGrid(map);
  const startNode = nearestFreeNode(map, from.x, from.y, clearance);
  const goalNode = nearestFreeNode(map, to.x, to.y, clearance);
  if (!startNode || !goalNode) return null;
  if (startNode.idx === goalNode.idx) {
    return { path: [{ x: startNode.x, y: startNode.y }], clearance };
  }
  const ncols = nav.ncols;
  const nrows = nav.nrows;
  const total = ncols * nrows;
  const gScore = new Float64Array(total).fill(Infinity);
  const came = new Int32Array(total).fill(-1);
  const closed = new Uint8Array(total);
  const heap = new MinHeap();
  const h = (c, r) => {
    const dx = Math.abs(c - goalNode.c);
    const dy = Math.abs(r - goalNode.r);
    return (Math.max(dx, dy) * 0.4142135623730951 + Math.min(dx, dy)) * NAV_STEP;
  };
  gScore[startNode.idx] = 0;
  heap.push({ idx: startNode.idx, c: startNode.c, r: startNode.r, f: h(startNode.c, startNode.r) });
  const dirs = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [1, 1, Math.SQRT2],
    [1, -1, Math.SQRT2],
    [-1, 1, Math.SQRT2],
    [-1, -1, Math.SQRT2],
  ];
  let found = false;
  while (heap.size > 0) {
    const cur = heap.pop();
    if (closed[cur.idx]) continue;
    closed[cur.idx] = 1;
    if (cur.idx === goalNode.idx) {
      found = true;
      break;
    }
    const x = cur.c * NAV_STEP + NAV_STEP / 2;
    const y = cur.r * NAV_STEP + NAV_STEP / 2;
    for (const [dc, dr, step] of dirs) {
      const nc = cur.c + dc;
      const nr = cur.r + dr;
      if (nc < 0 || nr < 0 || nc >= ncols || nr >= nrows) continue;
      const nidx = nr * ncols + nc;
      if (!nav.free[nidx] || closed[nidx]) continue;
      const nx = nc * NAV_STEP + NAV_STEP / 2;
      const ny = nr * NAV_STEP + NAV_STEP / 2;
      // Diagonal or straight, every edge must keep full clearance (no corner cutting).
      if (!segmentClear(map, x, y, nx, ny, clearance)) continue;
      const tentative = gScore[cur.idx] + step * NAV_STEP;
      if (tentative + 1e-9 < gScore[nidx]) {
        gScore[nidx] = tentative;
        came[nidx] = cur.idx;
        heap.push({ idx: nidx, c: nc, r: nr, f: tentative + h(nc, nr) });
      }
    }
  }
  if (!found) return null;
  const path = [];
  let cur = goalNode.idx;
  while (cur >= 0) {
    const c = cur % ncols;
    const r = Math.floor(cur / ncols);
    path.push({ x: c * NAV_STEP + NAV_STEP / 2, y: r * NAV_STEP + NAV_STEP / 2 });
    if (cur === startNode.idx) break;
    cur = came[cur];
  }
  path.reverse();
  return { path, clearance };
}

function pathLength(path) {
  let len = 0;
  for (let i = 1; i < path.length; i++) len += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
  return len;
}

/**
 * Choose a reachable ring position around the enemy with a clear firing lane.
 * Candidate radii 180/240/300px, every 20°, filtered by clearance + LOS.
 */
export function chooseFlankWaypoint(map, me, enemy) {
  const candidates = [];
  for (const radius of [180, 240, 300]) {
    for (let ang = 0; ang < 360; ang += 20) {
      const rad = ang * DEG;
      const x = clamp(enemy.x + Math.cos(rad) * radius, TANK_RADIUS + 6, map.W - TANK_RADIUS - 6);
      const y = clamp(enemy.y + Math.sin(rad) * radius, TANK_RADIUS + 6, map.H - TANK_RADIUS - 6);
      if (!pointClear(map, x, y, NAV_CLEAR + 2)) continue;
      if (!hasLOS(map, { x, y }, { x: enemy.x, y: enemy.y }, LOS_INFLATE)) continue;
      candidates.push({ x, y, dMe: Math.hypot(x - me.x, y - me.y) });
    }
  }
  candidates.sort((a, b) => a.dMe - b.dMe);
  let best = null;
  for (const cand of candidates.slice(0, 18)) {
    const nav = findPath(map, me, cand);
    if (!nav) continue;
    const len = pathLength(nav.path);
    const score = len + 0.35 * Math.hypot(cand.x - enemy.x, cand.y - enemy.y);
    if (!best || score < best.score) {
      best = { goal: { x: cand.x, y: cand.y }, path: nav.path, score, pathLen: len };
    }
  }
  return best;
}

/** Steer current hull toward a waypoint; includes forward/side wall probes + reverse fallback. */
export function steerTo(map, me, waypoint) {
  const dx = waypoint.x - me.x;
  const dy = waypoint.y - me.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 26) return { throttle: 0, turn: 0, arrived: true, diffDeg: 0, dist };
  const desired = normDeg(Math.atan2(dy, dx) / DEG);
  const diff = signedAngle(me.hullDeg, desired);
  const ad = Math.abs(diff);
  let turn = clamp(diff / 45, -1, 1);
  let throttle; // 1 forward, reverse negative
  if (ad < 25) throttle = 1;
  else if (ad < 80) throttle = 0.35;
  else if (ad < 130) throttle = 0;
  else throttle = -0.5;

  // Wall probe 38px ahead along the hull heading (tank radius 16 + safety 2).
  const heading = me.hullDeg * DEG;
  const px = me.x + Math.cos(heading) * 38;
  const py = me.y + Math.sin(heading) * 38;
  if (!pointClear(map, px, py, TANK_RADIUS + 2)) {
    const offsets = [45, -45, 90, -90];
    let best = null;
    for (const off of offsets) {
      const a = (me.hullDeg + off) * DEG;
      const tx = me.x + Math.cos(a) * 36;
      const ty = me.y + Math.sin(a) * 36;
      if (pointClear(map, tx, ty, TANK_RADIUS + 2)) {
        best = off;
        break;
      }
    }
    if (best === null) {
      // Boxed in on all probes: back out while turning toward the free side.
      throttle = -0.8;
      turn = 0.7;
    } else {
      turn = clamp(best / 45, -1, 1);
      throttle = Math.abs(best) <= 45 ? 0.25 : -0.35;
    }
  }
  return { throttle, turn, arrived: false, diffDeg: diff, dist };
}

/**
 * Simple lead aim for a 240 px/s constant-speed shell.
 * Target velocity = speed (signed, along hullDeg). Two/three fixed-point iterations, t <= 1.2s.
 */
export function leadAim(me, target) {
  const sp = Number.isFinite(target.speed) ? target.speed : 0;
  const hr = (Number.isFinite(target.hullDeg) ? target.hullDeg : 0) * DEG;
  const vx = Math.cos(hr) * sp;
  const vy = Math.sin(hr) * sp;
  let t = 0;
  let ax = target.x;
  let ay = target.y;
  for (let i = 0; i < 4; i++) {
    ax = target.x + vx * t;
    ay = target.y + vy * t;
    t = Math.min(Math.hypot(ax - me.x, ay - me.y) / BULLET_SPEED, 1.2);
  }
  ax = target.x + vx * t;
  ay = target.y + vy * t;
  const bearing = normDeg(Math.atan2(ay - me.y, ax - me.x) / DEG);
  return { bearing, x: ax, y: ay, t, errDeg: Math.abs(signedAngle(me.turretDeg, bearing)) };
}

function rayAabbEntry(px, py, ux, uy, w, inflate) {
  const x0 = w.x - inflate;
  const x1 = w.x + w.w + inflate;
  const y0 = w.y - inflate;
  const y1 = w.y + w.h + inflate;
  let txMin = -Infinity;
  let txMax = Infinity;
  let tyMin = -Infinity;
  let tyMax = Infinity;
  if (Math.abs(ux) < 1e-12) {
    if (px < x0 || px > x1) return null;
  } else {
    const t1 = (x0 - px) / ux;
    const t2 = (x1 - px) / ux;
    txMin = Math.min(t1, t2);
    txMax = Math.max(t1, t2);
  }
  if (Math.abs(uy) < 1e-12) {
    if (py < y0 || py > y1) return null;
  } else {
    const t1 = (y0 - py) / uy;
    const t2 = (y1 - py) / uy;
    tyMin = Math.min(t1, t2);
    tyMax = Math.max(t1, t2);
  }
  const tEnter = Math.max(txMin, tyMin);
  const tExit = Math.min(txMax, tyMax);
  if (tExit < tEnter || tExit < 0) return null;
  if (tEnter < 0) return null; // start inside expanded wall (shouldn't happen for a tank)
  const hitX = txMin >= tyMin - 1e-9;
  const hitY = tyMin >= txMin - 1e-9;
  return { t: tEnter, hitX, hitY };
}

function boundaryEntry(map, px, py, ux, uy) {
  let t = Infinity;
  let hitX = false;
  let hitY = false;
  const minX = BULLET_RADIUS;
  const maxX = map.W - BULLET_RADIUS;
  const minY = BULLET_RADIUS;
  const maxY = map.H - BULLET_RADIUS;
  if (ux < -1e-12) {
    const tt = (minX - px) / ux;
    if (tt >= 0 && tt < t) {
      t = tt;
      hitX = true;
      hitY = false;
    }
  } else if (ux > 1e-12) {
    const tt = (maxX - px) / ux;
    if (tt >= 0 && tt < t) {
      t = tt;
      hitX = true;
      hitY = false;
    }
  }
  if (uy < -1e-12) {
    const tt = (minY - py) / uy;
    if (tt >= 0 && tt < t) {
      t = tt;
      hitX = false;
      hitY = true;
    }
  } else if (uy > 1e-12) {
    const tt = (maxY - py) / uy;
    if (tt >= 0 && tt < t) {
      t = tt;
      hitX = false;
      hitY = true;
    }
  }
  return Number.isFinite(t) ? { t, hitX, hitY } : null;
}

function castWall(map, px, py, ux, uy, maxT) {
  let best = null;
  const b = boundaryEntry(map, px, py, ux, uy);
  if (b && b.t <= maxT) best = { t: b.t, hitX: b.hitX, hitY: b.hitY };
  for (const w of map.walls) {
    const hit = rayAabbEntry(px, py, ux, uy, w, BULLET_RADIUS);
    if (hit && hit.t <= maxT && (!best || hit.t < best.t - 1e-9)) {
      best = { t: hit.t, hitX: hit.hitX, hitY: hit.hitY };
    }
  }
  return best;
}

function interceptTime(px, py, ux, uy, e) {
  // Bullet starts at (px,py), velocity (ux,uy)*240; enemy at e.x/e.y moving along its hull.
  const ev = Number.isFinite(e.speed) ? e.speed : 0;
  const hr = (Number.isFinite(e.hullDeg) ? e.hullDeg : 0) * DEG;
  const dvx = Math.cos(hr) * ev - ux * BULLET_SPEED;
  const dvy = Math.sin(hr) * ev - uy * BULLET_SPEED;
  const r0x = e.x - px;
  const r0y = e.y - py;
  const a = dvx * dvx + dvy * dvy;
  if (a < 1e-12) return null;
  const b = 2 * (r0x * dvx + r0y * dvy);
  const c = r0x * r0x + r0y * r0y - HIT_RADIUS * HIT_RADIUS;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const sq = Math.sqrt(disc);
  let t = (-b - sq) / (2 * a);
  if (t < 0) t = (-b + sq) / (2 * a);
  return t >= 0 ? t : null;
}

function pointSegmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-9) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

/**
 * Would a shot along `aimDeg` bounce off a wall and come back within 20px of me?
 * Simulates up to 2 specular bounces, refreshing wall hit axes, and stops early if an
 * enemy tank sits in the line before the wall (bullet would hit it and vanish).
 */
export function selfRisk(map, me, aimDeg, enemies = []) {
  const rad = normDeg(aimDeg) * DEG;
  let x = me.x;
  let y = me.y;
  let ux = Math.cos(rad);
  let uy = Math.sin(rad);
  let remaining = BULLET_RANGE;
  for (let bounce = 0; bounce < 2; bounce++) {
    const hit = castWall(map, x, y, ux, uy, remaining);
    // Bullet would hit an enemy before the wall → safe (bullet disappears on enemy).
    const wallT = hit ? hit.t : remaining;
    let enemyHit = false;
    const maxT = Math.min(wallT, remaining) / BULLET_SPEED;
    for (const e of enemies) {
      if (!e || e.alive === false || e.forfeited) continue;
      const tSec = interceptTime(x, y, ux, uy, e);
      if (tSec !== null && tSec <= maxT + 1e-6) {
        enemyHit = true;
        break;
      }
    }
    if (enemyHit) return false;
    if (!hit) return false;
    // Move to wall contact and reflect.
    x += ux * hit.t;
    y += uy * hit.t;
    remaining -= hit.t;
    if (remaining <= 1) return false;
    const oldUx = ux;
    const oldUy = uy;
    if (hit.hitX) ux = -oldUx;
    if (hit.hitY) uy = -oldUy;
    if (!hit.hitX && !hit.hitY) {
      ux = -oldUx;
      uy = -oldUy;
    }
    // After first bounce, check whether reflected segment passes near me.
    const nx = x + ux * remaining;
    const ny = y + uy * remaining;
    if (pointSegmentDistance(me.x, me.y, x, y, nx, ny) <= HIT_RADIUS + 1) return true;
  }
  return false;
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

/**
 * Turn one `state` JSON into one lawful tank_act command plus debug reasons.
 * opts: { mode: 'engage'|'flank'|'hold'|'retreat', target: 'nearest'|<seat>, ttlMs, fireDeg }
 */
export function planAssistedAct(state, opts = {}) {
  const mode = String(opts.mode || "engage").toLowerCase();
  const ttlMs = clamp(Math.round(Number.isFinite(opts.ttlMs) ? opts.ttlMs : 8000), 100, 8000);
  const fireDeg = Number.isFinite(opts.fireDeg) ? opts.fireDeg : 10;
  const map = opts.map || buildMap(state.wallGrid);
  const me = state.me;
  const tanks = Array.isArray(state.tanks) ? state.tanks : [];
  const enemies = tanks.filter((t) => t && t.alive !== false && !t.forfeited && t.seat !== me.seat);
  let target = null;
  if (opts.target === undefined || opts.target === null || opts.target === "nearest") {
    let best = Infinity;
    for (const e of enemies) {
      const d = Math.hypot(e.x - me.x, e.y - me.y);
      if (d < best) {
        best = d;
        target = e;
      }
    }
  } else {
    target = enemies.find((e) => e.seat === Number(opts.target)) || null;
  }

  if (!me.alive || !target) {
    return {
      action: { throttle: 0, turn: me.alive ? 0.4 : 0, turret: Math.round(me.turretDeg || 0), fire: false, ttlMs },
      debug: {
        reason: me.alive ? "no_target" : "dead",
        mode,
        targetSeat: target ? target.seat : null,
        hp: me.hp,
        alive: me.alive,
      },
    };
  }

  const aim = leadAim(me, target);
  const dist = Math.hypot(target.x - me.x, target.y - me.y);
  const los = hasLOS(map, me, { x: aim.x, y: aim.y }, LOS_INFLATE);
  let route = null;
  let goal = null;
  let goalKind = "hold";
  let fireAllowedByMode = mode !== "retreat";
  let throttle = 0;
  let turn = 0;

  if (mode === "hold") {
    goalKind = "hold";
  } else if (mode === "retreat") {
    const away = normDeg(Math.atan2(me.y - target.y, me.x - target.x) / DEG);
    const gx = clamp(me.x + Math.cos(away * DEG) * 220, 30, map.W - 30);
    const gy = clamp(me.y + Math.sin(away * DEG) * 220, 30, map.H - 30);
    goalKind = "retreat";
    goal = { x: gx, y: gy };
    const p = findPath(map, me, goal);
    if (p) route = p.path;
    else {
      turn = signedAngle(me.hullDeg, away) >= 0 ? 0.7 : -0.7;
      throttle = 0.5;
    }
  } else if (mode === "flank") {
    const flank = chooseFlankWaypoint(map, me, target);
    if (flank) {
      goal = flank.goal;
      route = flank.path;
      goalKind = "flank";
    } else {
      goal = { x: target.x, y: target.y };
      const p = findPath(map, me, goal);
      if (p) route = p.path;
      goalKind = "direct";
    }
  } else {
    // engage (default)
    if (los && dist <= 430) {
      goalKind = "hold";
      turn = 0;
      throttle = 0;
    } else if (los) {
      goal = { x: target.x, y: target.y };
      const p = findPath(map, me, goal);
      if (p) route = p.path;
      goalKind = "advance";
    } else {
      const flank = chooseFlankWaypoint(map, me, target);
      if (flank) {
        goal = flank.goal;
        route = flank.path;
        goalKind = "flank";
      } else {
        goal = { x: target.x, y: target.y };
        const p = findPath(map, me, goal);
        if (p) route = p.path;
        goalKind = "direct";
      }
    }
  }

  if (route && route.length) {
    let wp = null;
    for (const p of route) {
      if (Math.hypot(p.x - me.x, p.y - me.y) >= 30) {
        wp = p;
        break;
      }
    }
    if (!wp) wp = route[route.length - 1];
    const st = steerTo(map, me, wp);
    throttle = st.throttle;
    turn = st.turn;
  }

  const aimErr = Math.abs(signedAngle(me.turretDeg, aim.bearing));
  let fire = fireAllowedByMode && los && aimErr <= fireDeg && dist >= 40;
  let risky = false;
  if (fire) {
    // Bullet fires along the CURRENT turret direction at the next tick; evaluate that
    // direction against moving enemies (intercept circle) and wall bounce return paths.
    risky = selfRisk(map, me, me.turretDeg, enemies);
    if (risky) fire = false;
  }
  return {
    action: {
      throttle: round3(clamp(throttle, -1, 1)),
      turn: round3(clamp(turn, -1, 1)),
      turret: Math.round(normDeg(aim.bearing)),
      fire,
      ttlMs,
    },
    debug: {
      mode,
      goalKind,
      targetSeat: target.seat,
      targetName: target.name,
      dist: Math.round(dist),
      aimDeg: Math.round(aim.bearing),
      aimErrDeg: Math.round(aimErr),
      los,
      fire,
      selfRisk: risky,
      pathNodes: route ? route.length : 0,
      goal: goal ? { x: Math.round(goal.x), y: Math.round(goal.y) } : null,
      cooldownMs: me.cooldownMs,
      hp: me.hp,
      damage: me.damage,
      damageTaken: me.damageTaken,
      kills: me.kills,
    },
  };
}
