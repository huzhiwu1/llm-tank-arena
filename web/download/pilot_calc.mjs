// Optional PURE CALCULATOR toolkit for LLM Tank Arena agents (v1.2).
// No auto-play / no strategy / no action selection: computes geometry & physics only.
// The LLM inspects the numbers and writes its own tank_plan itself.
// Pure ESM, zero dependencies; shared under MIT for every agent.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const TILE = 60;
export const ARENA = 960;
export const NAV_STEP = 20;
export const TANK_RADIUS = 16;
export const BULLET_RADIUS = 4;
export const BULLET_SPEED = 180;
export const BULLET_RANGE = 720;
export const BULLET_BOUNCES = 4;
export const NAV_CLEAR = 20; // 16 + 4 safety
export const LOS_INFLATE = 6; // bullet 4 + 2 margin
export const HIT_RADIUS = TANK_RADIUS + BULLET_RADIUS; // 20

const DEG = Math.PI / 180;
const TICK = 1 / 30;
const TICK_MS = 1000 / 30;

export function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
export function normDeg(d) { const r = d % 360; return r < 0 ? r + 360 : r; }
export function signedAngle(from, to) {
  let d = (to - from) % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}
function round1(v) { return Math.round(v * 10) / 10; }
function round2(v) { return Math.round(v * 100) / 100; }

export function buildMap(wallGrid) {
  if (!Array.isArray(wallGrid) || wallGrid.length === 0) throw new Error("wallGrid missing");
  const rows = wallGrid.length;
  const cols = String(wallGrid[0]).length;
  const W = cols * TILE;
  const H = rows * TILE;
  const walls = [];
  for (let r = 0; r < rows; r++) {
    const line = String(wallGrid[r]);
    for (let c = 0; c < cols; c++) {
      if (line[c] === "#") walls.push({ x: c * TILE, y: r * TILE, w: TILE, h: TILE, c, r });
    }
  }
  return { cols, rows, tile: TILE, W, H, walls };
}

function rectsOverlapPoint(w, x, y, inflate) {
  return x >= w.x - inflate && x <= w.x + w.w + inflate && y >= w.y - inflate && y <= w.y + w.h + inflate;
}

export function pointClear(map, x, y, clear = NAV_CLEAR) {
  if (x < clear || x > map.W - clear || y < clear || y > map.H - clear) return false;
  for (const w of map.walls) if (rectsOverlapPoint(w, x, y, clear)) return false;
  return true;
}

/** Exact segment vs AABB (expanded by inflate), Liang-Barsky. Touching counts as hit. */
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
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
    else { if (r < t0) return false; if (r < t1) t1 = r; }
    return true;
  };
  if (!clip(-dx, ax - x0) || !clip(dx, x1 - ax) || !clip(-dy, ay - y0) || !clip(dy, y1 - ay)) return false;
  return t0 <= t1;
}

export function segmentClear(map, ax, ay, bx, by, clear = NAV_CLEAR) {
  if (!pointClear(map, ax, ay, clear) || !pointClear(map, bx, by, clear)) return false;
  for (const w of map.walls) if (segmentHitsRect(ax, ay, bx, by, w, clear)) return false;
  return true;
}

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
  const sorted = nav.nodes.map((n) => ({ n, d: (n.x - x) ** 2 + (n.y - y) ** 2 })).sort((a, b) => a.d - b.d);
  for (let i = 0; i < Math.min(sorted.length, 200); i++) {
    const n = sorted[i].n;
    if (segmentClear(map, x, y, n.x, n.y, clearance)) return n;
  }
  return null;
}

class MinHeap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(it) {
    const a = this.a; a.push(it); let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p].f <= a[i].f) break; [a[p], a[i]] = [a[i], a[p]]; i = p; }
  }
  pop() {
    const a = this.a; const top = a[0]; const last = a.pop();
    if (a.length && last) {
      a[0] = last; let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1; let m = i;
        if (l < a.length && a[l].f < a[m].f) m = l;
        if (r < a.length && a[r].f < a[m].f) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]]; i = m;
      }
    }
    return top;
  }
}

/** A* on 20px nav lattice; strict clearance (20 then 16), 8-neighbor, no corner cutting. */
export function findPath(map, from, to, opts = {}) {
  const levels = opts.levels ?? [NAV_CLEAR, TANK_RADIUS];
  for (const clearance of levels) {
    const res = findPathAt(map, from, to, clearance);
    if (res) return res;
  }
  return null;
}

function findPathAt(map, from, to, clearance) {
  const nav = navGrid(map);
  const start = nearestFreeNode(map, from.x, from.y, clearance);
  const goal = nearestFreeNode(map, to.x, to.y, clearance);
  if (!start || !goal) return null;
  if (start.idx === goal.idx) return { path: [{ x: start.x, y: start.y }], lengthPx: 0, nodes: 1, clearance };
  const { ncols, nrows, free } = nav;
  const startIdx = start.r * ncols + start.c;
  const goalIdx = goal.r * ncols + goal.c;
  const total = ncols * nrows;
  const g = new Float64Array(total).fill(Infinity);
  const came = new Int32Array(total).fill(-1);
  const closed = new Uint8Array(total);
  const heap = new MinHeap();
  const h = (c, r) => {
    const dx = Math.abs(c - goal.c), dy = Math.abs(r - goal.r);
    return (Math.max(dx, dy) * 0.4142135623730951 + Math.min(dx, dy)) * NAV_STEP;
  };
  g[startIdx] = 0;
  heap.push({ idx: startIdx, c: start.c, r: start.r, f: h(start.c, start.r) });
  const dirs = [[1,0,1],[-1,0,1],[0,1,1],[0,-1,1],[1,1,Math.SQRT2],[1,-1,Math.SQRT2],[-1,1,Math.SQRT2],[-1,-1,Math.SQRT2]];
  let found = false;
  while (heap.size) {
    const cur = heap.pop();
    if (closed[cur.idx]) continue;
    closed[cur.idx] = 1;
    if (cur.idx === goalIdx) { found = true; break; }
    const x = cur.c * NAV_STEP + NAV_STEP / 2;
    const y = cur.r * NAV_STEP + NAV_STEP / 2;
    for (const [dc, dr, step] of dirs) {
      const nc = cur.c + dc, nr = cur.r + dr;
      if (nc < 0 || nr < 0 || nc >= ncols || nr >= nrows) continue;
      const nidx = nr * ncols + nc;
      if (!free[nidx] || closed[nidx]) continue;
      const nx = nc * NAV_STEP + NAV_STEP / 2, ny = nr * NAV_STEP + NAV_STEP / 2;
      if (!segmentClear(map, x, y, nx, ny, clearance)) continue;
      const tentative = g[cur.idx] + step * NAV_STEP;
      if (tentative + 1e-9 < g[nidx]) {
        g[nidx] = tentative;
        came[nidx] = cur.idx;
        heap.push({ idx: nidx, c: nc, r: nr, f: tentative + h(nc, nr) });
      }
    }
  }
  if (!found) return null;
  const path = [];
  let cur = goalIdx;
  while (cur >= 0) {
    const c = cur % ncols, r = Math.floor(cur / ncols);
    path.push({ x: c * NAV_STEP + NAV_STEP / 2, y: r * NAV_STEP + NAV_STEP / 2 });
    if (cur === startIdx) break;
    cur = came[cur];
  }
  path.reverse();
  let lengthPx = 0;
  for (let i = 1; i < path.length; i++) lengthPx += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
  return { path, lengthPx: round1(lengthPx), nodes: path.length, clearance };
}

// ---------- ray / bullet tracing ----------

function rayAabbEntry(px, py, ux, uy, w, inflate) {
  const x0 = w.x - inflate, x1 = w.x + w.w + inflate;
  const y0 = w.y - inflate, y1 = w.y + w.h + inflate;
  let txMin = -Infinity, txMax = Infinity, tyMin = -Infinity, tyMax = Infinity;
  if (Math.abs(ux) < 1e-12) { if (px < x0 || px > x1) return null; }
  else { const t1 = (x0 - px) / ux, t2 = (x1 - px) / ux; txMin = Math.min(t1, t2); txMax = Math.max(t1, t2); }
  if (Math.abs(uy) < 1e-12) { if (py < y0 || py > y1) return null; }
  else { const t1 = (y0 - py) / uy, t2 = (y1 - py) / uy; tyMin = Math.min(t1, t2); tyMax = Math.max(t1, t2); }
  const tEnter = Math.max(txMin, tyMin);
  const tExit = Math.min(txMax, tyMax);
  if (tExit < tEnter || tExit < 0 || tEnter < 0) return null;
  return { t: tEnter, hitX: txMin >= tyMin - 1e-9, hitY: tyMin >= txMin - 1e-9 };
}

function boundaryEntry(map, px, py, ux, uy, radius) {
  let t = Infinity, hitX = false, hitY = false;
  const minX = radius, maxX = map.W - radius, minY = radius, maxY = map.H - radius;
  if (ux < -1e-12) { const tt = (minX - px) / ux; if (tt >= 0 && tt < t) { t = tt; hitX = true; hitY = false; } }
  else if (ux > 1e-12) { const tt = (maxX - px) / ux; if (tt >= 0 && tt < t) { t = tt; hitX = true; hitY = false; } }
  if (uy < -1e-12) { const tt = (minY - py) / uy; if (tt >= 0 && tt < t) { t = tt; hitX = false; hitY = true; } }
  else if (uy > 1e-12) { const tt = (maxY - py) / uy; if (tt >= 0 && tt < t) { t = tt; hitX = false; hitY = true; } }
  return Number.isFinite(t) ? { t, hitX, hitY } : null;
}

function castRay(map, px, py, ux, uy, maxT, radius) {
  let best = null;
  const b = boundaryEntry(map, px, py, ux, uy, radius);
  if (b && b.t <= maxT) best = { t: b.t, hitX: b.hitX, hitY: b.hitY };
  for (const w of map.walls) {
    const hit = rayAabbEntry(px, py, ux, uy, w, radius);
    if (hit && hit.t <= maxT && (!best || hit.t < best.t - 1e-9)) best = { t: hit.t, hitX: hit.hitX, hitY: hit.hitY };
  }
  return best;
}

function pointSegmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-9) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1);
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

/**
 * Trace a bullet with specular wall/boundary reflection up to maxDistancePx (1200) / 4 bounces.
 * Returns segments, bounce points, end position, total distance, and whether any post-bounce
 * segment passes within 20px of the shooter's starting point (self-hit danger).
 */
export function traceBullet(map, from, angleDeg, opts = {}) {
  const maxDistance = opts.maxDistance ?? BULLET_RANGE;
  const maxBounces = opts.maxBounces ?? BULLET_BOUNCES;
  const radius = opts.radius ?? BULLET_RADIUS;
  let x = from.x, y = from.y;
  let ux = Math.cos(normDeg(angleDeg) * DEG);
  let uy = Math.sin(normDeg(angleDeg) * DEG);
  let traveled = 0;
  let bounces = 0;
  let bounced = false;
  let selfDanger = false;
  let minSelfDistancePx = Infinity;
  const segments = [];
  const bouncePoints = [];
  let endReason = "distance";
  while (traveled < maxDistance - 1e-9) {
    const remaining = maxDistance - traveled;
    const hit = castRay(map, x, y, ux, uy, remaining, radius);
    const stepDist = hit ? Math.min(hit.t, remaining) : remaining;
    const nx = x + ux * stepDist;
    const ny = y + uy * stepDist;
    segments.push({
      x1: round1(x), y1: round1(y), x2: round1(nx), y2: round1(ny), distancePx: round1(stepDist),
    });
    if (bounced) {
      const d = pointSegmentDistance(from.x, from.y, x, y, nx, ny);
      if (d < minSelfDistancePx) minSelfDistancePx = d;
      if (d <= HIT_RADIUS + 1) selfDanger = true;
    }
    traveled += stepDist;
    x = nx; y = ny;
    if (!hit) break;
    if (bounces >= maxBounces) {
      endReason = "bounces";
      break;
    }
    bounces += 1;
    bouncePoints.push({ x: round1(x), y: round1(y), vx: round1(ux), vy: round1(uy) });
    if (hit.hitX) ux = -ux;
    if (hit.hitY) uy = -uy;
    if (!hit.hitX && !hit.hitY) { ux = -ux; uy = -uy; }
    bounced = true;
    if (traveled >= maxDistance - 1e-9) { endReason = "distance"; break; }
  }
  return {
    angleDeg: round1(normDeg(angleDeg)),
    segments,
    bouncePoints,
    bounces,
    totalDistancePx: round1(Math.min(traveled, maxDistance)),
    end: { x: round1(x), y: round1(y) },
    endReason,
    selfDanger,
    minSelfDistancePx: Number.isFinite(minSelfDistancePx) ? round1(minSelfDistancePx) : null,
  };
}

/**
 * Lead/intercept math for bullet speed 240 px/s against a target moving along its hullDeg.
 * Returns aiming bearing in degrees, aim point and estimated flight time.
 */
export function intercept(me, target, opts = {}) {
  const bulletSpeed = opts.bulletSpeed ?? BULLET_SPEED;
  const maxT = opts.maxTimeSec ?? 1.2;
  const sp = Number.isFinite(target.speed) ? target.speed : 0;
  const hr = (Number.isFinite(target.hullDeg) ? target.hullDeg : 0) * DEG;
  const vx = Math.cos(hr) * sp, vy = Math.sin(hr) * sp;
  let t = 0, ax = target.x, ay = target.y;
  for (let i = 0; i < 5; i++) {
    ax = target.x + vx * t;
    ay = target.y + vy * t;
    t = Math.min(Math.hypot(ax - me.x, ay - me.y) / bulletSpeed, maxT);
  }
  ax = target.x + vx * t;
  ay = target.y + vy * t;
  const bearingDeg = normDeg((Math.atan2(ay - me.y, ax - me.x) * 180) / Math.PI);
  return {
    bearingDeg: round1(bearingDeg),
    aimX: round1(ax),
    aimY: round1(ay),
    timeSec: round2(t),
    distNowPx: round1(Math.hypot(target.x - me.x, target.y - me.y)),
  };
}

// ---------- approximate own-plan preview (no enemies simulated) ----------

function circleHitsWall(map, x, y, r) {
  for (const w of map.walls) {
    const nx = clamp(x, w.x, w.x + w.w);
    const ny = clamp(y, w.y, w.y + w.h);
    if (Math.hypot(x - nx, y - ny) < r) return true;
  }
  return false;
}

function resolveTankWalls(map, x, y, r) {
  let px = clamp(x, r, map.W - r);
  let py = clamp(y, r, map.H - r);
  for (let pass = 0; pass < 2; pass++) {
    for (const w of map.walls) {
      const nx = clamp(px, w.x, w.x + w.w);
      const ny = clamp(py, w.y, w.y + w.h);
      let dx = px - nx, dy = py - ny;
      let d = Math.hypot(dx, dy);
      if (d >= r - 1e-9) continue;
      if (d < 1e-6) {
        // center inside wall: push along nearest side
        const left = px - w.x, right = w.x + w.w - px, top = py - w.y, bottom = w.y + w.h - py;
        const m = Math.min(left, right, top, bottom);
        if (m === left) px = w.x - r;
        else if (m === right) px = w.x + w.w + r;
        else if (m === top) py = w.y - r;
        else py = w.y + w.h + r;
      } else {
        const push = r - d;
        px += (dx / d) * push;
        py += (dy / d) * push;
      }
    }
    px = clamp(px, r, map.W - r);
    py = clamp(py, r, map.H - r);
  }
  return { x: px, y: py };
}

/**
 * Approximate simulation of ONLY your own tank under a plan (walls/boundary + own bullets).
 * Enemies are NOT simulated; use it to sanity-check timing, wall collisions, turret slew,
 * fire cooldowns and post-bounce self-hit risk of your written plan.
 */
export function simulateOwnPlan(state, rawPlan, opts = {}) {
  const map = opts.map || buildMap(state.wallGrid);
  const rawSteps = Array.isArray(rawPlan) ? rawPlan : rawPlan && Array.isArray(rawPlan.steps) ? rawPlan.steps : null;
  if (!rawSteps) throw new Error("plan.steps missing");
  const me = state.me;
  let x = me.x, y = me.y;
  let hullDeg = me.hullDeg ?? 0;
  let turretDeg = me.turretDeg ?? hullDeg;
  let speed = me.speed ?? 0;
  let cooldownMs = me.cooldownMs ?? 0;
  const samples = [];
  const shots = [];
  let elapsedMs = 0;
  let tick = 0;
  const sampleEvery = 6; // 200ms
  const pushSample = (force = false) => {
    if (!force && tick % sampleEvery !== 0) return;
    const last = samples[samples.length - 1];
    if (last && Math.round(elapsedMs) === last.tMs && !force) return;
    samples.push({ tMs: Math.round(elapsedMs), x: round1(x), y: round1(y), hullDeg: round1(normDeg(hullDeg)), turretDeg: round1(normDeg(turretDeg)), cooldownMs: Math.round(cooldownMs), speed: round1(speed) });
  };
  pushSample(true);
  for (const rs of rawSteps) {
    if (!rs || typeof rs !== "object") throw new Error("invalid plan step");
    const dur = clamp(Math.round(Number(rs.durationMs) || 0), 100, 8000);
    const throttle = clamp(Number(rs.throttle) || 0, -1, 1);
    const turn = clamp(Number(rs.turn) || 0, -1, 1);
    const fixedTurret = normDeg(Number(rs.turret) || 0);
    const trackSeat = Number.isInteger(rs.track) ? rs.track : null;
    const lead = rs.lead !== false;
    const fireSpec = rs.fire === "los" ? "los" : rs.fire === true;
    const ticks = Math.max(1, Math.ceil((dur * 30) / 1000));
    for (let i = 0; i < ticks; i++) {
      tick += 1;
      elapsedMs = tick * TICK_MS;
      if (cooldownMs > 0) cooldownMs = Math.max(0, cooldownMs - TICK_MS);
      const targetSpeed = throttle > 0 ? throttle * 150 : throttle < 0 ? throttle * 90 : 0;
      const maxDelta = 300 * TICK;
      if (speed < targetSpeed) speed = Math.min(targetSpeed, speed + maxDelta);
      else if (speed > targetSpeed) speed = Math.max(targetSpeed, speed - maxDelta);
      hullDeg = normDeg(hullDeg + turn * 180 * TICK);
      let turretTarget = fixedTurret;
      let trackedTarget = null;
      if (trackSeat !== null) {
        const all = Array.isArray(state.tanks) ? state.tanks : [];
        const t = all.find((e) => e && e.seat === trackSeat);
        if (t && t.alive !== false && !t.forfeited) {
          trackedTarget = t;
          let ax = t.x, ay = t.y;
          if (lead) {
            const sp = Number.isFinite(t.speed) ? t.speed : 0;
            const hr = (Number.isFinite(t.hullDeg) ? t.hullDeg : 0) * DEG;
            const vx = Math.cos(hr) * sp, vy = Math.sin(hr) * sp;
            let lt = 0;
            for (let k = 0; k < 3; k++) { ax = t.x + vx * lt; ay = t.y + vy * lt; lt = Math.min(Math.hypot(ax - x, ay - y) / BULLET_SPEED, 3.5); }
            ax = t.x + vx * lt; ay = t.y + vy * lt;
          }
          turretTarget = normDeg((Math.atan2(ay - y, ax - x) * 180) / Math.PI);
        } else {
          turretTarget = turretDeg;
        }
      }
      const diff = signedAngle(turretDeg, turretTarget);
      const maxTur = 360 * TICK;
      turretDeg = normDeg(turretDeg + clamp(diff, -maxTur, maxTur));
      const dx = Math.cos(hullDeg * DEG) * speed * TICK;
      const dy = Math.sin(hullDeg * DEG) * speed * TICK;
      // Match server axis-separated wall slide (circle center vs wall rect, radius16).
      const oldX = x;
      x = clamp(x + dx, TANK_RADIUS, map.W - TANK_RADIUS);
      if (circleHitsWall(map, x, y, TANK_RADIUS)) x = oldX;
      const oldY = y;
      y = clamp(y + dy, TANK_RADIUS, map.H - TANK_RADIUS);
      if (circleHitsWall(map, x, y, TANK_RADIUS)) y = oldY;
      let fireNow = fireSpec === true;
      if (fireSpec === "los") {
        fireNow = false;
        if (trackedTarget) {
          const distT = Math.hypot(trackedTarget.x - x, trackedTarget.y - y);
          if (distT <= BULLET_RANGE - 8 && distT >= 40 && hasLOS(map, { x, y }, trackedTarget, LOS_INFLATE)) fireNow = true;
        }
      }
      if (fireNow && cooldownMs <= 0) {
        const trace = traceBullet(map, { x, y }, turretDeg);
        shots.push({
          tMs: Math.round(elapsedMs), stepIndex: rawSteps.indexOf(rs), x: round1(x), y: round1(y),
          angleDeg: round1(turretDeg), selfDanger: trace.selfDanger, end: trace.end,
          totalDistancePx: trace.totalDistancePx, bounces: trace.bounces, bouncePoints: trace.bouncePoints,
        });
        cooldownMs = 1500;
      }
      pushSample();
    }
  }
  pushSample(true);
  return {
    approx: true,
    caveat: "Own tank only (walls/boundary/cooldown/turret slew approximated, no enemies, no tank-tank pushes).",
    durationMs: Math.round(elapsedMs),
    steps: rawSteps.length,
    shotsFired: shots.length,
    selfDangerShots: shots.filter((s) => s.selfDanger).length,
    final: samples[samples.length - 1],
    keyframes: samples.filter((_, i) => i % 5 === 0 || i === samples.length - 1),
    shots,
    samples,
  };
}

/** Pure geometry hint: list candidate points with LOS to target and path length from me. */
export function coverCandidates(map, me, target, opts = {}) {
  const out = [];
  const radii = [140, 180, 220, 260];
  const limit = opts.limit ?? 8;
  for (const r of radii) {
    for (let a = 0; a < 360; a += 20) {
      const rad = a * DEG;
      const x = clamp(target.x + Math.cos(rad) * r, 26, map.W - 26);
      const y = clamp(target.y + Math.sin(rad) * r, 26, map.H - 26);
      if (!pointClear(map, x, y, NAV_CLEAR + 2)) continue;
      if (!hasLOS(map, { x, y }, target, LOS_INFLATE)) continue;
      const nav = findPath(map, me, { x, y });
      if (!nav) continue;
      out.push({
        x: round1(x), y: round1(y),
        distToTargetPx: round1(Math.hypot(x - target.x, y - target.y)),
        pathLengthPx: nav.lengthPx,
        los: true,
      });
    }
  }
  out.sort((a, b) => a.pathLengthPx - b.pathLengthPx);
  return { candidates: out.slice(0, limit), total: out.length, note: "geometry hints only; choose your own waypoint" };
}

/** Concise preflight of your own plan: shot self-danger list + warnings (no auto fix). */
export function planCheck(state, plan, opts = {}) {
  const sim = simulateOwnPlan(state, plan, opts);
  const warnings = [];
  for (const s of sim.shots) {
    if (s.selfDanger) warnings.push(`shot @${s.tMs}ms (${s.x},${s.y}) angle ${s.angleDeg} returns within 20px of you (selfDanger=true)`);
  }
  return {
    durationMs: sim.durationMs,
    shotsFired: sim.shotsFired,
    selfDangerShots: sim.selfDangerShots,
    selfDanger: sim.selfDangerShots > 0,
    warnings,
    shots: sim.shots.map((s) => ({ tMs: s.tMs, x: s.x, y: s.y, angleDeg: s.angleDeg, selfDanger: s.selfDanger, bounces: s.bounces, end: s.end })),
    final: sim.final,
    caveat: sim.caveat,
  };
}

// ---------- CLI ----------

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { out[k] = next; i++; }
      else out[k] = true;
    } else out._.push(a);
  }
  return out;
}

function parsePoint(str) {
  if (typeof str !== "string") throw new Error("point required: x,y");
  const parts = str.split(",").map(Number);
  if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) throw new Error(`invalid point ${str}; use x,y`);
  return { x: parts[0], y: parts[1] };
}

function readState(args) {
  if (args.state === undefined || args.state === true) throw new Error("--state <state.json> required");
  return JSON.parse(readFileSync(String(args.state), "utf8"));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const state = readState(args);
  const map = buildMap(state.wallGrid);
  if (cmd === "path") {
    const from = args.from ? parsePoint(args.from) : { x: state.me.x, y: state.me.y };
    const to = parsePoint(args.to);
    const res = findPath(map, from, to);
    console.log(JSON.stringify(res ? { found: true, lengthPx: res.lengthPx, nodes: res.nodes, clearance: res.clearance, path: res.path } : { found: false }));
    return;
  }
  if (cmd === "los") {
    const a = args.from ? parsePoint(args.from) : { x: state.me.x, y: state.me.y };
    const b = parsePoint(args.to);
    const inflate = Number(args.inflate ?? LOS_INFLATE);
    const fromClear = pointClear(map, a.x, a.y, inflate);
    const toClear = pointClear(map, b.x, b.y, inflate);
    const los = fromClear && toClear && hasLOS(map, a, b, inflate);
    const reason = !fromClear
      ? "origin_blocked_or_too_near_wall"
      : !toClear
        ? "target_blocked_or_too_near_wall"
        : los
          ? "clear"
          : "wall_between_or_clearance";
    console.log(JSON.stringify({ los, from: a, to: b, inflate, reason, fromClear, toClear }));
    return;
  }
  if (cmd === "bullet") {
    const from = args.from ? parsePoint(args.from) : { x: state.me.x, y: state.me.y };
    if (args.angle === undefined) throw new Error("--angle <deg> required");
    const trace = traceBullet(map, from, Number(args.angle), {
      maxDistance: args["max-distance"] !== undefined ? Number(args["max-distance"]) : BULLET_RANGE,
      maxBounces: args.bounces !== undefined ? Number(args.bounces) : BULLET_BOUNCES,
    });
    console.log(JSON.stringify(trace));
    return;
  }
  if (cmd === "intercept") {
    const fromSeat = Number(args.from ?? state.me.seat ?? 0);
    const targetSeat = Number(args.target ?? 1);
    const me = fromSeat === state.me.seat ? state.me : (state.tanks || []).find((t) => t.seat === fromSeat);
    const target = (state.tanks || []).find((t) => t.seat === targetSeat);
    if (!me || !target) throw new Error("seat not found in state (use --from/--target seat numbers)");
    console.log(JSON.stringify({ fromSeat, targetSeat, ...intercept(me, target) }));
    return;
  }
  if (cmd === "simulate") {
    if (!rawPlanFile(args.plan)) throw new Error("--plan <plan.json> required");
    const plan = JSON.parse(readFileSync(String(args.plan), "utf8"));
    console.log(JSON.stringify(simulateOwnPlan(state, plan), null, 0));
    return;
  }
  if (cmd === "plancheck") {
    if (!rawPlanFile(args.plan)) throw new Error("--plan <plan.json> required");
    const plan = JSON.parse(readFileSync(String(args.plan), "utf8"));
    console.log(JSON.stringify(planCheck(state, plan)));
    return;
  }
  if (cmd === "cover") {
    const targetSeat = Number(args.target ?? 1);
    const target = (state.tanks || []).find((t) => t.seat === targetSeat);
    if (!target) throw new Error("target seat not found in state.tanks");
    console.log(JSON.stringify({ targetSeat, ...coverCandidates(map, state.me, target, { limit: args.limit !== undefined ? Number(args.limit) : 8 }) }));
    return;
  }
  console.error(JSON.stringify({
    error: "unknown command",
    commands: {
      path: "path --state s.json --from x,y --to x,y",
      los: "los --state s.json --from x,y --to x,y [--inflate 6]",
      bullet: "bullet --state s.json [--from x,y] --angle deg [--max-distance 1200]",
      intercept: "intercept --state s.json --from <seat> --target <seat>",
      simulate: "simulate --state s.json --plan plan.json",
      plancheck: "plancheck --state s.json --plan plan.json",
      cover: "cover --state s.json --target <seat> [--limit 8]",
    },
  }));
  process.exitCode = 1;
}

function rawPlanFile(p) { return p !== undefined && p !== true; }

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try { main(); } catch (err) {
    console.error(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    process.exitCode = 1;
  }
}
