// v1.4 declarative strategy helpers (pure, deterministic; no eval/no I/O).
import type { TankState, Wall } from "../types.ts";
import { RULES } from "../rules.ts";

export interface Cond { raw: string; kind: string; seat?: number; value?: number; }
export interface StrategyAction {
  type: "hold" | "goto" | "orbit";
  x?: number; y?: number; arriveRadius?: number;
  seat?: number; radiusPx?: number; dir?: 1 | -1;
}
export interface StrategyCtx {
  me: TankState; tanks: TankState[]; walls: Wall[];
  hitReceivedSinceStep: boolean; threat: boolean;
}

export function segmentHitsWall(ax: number, ay: number, bx: number, by: number, w: Wall, inflate: number): boolean {
  const x0 = w.x - inflate, x1 = w.x + w.w + inflate, y0 = w.y - inflate, y1 = w.y + w.h + inflate;
  const dx = bx - ax, dy = by - ay;
  let t0 = 0, t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-12) return q >= 0;
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; }
    return true;
  };
  if (!clip(-dx, ax - x0) || !clip(dx, x1 - ax) || !clip(-dy, ay - y0) || !clip(dy, y1 - ay)) return false;
  return t0 <= t1;
}

export function losClear(walls: Wall[], ax: number, ay: number, bx: number, by: number): boolean {
  for (const w of walls) if (segmentHitsWall(ax, ay, bx, by, w, RULES.bullet.radius + 2)) return false;
  return true;
}

export function pointSafe(walls: Wall[], x: number, y: number, margin: number): boolean {
  if (x < margin || x > RULES.arena.width - margin || y < margin || y > RULES.arena.height - margin) return false;
  for (const w of walls) {
    const nx = Math.max(w.x, Math.min(x, w.x + w.w));
    const ny = Math.max(w.y, Math.min(y, w.y + w.h));
    if (Math.hypot(x - nx, y - ny) < margin) return false;
  }
  return true;
}

export function parseCondition(raw: string): Cond | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (s === "hit_received" || s === "hitReceived") return { raw: s, kind: "hit_received" };
  if (s === "bullet_threat" || s === "bulletThreat") return { raw: s, kind: "bullet_threat" };
  if (s === "always") return { raw: s, kind: "always" };
  if (s === "cooldown_ready") return { raw: s, kind: "cooldown_ready" };
  let m = /^los:(\d+)$/.exec(s);
  if (m) return { raw: s, kind: "los", seat: Number(m[1]) };
  m = /^(!los|no_los|noLos):(\d+)$/.exec(s);
  if (m) return { raw: s, kind: "no_los", seat: Number(m[2]) };
  m = /^(range_lt|rangeLt):(\d+):(\d+)$/.exec(s);
  if (m) return { raw: s, kind: "range_lt", seat: Number(m[2]), value: Number(m[3]) };
  m = /^(range_gt|rangeGt):(\d+):(\d+)$/.exec(s);
  if (m) return { raw: s, kind: "range_gt", seat: Number(m[2]), value: Number(m[3]) };
  m = /^target_dead:(\d+)$/.exec(s);
  if (m) return { raw: s, kind: "target_dead", seat: Number(m[1]) };
  m = /^(enemy_hp_lte|enemyHpLte):(\d+):(\d+)$/.exec(s);
  if (m) return { raw: s, kind: "enemy_hp_lte", seat: Number(m[2]), value: Number(m[3]) };
  m = /^hp_lte:(\d+)$/.exec(s);
  if (m) return { raw: s, kind: "hp_lte", value: Number(m[1]) };
  return null;
}

function targetOf(ctx: StrategyCtx, seat?: number): TankState | undefined {
  if (seat === undefined) return ctx.tanks.find((t) => t.alive && !t.forfeited);
  return ctx.tanks.find((t) => t.seat === seat);
}

export function evalCondition(cond: Cond, ctx: StrategyCtx): boolean {
  const me = ctx.me;
  switch (cond.kind) {
    case "always": return true;
    case "hit_received": return ctx.hitReceivedSinceStep;
    case "bullet_threat": return ctx.threat;
    case "cooldown_ready": return (me.cooldownMs ?? 0) <= 0;
    case "enemy_hp_lte": {
      const t = targetOf(ctx, cond.seat);
      return !!t && t.alive && !t.forfeited && t.hp <= (cond.value ?? 1);
    }
    case "hp_lte": return me.hp <= (cond.value ?? 1);
    case "target_dead": {
      const t = targetOf(ctx, cond.seat);
      return !!ctx.tanks.find((x) => x.seat === cond.seat && (!x.alive || x.forfeited)) || (cond.seat !== undefined && !t);
    }
    case "los":
    case "no_los": {
      const t = targetOf(ctx, cond.seat);
      if (!t || !t.alive || t.forfeited) return cond.kind === "no_los";
      const clear = losClear(ctx.walls, me.x, me.y, t.x, t.y);
      return cond.kind === "los" ? clear : !clear;
    }
    case "range_lt":
    case "range_gt": {
      const t = targetOf(ctx, cond.seat);
      if (!t || !t.alive || t.forfeited) return false;
      const d = Math.hypot(t.x - me.x, t.y - me.y);
      return cond.kind === "range_lt" ? d < (cond.value ?? 0) : d > (cond.value ?? 0);
    }
    default: return false;
  }
}

export function parseAction(raw: unknown): StrategyAction | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.type === "hold") return { type: "hold" };
  if (o.type === "goto") {
    if (typeof o.x !== "number" || !Number.isFinite(o.x) || typeof o.y !== "number" || !Number.isFinite(o.y)) return null;
    if (o.x < 16 || o.x > RULES.arena.width - 16 || o.y < 16 || o.y > RULES.arena.height - 16) return null;
    const ar = o.arriveRadius;
    if (ar !== undefined && (typeof ar !== "number" || !Number.isFinite(ar))) return null;
    return { type: "goto", x: o.x, y: o.y, arriveRadius: typeof ar === "number" ? Math.max(8, Math.min(80, ar)) : 24 };
  }
  if (o.type === "orbit") {
    if (typeof o.seat !== "number" || !Number.isInteger(o.seat) || o.seat < 0) return null;
    const r = o.radiusPx;
    if (r !== undefined && (typeof r !== "number" || !Number.isFinite(r))) return null;
    const dirRaw = o.dir;
    if (dirRaw !== undefined && dirRaw !== 1 && dirRaw !== -1) return null;
    return { type: "orbit", seat: o.seat, radiusPx: typeof r === "number" ? Math.max(60, Math.min(500, r)) : 280, dir: dirRaw === -1 ? -1 : 1 };
  }
  return null;
}

function steerDelta(me: TankState, desiredDeg: number): { throttle: number; turn: number } {
  let diff = (desiredDeg - me.hullDeg) % 360;
  if (diff > 180) diff -= 360;
  if (diff <= -180) diff += 360;
  const ad = Math.abs(diff);
  const turn = Math.max(-1, Math.min(1, diff / 45));
  const throttle = ad < 25 ? 1 : ad < 80 ? 0.35 : ad < 130 ? 0 : -0.4;
  return { throttle, turn };
}

export function actionSteer(action: StrategyAction, ctx: StrategyCtx): { throttle: number; turn: number; done: boolean } {
  const me = ctx.me;
  if (action.type === "hold") return { throttle: 0, turn: 0, done: true };
  if (action.type === "goto") {
    const tx = action.x ?? me.x, ty = action.y ?? me.y;
    const dx = tx - me.x, dy = ty - me.y;
    const dist = Math.hypot(dx, dy);
    if (dist <= (action.arriveRadius ?? 24)) return { throttle: 0.28, turn: 0.55, done: false }; // micro-strafe near arrival instead of sitting target
    const desired = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
    const st = steerDelta(me, desired);
    // simple forward probe: if blocked ahead, pick side
    const rad = (me.hullDeg * Math.PI) / 180;
    const px = me.x + Math.cos(rad) * 38, py = me.y + Math.sin(rad) * 38;
    if (!pointSafe(ctx.walls, px, py, RULES.tank.radius + 2)) {
      for (const off of [45, -45, 90, -90, 135, -135]) {
        const a = ((me.hullDeg + off) * Math.PI) / 180;
        if (pointSafe(ctx.walls, me.x + Math.cos(a) * 34, me.y + Math.sin(a) * 34, RULES.tank.radius + 3)) {
          return { throttle: Math.abs(off) > 90 ? -0.45 : 0.55, turn: Math.max(-1, Math.min(1, off / 55)), done: false };
        }
      }
      return { throttle: -0.5, turn: 1, done: false };
    }
    return { ...st, done: false };
  }
  // orbit
  const t = ctx.tanks.find((x) => x.seat === action.seat);
  if (!t || !t.alive || t.forfeited) return { throttle: 0, turn: 0, done: true };
  const dx = me.x - t.x, dy = me.y - t.y;
  const dist = Math.hypot(dx, dy) || 1;
  const a = Math.atan2(dy, dx);
  const dir = action.dir ?? 1;
  const targetR = action.radiusPx ?? 280;
  // tangent (clockwise in screen coords = +angle) + radial correction
  const tx = -Math.sin(a) * dir, ty = Math.cos(a) * dir;
  const radial = Math.max(-1, Math.min(1, (dist - targetR) / 80));
  const vx = tx - (dx / dist) * radial;
  const vy = ty - (dy / dist) * radial;
  const desired = ((Math.atan2(vy, vx) * 180) / Math.PI + 360) % 360;
  const st = steerDelta(me, desired);
  const rad = (me.hullDeg * Math.PI) / 180;
  if (!pointSafe(ctx.walls, me.x + Math.cos(rad) * 38, me.y + Math.sin(rad) * 38, RULES.tank.radius + 2)) {
    return { throttle: 0.4, turn: st.turn >= 0 ? -1 : 1, done: false };
  }
  return { ...st, done: false };
}

// ---- v1.4.2 self-hit danger ray + lightweight grid A* for goto ----
export function lineClear(walls: Wall[], ax: number, ay: number, bx: number, by: number, margin = 20): boolean {
  const dist = Math.hypot(bx - ax, by - ay);
  const steps = Math.max(1, Math.ceil(dist / 12));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    if (!pointSafe(walls, ax + (bx - ax) * t, ay + (by - ay) * t, margin)) return false;
  }
  return true;
}

function rayRect(px: number, py: number, dx: number, dy: number, x0: number, y0: number, x1: number, y1: number): number | null {
  let tmin = -Infinity, tmax = Infinity;
  if (Math.abs(dx) < 1e-9) { if (px < x0 || px > x1) return null; }
  else {
    let t1 = (x0 - px) / dx, t2 = (x1 - px) / dx;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
  }
  if (Math.abs(dy) < 1e-9) { if (py < y0 || py > y1) return null; }
  else {
    let t1 = (y0 - py) / dy, t2 = (y1 - py) / dy;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
  }
  if (tmax < 0 || tmin > tmax) return null;
  return tmin > 1e-4 ? tmin : (tmax > 1e-4 ? tmax : null);
}

/** Ray from tank along bearing with specular bounces; true if a bounced bullet would hit self. */
export function bulletSelfDanger(me: TankState, bearingDeg: number, walls: Wall[], vx = 0, vy = 0, extraMargin = 0): boolean {
  const maxDist = RULES.bullet.maxDistancePx;
  const maxB = RULES.bullet.maxBounces;
  const rad = (bearingDeg * Math.PI) / 180;
  let x = me.x, y = me.y, dx = Math.cos(rad), dy = Math.sin(rad);
  let traveled = 0, bounces = 0;
  for (let iter = 0; iter < 12; iter++) {
    let bestT = Infinity, hitX = false, hitY = false;
    // arena boundary mirrors (sim reflects at 0/W/H with wall bounce)
    if (dx < -1e-9) { const t = (0 - x) / dx; if (t > 1e-4 && t < bestT) { bestT = t; hitX = true; hitY = false; } }
    if (dx > 1e-9) { const t = (RULES.arena.width - x) / dx; if (t > 1e-4 && t < bestT) { bestT = t; hitX = true; hitY = false; } }
    if (dy < -1e-9) { const t = (0 - y) / dy; if (t > 1e-4 && t < bestT) { bestT = t; hitX = false; hitY = true; } }
    if (dy > 1e-9) { const t = (RULES.arena.height - y) / dy; if (t > 1e-4 && t < bestT) { bestT = t; hitX = false; hitY = true; } }
    for (const w of walls) {
      const t = rayRect(x, y, dx, dy, w.x - RULES.bullet.radius, w.y - RULES.bullet.radius, w.x + w.w + RULES.bullet.radius, w.y + w.h + RULES.bullet.radius);
      if (t !== null && t > 1e-4 && t < bestT) {
        bestT = t;
        const hx = x + dx * t, hy = y + dy * t;
        hitX = Math.abs(hx - (w.x - RULES.bullet.radius)) < 2 || Math.abs(hx - (w.x + w.w + RULES.bullet.radius)) < 2;
        hitY = Math.abs(hy - (w.y - RULES.bullet.radius)) < 2 || Math.abs(hy - (w.y + w.h + RULES.bullet.radius)) < 2;
        if (!hitX && !hitY) { hitX = Math.abs(dy) > Math.abs(dx); hitY = !hitX; }
      }
    }
    const seg = Math.min(Number.isFinite(bestT) ? bestT : maxDist - traveled, maxDist - traveled);
    // check self intersection after at least one bounce (skip initial launch)
    if (bounces >= 1 && seg > 0) {
      // analytic closest approach between bullet segment and moving tank (continuous swept check)
      const bulletVx = dx * RULES.bullet.speed, bulletVy = dy * RULES.bullet.speed;
      const t0 = traveled / RULES.bullet.speed;
      const relX0 = x - (me.x + vx * t0), relY0 = y - (me.y + vy * t0);
      const relVx = bulletVx - vx, relVy = bulletVy - vy;
      const relV2 = relVx * relVx + relVy * relVy;
      const tSeg = seg / RULES.bullet.speed;
      let tau = relV2 > 1e-9 ? -(relX0 * relVx + relY0 * relVy) / relV2 : 0;
      tau = Math.max(0, Math.min(tSeg, tau));
      const closestX = relX0 + relVx * tau, closestY = relY0 + relVy * tau;
      // conservative margin grows with flight time: covers curved orbit/snake movement after firing
      const tAbs = t0 + tau;
      const margin = RULES.tank.radius + RULES.bullet.radius + 20 + extraMargin + Math.min(80, Math.max(0, tAbs) * 45);
      if (Math.hypot(closestX, closestY) <= margin) return true;
    }
    traveled += seg;
    if (traveled >= maxDist - 1 || !Number.isFinite(bestT)) return false;
    x = x + dx * seg - dx * 0.1; y = y + dy * seg - dy * 0.1;
    if (hitX) dx = -dx;
    if (hitY) dy = -dy;
    bounces += 1;
    if (bounces > maxB) return false;
  }
  return false;
}

export function findGotoPath(walls: Wall[], sx: number, sy: number, gx: number, gy: number): Array<{ x: number; y: number }> | null {
  const CELL = 40, W = RULES.arena.width, H = RULES.arena.height;
  const cols = Math.ceil(W / CELL), rows = Math.ceil(H / CELL);
  const clear = RULES.tank.radius + 5;
  const idx = (c: number, r: number) => r * cols + c;
  const freeCache = new Map<number, boolean>();
  const isFree = (c: number, r: number): boolean => {
    if (c < 0 || r < 0 || c >= cols || r >= rows) return false;
    const k = idx(c, r); let v = freeCache.get(k);
    if (v === undefined) { v = pointSafe(walls, (c + 0.5) * CELL, (r + 0.5) * CELL, clear); freeCache.set(k, v); }
    return v;
  };
  const nearestFree = (x: number, y: number): [number, number] | null => {
    const c0 = Math.max(0, Math.min(cols - 1, Math.floor(x / CELL))), r0 = Math.max(0, Math.min(rows - 1, Math.floor(y / CELL)));
    if (isFree(c0, r0)) return [c0, r0];
    for (let rad = 1; rad < 10; rad++) {
      let best: [number, number] | null = null, bd = Infinity;
      for (let r = r0 - rad; r <= r0 + rad; r++) for (let c = c0 - rad; c <= c0 + rad; c++) {
        if (!isFree(c, r)) continue;
        const d = Math.hypot((c + 0.5) * CELL - x, (r + 0.5) * CELL - y);
        if (d < bd) { bd = d; best = [c, r]; }
      }
      if (best) return best;
    }
    return null;
  };
  const a = nearestFree(sx, sy), b = nearestFree(gx, gy);
  if (!a || !b) return null;
  const start = idx(a[0], a[1]), goal = idx(b[0], b[1]);
  const open: Array<{ i: number; f: number }> = [{ i: start, f: 0 }];
  const gScore = new Map<number, number>([[start, 0]]);
  const came = new Map<number, number>();
  const h = (i: number) => { const c = i % cols, r = (i - c) / cols; return Math.hypot(c - b[0], r - b[1]); };
  let guard = 0;
  while (open.length && guard++ < 3000) {
    let bi = 0; for (let k = 1; k < open.length; k++) if (open[k]!.f < open[bi]!.f) bi = k;
    const cur = open.splice(bi, 1)[0]!;
    if (cur.i === goal) break;
    const c = cur.i % cols, r = (cur.i - c) / cols;
    const gcur = gScore.get(cur.i) ?? 0;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const nc = c + dc, nr = r + dr;
      if (!isFree(nc, nr)) continue;
      if (dr && dc && (!isFree(c + dc, r) || !isFree(c, r + dr))) continue;
      const ni = idx(nc, nr); const ng = gcur + ((dr && dc) ? 1.414 : 1);
      if (ng < (gScore.get(ni) ?? Infinity)) { gScore.set(ni, ng); came.set(ni, cur.i); open.push({ i: ni, f: ng + h(ni) }); }
    }
  }
  if (!gScore.has(goal)) return null;
  const cells: number[] = [];
  for (let cur: number | undefined = goal; cur !== undefined; cur = came.get(cur)) { cells.push(cur); if (cur === start) break; }
  cells.reverse();
  const pts = cells.map((i) => ({ x: ((i % cols) + 0.5) * CELL, y: (Math.floor(i / cols) + 0.5) * CELL }));
  // smooth: keep only farthest directly line-clear waypoints
  const out: Array<{ x: number; y: number }> = [];
  const full = [...pts, { x: gx, y: gy }];
  let from = { x: sx, y: sy };
  let i = 0;
  while (i < full.length - 1) {
    let j = i + 1;
    // skip intermediate points while direct line stays clear (but respect tolerance)
    while (j + 1 < full.length && lineClear(walls, from.x, from.y, full[j + 1]!.x, full[j + 1]!.y, RULES.tank.radius + 3)) j++;
    const nxt = full[j]!;
    if (!lineClear(walls, from.x, from.y, nxt.x, nxt.y, RULES.tank.radius + 3) && j < full.length - 1) {
      // cannot even reach nxt: fall back to grid neighbor step
      const fallback = full[i] && i > 0 ? full[i]! : pts[Math.min(1, pts.length - 1)]!;
      if (!out.length || Math.hypot(fallback.x - out[out.length - 1]!.x, fallback.y - out[out.length - 1]!.y) > 1) out.push(fallback);
      from = fallback;
      i = Math.min(full.length - 1, i + 1);
      continue;
    }
    out.push(nxt); from = nxt; i = j;
  }
  if (!out.length || Math.hypot(out[out.length - 1]!.x - gx, out[out.length - 1]!.y - gy) > 1) out.push({ x: gx, y: gy });
  return out;
}
