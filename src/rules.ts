// 规则常量（与 docs/RULES.md 同步）。所有模块只读引用，不在运行时修改。

export const RULES_VERSION = "1.0";

export const RULES = {
  rulesVersion: RULES_VERSION,
  arena: { width: 720, height: 720, tile: 60, cols: 12, rows: 12 },
  spawn: { radius: 270, firstAngleDeg: 45, clearRadiusPx: 60, facing: "center" },
  tickHz: 30,
  stateHz: 15,
  countdownMs: 3000,
  roundMs: 90000,
  maxPlayers: 12,
  minPlayers: 2,
  tank: {
    radius: 16,
    hp: 3,
    speedFwd: 150,
    speedBack: 90,
    accel: 300,
    hullTurnDegPerSec: 180,
    turretTurnDegPerSec: 360,
    fireCooldownMs: 600,
  },
  bullet: {
    radius: 4,
    speed: 420,
    damage: 1,
    maxDistancePx: 1200,
    maxBounces: 4,
    selfHitBeforeFirstBounce: false,
  },
  wall: { brickHp: 2, steelIndestructible: true },
  command: {
    ttlMsMin: 100,
    ttlMsMax: 5000,
    ttlMsDefault: 1500,
    throttle: [-1, 1],
    turn: [-1, 1],
    turretDeg: [0, 360],
    fire: "boolean",
  },
  forfeitSilenceMs: 15000,
  queue: { min: 2, max: 12, autoStart: false },
  coords: { origin: "top-left", x: "right", y: "down", angleZero: "+x", clockwisePositive: true },
} as const;

export const TICK_MS = 1000 / RULES.tickHz;
export const ROUND_TICKS = Math.round((RULES.roundMs / 1000) * RULES.tickHz); // 2700
export const SILENCE_TICKS = Math.round((RULES.forfeitSilenceMs / 1000) * RULES.tickHz); // 450
export const STATE_EVERY_TICKS = Math.round(RULES.tickHz / RULES.stateHz); // 2
export const SPAWN_COUNT = RULES.maxPlayers;
