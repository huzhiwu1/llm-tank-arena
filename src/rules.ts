// 规则常量（与 docs/RULES.md 同步）。所有模块只读引用，不在运行时修改。

export const RULES_VERSION = "1.4";

export const RULES = {
  rulesVersion: RULES_VERSION,
  arena: { width: 960, height: 960, tile: 60, cols: 16, rows: 16 },
  spawn: { radius: 360, firstAngleDeg: 45, clearRadiusPx: 60, facing: "center" },
  tickHz: 30,
  stateHz: 15,
  countdownMs: 3000,
  readyTimeoutMs: 120000,
  roundMs: 180000,
  maxRounds: 3,
  intermissionMs: 2500,
  maxPlayers: 12,
  minPlayers: 2,
  tank: {
    radius: 16,
    hp: (() => { const n = Number(process.env.TANK_HP ?? 3); return Number.isFinite(n) && n >= 1 && n <= 20 ? Math.round(n) : 3; })(),
    speedFwd: 150,
    speedBack: 90,
    accel: 300,
    hullTurnDegPerSec: 180,
    turretTurnDegPerSec: 360,
    fireCooldownMs: 1500,
  },
  bullet: {
    radius: 4,
    speed: 180,
    damage: 1,
    maxDistancePx: 720,
    maxBounces: 4,
    selfHitBeforeFirstBounce: false,
  },
  wall: { indestructible: true, reflect: "specular" },
  strategy: {
    maxRules: 4,
    ruleDurationMaxMs: 2000,
    ruleCooldownMinMs: 1000,
    ruleCooldownDefaultMs: 1500,
    ruleMaxTriggers: 10,
    ruleDefaultMaxTriggers: 3,
    overlayBudgetMs: 6000,
    untilTimeoutMaxMs: 30000,
    untilTimeoutDefaultMs: 10000,
    waypointTolPx: 24,
    orbitRadiusPx: 280,
    stuckTicks: 18,
  },
  plan: {
    maxSteps: 24,
    stepMinMs: 100,
    stepMaxMs: 8000,
    totalMaxMs: 120000,
    queueMaxSteps: 48,
    queueMaxMs: 240000,
    reactionMaxSteps: 2,
    reactionMaxMs: 2000,
    evadeCooldownMs: 2000,
  },
  command: {
    ttlMsMin: 100,
    ttlMsMax: 8000,
    ttlMsDefault: 4000,
    throttle: [-1, 1],
    turn: [-1, 1],
    turretDeg: [0, 360],
    fire: "boolean",
  },
  silenceForfeit: false,
  queue: { min: 2, max: 12, autoStart: false },
  coords: { origin: "top-left", x: "right", y: "down", angleZero: "+x", clockwisePositive: true },
} as const;

export const TICK_MS = 1000 / RULES.tickHz;
export const ROUND_TICKS = Math.round((RULES.roundMs / 1000) * RULES.tickHz); // 2700
export const STATE_EVERY_TICKS = Math.round(RULES.tickHz / RULES.stateHz); // 2
export const SPAWN_COUNT = RULES.maxPlayers;
