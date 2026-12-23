// 共享类型（仿真内核 / 服务端 / 测试共用）。仅使用可擦除的 TypeScript 语法（Node 24 原生运行 TS）。

export type WallType = "steel" | "brick";

export interface Wall {
  /** 左上角 px */
  x: number;
  y: number;
  w: number;
  h: number;
  type: WallType;
  hp: number;
}

export interface PlayerInfo {
  seat: number;
  name: string;
  model: string;
  color: string;
}

export interface SpawnInfo {
  x: number;
  y: number;
  hullDeg: number;
  turretDeg: number;
}

export interface TankState {
  seat: number;
  name: string;
  model: string;
  color: string;
  x: number;
  y: number;
  hullDeg: number;
  turretDeg: number;
  /** 带符号速度 px/s（沿车体朝向） */
  speed: number;
  hp: number;
  cooldownMs: number;
  alive: boolean;
  forfeited: boolean;
  kills: number;
  damage: number;
}

export interface BulletState {
  id: number;
  owner: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  bouncesLeft: number;
  distanceLeftPx: number;
  bounced: boolean;
}

export type EndReason = "last_alive" | "timeout" | "forfeit" | "canceled";

export interface HitEvent {
  tick: number;
  type: "hit";
  target: number;
  by: number;
  hp: number;
}

export interface DestroyedEvent {
  tick: number;
  type: "destroyed";
  target: number;
  by: number | null;
}

export interface WallBreakEvent {
  tick: number;
  type: "wall_break";
  x: number;
  y: number;
}

export interface ForfeitEvent {
  tick: number;
  type: "forfeit";
  seat: number;
  reason: string;
}

export type SimEvent = HitEvent | DestroyedEvent | WallBreakEvent | ForfeitEvent;

export interface RankingEntry {
  rank: number;
  seat: number;
  name: string;
  model: string;
  color: string;
  alive: boolean;
  hp: number;
  kills: number;
  damage: number;
  survivedMs: number;
  forfeited: boolean;
  deathTick: number | null;
}

export interface RawCommand {
  throttle: number;
  turn: number;
  turret: number;
  fire: boolean;
  ttlMs?: number;
  seq?: number;
}

export interface CommandResult {
  accepted: boolean;
  error?: string;
}

export interface SimSnapshot {
  tick: number;
  remainingMs: number;
  wallsVersion: number;
  /** 仅在 includeWalls=true 时出现 */
  walls?: Wall[];
  tanks: TankState[];
  bullets: BulletState[];
}

export interface SimStepResult {
  events: SimEvent[];
  ended: boolean;
  reason?: EndReason;
}

export interface SimEndStatus {
  ended: boolean;
  reason?: EndReason;
}
