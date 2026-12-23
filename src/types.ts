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

export interface TankCommandState {
  /** 当前生效指令输入（到期/未下令时为 0/false） */
  throttle: number;
  turn: number;
  fire: boolean;
  /** 炮塔目标角（绝对角度，度） */
  turretTargetDeg: number;
  /** 当前指令剩余有效期 ms（0 = 已到期/无指令） */
  ttlRemainingMs: number;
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
  /** 对他人造成的伤害（不含自伤） */
  damage: number;
  /** 自己受到的伤害（含被他人击中与自伤） */
  damageTaken: number;
  /** 当前指令状态（可用于预判思考期间坦克还会怎么走/怎么打） */
  command: TankCommandState;
  /** 距离上次有效指令过去了多少 ms（仅用于决策/观战信息；沉默不会自动判负） */
  sinceLastCommandMs: number;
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
  damageTaken: number;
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
