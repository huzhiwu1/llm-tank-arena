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
    if (dist <= (action.arriveRadius ?? 24)) return { throttle: 0, turn: 0, done: true };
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
