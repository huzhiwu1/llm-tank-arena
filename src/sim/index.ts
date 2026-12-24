// Deterministic simulation core. See docs/ENGINEERING.md §1 and docs/RULES.md.
// Only erasable TypeScript syntax is used (Node 24 native TS).

import type {
  PlayerInfo,
  CommandResult,
  SimEvent,
  EndReason,
  RankingEntry,
  SimSnapshot,
  SimStepResult,
  SimEndStatus,
  SpawnInfo,
  Wall,
  WallType,
  TankState,
  BulletState,
  HitEvent,
  DestroyedEvent,
  WallBreakEvent,
  ForfeitEvent,
} from "../types.ts";
import { RULES, TICK_MS } from "../rules.ts";

export interface SimOptions {
  seed: number;
  players: PlayerInfo[];
  /** 测试/特殊模式可覆盖单局时长（默认 RULES.roundMs；服务端 TANK_ROUND_MS 可调） */
  roundMs?: number;
}

const ARENA_W = RULES.arena.width;
const ARENA_H = RULES.arena.height;
const TILE = RULES.arena.tile;
const COLS = RULES.arena.cols;
const ROWS = RULES.arena.rows;
const DT = 1 / RULES.tickHz;

const TANK_R = RULES.tank.radius;
const TANK_MIN_DIST = TANK_R * 2;
const BULLET_R = RULES.bullet.radius;
const BULLET_SPEED = RULES.bullet.speed;
const BULLET_DAMAGE = RULES.bullet.damage;
const MAX_BOUNCES = RULES.bullet.maxBounces;
const MAX_DISTANCE = RULES.bullet.maxDistancePx;
const TANK_HIT_RADIUS = TANK_R + BULLET_R;

const COOLDOWN_TICKS = Math.round((RULES.tank.fireCooldownMs / 1000) * RULES.tickHz);

const SPAWN_CENTER_X = ARENA_W / 2;
const SPAWN_CENTER_Y = ARENA_H / 2;
const SPAWN_RADIUS = RULES.spawn.radius;
const SPAWN_CLEAR_RADIUS = RULES.spawn.clearRadiusPx;

const EPS = 1e-9;

interface Tank {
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
  damageTaken: number;
  deathTick: number | null;
  throttle: number;
  turn: number;
  fire: boolean;
  cmdTick: number;
  ttlTicks: number;
  lastValidCommandTick: number;
}

interface Bullet {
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

interface SimEndState {
  ended: boolean;
  reason?: EndReason;
}

interface Collision {
  t: number;
  kind: "tank" | "brick" | "steel" | "boundary";
  priority: number;
  tank: Tank | null;
  wall: Wall | null;
  hitX: boolean;
  hitY: boolean;
}

/** FNV-1a 32-bit hash over UTF-8 bytes of a string. */
export function fnv1a32(str: string): number {
  const bytes = new TextEncoder().encode(str);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, lo: number, hi: number): number {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

function normDeg(deg: number): number {
  let r = deg % 360;
  if (r < 0) r += 360;
  if (r >= 360) r -= 360;
  if (r === 0) return 0; // avoid -0
  return r;
}

/** Shortest signed angular difference from `from` to `to`, in (-180, 180]. */
function shortestDiffDeg(from: number, to: number): number {
  let d = (to - from) % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

function circleRectOverlap(cx: number, cy: number, r: number, wall: Wall): boolean {
  const nx = clamp(cx, wall.x, wall.x + wall.w);
  const ny = clamp(cy, wall.y, wall.y + wall.h);
  const dx = cx - nx;
  const dy = cy - ny;
  return dx * dx + dy * dy < r * r;
}

function pointRectDistance(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = px < x0 ? x0 - px : px > x1 ? px - x1 : 0;
  const dy = py < y0 ? y0 - py : py > y1 ? py - y1 : 0;
  return Math.hypot(dx, dy);
}

interface Orbit {
  cells: number[];
}

function buildOrbits(): Orbit[] {
  const seen = new Array<boolean>(COLS * ROWS).fill(false);
  const orbits: Orbit[] = [];
  for (let idx = 0; idx < COLS * ROWS; idx++) {
    if (seen[idx]) continue;
    const cells: number[] = [];
    let cur = idx;
    for (let i = 0; i < 4; i++) {
      if (seen[cur]) break;
      seen[cur] = true;
      cells.push(cur);
      const c = cur % COLS;
      const r = Math.floor(cur / COLS);
      const nc = COLS - 1 - r;
      const nr = c;
      cur = nr * COLS + nc;
    }
    cells.sort((a, b) => a - b);
    orbits.push({ cells });
  }
  return orbits;
}

const ORBITS = buildOrbits();

interface RayAabbHit {
  t: number;
  hitX: boolean;
  hitY: boolean;
}

/** Ray vs axis-aligned box (slab method). Direction (ux,uy) must be unit length. */
function rayAabb(
  px: number,
  py: number,
  ux: number,
  uy: number,
  maxT: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): RayAabbHit | null {
  let tmin = -Infinity;
  let tmax = Infinity;
  let tminX = -Infinity;
  let tminY = -Infinity;

  if (Math.abs(ux) < 1e-12) {
    if (px < x0 || px > x1) return null;
  } else {
    let t1 = (x0 - px) / ux;
    let t2 = (x1 - px) / ux;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tmin) {
      tmin = t1;
      tminX = t1;
    }
    if (t2 < tmax) tmax = t2;
  }

  if (Math.abs(uy) < 1e-12) {
    if (py < y0 || py > y1) return null;
  } else {
    let t1 = (y0 - py) / uy;
    let t2 = (y1 - py) / uy;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tmin) {
      tmin = t1;
      tminY = t1;
    }
    if (t2 < tmax) tmax = t2;
  }

  if (tmax < tmin) return null;
  if (tmax <= 1e-9) return null; // moving away from (or grazing) a surface we start on
  if (tmin > maxT + 1e-9) return null;

  let t = tmin;
  if (t < 0) t = 0; // started inside the expanded box; treat as immediate contact
  if (t > maxT + 1e-9) return null;

  const hitX = tminX !== -Infinity && Math.abs(tmin - tminX) <= 1e-9;
  const hitY = tminY !== -Infinity && Math.abs(tmin - tminY) <= 1e-9;
  return { t, hitX, hitY };
}

interface RayCircleHit {
  t: number;
}

/** Ray vs circle. Direction (ux,uy) must be unit length. Returns earliest contact in [0, maxT]. */
function rayCircle(
  px: number,
  py: number,
  ux: number,
  uy: number,
  maxT: number,
  cx: number,
  cy: number,
  r: number,
): RayCircleHit | null {
  const fx = px - cx;
  const fy = py - cy;
  const b = 2 * (fx * ux + fy * uy);
  const c = fx * fx + fy * fy - r * r;
  const disc = b * b - 4 * c;
  if (disc < 0) return null;
  const sq = Math.sqrt(disc);
  const t1 = (-b - sq) / 2;
  const t2 = (-b + sq) / 2;
  if (t2 <= 1e-9) return null; // entirely behind us / leaving a surface we start on
  let t: number;
  if (t1 >= 0) t = t1;
  else t = 0; // started inside or on the circle
  if (t > maxT + 1e-9) return null;
  return { t };
}

export class Simulation {
  readonly seed: number;
  readonly players: PlayerInfo[];
  readonly walls: Wall[];
  readonly roundMs: number;
  readonly roundTicks: number;
  tick: number;
  wallsVersion: number;

  tanks: Tank[];
  bullets: Bullet[];
  spawns: SpawnInfo[];
  spawnBySeat: Map<number, SpawnInfo>;
  tankBySeat: Map<number, Tank>;
  nextBulletId: number;
  shotsBySeat: number[] = [];
  endState: SimEndState;

  constructor(opts: SimOptions) {
    this.roundMs = Number.isFinite(opts.roundMs) && (opts.roundMs as number) > 0 ? (opts.roundMs as number) : RULES.roundMs;
    this.roundTicks = Math.max(1, Math.round((this.roundMs / 1000) * RULES.tickHz));
    this.seed = opts.seed >>> 0;
    this.players = opts.players.map((p) => ({
      seat: p.seat,
      name: p.name,
      model: p.model,
      color: p.color,
    }));
    this.tick = 0;
    this.wallsVersion = 0;
    this.nextBulletId = 1;
    this.endState = { ended: false };
    this.tanks = [];
    this.bullets = [];
    this.spawns = [];
    this.spawnBySeat = new Map();
    this.tankBySeat = new Map();

    const n = this.players.length;
    const geometricSpawns = this.generateGeometricSpawns(n);

    // Seat -> geometric spawn mapping: sort seats by FNV-1a(`${seed}:${seat}`) ascending,
    // then assign sorted seats to geometric spawn indices k = 0..N-1 in order.
    const seats = this.players.map((p) => p.seat).sort((a, b) => a - b);
    const orderedSeats = seats.slice().sort((a, b) => {
      const ha = fnv1a32(`${this.seed}:${a}`);
      const hb = fnv1a32(`${this.seed}:${b}`);
      if (ha !== hb) return ha - hb;
      return a - b;
    });
    for (let k = 0; k < orderedSeats.length; k++) {
      const seat = orderedSeats[k];
      this.spawnBySeat.set(seat, geometricSpawns[k]);
    }

    // Generate walls using all geometric spawn points for clearance (seat-independent).
    this.walls = this.generateWalls(geometricSpawns);

    const playersSorted = this.players.slice().sort((a, b) => a.seat - b.seat);
    for (const p of playersSorted) {
      const sp = this.spawnBySeat.get(p.seat);
      if (!sp) continue;
      const tank: Tank = {
        seat: p.seat,
        name: p.name,
        model: p.model,
        color: p.color,
        x: sp.x,
        y: sp.y,
        hullDeg: sp.hullDeg,
        turretDeg: sp.turretDeg,
        turretTargetDeg: sp.turretDeg,
        speed: 0,
        hp: RULES.tank.hp,
        cooldownTicks: 0,
        alive: true,
        forfeited: false,
        kills: 0,
        damage: 0,
        damageTaken: 0,
        deathTick: null,
        throttle: 0,
        turn: 0,
        fire: false,
        cmdTick: -1e9,
        ttlTicks: 0,
        lastValidCommandTick: 0,
      };
      this.tanks.push(tank);
      this.tankBySeat.set(tank.seat, tank);
    }
    this.tanks.sort((a, b) => a.seat - b.seat);
  }

  private generateGeometricSpawns(n: number): SpawnInfo[] {
    const spawns: SpawnInfo[] = [];
    for (let k = 0; k < n; k++) {
      const angleDeg = RULES.spawn.firstAngleDeg + (k * 360) / n;
      const rad = (angleDeg * Math.PI) / 180;
      const x = SPAWN_CENTER_X + SPAWN_RADIUS * Math.cos(rad);
      const y = SPAWN_CENTER_Y + SPAWN_RADIUS * Math.sin(rad);
      // facing center: opposite of the radial direction
      const hullDeg = normDeg(angleDeg + 180);
      spawns.push({ x, y, hullDeg, turretDeg: hullDeg });
    }
    return spawns;
  }

  private generateWalls(spawns: SpawnInfo[]): Wall[] {
    const rng = mulberry32(this.seed);
    const totalOrbits = ORBITS.length;
    const totalCells = COLS * ROWS;
    const centerC = Math.floor(SPAWN_CENTER_X / TILE);
    const centerR = Math.floor(SPAWN_CENTER_Y / TILE);
    const centerIdx = centerR * COLS + centerC;
    const CLEAR = SPAWN_CLEAR_RADIUS;

    // 场中心 2×2 掩体（即包含 centerIdx 的 90° 轨道）：任何穿过场地中心/对位出生点之间的直线都会被它挡住，
    // 同时每个出生点"朝中心"的正前方也一定有掩体。所有地图都强制带这块中心掩体。
    let centerOrbit = -1;
    for (let oi = 0; oi < totalOrbits; oi++) {
      if (ORBITS[oi].cells.includes(centerIdx)) {
        centerOrbit = oi;
        break;
      }
    }
    if (centerOrbit < 0) throw new Error("failed to generate a valid map");

    // 其他轨道的选用条件：整条 90° 旋转轨道都避开所有出生点净空（不事后清除，保持完整 90° 旋转对称）。
    const eligible: number[] = [];
    for (let oi = 0; oi < totalOrbits; oi++) {
      if (oi === centerOrbit) continue;
      let ok = true;
      for (const cell of ORBITS[oi].cells) {
        const c = cell % COLS;
        const r = Math.floor(cell / COLS);
        const x0 = c * TILE;
        const y0 = r * TILE;
        for (const sp of spawns) {
          if (pointRectDistance(sp.x, sp.y, x0, y0, x0 + TILE, y0 + TILE) < CLEAR) {
            ok = false;
            break;
          }
        }
        if (!ok) break;
      }
      if (ok) eligible.push(oi);
    }
    if (eligible.length < 3) throw new Error("failed to generate a valid map");

    const INSET = 8;

    const segmentCovered = (ax: number, ay: number, bx: number, by: number, occupied: boolean[]): boolean => {
      const dx = bx - ax;
      const dy = by - ay;
      const len = Math.hypot(dx, dy);
      if (len <= 1e-9) return false;
      const ux = dx / len;
      const uy = dy / len;
      for (let cell = 0; cell < totalCells; cell++) {
        if (!occupied[cell]) continue;
        const c = cell % COLS;
        const r = Math.floor(cell / COLS);
        if (rayAabb(ax, ay, ux, uy, len, c * TILE + INSET, r * TILE + INSET, (c + 1) * TILE - INSET, (r + 1) * TILE - INSET)) {
          return true;
        }
      }
      return false;
    };

    const ADDED_MIN = 3;
    const ADDED_MAX = 5;
    const maxAttempts = 2000;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const shuffled = eligible.slice();
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = shuffled[i]!;
        shuffled[i] = shuffled[j]!;
        shuffled[j] = tmp;
      }
      const addCount = Math.min(eligible.length, ADDED_MIN + Math.floor(rng() * (ADDED_MAX - ADDED_MIN + 1)));
      const selected = [centerOrbit, ...shuffled.slice(0, addCount)];
      const occupied = new Array<boolean>(totalCells).fill(false);
      for (const oi of selected) for (const cell of ORBITS[oi]!.cells) occupied[cell] = true;

      // 公平性硬不变量：
      // 1) 每个出生点朝场地中心的射线必须被掩体挡住（中心掩体保证）；
      // 2) 任意一对"迎面相对"的出生点（角距接近 180°）之间必须被掩体挡住。
      let fair = true;
      for (const sp of spawns) {
        if (!segmentCovered(sp.x, sp.y, SPAWN_CENTER_X, SPAWN_CENTER_Y, occupied)) {
          fair = false;
          break;
        }
      }
      if (fair && spawns.length >= 2) {
        for (let i = 0; i < spawns.length && fair; i++) {
          for (let j = i + 1; j < spawns.length; j++) {
            const a = spawns[i]!;
            const b = spawns[j]!;
            const aa = Math.atan2(a.y - SPAWN_CENTER_Y, a.x - SPAWN_CENTER_X);
            const ab = Math.atan2(b.y - SPAWN_CENTER_Y, b.x - SPAWN_CENTER_X);
            let diff = Math.abs(aa - ab) % (Math.PI * 2);
            if (diff > Math.PI) diff = Math.PI * 2 - diff;
            // 正面相对：夹角 >= 165° 的出生点对必须有掩体（含所有严格 180° 对位）
            if (diff >= (165 * Math.PI) / 180 && !segmentCovered(a.x, a.y, b.x, b.y, occupied)) {
              fair = false;
              break;
            }
          }
        }
      }
      if (!fair) continue;

      // 连通性：以第一个出生格为根 BFS，要求所有出生格互相连通。
      const blocked = occupied;
      const rootSc = clamp(Math.floor(spawns[0]!.x / TILE), 0, COLS - 1);
      const rootSr = clamp(Math.floor(spawns[0]!.y / TILE), 0, ROWS - 1);
      const rootIdx = rootSr * COLS + rootSc;
      if (blocked[rootIdx]) continue;
      const visited = new Array<boolean>(totalCells).fill(false);
      const queue: number[] = [rootIdx];
      visited[rootIdx] = true;
      let head = 0;
      while (head < queue.length) {
        const cur = queue[head++]!;
        const c = cur % COLS;
        const r = Math.floor(cur / COLS);
        const neighbors = [
          c > 0 ? cur - 1 : -1,
          c < COLS - 1 ? cur + 1 : -1,
          r > 0 ? cur - COLS : -1,
          r < ROWS - 1 ? cur + COLS : -1,
        ];
        for (const nb of neighbors) {
          if (nb < 0 || visited[nb] || blocked[nb]) continue;
          visited[nb] = true;
          queue.push(nb);
        }
      }
      let ok = true;
      for (const sp of spawns) {
        const sc = clamp(Math.floor(sp.x / TILE), 0, COLS - 1);
        const sr = clamp(Math.floor(sp.y / TILE), 0, ROWS - 1);
        const idx = sr * COLS + sc;
        if (blocked[idx] || !visited[idx]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;

      // 2 人局快速接敌公平性：中心掩体保证开局不对射；同时保证存在一个 20px 净空的
      // 侧翼点，两名玩家各自 ≤600px（约 4s 路程）即可到达且对对方出生点有精确 LOS，
      // 避免“整局都在绕墙找射界”。
      if (spawns.length === 2) {
        const inCell = (px: number, py: number, cell: number, inflate: number): boolean => {
          const c = cell % COLS;
          const r = Math.floor(cell / COLS);
          return px >= c * TILE - inflate && px <= (c + 1) * TILE + inflate && py >= r * TILE - inflate && py <= (r + 1) * TILE + inflate;
        };
        const segHits = (ax: number, ay: number, bx: number, by: number, inflate: number): boolean => {
          const dx = bx - ax, dy = by - ay;
          const len = Math.hypot(dx, dy);
          if (len <= 1e-9) return false;
          const ux = dx / len, uy = dy / len;
          for (let cell = 0; cell < totalCells; cell++) {
            if (!occupied[cell]) continue;
            const c = cell % COLS, r = Math.floor(cell / COLS);
            if (rayAabb(ax, ay, ux, uy, len, c * TILE - inflate, r * TILE - inflate, (c + 1) * TILE + inflate, (r + 1) * TILE + inflate)) return true;
          }
          return false;
        };
        const [s0, s1] = spawns as [SpawnInfo, SpawnInfo];
        let quickFlank = false;
        for (let ri = 0; ri < 4 && !quickFlank; ri++) {
          const rad = [150, 180, 210, 240][ri]!;
          for (let ai = 0; ai < 24; ai++) {
            const ang = (ai * 15 * Math.PI) / 180;
            const px = SPAWN_CENTER_X + Math.cos(ang) * rad;
            const py = SPAWN_CENTER_Y + Math.sin(ang) * rad;
            if (px < 24 || px > ARENA_W - 24 || py < 24 || py > ARENA_H - 24) continue;
            if (Math.hypot(px - s0.x, py - s0.y) > 600 || Math.hypot(px - s1.x, py - s1.y) > 600) continue;
            let clear = true;
            for (let cell = 0; cell < totalCells && clear; cell++) {
              if (occupied[cell] && inCell(px, py, cell, 20)) clear = false;
            }
            if (!clear) continue;
            if (segHits(s0.x, s0.y, px, py, 8) || segHits(s1.x, s1.y, px, py, 8)) continue;
            quickFlank = true;
            break;
          }
        }
        if (!quickFlank) continue;
      }

      // 墙体全部不可破坏且反弹子弹（钢墙）：不再区分砖/钢，也不存在打碎。
      const walls: Wall[] = [];
      for (const oi of selected) {
        for (const cell of ORBITS[oi]!.cells) {
          const c = cell % COLS;
          const r = Math.floor(cell / COLS);
          walls.push({
            x: c * TILE,
            y: r * TILE,
            w: TILE,
            h: TILE,
            type: "steel",
            hp: -1,
          });
        }
      }
      return walls;
    }

    throw new Error("failed to generate a valid map");
  }

  spawnOf(seat: number): SpawnInfo {
    const sp = this.spawnBySeat.get(seat);
    if (!sp) throw new RangeError(`unknown seat: ${seat}`);
    return { x: sp.x, y: sp.y, hullDeg: sp.hullDeg, turretDeg: sp.turretDeg };
  }

  applyCommand(seat: number, raw: unknown): CommandResult {
    const tank = this.tankBySeat.get(seat);
    if (!tank) return { accepted: false, error: "invalid_seat" };

    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { accepted: false, error: "invalid_command" };
    }
    const obj = raw as Record<string, unknown>;

    if (!("throttle" in obj) || !("turn" in obj) || !("turret" in obj) || !("fire" in obj)) {
      return { accepted: false, error: "invalid_command" };
    }

    const throttleRaw = obj.throttle;
    const turnRaw = obj.turn;
    const turretRaw = obj.turret;
    const fireRaw = obj.fire;

    if (typeof throttleRaw !== "number" || !Number.isFinite(throttleRaw)) {
      return { accepted: false, error: "invalid_command" };
    }
    if (typeof turnRaw !== "number" || !Number.isFinite(turnRaw)) {
      return { accepted: false, error: "invalid_command" };
    }
    if (typeof turretRaw !== "number" || !Number.isFinite(turretRaw)) {
      return { accepted: false, error: "invalid_command" };
    }
    if (typeof fireRaw !== "boolean") {
      return { accepted: false, error: "invalid_command" };
    }

    let ttlRaw: number = RULES.command.ttlMsDefault;
    if ("ttlMs" in obj && obj.ttlMs !== undefined) {
      if (typeof obj.ttlMs !== "number" || !Number.isFinite(obj.ttlMs)) {
        return { accepted: false, error: "invalid_command" };
      }
      ttlRaw = obj.ttlMs;
    }

    const throttle = clamp(throttleRaw, RULES.command.throttle[0], RULES.command.throttle[1]);
    const turn = clamp(turnRaw, RULES.command.turn[0], RULES.command.turn[1]);
    const turret = normDeg(turretRaw);
    const ttlMs = clamp(ttlRaw, RULES.command.ttlMsMin, RULES.command.ttlMsMax);
    const ttlTicks = Math.max(1, Math.ceil((ttlMs * RULES.tickHz) / 1000));

    tank.throttle = throttle;
    tank.turn = turn;
    tank.fire = fireRaw;
    tank.turretTargetDeg = turret;
    tank.ttlTicks = ttlTicks;
    tank.cmdTick = this.tick;
    tank.lastValidCommandTick = this.tick;
    return { accepted: true };
  }

  forfeitSeat(seat: number, reason?: string): SimEvent | null {
    const tank = this.tankBySeat.get(seat);
    if (!tank) return null;
    if (tank.forfeited) return null;

    tank.forfeited = true;
    tank.alive = false;
    if (tank.deathTick === null) tank.deathTick = this.tick;
    const ev: ForfeitEvent = {
      tick: this.tick,
      type: "forfeit",
      seat,
      reason: reason ?? "forfeit",
    };
    this.recomputeEnd();
    return ev;
  }

  private applyForfeit(tank: Tank, reason: string, t: number, events: SimEvent[]): void {
    tank.forfeited = true;
    tank.alive = false;
    if (tank.deathTick === null) tank.deathTick = t;
    const ev: ForfeitEvent = { tick: t, type: "forfeit", seat: tank.seat, reason };
    events.push(ev);
  }

  step(): SimStepResult {
    const currentEnd = this.recomputeEnd();
    if (currentEnd.ended) {
      return { events: [], ended: true, reason: currentEnd.reason };
    }

    const t = this.tick;
    const events: SimEvent[] = [];

    // --- Phase 1: inputs, TTL expiry, silence forfeit checks (seat ascending) ---
    for (const tank of this.tanks) {
      if (tank.forfeited) continue;
      if (t - tank.cmdTick >= tank.ttlTicks) {
        tank.throttle = 0;
        tank.turn = 0;
        tank.fire = false;
      }
      // 沉默/思考慢不会自动判负：世界继续跑，坦克按 TTL 到期后的安全状态待机；
      // 对局仍由 last_alive / 90s timeout / 断线或主动离开判负收束。
    }

    // --- Phase 2: tank integration (accel, hull turn, turret slew, cooldown) ---
    // Cooldown ticks down once per tick for living, non-forfeited tanks.
    for (const tank of this.tanks) {
      if (!tank.alive || tank.forfeited) continue;
      if (tank.cooldownTicks > 0) tank.cooldownTicks -= 1;

      let targetSpeed = 0;
      if (tank.throttle > 0) targetSpeed = tank.throttle * RULES.tank.speedFwd;
      else if (tank.throttle < 0) targetSpeed = tank.throttle * RULES.tank.speedBack;

      const maxDelta = RULES.tank.accel * DT;
      if (tank.speed < targetSpeed) {
        tank.speed = Math.min(targetSpeed, tank.speed + maxDelta);
      } else if (tank.speed > targetSpeed) {
        tank.speed = Math.max(targetSpeed, tank.speed - maxDelta);
      }

      tank.hullDeg = normDeg(tank.hullDeg + tank.turn * RULES.tank.hullTurnDegPerSec * DT);

      const turretStep = RULES.tank.turretTurnDegPerSec * DT;
      const diff = shortestDiffDeg(tank.turretDeg, tank.turretTargetDeg);
      if (Math.abs(diff) <= turretStep) {
        tank.turretDeg = normDeg(tank.turretTargetDeg);
      } else {
        const dir = diff > 0 ? 1 : -1;
        tank.turretDeg = normDeg(tank.turretDeg + dir * turretStep);
      }
    }

    // --- Phase 3: tank movement + wall slide (axis separated), then tank-tank separation ---
    for (const tank of this.tanks) {
      if (!tank.alive || tank.forfeited) continue;
      const rad = (tank.hullDeg * Math.PI) / 180;
      const dx = tank.speed * Math.cos(rad) * DT;
      const dy = tank.speed * Math.sin(rad) * DT;

      const oldX = tank.x;
      tank.x = clamp(tank.x + dx, TANK_R, ARENA_W - TANK_R);
      if (this.overlapsAnyWall(tank.x, tank.y, TANK_R)) tank.x = oldX;

      const oldY = tank.y;
      tank.y = clamp(tank.y + dy, TANK_R, ARENA_H - TANK_R);
      if (this.overlapsAnyWall(tank.x, tank.y, TANK_R)) tank.y = oldY;
    }

    const activeTanks = this.tanks.filter((tk) => tk.alive && !tk.forfeited);
    for (let iter = 0; iter < 2; iter++) {
      for (let i = 0; i < activeTanks.length; i++) {
        for (let j = i + 1; j < activeTanks.length; j++) {
          const a = activeTanks[i];
          const b = activeTanks[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.hypot(dx, dy);
          if (dist >= TANK_MIN_DIST) continue;
          let nx = 1;
          let ny = 0;
          if (dist > 1e-12) {
            nx = dx / dist;
            ny = dy / dist;
          }
          const push = (TANK_MIN_DIST - dist) / 2;
          a.x -= nx * push;
          a.y -= ny * push;
          b.x += nx * push;
          b.y += ny * push;
        }
      }
      for (const tank of activeTanks) this.resolveTankWalls(tank);
    }

    // --- Phase 4: firing ---
    for (const tank of this.tanks) {
      if (!tank.alive || tank.forfeited) continue;
      if (tank.fire && tank.cooldownTicks === 0) {
        const rad = (tank.turretDeg * Math.PI) / 180;
        const vx = BULLET_SPEED * Math.cos(rad);
        const vy = BULLET_SPEED * Math.sin(rad);
        const bullet: Bullet = {
          id: this.nextBulletId++,
          owner: tank.seat,
          x: tank.x,
          y: tank.y,
          vx,
          vy,
          bounceCount: 0,
          traveled: 0,
          bounced: false,
        };
        this.bullets.push(bullet);
        this.shotsBySeat[tank.seat] = (this.shotsBySeat[tank.seat] ?? 0) + 1;
        tank.cooldownTicks = COOLDOWN_TICKS;
      }
    }

    // --- Phase 5/6: bullets move + collide, processed in id ascending order ---
    const removedIds = new Set<number>();
    const snapshotBullets = this.bullets.slice().sort((a, b) => a.id - b.id);
    for (const bullet of snapshotBullets) {
      if (removedIds.has(bullet.id)) continue;
      this.advanceBullet(bullet, t, events, removedIds);
    }
    if (removedIds.size > 0) {
      this.bullets = this.bullets.filter((b) => !removedIds.has(b.id));
    }

    // --- Phase 7: advance tick, end detection ---
    this.tick += 1;
    const end = this.recomputeEnd();
    if (end.ended) {
      return { events, ended: true, reason: end.reason };
    }
    return { events, ended: false };
  }

  private overlapsAnyWall(cx: number, cy: number, r: number): boolean {
    for (const wall of this.walls) {
      if (circleRectOverlap(cx, cy, r, wall)) return true;
    }
    return false;
  }

  private resolveTankWalls(tank: Tank): void {
    tank.x = clamp(tank.x, TANK_R, ARENA_W - TANK_R);
    tank.y = clamp(tank.y, TANK_R, ARENA_H - TANK_R);
    for (let iter = 0; iter < 4; iter++) {
      let moved = false;
      for (const wall of this.walls) {
        const nx = clamp(tank.x, wall.x, wall.x + wall.w);
        const ny = clamp(tank.y, wall.y, wall.y + wall.h);
        let dx = tank.x - nx;
        let dy = tank.y - ny;
        const distSq = dx * dx + dy * dy;
        if (distSq >= TANK_R * TANK_R) continue;
        if (distSq > 1e-12) {
          const dist = Math.sqrt(distSq);
          const push = TANK_R - dist;
          tank.x += (dx / dist) * push;
          tank.y += (dy / dist) * push;
        } else {
          // Center is inside the rect: push out along the minimum penetration axis.
          const cxw = wall.x + wall.w / 2;
          const cyw = wall.y + wall.h / 2;
          const ddx = tank.x - cxw;
          const ddy = tank.y - cyw;
          const overlapX = wall.w / 2 + TANK_R - Math.abs(ddx);
          const overlapY = wall.h / 2 + TANK_R - Math.abs(ddy);
          if (overlapX <= overlapY) {
            tank.x += ddx >= 0 ? overlapX : -overlapX;
          } else {
            tank.y += ddy >= 0 ? overlapY : -overlapY;
          }
        }
        tank.x = clamp(tank.x, TANK_R, ARENA_W - TANK_R);
        tank.y = clamp(tank.y, TANK_R, ARENA_H - TANK_R);
        moved = true;
      }
      if (!moved) break;
    }
  }

  private advanceBullet(bullet: Bullet, t: number, events: SimEvent[], removedIds: Set<number>): void {
    const budget = MAX_DISTANCE - bullet.traveled;
    if (budget <= 1e-9) {
      removedIds.add(bullet.id);
      return;
    }
    const maxMove = BULLET_SPEED * DT; // 14 px per tick
    const stepLen = Math.min(maxMove, budget);
    let remaining = stepLen;

    const minX = BULLET_R;
    const maxX = ARENA_W - BULLET_R;
    const minY = BULLET_R;
    const maxY = ARENA_H - BULLET_R;

    let guard = 0;
    while (remaining > 1e-9) {
      if (++guard > 64) {
        removedIds.add(bullet.id);
        break;
      }
      const mag = Math.hypot(bullet.vx, bullet.vy) || 1;
      const ux = bullet.vx / mag;
      const uy = bullet.vy / mag;

      let best: Collision | null = null;
      const consider = (cand: Collision) => {
        if (cand.t > remaining + 1e-9) return;
        if (cand.t < -1e-9) cand.t = 0;
        if (!best) {
          best = cand;
          return;
        }
        if (cand.t < best.t - 1e-9) {
          best = cand;
        } else if (Math.abs(cand.t - best.t) <= 1e-9 && cand.priority < best.priority) {
          best = cand;
        }
      };

      // Tank hits: a fresh bullet ignores its owner until its first wall bounce;
      // after the first bounce it can hit anyone, including the owner (self-damage).
      for (const tank of this.tanks) {
        if (!tank.alive || tank.forfeited) continue;
        if (tank.seat === bullet.owner && !bullet.bounced) continue;
        const hit = rayCircle(
          bullet.x,
          bullet.y,
          ux,
          uy,
          remaining,
          tank.x,
          tank.y,
          TANK_HIT_RADIUS,
        );
        if (hit) {
          consider({
            t: hit.t,
            kind: "tank",
            priority: 0,
            tank,
            wall: null,
            hitX: false,
            hitY: false,
          });
        }
      }

      // Wall hits (expanded rect by bullet radius)
      for (const wall of this.walls) {
        const x0 = wall.x - BULLET_R;
        const y0 = wall.y - BULLET_R;
        const x1 = wall.x + wall.w + BULLET_R;
        const y1 = wall.y + wall.h + BULLET_R;
        const hit = rayAabb(bullet.x, bullet.y, ux, uy, remaining, x0, y0, x1, y1);
        if (hit) {
          // 所有墙体均为不可破坏的钢墙：子弹只做镜面反射。
          const kind: Collision["kind"] = "steel";
          consider({
            t: hit.t,
            kind,
            priority: 2,
            tank: null,
            wall,
            hitX: hit.hitX,
            hitY: hit.hitY,
          });
        }
      }

      // Arena boundary hits
      let bTx: number | null = null;
      let bTy: number | null = null;
      if (ux < -1e-12) {
        const tt = (minX - bullet.x) / ux;
        if (tt >= 0) bTx = tt;
      } else if (ux > 1e-12) {
        const tt = (maxX - bullet.x) / ux;
        if (tt >= 0) bTx = tt;
      }
      if (uy < -1e-12) {
        const tt = (minY - bullet.y) / uy;
        if (tt >= 0) bTy = tt;
      } else if (uy > 1e-12) {
        const tt = (maxY - bullet.y) / uy;
        if (tt >= 0) bTy = tt;
      }
      if (bTx !== null || bTy !== null) {
        let bt: number;
        if (bTx !== null && bTy !== null) bt = Math.min(bTx, bTy);
        else if (bTx !== null) bt = bTx;
        else bt = bTy as number;
        const hitX = bTx !== null && Math.abs(bTx - bt) <= 1e-9;
        const hitY = bTy !== null && Math.abs(bTy - bt) <= 1e-9;
        consider({
          t: bt,
          kind: "boundary",
          priority: 3,
          tank: null,
          wall: null,
          hitX,
          hitY,
        });
      }

      if (!best) {
        bullet.x += ux * remaining;
        bullet.y += uy * remaining;
        remaining = 0;
        break;
      }

      const hit: Collision = best;
      bullet.x += ux * hit.t;
      bullet.y += uy * hit.t;
      remaining -= hit.t;
      if (remaining < 1e-9) remaining = 0;

      if (hit.kind === "tank") {
        if (hit.tank) this.applyBulletHit(hit.tank, bullet, t, events);
        removedIds.add(bullet.id);
        break;
      }

      // 钢墙/边界镜面反射（入射角=反射角），反弹次数与总飞行距离继续累计。
      if (hit.kind === "steel" || hit.kind === "boundary") {
        if (bullet.bounceCount >= MAX_BOUNCES) {
          removedIds.add(bullet.id);
          break;
        }
        const oldVx = bullet.vx;
        const oldVy = bullet.vy;
        if (hit.hitX) bullet.vx = -oldVx;
        if (hit.hitY) bullet.vy = -oldVy;
        if (!hit.hitX && !hit.hitY) {
          // Defensive: shouldn't happen; flip both to guarantee no sticking.
          bullet.vx = -oldVx;
          bullet.vy = -oldVy;
        }
        bullet.bounceCount += 1;
        bullet.bounced = true;

        // Nudge the bullet just off the contact surface along the reflected normal
        // to avoid re-colliding with the same surface at t=0 on the next iteration.
        const skin = 1e-6;
        if (hit.kind === "boundary") {
          if (hit.hitX) {
            if (bullet.x <= minX + 1e-9) bullet.x = minX + skin;
            else if (bullet.x >= maxX - 1e-9) bullet.x = maxX - skin;
          }
          if (hit.hitY) {
            if (bullet.y <= minY + 1e-9) bullet.y = minY + skin;
            else if (bullet.y >= maxY - 1e-9) bullet.y = maxY - skin;
          }
        } else {
          if (hit.hitX) {
            if (oldVx > 0) bullet.x = bullet.x - skin;
            else if (oldVx < 0) bullet.x = bullet.x + skin;
          }
          if (hit.hitY) {
            if (oldVy > 0) bullet.y = bullet.y - skin;
            else if (oldVy < 0) bullet.y = bullet.y + skin;
          }
        }
        continue;
      }
    }

    bullet.traveled += stepLen;
    if (bullet.traveled >= MAX_DISTANCE - 1e-9) {
      removedIds.add(bullet.id);
    }
  }

  private applyBulletHit(target: Tank, bullet: Bullet, t: number, events: SimEvent[]): void {
    target.hp -= BULLET_DAMAGE;
    target.damageTaken += BULLET_DAMAGE;
    const ownerTank = this.tankBySeat.get(bullet.owner) ?? null;
    // damage = 对他人造成的伤害；自伤只计入被伤（damageTaken），不计入射手指标。
    if (ownerTank && target.seat !== bullet.owner) ownerTank.damage += 1;

    const hitEvent: HitEvent = {
      tick: t,
      type: "hit",
      target: target.seat,
      by: bullet.owner,
      hp: target.hp,
    };
    events.push(hitEvent);

    if (target.hp <= 0) {
      target.alive = false;
      target.deathTick = t;
      const destroyedEvent: DestroyedEvent = {
        tick: t,
        type: "destroyed",
        target: target.seat,
        by: bullet.owner,
      };
      events.push(destroyedEvent);
      if (target.seat !== bullet.owner && ownerTank) {
        ownerTank.kills += 1;
      }
    }
  }

  private recomputeEnd(): SimEndState {
    let reason: EndReason | undefined;
    const active = this.tanks.filter((tk) => !tk.forfeited).length;
    const aliveCount = this.tanks.filter((tk) => tk.alive && !tk.forfeited).length;
    if (active === 0) {
      reason = "canceled";
    } else if (active === 1) {
      reason = "forfeit";
    } else if (aliveCount <= 1) {
      reason = "last_alive";
    } else if (this.tick >= this.roundTicks) {
      reason = "timeout";
    }
    if (reason) {
      this.endState = { ended: true, reason };
    } else {
      this.endState = { ended: false };
    }
    return { ...this.endState };
  }

  getEnd(): SimEndStatus {
    return this.recomputeEnd();
  }

  private hashSeat(seat: number): number {
    return fnv1a32(`${this.seed}:${seat}`);
  }

  private rankingEntry(tank: Tank, rank: number): RankingEntry {
    return {
      rank,
      seat: tank.seat,
      name: tank.name,
      model: tank.model,
      color: tank.color,
      alive: tank.alive,
      hp: tank.hp,
      kills: tank.kills,
      damage: tank.damage,
      damageTaken: tank.damageTaken,
      survivedMs: Math.round((tank.deathTick ?? this.tick) * TICK_MS),
      forfeited: tank.forfeited,
      deathTick: tank.deathTick ?? null,
    };
  }

  ranking(reason: EndReason): RankingEntry[] {
    if (reason === "canceled") return [];

    const isSurvivor = (tk: Tank) => tk.alive && !tk.forfeited;

    const cmpSurvivor = (a: Tank, b: Tank): number => {
      // 超时存活者：先比击杀、再比对他人伤害，最后比剩余 HP——鼓励主动交战，纯躲藏白板不再靠满血赢
      if (b.kills !== a.kills) return b.kills - a.kills;
      if (b.damage !== a.damage) return b.damage - a.damage;
      if (b.hp !== a.hp) return b.hp - a.hp;
      const ha = this.hashSeat(a.seat);
      const hb = this.hashSeat(b.seat);
      if (ha !== hb) return ha - hb;
      return a.seat - b.seat;
    };

    const cmpDead = (a: Tank, b: Tank): number => {
      const da = a.deathTick ?? -1;
      const db = b.deathTick ?? -1;
      if (db !== da) return db - da; // later death ranks higher
      if (b.kills !== a.kills) return b.kills - a.kills;
      if (b.damage !== a.damage) return b.damage - a.damage;
      const ha = this.hashSeat(a.seat);
      const hb = this.hashSeat(b.seat);
      if (ha !== hb) return ha - hb;
      return a.seat - b.seat;
    };

    const ordered: Tank[] = [];
    if (reason === "forfeit") {
      const winner = this.tanks.find((tk) => !tk.forfeited) ?? null;
      if (winner) ordered.push(winner);
      const rest = this.tanks.filter((tk) => tk !== winner).sort(cmpDead);
      for (const tk of rest) ordered.push(tk);
    } else {
      const survivors = this.tanks.filter(isSurvivor).sort(cmpSurvivor);
      const others = this.tanks.filter((tk) => !isSurvivor(tk)).sort(cmpDead);
      for (const tk of survivors) ordered.push(tk);
      for (const tk of others) ordered.push(tk);
    }

    return ordered.map((tk, i) => this.rankingEntry(tk, i + 1));
  }

  getShotsBySeat(): number[] {
    return this.tanks.map((t) => this.shotsBySeat[t.seat] ?? 0);
  }

  snapshot(opts?: { includeWalls?: boolean }): SimSnapshot {
    const tanks: TankState[] = this.tanks.map((tk) => ({
      seat: tk.seat,
      name: tk.name,
      model: tk.model,
      color: tk.color,
      x: tk.x,
      y: tk.y,
      hullDeg: tk.hullDeg,
      turretDeg: tk.turretDeg,
      speed: tk.speed === 0 ? 0 : tk.speed,
      hp: tk.hp,
      cooldownMs: Math.round(tk.cooldownTicks * TICK_MS),
      alive: tk.alive,
      forfeited: tk.forfeited,
      kills: tk.kills,
      damage: tk.damage,
      damageTaken: tk.damageTaken,
      command: {
        throttle: tk.throttle,
        turn: tk.turn,
        fire: tk.fire,
        turretTargetDeg: tk.turretTargetDeg,
        ttlRemainingMs: Math.max(0, Math.round((tk.cmdTick + tk.ttlTicks - this.tick) * TICK_MS)),
      },
      sinceLastCommandMs: Math.max(0, Math.round((this.tick - tk.lastValidCommandTick) * TICK_MS)),
    }));

    const bullets: BulletState[] = this.bullets
      .slice()
      .sort((a, b) => a.id - b.id)
      .map((b) => ({
        id: b.id,
        owner: b.owner,
        x: b.x,
        y: b.y,
        vx: b.vx,
        vy: b.vy,
        bouncesLeft: Math.max(0, MAX_BOUNCES - b.bounceCount),
        distanceLeftPx: Math.max(0, Math.ceil(MAX_DISTANCE - b.traveled)),
        bounced: b.bounced,
      }));

    const snap: SimSnapshot = {
      tick: this.tick,
      remainingMs: Math.max(0, Math.round(this.roundMs - this.tick * TICK_MS)),
      wallsVersion: this.wallsVersion,
      tanks,
      bullets,
    };
    if (opts?.includeWalls) {
      snap.walls = this.walls.map((w) => ({ ...w }));
    }
    return snap;
  }
}
