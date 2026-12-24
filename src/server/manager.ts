// 游戏生命周期管理：等待队列 / 手动开始 / 三局两胜积分制（最多 3 局）/ 限时计划执行 / 内存态对局。
// 无持久化、无账号；重启即清空。
// v1.2：3 局积分赛 + 服务端按 30Hz 执行 LLM 提交的限时计划（tank_plan）；tank_act 为单步指令兼容。

import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { RULES, RULES_VERSION, STATE_EVERY_TICKS, TICK_MS } from "../rules.ts";
import type { EndReason, PlayerInfo, RankingEntry, SimEvent, SimSnapshot, TankState, Wall } from "../types.ts";
import { Simulation, fnv1a32 } from "../sim/index.ts";
import { parseCondition, evalCondition, parseAction, actionSteer, losClear, segmentHitsWall, bulletSelfDanger, findGotoPath, lineClear, pointSafe, type StrategyAction, type Cond, type StrategyCtx } from "./strategy.ts";

export const COLORS = [
  "#63d8ff", "#ffb347", "#b388ff", "#7dff8a", "#ff6b9d", "#ffe066",
  "#ff8a5c", "#5ce1e6", "#c4a1ff", "#9dff6b", "#ff7ad9", "#ffffff",
] as const;

export type SessionKind = "ws" | "mcp";
export type SessionState = "idle" | "queued" | "in_match";

export interface Session {
  key: string;
  kind: SessionKind;
  state: SessionState;
  name?: string;
  model?: string;
  color?: string;
  joinedAt?: number;
  lastSeen: number;
  send: (msg: unknown) => void;
  close: () => void;
  startDelivered: boolean;
  lastEventSeq: number;
  lastWallsVersion: number;
  readyCheckDelivered: boolean;
  pendingResult: Record<string, unknown> | null;
  pendingNotice: Record<string, unknown> | null;
  matchSeat?: number;
  /** 本轮 round_end 是否已送达（MCP 延迟下发用；WS 在推送时直接标记） */
  lastRoundDelivered: number;
  lastPlanAt?: number;
  recentPlanGapsMs?: number[];
}

interface SeqEvent extends Record<string, unknown> {
  seq: number;
}

interface StepUntil { cond: Cond; timeoutMs: number; }
interface PlanStep {
  durationMs: number;
  throttle: number;
  turn: number;
  turret: number;
  fire: boolean | "los";
  trackSeat?: number | "attacker" | "nearest";
  lead?: boolean;
  evade?: boolean;
  action?: StrategyAction;
  until?: StepUntil;
  avoidSelfHit?: boolean;
  keepAim?: boolean;
}
interface PlanRule {
  trigger: "onBullet" | "onHit" | "onNoLOS";
  noLoseSeat?: number;
  cooldownMs: number;
  maxTriggers: number;
  step: PlanStep;
}
interface OverlayState { rule: PlanRule; remainingTicks: number; }

interface PlanState {
  steps: PlanStep[];
  index: number;
  ticksRemaining: number;
  note: string;
  rules: PlanRule[];
  ruleUses: number[];
  ruleLastTick: number[];
  overlay: OverlayState | null;
  overlayTicks: number;
  stepStartTick: number;
  lastHitHandledTick: number;
  stuckTicks: number;
  lastX: number;
  lastY: number;
  lastSelfDanger: boolean;
  lastFireSuppressedReason: string;
  navPath?: Array<{ x: number; y: number }>;
  navKey?: string;
  navAtTick?: number;
  untilTriggered: number;
  lastStepEndReason: string;
  ruleFires: number;
  planExpired: number;
  gateTimeouts: number;
}

interface MatchTotals {
  points: number;
  kills: number;
  damage: number;
  damageTaken: number;
  survivedMs: number;
  roundsPlayed: number;
}

interface ActiveMatch {
  matchId: string;
  matchSeed: number;
  seed: number;
  players: PlayerInfo[];
  seatKeys: string[];
  sim: Simulation;
  round: number;
  totalRounds: number;
  phase: "preparing" | "countdown" | "playing" | "intermission";
  readySeats: Set<number>;
  readyDeadlineAt: number;
  countdownEndsAt: number;
  intermissionEndsAt: number;
  intermissionMinEndsAt: number;
  intermissionDeadline: number;
  lastIntermissionBroadcastAt: number;
  nextSim?: Simulation;
  nextSeed?: number;
  lingers: Map<number, PlanStep>;
  evadeReadyAt: Map<number, number>;
  coverageTicks: Map<number, number>;
  activeCoverageTicks: Map<number, number>;
  lingerCoverageTicks: Map<number, number>;
  playingTicks: number;
  planLatencyMs: Map<number, number[]>;
  hitTickBySeat: Map<number, number>;
  audit: Map<number, Record<string, number>>;
  lastAttackerBySeat: Map<number, number>;
  lastShotsFired: number[];
  lastShotInfo: Map<number, { tick: number; aimDeg: number; danger: boolean; avoid?: boolean; action?: string }>;
  roundAuditBase: Map<number, Record<string, number>>;
  roundStartedAt: number;
  startedAt: number;
  lastTickAt: number;
  events: SeqEvent[];
  nextEventSeq: number;
  ended: boolean;
  plans: Map<number, PlanState>;
  totals: Map<number, MatchTotals>;
  forfeitedSeats: Set<number>;
  roundResults: Record<string, unknown>[];
  playingDurationMs: number;
}

interface SpectatorConn {
  send: (msg: unknown) => void;
  lastEventSeq: number;
  lastWallsVersion: number;
  matchId: string | null;
}

interface LastResult {
  payload: Record<string, unknown>;
  matchId: string;
  at: number;
}

export interface StartResult {
  ok: boolean;
  matchId?: string;
  code?: string;
  message?: string;
}

function cleanText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
}
function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = cleanText(value);
  if (!text) return null;
  return Array.from(text).slice(0, 16).join("");
}
function cleanModel(value: unknown): string {
  return Array.from(cleanText(value)).slice(0, 24).join("");
}
function cleanNote(value: unknown): string {
  if (typeof value !== "string") return "";
  return Array.from(cleanText(value)).slice(0, 80).join("");
}
function errorMsg(code: string, message: string): Record<string, unknown> {
  return { type: "error", code, message };
}
function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
function normDeg(d: number): number {
  const r = d % 360;
  return r < 0 ? r + 360 : r;
}
function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function stepTicks(step: { durationMs: number }): number {
  return Math.max(1, Math.ceil((step.durationMs * RULES.tickHz) / 1000));
}

export class Manager {
  private sessions = new Map<string, Session>();
  private queue: Session[] = [];
  private activeMatch: ActiveMatch | null = null;
  private spectators = new Set<SpectatorConn>();
  private lastResult: LastResult | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly startedAt = Date.now();
  private readonly port: number;
  // 测试可通过环境变量缩短；默认严格来自 RULES。
  private readonly roundMs: number;
  private readonly intermissionMs: number;
  private readonly countdownMs: number;
  private readonly roundPrepTimeoutMs: number;
  private waiters: Array<{ key: string; match: ActiveMatch; until: Set<string>; resolve: (v: Record<string, unknown>) => void; timer: NodeJS.Timeout }> = [];
  private lastAuditBySeat: Map<number, Record<string, number>> = new Map();
  private lastSeatByKey: Map<string, number> = new Map();
  private lastContextByKey: Map<string, { at: number; matchId: string; round: number; audit: Record<string, number>; totalRounds: number }> = new Map();

  constructor(opts?: { port?: number }) {
    this.port = opts?.port ?? Number(process.env.PORT ?? 3000);
    this.roundMs = envMs("TANK_ROUND_MS", RULES.roundMs);
    this.intermissionMs = envMs("TANK_INTERMISSION_MS", RULES.intermissionMs);
    this.countdownMs = envMs("TANK_COUNTDOWN_MS", RULES.countdownMs);
    this.roundPrepTimeoutMs = envMs("TANK_ROUND_PREP_MS", RULES.readyTimeoutMs);
  }

  private lanBaseUrls(): string[] {
    const urls: string[] = [];
    const nets = networkInterfaces();
    for (const list of Object.values(nets)) {
      for (const ni of list ?? []) {
        if (ni.family !== "IPv4" || ni.internal) continue;
        urls.push(`http://${ni.address}:${this.port}`);
      }
    }
    if (urls.length === 0) urls.push(`http://127.0.0.1:${this.port}`);
    return [...new Set(urls)];
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.onTick(), TICK_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // ---------- session registry ----------

  registerSession(key: string, kind: SessionKind, send: (msg: unknown) => void, close: () => void): Session {
    const session: Session = {
      key, kind, state: "idle", lastSeen: Date.now(), send, close,
      startDelivered: false, lastEventSeq: 0, lastWallsVersion: 0,
      readyCheckDelivered: false, pendingResult: null, pendingNotice: null,
      lastRoundDelivered: 0,
    };
    this.sessions.set(key, session);
    return session;
  }

  touch(key: string): void {
    const s = this.sessions.get(key);
    if (s) s.lastSeen = Date.now();
  }

  /** 会话是否处于排队/对局中（MCP 传输层空闲回收不能误杀正在思考的参赛 AI）。 */
  isSessionBusy(key: string): boolean {
    const s = this.sessions.get(key);
    return !!s && s.state !== "idle";
  }

  disconnect(key: string): void {
    const s = this.sessions.get(key);
    if (!s) return;
    this.sessions.delete(key);
    if (s.state === "queued") {
      this.removeFromQueue(s);
      this.broadcastLobby();
      return;
    }
    if (s.state === "in_match") {
      const seat = s.matchSeat;
      s.state = "idle";
      s.matchSeat = undefined;
      if (seat !== undefined) this.forfeitSeat(s, seat, "disconnect");
    }
  }

  sweepIdle(now: number, idleMs = 60_000): void {
    for (const s of [...this.sessions.values()]) {
      if (s.state !== "idle") continue;
      if (now - s.lastSeen <= idleMs) continue;
      try { s.close(); } catch { /* ignore */ }
      this.disconnect(s.key);
    }
  }

  // ---------- agent API ----------

  join(key: string, rawName: unknown, rawModel?: unknown): Record<string, unknown> {
    const s = this.sessions.get(key);
    if (!s) return errorMsg("unknown_session", "会话不存在");
    s.lastSeen = Date.now();
    if (s.state !== "idle") {
      return errorMsg("already_joined", s.state === "queued" ? "已在等待队列中" : "正在对局中");
    }
    const baseName = cleanName(rawName);
    if (!baseName) return errorMsg("invalid_name", "name 必填：1–16 个字符");
    if (this.queue.length >= RULES.maxPlayers) return errorMsg("queue_full", `等待队列已满（最多 ${RULES.maxPlayers} 位）`);
    const name = this.uniqueName(baseName);
    const model = cleanModel(rawModel ?? "");
    const color = this.pickColor();
    s.name = name;
    s.model = model;
    s.color = color;
    s.joinedAt = Date.now();
    s.state = "queued";
    s.pendingResult = null;
    s.pendingNotice = null;
    s.matchSeat = undefined;
    this.lastContextByKey.delete(key);
    s.startDelivered = false;
    s.readyCheckDelivered = false;
    s.lastRoundDelivered = 0;
    s.lastEventSeq = 0;
    s.lastWallsVersion = 0;
    this.queue.push(s);
    this.broadcastLobby();
    console.log(JSON.stringify({ evt: "queue_join", name, model, queueSize: this.queue.length }));
    return this.buildQueued(s);
  }

  /** 单条指令兼容（等价“1 步计划”，TTL 100..8000ms；会覆盖旧计划）。 */
  act(key: string, raw: unknown): Record<string, unknown> {
    const s = this.sessions.get(key);
    if (!s) return errorMsg("unknown_session", "会话不存在");
    s.lastSeen = Date.now();
    if (s.state !== "in_match") return this.buildCurrentResponse(s);
    const match = this.activeMatch;
    if (!match || match.ended) return this.buildCurrentResponse(s);
    const seat = s.matchSeat;
    if (seat === undefined) return this.buildCurrentResponse(s);
    if (match.phase !== "countdown" && match.phase !== "playing") {
      return errorMsg("not_in_round", "当前不在倒计时/对局中，不能下指令；请等待 match_started");
    }
    match.plans.delete(seat);
    match.lingers.delete(seat);
    const result = match.sim.applyCommand(seat, raw);
    if (!result.accepted) return errorMsg("invalid_command", result.error ?? "非法指令");
    return this.buildCurrentResponse(s);
  }

  /**
   * 限时计划：steps 顺序执行（每步 durationMs 100..8000，总时长 ≤24000，最多 12 步），
   * 新计划立即覆盖旧计划；计划执行完自动安全停火待机（不判负）。
   */
  plan(key: string, raw: unknown): Record<string, unknown> {
    const s = this.sessions.get(key);
    if (!s) return errorMsg("unknown_session", "会话不存在");
    s.lastSeen = Date.now();
    if (s.state !== "in_match") return errorMsg("not_in_match", "当前不在对局中：可能在观察/计划期间本场已结束或已断开；先 tank_observe 查看结果，再 tank_join 重新排队");
    const match = this.activeMatch;
    if (!match || match.ended) return errorMsg("not_in_match", "本场已结束（可能在观察/计划期间 match_end）；用 tank_observe 查看结算或 tank_join 重新排队");
    const seat = s.matchSeat;
    if (seat === undefined) return errorMsg("not_in_match", "当前席位不在对局中");
    const prepPlan = match.phase === "preparing" && s.readyCheckDelivered;
    const interPlan = match.phase === "intermission" && !!match.nextSim && match.nextSeed !== undefined;
    if (match.phase !== "countdown" && match.phase !== "playing" && !prepPlan && !interPlan) {
      return errorMsg("not_in_round", "当前不在准备/倒计时/对局/局间预计划阶段，不接受计划（读完 ready_check 可先交开场计划再 tank_ready；局间可预交下一局计划；或等 match_started）");
    }
    const parsed = this.parsePlan(raw);
    if (!parsed.ok) return errorMsg(parsed.code, parsed.error);
    const rawObj = raw as Record<string, unknown>;
    const targetRound = interPlan ? match.round + 1 : match.round;
    const targetSeed = interPlan ? match.nextSeed! : match.seed;
    if (interPlan) {
      if (rawObj.round !== targetRound || rawObj.seed !== targetSeed) {
        return { ...errorMsg("stale_plan", `局间预交下一局计划必须带 round=${targetRound}, seed=${targetSeed}（见 round_end.nextRound）；收到 round=${String(rawObj.round)} seed=${String(rawObj.seed)}`), currentRound: targetRound, currentSeed: targetSeed, currentPhase: match.phase };
      }
    } else if (match.phase === "preparing") {
      if (rawObj.round !== undefined && (typeof rawObj.round !== "number" || rawObj.round !== targetRound)) return { ...errorMsg("stale_plan", `开场计划 round 应为 ${targetRound}`), currentRound: targetRound, currentSeed: targetSeed, currentPhase: match.phase };
      if (rawObj.seed !== undefined && (typeof rawObj.seed !== "number" || rawObj.seed !== targetSeed)) return { ...errorMsg("stale_plan", `开场计划 seed 应为 ${targetSeed}（见 ready_check.seed）`), currentRound: targetRound, currentSeed: targetSeed, currentPhase: match.phase };
    } else {
      if (rawObj.round !== undefined && (typeof rawObj.round !== "number" || rawObj.round !== targetRound)) return { ...errorMsg("stale_plan", `计划基于旧 round=${String(rawObj.round)}，当前已是 round=${targetRound}（新地图/新出生点）；请重新 tank_observe 后再规划`), currentRound: targetRound, currentSeed: targetSeed, currentPhase: match.phase };
      if (rawObj.seed !== undefined && (typeof rawObj.seed !== "number" || rawObj.seed !== targetSeed)) return { ...errorMsg("stale_plan", `计划基于旧 seed=${String(rawObj.seed)}，当前 round=${targetRound} seed=${targetSeed}（地图已换）；请重新 tank_observe 后再规划`), currentRound: targetRound, currentSeed: targetSeed, currentPhase: match.phase };
    }
    let mode: "replace" | "append" = "replace";
    if (rawObj.mode !== undefined) {
      if (rawObj.mode !== "replace" && rawObj.mode !== "append") return errorMsg("invalid_plan", "mode 只能是 replace 或 append");
      mode = rawObj.mode;
    } else if (rawObj.append === true) {
      mode = "append";
    }
    const hasReaction = parsed.reactionSteps > 0;
    if (hasReaction && mode === "append") {
      return errorMsg("invalid_plan", "reaction 会立即打断当前计划，不能与 mode=append 同用；用 reaction+steps（立即生效）或仅 steps+append");
    }
    const existing = match.plans.get(seat);
    let ack: Record<string, unknown>;
    if (mode === "append" && existing && parsed.rules.length > 0) {
      return errorMsg("invalid_plan", "append 不支持新增 rules；请用 mode=replace");
    }
    if (!hasReaction && mode === "append" && existing) {
      const pendingStepsAfter = existing.steps.length - existing.index - 1;
      const existingTicks = existing.ticksRemaining;
      let futureTicks = 0;
      for (let i = existing.index + 1; i < existing.steps.length; i++) futureTicks += stepTicks(existing.steps[i]!);
      const newTicks = parsed.steps.reduce((sum, st) => sum + stepTicks(st), 0);
      const totalPendingTicks = existingTicks + futureTicks + newTicks;
      const totalPendingSteps = 1 + pendingStepsAfter + parsed.steps.length;
      const totalPendingMs = Math.round((totalPendingTicks * 1000) / RULES.tickHz);
      if (totalPendingSteps > RULES.plan.queueMaxSteps || totalPendingMs > RULES.plan.queueMaxMs) {
        return errorMsg(
          "plan_too_long",
          `append 后待执行 ${totalPendingSteps} 步 / ${totalPendingMs}ms 超过队列上限 ${RULES.plan.queueMaxSteps} 步 / ${RULES.plan.queueMaxMs}ms；请缩短或用 mode=replace 立即替换`,
        );
      }
      const startsInMs = Math.max(0, Math.round((existingTicks + futureTicks) * 1000 / RULES.tickHz));
      existing.steps.push(...parsed.steps);
      if (parsed.note) existing.note = parsed.note;
      ack = {
        accepted: true,
        mode: "append",
        queued: true,
        submittedSteps: parsed.steps.length,
        submittedDurationMs: parsed.totalDurationMs,
        previousPlanRemainingMs: startsInMs,
        startsInMs,
        startsAtMs: Date.now() + startsInMs,
        planRemainingMs: totalPendingMs,
        stepsRemaining: totalPendingSteps,
        note: existing.note,
      };
    } else {
      let previousRemainingMs = 0;
      let previousSteps = 0;
      if (existing) {
        let ticks = existing.ticksRemaining;
        for (let i = existing.index + 1; i < existing.steps.length; i++) ticks += stepTicks(existing.steps[i]!);
        previousRemainingMs = Math.round((ticks * 1000) / RULES.tickHz);
        previousSteps = 1 + (existing.steps.length - existing.index - 1);
      }
      const first = parsed.steps[0]!;
      if (parsed.rules.length > 0 && mode === "append") { /* handled before existing? */ }
      const plan: PlanState = {
        steps: parsed.steps,
        index: 0,
        ticksRemaining: stepTicks(first),
        note: parsed.note,
        rules: parsed.rules,
        ruleUses: parsed.rules.map(() => 0),
        ruleLastTick: parsed.rules.map(() => -99999),
        overlay: null,
        overlayTicks: 0,
        stepStartTick: match.sim.tick,
        lastHitHandledTick: match.hitTickBySeat.get(seat) ?? -1,
        stuckTicks: 0,
        lastX: match.sim.snapshot().tanks.find((t) => t.seat === seat)?.x ?? 0,
        lastY: match.sim.snapshot().tanks.find((t) => t.seat === seat)?.y ?? 0,
        lastSelfDanger: false,
        lastFireSuppressedReason: "",
        untilTriggered: 0,
        lastStepEndReason: "",
        ruleFires: 0,
        planExpired: 0,
        gateTimeouts: 0,
      };
      match.lingers.delete(seat);
      match.plans.set(seat, plan);
      if (!interPlan) {
        if (this.isReactiveStep(first)) this.applyReactiveStep(match, seat, first, match.sim.snapshot());
        else this.applyStep(match, seat, first, plan.ticksRemaining);
      }
      const totalTicks = parsed.steps.reduce((sum, st) => sum + stepTicks(st), 0);
      const reactionTicks = parsed.steps.slice(0, parsed.reactionSteps).reduce((sum, st) => sum + stepTicks(st), 0);
      ack = {
        accepted: true,
        mode: hasReaction ? "reaction+plan" : "replace",
        reaction: hasReaction ? { steps: parsed.reactionSteps, durationMs: parsed.reactionDurationMs, startsInMs: 0 } : null,
        planStartsInMs: hasReaction ? Math.round((reactionTicks * 1000) / RULES.tickHz) : 0,
        preempted: !!existing,
        discardedRemainingMs: previousRemainingMs,
        discardedSteps: previousSteps,
        submittedSteps: parsed.steps.length,
        submittedDurationMs: parsed.totalDurationMs,
        startsInMs: 0,
        startsAtMs: Date.now(),
        planRemainingMs: Math.round((totalTicks * 1000) / RULES.tickHz),
        stepsRemaining: parsed.steps.length,
        note: plan.note,
        ...(previousRemainingMs > 0 ? { warning: `replace 丢弃了旧计划剩余 ${previousRemainingMs}ms；想接着执行请用 mode:"append"` } : {}),
      };
    }
    ack.appliedRound = targetRound;
    ack.appliedSeed = targetSeed;
    const planNow = Date.now();
    const gapMs = Math.max(0, planNow - (s.lastPlanAt ?? match.roundStartedAt ?? match.startedAt));
    s.lastPlanAt = planNow;
    const recentGaps = s.recentPlanGapsMs ?? [];
    if (gapMs > 0) { recentGaps.push(Math.round(gapMs)); if (recentGaps.length > 2) recentGaps.shift(); }
    s.recentPlanGapsMs = recentGaps;
    const gapsBySeat = match.planLatencyMs.get(seat) ?? [];
    gapsBySeat.push(Math.round(gapMs));
    match.planLatencyMs.set(seat, gapsBySeat);
    const maxRecentGap = Math.max(gapMs, ...recentGaps);
    ack.yourLastPlanGapMs = Math.round(gapMs);
    let suggestedPlanMs = clampNum(Math.round(maxRecentGap * 1.3 + 2000), 8000, RULES.plan.totalMaxMs);
    const remainingRoundMs = interPlan ? Math.round(this.roundMs) : Math.max(0, Math.round(match.sim.roundMs - match.sim.tick * TICK_MS));
    // 建议计划时长不超过本局剩余（局间预交按整局算），避免 gap 含排队/等待导致顶满 120s
    if (!interPlan && remainingRoundMs > 0) suggestedPlanMs = Math.min(suggestedPlanMs, Math.max(8000, remainingRoundMs));
    ack.suggestedPlanMs = suggestedPlanMs;
    ack.remainingRoundMs = remainingRoundMs;
    if (interPlan) ack.preparedForNextRound = true;
    const ackStarts = Number(ack.startsInMs ?? ack.planStartsInMs ?? 0);
    if (!interPlan && ackStarts + parsed.totalDurationMs > remainingRoundMs + 150) {
      ack.warning = `计划时长 ${parsed.totalDurationMs}ms 超过本局剩余 ${remainingRoundMs}ms${ack.warning ? "；" + ack.warning : ""}`;
    }
    console.log(JSON.stringify({
      evt: "plan", matchId: match.matchId, round: match.round, name: s.name ?? "",
      mode: ack.mode, steps: parsed.steps.length, totalMs: parsed.totalDurationMs,
      startsInMs: ack.startsInMs, note: parsed.note || undefined,
    }));
    if (match.phase === "preparing") this.maybeBeginCountdown(match);
    else if (match.phase === "intermission") this.maybeStartNextRound(match);
    const res = this.buildCurrentResponse(s);
    if (res && typeof res === "object" && res.type !== "error") {
      res.planAck = ack;
    }
    return res;
  }

  private normalizeAction(raw: unknown): { ok: true; action: StrategyAction } | { ok: false; error: string } {
    const a = parseAction(raw);
    if (!a) return { ok: false, error: "action 必须是 {type:'hold'}|{type:'goto',x,y,arriveRadius?}|{type:'orbit',seat,radiusPx?,dir?}" };
    return { ok: true, action: a };
  }

  private normalizeStep(rs: unknown, label: string, maxStepMs: number, minStepMs = 100): { ok: true; step: PlanStep } | { ok: false; code: string; error: string } {
    if (!rs || typeof rs !== "object" || Array.isArray(rs)) return { ok: false, code: "invalid_plan", error: `${label} 必须是对象` };
    const o = rs as Record<string, unknown>;
    const throttleOk = o.throttle === undefined || (typeof o.throttle === "number" && Number.isFinite(o.throttle));
    const turnOk = o.turn === undefined || (typeof o.turn === "number" && Number.isFinite(o.turn));
    if (!throttleOk || !turnOk) return { ok: false, code: "invalid_plan", error: `${label}.throttle/turn 必须是有限数字` };
    let action: StrategyAction | undefined;
    if (o.action !== undefined) {
      if (o.throttle !== undefined || o.turn !== undefined) return { ok: false, code: "invalid_plan", error: `${label}: action 与 throttle/turn 互斥` };
      const ar = this.normalizeAction(o.action);
      if (!ar.ok) return { ok: false, code: "invalid_plan", error: `${label}.${ar.error}` };
      action = ar.action;
    }
    const hasTrack = o.track !== undefined;
    let trackSeat: number | "attacker" | "nearest" | undefined;
    if (hasTrack) {
      if (typeof o.track === "number") {
        if (!Number.isInteger(o.track) || o.track < 0) return { ok: false, code: "invalid_plan", error: `${label}.track 必须是 seat 整数或 'attacker'|'nearest'` };
        trackSeat = o.track;
      } else if (o.track === "attacker" || o.track === "nearest") {
        trackSeat = o.track;
      } else return { ok: false, code: "invalid_plan", error: `${label}.track 必须是 seat 整数或 'attacker'|'nearest'` };
    }
    let turret = 0;
    if (o.turret !== undefined) {
      if (typeof o.turret !== "number" || !Number.isFinite(o.turret)) return { ok: false, code: "invalid_plan", error: `${label}.turret 必须是有限数字` };
      turret = normDeg(o.turret);
    } else if (!hasTrack && !action && o.evade !== true) return { ok: false, code: "invalid_plan", error: `${label} 必须提供 action / track / turret 之一（或仅 evade:true 表示原地闪避）` };
    let fireVal: boolean | "los";
    if (o.fire === undefined) fireVal = false;
    else if (typeof o.fire === "boolean") fireVal = o.fire;
    else if (o.fire === "los") fireVal = "los";
    else return { ok: false, code: "invalid_plan", error: `${label}.fire 必须是 boolean 或 "los"` };
    if (fireVal === "los" && !hasTrack) return { ok: false, code: "invalid_plan", error: `${label}.fire="los" 需要同时提供 track` };
    if (o.lead !== undefined && typeof o.lead !== "boolean") return { ok: false, code: "invalid_plan", error: `${label}.lead 必须是布尔` };
    if (o.evade !== undefined && typeof o.evade !== "boolean") return { ok: false, code: "invalid_plan", error: `${label}.evade 必须是布尔` };
    if (o.avoidSelfHit !== undefined && typeof o.avoidSelfHit !== "boolean") return { ok: false, code: "invalid_plan", error: `${label}.avoidSelfHit 必须是布尔` };
    if (typeof o.durationMs !== "number" || !Number.isFinite(o.durationMs)) return { ok: false, code: "invalid_plan", error: `${label}.durationMs 必须是有限数字` };
    const durationMs = Math.round(clampNum(o.durationMs, minStepMs, maxStepMs));
    let until: StepUntil | undefined;
    if (o.until !== undefined) {
      if (!o.until || typeof o.until !== "object" || Array.isArray(o.until)) return { ok: false, code: "invalid_plan", error: `${label}.until 必须是对象 {cond,timeoutMs?}` };
      const u = o.until as Record<string, unknown>;
      const cond = parseCondition(String(u.cond ?? ""));
      if (!cond) return { ok: false, code: "invalid_plan", error: `${label}.until.cond 不支持：${String(u.cond)}` };
      let timeoutMs: number = RULES.strategy.untilTimeoutDefaultMs;
      if (u.timeoutMs !== undefined) {
        if (typeof u.timeoutMs !== "number" || !Number.isFinite(u.timeoutMs)) return { ok: false, code: "invalid_plan", error: `${label}.until.timeoutMs 必须是数字` };
        timeoutMs = Math.round(clampNum(u.timeoutMs, 1000, RULES.strategy.untilTimeoutMaxMs));
      }
      until = { cond, timeoutMs };
    }
    const throttle = clampNum(typeof o.throttle === "number" ? o.throttle : 0, RULES.command.throttle[0], RULES.command.throttle[1]);
    const turn = clampNum(typeof o.turn === "number" ? o.turn : 0, RULES.command.turn[0], RULES.command.turn[1]);
    const keepAim = !hasTrack && !action && o.turret === undefined && o.evade === true;
    const avoidSelf = o.avoidSelfHit === true || (o.avoidSelfHit === undefined && (fireVal === "los" || fireVal === true));
    return { ok: true, step: { durationMs, throttle, turn, turret, fire: fireVal, ...(hasTrack ? { trackSeat, lead: o.lead !== false } : {}), ...(o.evade === true ? { evade: true } : {}), ...(action ? { action } : {}), ...(until ? { until } : {}), ...(avoidSelf ? { avoidSelfHit: true } : {}), ...(o.avoidSelfHit === false ? { avoidSelfHit: false } : {}), ...(keepAim ? { keepAim: true } : {}) } };
  }

  private parsePlan(raw: unknown): { ok: true; steps: PlanStep[]; note: string; totalDurationMs: number; reactionSteps: number; reactionDurationMs: number; rules: PlanRule[] } | { ok: false; code: string; error: string } {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, code: "invalid_plan", error: "plan 必须是对象" };
    const obj = raw as Record<string, unknown>;
    const rawReaction = obj.reaction;
    const rawSteps = obj.steps;
    let reactionRaw: unknown[] = [];
    if (rawReaction !== undefined) {
      if (!Array.isArray(rawReaction) || rawReaction.length === 0 || rawReaction.length > RULES.plan.reactionMaxSteps) return { ok: false, code: "invalid_plan", error: `reaction 必须是 1..${RULES.plan.reactionMaxSteps} 步数组` };
      reactionRaw = rawReaction;
    }
    let normalRaw: unknown[] = [];
    if (rawSteps !== undefined) {
      if (!Array.isArray(rawSteps)) return { ok: false, code: "invalid_plan", error: "steps 必须是数组" };
      normalRaw = rawSteps;
    }
    if (reactionRaw.length === 0 && normalRaw.length === 0) return { ok: false, code: "invalid_plan", error: "reaction 与 steps 至少提供一项" };
    const combinedRaw = [...reactionRaw, ...normalRaw];
    if (combinedRaw.length > RULES.plan.maxSteps) return { ok: false, code: "invalid_plan", error: `reaction+steps 最多 ${RULES.plan.maxSteps} 步` };
    const steps: PlanStep[] = [];
    let total = 0;
    let reactionDurationMs = 0;
    for (let i = 0; i < combinedRaw.length; i++) {
      const isReaction = i < reactionRaw.length;
      const nr = this.normalizeStep(combinedRaw[i], `steps[${i}]`, isReaction ? RULES.plan.reactionMaxMs : RULES.plan.stepMaxMs);
      if (!nr.ok) return nr;
      const step = nr.step;
      if (isReaction) reactionDurationMs += step.durationMs;
      steps.push(step);
      total += step.durationMs;
    }
    if (reactionDurationMs > RULES.plan.reactionMaxMs) return { ok: false, code: "invalid_plan", error: `reaction 总时长 ${reactionDurationMs}ms 超过 ${RULES.plan.reactionMaxMs}ms` };
    if (total > RULES.plan.totalMaxMs) return { ok: false, code: "plan_too_long", error: `计划总时长 ${total}ms 超过上限 ${RULES.plan.totalMaxMs}ms` };
    const rules: PlanRule[] = [];
    if (obj.rules !== undefined) {
      if (!Array.isArray(obj.rules) || obj.rules.length > RULES.strategy.maxRules) return { ok: false, code: "invalid_plan", error: `rules 必须是 0..${RULES.strategy.maxRules} 条数组` };
      for (let i = 0; i < obj.rules.length; i++) {
        const rr = obj.rules[i];
        if (!rr || typeof rr !== "object" || Array.isArray(rr)) return { ok: false, code: "invalid_plan", error: `rules[${i}] 必须是对象` };
        const r = rr as Record<string, unknown>;
        let trigger = "";
        let noLoseSeat: number | undefined;
        if (r.trigger === "onHit" || r.trigger === "onBullet") trigger = r.trigger;
        else if (r.trigger === "onNoLOS" || (typeof r.trigger === "string" && r.trigger.startsWith("onNoLOS:"))) {
          trigger = "onNoLOS";
          if (typeof r.trigger === "string" && r.trigger.includes(":")) {
            const n = Number(r.trigger.split(":")[1]);
            if (!Number.isInteger(n) || n < 0) return { ok: false, code: "invalid_plan", error: `rules[${i}].trigger seat 无效` };
            noLoseSeat = n;
          }
        } else return { ok: false, code: "invalid_plan", error: `rules[${i}].trigger 必须是 onHit|onBullet|onNoLOS` };
        if (r.cooldownMs !== undefined && (typeof r.cooldownMs !== "number" || !Number.isFinite(r.cooldownMs))) return { ok: false, code: "invalid_plan", error: `rules[${i}].cooldownMs 必须是数字` };
        const cooldownMs = Math.round(clampNum(typeof r.cooldownMs === "number" ? r.cooldownMs : RULES.strategy.ruleCooldownDefaultMs, RULES.strategy.ruleCooldownMinMs, 30000));
        if (r.maxTriggers !== undefined && (typeof r.maxTriggers !== "number" || !Number.isFinite(r.maxTriggers))) return { ok: false, code: "invalid_plan", error: `rules[${i}].maxTriggers 必须是数字` };
        const maxTriggers = Math.round(clampNum(typeof r.maxTriggers === "number" ? r.maxTriggers : RULES.strategy.ruleDefaultMaxTriggers, 1, RULES.strategy.ruleMaxTriggers));
        const durationMs = typeof r.durationMs === "number" && Number.isFinite(r.durationMs) ? r.durationMs : 1000;
        const stepObj = { durationMs, ...r };
        const nr = this.normalizeStep(stepObj, `rules[${i}]`, RULES.strategy.ruleDurationMaxMs, 100);
        if (!nr.ok) return nr;
        rules.push({ trigger: trigger as PlanRule["trigger"], noLoseSeat, cooldownMs, maxTriggers, step: nr.step });
      }
    }
    return { ok: true, steps, note: cleanNote(obj.note), totalDurationMs: total, reactionSteps: reactionRaw.length, reactionDurationMs, rules };
  }

  private resolveWaiter(w: { key: string; match: ActiveMatch; until: Set<string>; resolve: (v: Record<string, unknown>) => void; timer: NodeJS.Timeout }, res: Record<string, unknown>): void {
    const i = this.waiters.indexOf(w);
    if (i === -1) return;
    this.waiters.splice(i, 1);
    clearTimeout(w.timer);
    w.resolve(res);
  }

  private notifyEventWaiters(match: ActiveMatch, ev: SimEvent): void {
    for (const w of [...this.waiters]) {
      if (w.match !== match) continue;
      const s = this.sessions.get(w.key);
      const seat = s?.matchSeat ?? -1;
      const kinds: string[] = [ev.type];
      if (ev.type === "hit") {
        if (ev.target === seat) kinds.push("hit_received");
        if (ev.by === seat) kinds.push("hit_dealt");
        if (ev.target === seat && ev.by === seat) kinds.push("self_hit");
      } else if (ev.type === "destroyed") {
        if (ev.target === seat) kinds.push("you_died");
        if (ev.by === seat) kinds.push("kill");
      }
      if (kinds.some((k) => w.until.has(k))) {
        // delay microtask so events are all recorded before observe consumes them
        queueMicrotask(() => { if (this.waiters.includes(w)) this.resolveWaiter(w, this.observe(w.key)); });
      }
    }
  }

  private notifyKindWaiters(match: ActiveMatch, kind: string): void {
    for (const w of [...this.waiters]) {
      if (w.match !== match || !w.until.has(kind)) continue;
      queueMicrotask(() => { if (this.waiters.includes(w)) this.resolveWaiter(w, this.observe(w.key)); });
    }
  }

  async waitEvents(key: string, untilRaw: unknown, timeoutMsRaw: unknown): Promise<Record<string, unknown>> {
    const s = this.sessions.get(key);
    if (!s) return errorMsg("unknown_session", "会话不存在");
    s.lastSeen = Date.now();
    if (s.state !== "in_match" || !this.activeMatch || this.activeMatch.ended) return { ...this.buildCurrentResponse(s), waitTimeout: false };
    const match = this.activeMatch;
    const until = new Set(Array.isArray(untilRaw) ? untilRaw.map((x) => String(x)) : ["hit_received", "hit_dealt", "round_end", "match_end"]);
    const timeoutMs = Math.round(clampNum(typeof timeoutMsRaw === "number" ? timeoutMsRaw : 45000, 100, 45000));
    return await new Promise<Record<string, unknown>>((resolve) => {
      const w = {
        key, match, until,
        resolve,
        timer: setTimeout(() => {
          if (!this.waiters.includes(w)) return;
          const res = this.observe(key);
          const terminal = res.type === "round_end" || res.type === "match_end" || res.type === "match_canceled";
          this.resolveWaiter(w, terminal ? res : { ...res, waitTimeout: true });
        }, timeoutMs),
      };
      this.waiters.push(w);
    });
  }

  observe(key: string): Record<string, unknown> {
    const s = this.sessions.get(key);
    if (!s) return errorMsg("unknown_session", "会话不存在");
    s.lastSeen = Date.now();
    return this.buildCurrentResponse(s);
  }

  leave(key: string): Record<string, unknown> {
    const s = this.sessions.get(key);
    if (!s) return { type: "idle", message: "会话不存在" };
    s.lastSeen = Date.now();
    if (s.state === "queued") {
      this.removeFromQueue(s);
      this.resetToIdle(s);
      this.broadcastLobby();
      console.log(JSON.stringify({ evt: "queue_leave", name: s.name ?? null, queueSize: this.queue.length }));
      return { type: "idle", message: "已离开等待队列" };
    }
    if (s.state === "in_match") {
      const seat = s.matchSeat;
      this.resetToIdle(s);
      if (seat !== undefined) this.forfeitSeat(s, seat, "leave");
      return { type: "idle", message: "已退出本场对局（按判负结算）" };
    }
    s.pendingResult = null;
    s.pendingNotice = null;
    return { type: "idle", message: "当前未在队列或对局中" };
  }

  ready(key: string): Record<string, unknown> {
    const s = this.sessions.get(key);
    if (!s) return errorMsg("unknown_session", "会话不存在");
    s.lastSeen = Date.now();
    const match = this.activeMatch;
    if (s.state !== "in_match" || !match || match.ended || s.matchSeat === undefined) {
      return errorMsg("not_preparing", "当前不在准备阶段（需先在等待队列被开始对战锁定）");
    }
    if (match.phase !== "preparing") return this.buildCurrentResponse(s);
    if (!s.readyCheckDelivered) return this.buildReadyCheckForAgent(s, match);
    const seat = s.matchSeat;
    const summary = this.readySummary(match);
    if (summary.forfeited.has(seat)) return errorMsg("not_preparing", "该席位已离开/判负");
    if (!match.readySeats.has(seat)) {
      match.readySeats.add(seat);
      const next = this.readySummary(match);
      const ps = this.planningSummary(match);
      const ack: Record<string, unknown> = {
        type: "ready_ack", matchId: match.matchId, seat, name: s.name ?? "",
        readyCount: next.readyCount, total: next.total,
        allReady: next.total >= 2 && next.readyCount >= next.total,
        plannedCount: ps.plannedCount, allPlanned: ps.allPlanned, waitingForPlans: ps.waitingForPlans,
        message: ps.allPlanned ? undefined : "已就绪；请先 tank_plan 提交本局开场计划（round=1, seed），全员就绪且都有计划后才开始 3 秒倒计时",
      };
      this.maybeBeginCountdown(match);
      return ack;
    }
    this.broadcastReady(match);
    const cur = this.readySummary(match);
    const ps = this.planningSummary(match);
    return {
      type: "ready_ack", matchId: match.matchId, seat, name: s.name ?? "",
      readyCount: cur.readyCount, total: cur.total,
      allReady: cur.total >= 2 && cur.readyCount >= cur.total,
      plannedCount: ps.plannedCount, allPlanned: ps.allPlanned, waitingForPlans: ps.waitingForPlans,
    };
  }

  // ---------- spectator / match control ----------

  addSpectator(send: (msg: unknown) => void): SpectatorConn {
    const conn: SpectatorConn = { send, lastEventSeq: 0, lastWallsVersion: 0, matchId: null };
    this.spectators.add(conn);
    send(this.buildLobby());
    const match = this.activeMatch;
    if (match && !match.ended) {
      conn.matchId = match.matchId;
      conn.lastEventSeq = match.nextEventSeq > 1 ? match.nextEventSeq - 1 : 0;
      conn.lastWallsVersion = -1; // force walls in first snapshot/match_started
      if (match.phase === "preparing") {
        send(this.buildSpectatorReady(match));
      } else if (match.phase === "intermission") {
        send(this.roundEndPayload(match, match.round));
        conn.send(this.buildIntermissionUpdate(match));
      } else {
        send(this.buildSpectatorMatchStarted(match));
        if (match.phase === "playing") send(this.buildSpectateState(conn, match));
      }
    } else if (this.lastResult && Date.now() - this.lastResult.at < 15_000) {
      send(this.lastResult.payload);
    }
    return conn;
  }

  removeSpectator(conn: SpectatorConn): void {
    this.spectators.delete(conn);
  }

  getLobby(): Record<string, unknown> {
    return this.buildLobby();
  }

  getFeedbackContext(key: string): Record<string, unknown> {
    const s = this.sessions.get(key);
    const seat = s?.matchSeat ?? (s ? this.lastSeatByKey.get(key) : undefined);
    const lc = this.lastContextByKey.get(key);
    const fresh = lc && Date.now() - lc.at <= 10 * 60_000 ? lc : undefined;
    const rounds = Array.isArray(this.lastResult?.payload.rounds) ? (this.lastResult!.payload.rounds as Array<Record<string, unknown>>) : [];
    const lastRound = rounds.length ? (rounds[rounds.length - 1]!.round ?? null) : (this.lastResult?.payload.completedRounds ?? null);
    const matchId = this.activeMatch?.matchId ?? fresh?.matchId ?? this.lastResult?.matchId ?? null;
    const roundOut = this.activeMatch?.round ?? fresh?.round ?? lastRound ?? null;
    const audit = this.activeMatch
      ? (seat !== undefined ? this.activeMatch.audit.get(seat) : undefined)
      : (fresh?.audit ?? (this.lastResult && seat !== undefined ? this.lastAuditBySeat.get(seat) : undefined));
    return {
      ...(s ? { seat: s.matchSeat ?? this.lastSeatByKey.get(key), name: s.name, model: s.model, state: s.state } : {}),
      matchId, round: roundOut, phase: this.activeMatch?.phase ?? null,
      audit: audit ? { ...audit } : null,
      rulesVersion: RULES_VERSION, hp: RULES.tank.hp, roundMs: this.roundMs, totalRounds: RULES.maxRounds,
    };
  }

  getHealth(): Record<string, unknown> {
    const lanUrls = this.lanBaseUrls();
    return {
      ok: true,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      activeMatch: !!this.activeMatch,
      queueSize: this.queue.length,
      round: this.activeMatch?.round ?? null,
      totalRounds: this.activeMatch?.totalRounds ?? RULES.maxRounds,
      lanUrls,
      mcpUrl: lanUrls[0] ? `${lanUrls[0]}/mcp` : null,
    };
  }

  startMatch(): StartResult {
    if (this.activeMatch && !this.activeMatch.ended) return { ok: false, code: "match_running", message: "当前已有进行中的对局" };
    if (this.queue.length < RULES.minPlayers) return { ok: false, code: "not_enough_players", message: `等待队列至少需要 ${RULES.minPlayers} 位 AI` };
    const participants = this.queue.splice(0, this.queue.length);
    const players: PlayerInfo[] = participants.map((s, seat) => ({
      seat,
      name: s.name ?? `Tank-${seat + 1}`,
      model: s.model ?? "",
      color: s.color ?? COLORS[seat % COLORS.length]!,
    }));
    const seed = randomBytes(4).readUInt32BE(0);
    let sim: Simulation;
    try {
      sim = new Simulation({ seed, players, roundMs: this.roundMs });
    } catch (err) {
      for (const s of participants) {
        this.resetToIdle(s);
        s.state = "queued";
        this.queue.push(s);
      }
      this.broadcastLobby();
      return { ok: false, code: "start_failed", message: err instanceof Error ? err.message : String(err) };
    }
    const matchId = `m_${randomBytes(4).toString("hex")}`;
    const totals = new Map<number, MatchTotals>();
    for (const p of players) totals.set(p.seat, { points: 0, kills: 0, damage: 0, damageTaken: 0, survivedMs: 0, roundsPlayed: 0 });
    const match: ActiveMatch = {
      matchId, matchSeed: seed, seed, players, seatKeys: participants.map((s) => s.key), sim,
      round: 1, totalRounds: RULES.maxRounds, phase: "preparing",
      readySeats: new Set(), readyDeadlineAt: Date.now() + RULES.readyTimeoutMs,
      countdownEndsAt: 0, intermissionEndsAt: 0, intermissionMinEndsAt: 0, intermissionDeadline: 0, lastIntermissionBroadcastAt: 0,
      lingers: new Map(), evadeReadyAt: new Map(), coverageTicks: new Map(), activeCoverageTicks: new Map(), lingerCoverageTicks: new Map(), playingTicks: 0, planLatencyMs: new Map(), hitTickBySeat: new Map(), audit: new Map(players.map((p) => [p.seat, { hitsDealt: 0, hitsTaken: 0, selfHits: 0, shotsFired: 0, selfHitAvoided: 0, selfHitAvoidedShots: 0, selfDangerTicks: 0, ruleFires: 0, untilTriggered: 0, stepsExecuted: 0, losBlockedMs: 0, planExpired: 0 }])), lastAttackerBySeat: new Map(), lastShotsFired: new Array(players.length).fill(0), lastShotInfo: new Map(), roundAuditBase: new Map(players.map((p) => [p.seat, {}])), roundStartedAt: Date.now(),
      startedAt: Date.now(), lastTickAt: Date.now(),
      events: [], nextEventSeq: 1, ended: false, plans: new Map(), totals,
      forfeitedSeats: new Set(), roundResults: [], playingDurationMs: 0,
    };
    this.activeMatch = match;
    this.lastResult = null;
    participants.forEach((s, seat) => {
      s.state = "in_match";
      s.matchSeat = seat;
      this.lastSeatByKey.set(s.key, seat);
      s.startDelivered = false;
      s.readyCheckDelivered = false;
      s.lastEventSeq = 0;
      s.lastWallsVersion = sim.wallsVersion;
      s.pendingResult = null;
      s.pendingNotice = null;
      s.lastRoundDelivered = 0;
      s.lastPlanAt = Date.now();
      s.lastSeen = Date.now();
      if (s.kind === "ws") s.send(this.buildReadyCheckForAgent(s, match));
    });
    for (const conn of this.spectators) {
      conn.matchId = match.matchId;
      conn.lastEventSeq = 0;
      conn.lastWallsVersion = -1;
      conn.send(this.buildSpectatorReady(match));
    }
    this.broadcastLobby();
    console.log(JSON.stringify({
      evt: "match_prepare", matchId, seed, totalRounds: match.totalRounds,
      players: players.map((p) => ({ seat: p.seat, name: p.name, model: p.model })),
      readyTimeoutMs: RULES.readyTimeoutMs,
    }));
    return { ok: true, matchId };
  }

  private beginCountdown(match: ActiveMatch): void {
    if (this.activeMatch !== match || match.ended) return;
    match.phase = "countdown";
    match.countdownEndsAt = Date.now() + this.countdownMs;
    // 事件按局隔离：新一局 events 清空、seq 重新从 1，避免 R2 state 里读到 R1 的 hit/destroyed
    match.events = [];
    match.nextEventSeq = 1;
    match.hitTickBySeat.clear();
    match.lastAttackerBySeat.clear();
    for (const s of this.sessions.values()) if (s.state === "in_match") s.lastEventSeq = 0;
    for (const conn of this.spectators) conn.lastEventSeq = 0;
    // 注意：preparing 阶段提交的开场计划保留，countdown 结束后第一 tick 即执行（避免开局站桩）。
    for (let seat = 0; seat < match.seatKeys.length; seat++) {
      const s = this.sessions.get(match.seatKeys[seat]!);
      if (!s || s.state !== "in_match" || s.matchSeat !== seat) continue;
      s.startDelivered = false;
      if (s.kind === "ws") s.send(this.buildMatchStartedForAgent(s, match));
    }
    for (const conn of this.spectators) {
      conn.matchId = match.matchId;
      conn.lastWallsVersion = -1;
      conn.send(this.buildSpectatorMatchStarted(match));
    }
    console.log(JSON.stringify({ evt: "countdown_start", matchId: match.matchId, round: match.round, totalRounds: match.totalRounds, durationMs: this.countdownMs }));
    this.broadcastLobby();
  }

  private startNextRound(match: ActiveMatch): void {
    if (this.activeMatch !== match || match.ended) return;
    const nextRound = match.round + 1;
    let sim = match.nextSim;
    let seed = match.nextSeed;
    if (!sim) {
      seed = randomBytes(4).readUInt32BE(0);
      try { sim = new Simulation({ seed, players: match.players, roundMs: this.roundMs }); }
      catch { try { sim = new Simulation({ seed: seed ^ 0x9e3779b9, players: match.players, roundMs: this.roundMs }); } catch { this.cancelMatch(match, "all_forfeited"); return; } }
      for (const fseat of match.forfeitedSeats) sim.forfeitSeat(fseat, "forfeit");
    }
    match.round = nextRound;
    match.seed = seed!;
    match.sim = sim;
    match.nextSim = undefined;
    match.nextSeed = undefined;
    match.lastShotsFired = new Array(match.players.length).fill(0);
    match.lingers.clear();
    match.evadeReadyAt = new Map();
    // 局间预交的计划直接在新局 tick0 生效
    for (const [seat, plan] of match.plans) {
      const first = plan.steps[plan.index];
      if (!first) continue;
      if (this.isReactiveStep(first)) this.applyReactiveStep(match, seat, first, sim.snapshot());
      else this.applyStep(match, seat, first, plan.ticksRemaining);
    }
    this.beginCountdown(match);
  }

  // ---------- tick loop ----------

  onTick(): void {
    const match = this.activeMatch;
    if (!match || match.ended) return;
    const now = Date.now();
    if (match.phase === "preparing") {
      if (now >= match.readyDeadlineAt) this.cancelMatch(match, "ready_timeout");
      return;
    }
    if (match.phase === "intermission") {
      const activeSeats = match.players.filter((p) => !match.forfeitedSeats.has(p.seat)).map((p) => p.seat);
      const allPrepared = activeSeats.length >= 2 && activeSeats.every((seat) => match.plans.has(seat));
      const canStart = allPrepared && now >= match.intermissionMinEndsAt;
      if (canStart || now >= match.intermissionDeadline) {
        if (match.round >= match.totalRounds) this.finishMatchFinal(match, "timeout");
        else this.startNextRound(match);
        return;
      }
      if (now - match.lastIntermissionBroadcastAt >= 1000) {
        match.lastIntermissionBroadcastAt = now;
        this.broadcastIntermission(match);
      }
      return;
    }
    if (match.phase === "countdown") {
      if (now < match.countdownEndsAt) return;
      match.phase = "playing";
      match.roundStartedAt = now;
      // 延迟遥测只统计 playing 内的轮次间隔，避免把局间/等待时间算进 gap
      for (const s of this.sessions.values()) if (s.state === "in_match") s.lastPlanAt = now;
    }
    // playing：先推进计划步，再推进 30Hz 世界，再扣减计划 tick。
    this.advancePlans(match);
    this.updateReactivePlans(match);
    // 计划覆盖率统计：该 tick 是否有有效计划或 linger 守势
    match.playingTicks += 1;
    for (const seat of this.activeSeatsOf(match)) {
      const hasPlan = match.plans.has(seat);
      const hasLinger = match.lingers.has(seat);
      if (hasPlan || hasLinger) match.coverageTicks.set(seat, (match.coverageTicks.get(seat) ?? 0) + 1);
      if (hasPlan) match.activeCoverageTicks.set(seat, (match.activeCoverageTicks.get(seat) ?? 0) + 1);
      if (hasLinger) match.lingerCoverageTicks.set(seat, (match.lingerCoverageTicks.get(seat) ?? 0) + 1);
    }
    const result = match.sim.step();
    const shotsNow = match.sim.getShotsBySeat();
    for (const p of match.players) {
      const delta = (shotsNow[p.seat] ?? 0) - (match.lastShotsFired[p.seat] ?? 0);
      if (delta > 0) this.auditAdd(match, p.seat, "shotsFired", delta);
    }
    match.lastShotsFired = shotsNow;
    match.lastTickAt = Date.now();
    this.addEvents(match, result.events);
    this.decrementPlans(match);
    const end = result.ended ? { ended: true as const, reason: result.reason } : match.sim.getEnd();
    if (end.ended) {
      if (end.reason === "canceled") this.cancelMatch(match, "all_forfeited");
      else if (end.reason) this.finishRound(match, end.reason);
      return;
    }
    if (match.sim.tick % STATE_EVERY_TICKS === 0) this.broadcastState(match);
  }

  // ---------- plan engine ----------

  private static segmentHitsWall(ax: number, ay: number, bx: number, by: number, w: { x: number; y: number; w: number; h: number }, inflate: number): boolean {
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

  private hasReactiveFields(step: PlanStep): boolean {
    return step.trackSeat !== undefined || step.fire === "los" || step.evade === true;
  }

  private isReactiveStep(step: PlanStep): boolean {
    return this.hasReactiveFields(step) || step.action !== undefined || step.until !== undefined;
  }

  private pointSafe(mapWalls: Wall[], x: number, y: number, margin: number): boolean {
    if (x < margin || x > RULES.arena.width - margin || y < margin || y > RULES.arena.height - margin) return false;
    for (const w of mapWalls) {
      const nx = clampNum(x, w.x, w.x + w.w);
      const ny = clampNum(y, w.y, w.y + w.h);
      if (Math.hypot(x - nx, y - ny) < margin) return false;
    }
    return true;
  }

  private evadeMovement(match: ActiveMatch, snap: SimSnapshot, me: TankState): { throttle: number; turn: number } | null {
    let threat: { x: number; y: number; vx: number; vy: number; dist: number } | null = null;
    for (const b of snap.bullets) {
      const rvx = b.vx, rvy = b.vy;
      const speed2 = rvx * rvx + rvy * rvy;
      if (speed2 < 1) continue;
      const rx = b.x - me.x, ry = b.y - me.y;
      let t = -(rx * rvx + ry * rvy) / speed2;
      if (t < 0) t = 0;
      if (t > 1.25) continue;
      const cx = rx + rvx * t, cy = ry + rvy * t;
      const miss = Math.hypot(cx, cy);
      if (miss <= RULES.tank.radius + RULES.bullet.radius + 12) {
        threat = { x: b.x, y: b.y, vx: rvx, vy: rvy, dist: miss };
        break;
      }
    }
    if (!threat) return null;
    // 垂直于子弹速度方向横移；选择更安全/更靠场内的一侧
    const perpX = -threat.vy, perpY = threat.vx;
    const len = Math.hypot(perpX, perpY) || 1;
    const ux = perpX / len, uy = perpY / len;
    const ahead = 90;
    const sideA = this.pointSafe(match.sim.walls, me.x + ux * ahead, me.y + uy * ahead, RULES.tank.radius + 6);
    const sideB = this.pointSafe(match.sim.walls, me.x - ux * ahead, me.y - uy * ahead, RULES.tank.radius + 6);
    const sign = sideA || !sideB ? 1 : -1;
    const desired = normDeg((Math.atan2(uy * sign, ux * sign) * 180) / Math.PI);
    let diff = desired - me.hullDeg;
    diff = ((diff + 540) % 360) - 180;
    return { throttle: 1, turn: clampNum(diff / 45, -1, 1) };
  }

  private applyReactiveStep(match: ActiveMatch, seat: number, step: PlanStep, snap?: SimSnapshot): void {
    const s = snap ?? match.sim.snapshot();
    const me = s.tanks.find((t) => t.seat === seat);
    if (!me) return;
    let bearing = me.command?.turretTargetDeg ?? me.turretDeg;
    let visible = false;
    let target: TankState | undefined;
    const resolvedTrack = this.resolveTrackSeat(match, seat, step.trackSeat, s);
    if (resolvedTrack !== undefined) {
      target = s.tanks.find((t) => t.seat === resolvedTrack);
      if (target && target.alive && !target.forfeited) {
        let ax = target.x, ay = target.y;
        if (step.lead !== false) {
          const sp = target.speed ?? 0;
          const hr = ((target.hullDeg ?? 0) * Math.PI) / 180;
          const vx = Math.cos(hr) * sp, vy = Math.sin(hr) * sp;
          let t = 0;
          for (let i = 0; i < 4; i++) {
            ax = target.x + vx * t; ay = target.y + vy * t;
            t = Math.min(Math.hypot(ax - me.x, ay - me.y) / RULES.bullet.speed, 3.5);
          }
          ax = target.x + vx * t; ay = target.y + vy * t;
        }
        bearing = normDeg((Math.atan2(ay - me.y, ax - me.x) * 180) / Math.PI);
        const dist = Math.hypot(target.x - me.x, target.y - me.y);
        let blocked = false;
        for (const w of match.sim.walls) {
          if (Manager.segmentHitsWall(me.x, me.y, target.x, target.y, w, RULES.bullet.radius + 2)) { blocked = true; break; }
        }
        visible = !blocked && dist <= RULES.bullet.maxDistancePx - 8 && dist >= 40;
      }
    }
    let fire = step.fire === "los" ? visible : step.fire;
    let lingerDanger = false;
    if (fire === true) {
      const aimDeg = this.slewTurretDeg(me, bearing);
      const sv = this.estimateSelfVel(me, step.throttle);
      lingerDanger = bulletSelfDanger(me, aimDeg, match.sim.walls, sv.vx, sv.vy);
      if (lingerDanger) this.auditAdd(match, seat, "selfDangerTicks");
      if (step.avoidSelfHit && lingerDanger) { fire = false; this.auditAdd(match, seat, "selfHitAvoided"); if ((me.cooldownMs ?? 0) <= TICK_MS) this.auditAdd(match, seat, "selfHitAvoidedShots"); }
      if (fire) match.lastShotInfo.set(seat, { tick: match.sim.tick, aimDeg: Math.round(aimDeg * 10) / 10, danger: lingerDanger, avoid: step.avoidSelfHit, action: "linger" });
    }
    let throttle = step.throttle;
    let turn = step.turn;
    if (step.evade) {
      const readyTick = match.evadeReadyAt.get(seat) ?? 0;
      if (match.sim.tick >= readyTick) {
        const ev = this.evadeMovement(match, s, me);
        if (ev) {
          throttle = ev.throttle;
          turn = ev.turn;
          const cdTicks = Math.max(1, Math.round((RULES.plan.evadeCooldownMs / 1000) * RULES.tickHz));
          match.evadeReadyAt.set(seat, match.sim.tick + cdTicks);
        }
      }
    }
    this.applyStepCommand(match, seat, { ...step, throttle, turn, turret: Math.round(bearing * 10) / 10, fire }, Math.max(1, stepTicks(step)));
  }

  private updateReactivePlans(match: ActiveMatch): void {
    let snap: SimSnapshot | null = null;
    for (const [seat, plan] of [...match.plans.entries()]) {
      if (!snap) snap = match.sim.snapshot();
      this.evaluatePlanTick(match, seat, plan, snap);
    }
    for (const [seat, linger] of match.lingers) {
      if (match.plans.has(seat)) { match.lingers.delete(seat); continue; }
      if (!snap) snap = match.sim.snapshot();
      this.applyReactiveStep(match, seat, linger, snap);
    }
  }

  private auditAdd(match: ActiveMatch, seat: number, key: string, amount = 1): void {
    const a = match.audit.get(seat);
    if (a) a[key] = (a[key] ?? 0) + amount;
  }

  private buildAudit(match: ActiveMatch): Array<Record<string, unknown>> {
    return match.players.map((p) => ({ seat: p.seat, name: p.name, ...(match.audit.get(p.seat) ?? {}) }));
  }

  private buildRoundAuditDelta(match: ActiveMatch): Array<Record<string, unknown>> {
    return match.players.map((p) => {
      const cur = match.audit.get(p.seat) ?? {};
      const base = match.roundAuditBase.get(p.seat) ?? {};
      const delta: Record<string, number> = {};
      for (const k of Object.keys(cur)) delta[k] = (cur[k] ?? 0) - (base[k] ?? 0);
      return { seat: p.seat, name: p.name, ...delta };
    });
  }

  private commitRoundAuditBase(match: ActiveMatch): void {
    for (const p of match.players) match.roundAuditBase.set(p.seat, { ...(match.audit.get(p.seat) ?? {}) });
  }

  private makeLinger(last: PlanStep): PlanStep {
    return {
      durationMs: 1000, throttle: 0, turn: 0, turret: last.turret, fire: last.fire === "los" ? "los" : false,
      ...(last.trackSeat !== undefined ? { trackSeat: last.trackSeat, lead: last.lead } : {}),
      ...(last.evade ? { evade: true } : {}),
      ...(last.avoidSelfHit !== undefined ? { avoidSelfHit: last.avoidSelfHit } : {}),
      ...(last.keepAim ? { keepAim: true } : {}),
    };
  }

  private completeStrategyPlan(match: ActiveMatch, seat: number, plan: PlanState, snap: SimSnapshot): void {
    const last = plan.steps[Math.min(plan.index, plan.steps.length - 1)];
    match.plans.delete(seat);
    if (last && this.hasReactiveFields(last)) {
      match.lingers.set(seat, this.makeLinger(last));
    } else {
      match.lingers.delete(seat);
      this.stopSeat(match, seat, last?.turret ?? 0);
    }
  }

  private advanceStrategyStep(match: ActiveMatch, seat: number, plan: PlanState, snap: SimSnapshot, reason = "duration"): boolean {
    plan.lastStepEndReason = reason;
    plan.index += 1;
    if (plan.index >= plan.steps.length) {
      this.auditAdd(match, seat, "planExpired");
      this.completeStrategyPlan(match, seat, plan, snap);
      return false;
    }
    const ns = plan.steps[plan.index]!;
    plan.ticksRemaining = stepTicks(ns);
    plan.stepStartTick = match.sim.tick;
    plan.stuckTicks = 0;
    plan.navKey = undefined; plan.navPath = undefined; plan.lastSelfDanger = false; plan.lastFireSuppressedReason = "";
    const me = snap.tanks.find((t) => t.seat === seat);
    plan.lastX = me?.x ?? 0; plan.lastY = me?.y ?? 0;
    return true;
  }

  private resolveTrackSeat(match: ActiveMatch, seat: number, track: PlanStep["trackSeat"], snap: SimSnapshot): number | undefined {
    if (typeof track === "number") return track;
    if (track === "attacker") {
      const a = match.lastAttackerBySeat.get(seat);
      const ta = a !== undefined ? snap.tanks.find((t) => t.seat === a && t.alive && !t.forfeited) : undefined;
      if (ta) return ta.seat;
    }
    const me = snap.tanks.find((t) => t.seat === seat);
    if (!me) return undefined;
    let best: TankState | undefined, bd = Infinity;
    for (const t of snap.tanks) {
      if (t.seat === seat || !t.alive || t.forfeited) continue;
      const d = Math.hypot(t.x - me.x, t.y - me.y);
      if (d < bd) { bd = d; best = t; }
    }
    return best?.seat;
  }

  private computeAim(step: PlanStep, me: TankState, snap: SimSnapshot, walls: Wall[], keepBearing = false): { bearing: number; visible: boolean; hasTarget: boolean } {
    let bearing = me.command?.turretTargetDeg ?? me.turretDeg;
    let visible = false;
    let hasTarget = false;
    if (typeof step.trackSeat === "number") {
      const target = snap.tanks.find((t) => t.seat === step.trackSeat);
      if (target && target.alive && !target.forfeited) {
        hasTarget = true;
        let ax = target.x, ay = target.y;
        if (step.lead !== false) {
          const sp = target.speed ?? 0;
          const hr = ((target.hullDeg ?? 0) * Math.PI) / 180;
          const vx = Math.cos(hr) * sp, vy = Math.sin(hr) * sp;
          let t = 0;
          for (let i = 0; i < 4; i++) {
            ax = target.x + vx * t; ay = target.y + vy * t;
            t = Math.min(Math.hypot(ax - me.x, ay - me.y) / RULES.bullet.speed, 3.5);
          }
          ax = target.x + vx * t; ay = target.y + vy * t;
        }
        bearing = normDeg((Math.atan2(ay - me.y, ax - me.x) * 180) / Math.PI);
        const dist = Math.hypot(target.x - me.x, target.y - me.y);
        let blocked = false;
        for (const w of walls) if (segmentHitsWall(me.x, me.y, target.x, target.y, w, RULES.bullet.radius + 2)) { blocked = true; break; }
        visible = !blocked && dist <= RULES.bullet.maxDistancePx - 8 && dist >= 40;
      }
    } else if (!keepBearing && !step.keepAim) {
      bearing = step.turret;
    }
    return { bearing, visible, hasTarget };
  }

  private applyPlanCommand(match: ActiveMatch, seat: number, plan: PlanState, step: PlanStep, snap: SimSnapshot, ticks: number, overlay: boolean): void {
    const me = snap.tanks.find((t) => t.seat === seat);
    if (!me) return;
    const walls = match.sim.walls;
    const ctx: StrategyCtx = { me, tanks: snap.tanks, walls, hitReceivedSinceStep: false, threat: false };
    let throttle = step.throttle;
    let turn = step.turn;
    if (!overlay && step.action) {
      let action = step.action;
      if (action.type === "goto" && action.x !== undefined && action.y !== undefined) {
        const gx = action.x, gy = action.y, key = `${Math.round(gx)},${Math.round(gy)}`;
        if (plan.navKey !== key || match.sim.tick - (plan.navAtTick ?? -999) > 15) {
          plan.navPath = findGotoPath(walls, me.x, me.y, gx, gy) ?? undefined;
          plan.navKey = key; plan.navAtTick = match.sim.tick;
        }
        if (plan.navPath && plan.navPath.length && !lineClear(walls, me.x, me.y, gx, gy, RULES.tank.radius + 3)) {
          let target: { x: number; y: number } | null = null;
          for (const pt of plan.navPath) {
            if (lineClear(walls, me.x, me.y, pt.x, pt.y, RULES.tank.radius + 3)) target = pt; else break;
          }
          if (target) {
            const isGoal = Math.abs(target.x - gx) < 1 && Math.abs(target.y - gy) < 1;
            action = { ...action, x: target.x, y: target.y, arriveRadius: isGoal ? action.arriveRadius : 14 };
          }
        }
      }
      const st = actionSteer(action, ctx);
      throttle = st.throttle; turn = st.turn;
    }
    let threatMovement: { throttle: number; turn: number } | null = null;
    if (step.evade) {
      const readyTick = match.evadeReadyAt.get(seat) ?? 0;
      if (match.sim.tick >= readyTick) {
        threatMovement = this.evadeMovement(match, snap, me);
        if (threatMovement) {
          throttle = threatMovement.throttle; turn = threatMovement.turn;
          const cd = Math.max(1, Math.round((RULES.plan.evadeCooldownMs / 1000) * RULES.tickHz));
          match.evadeReadyAt.set(seat, match.sim.tick + cd);
        }
      }
    }
    const resolvedTrack = this.resolveTrackSeat(match, seat, step.trackSeat, snap);
    const dynamicUnresolved = typeof step.trackSeat === "string" && resolvedTrack === undefined;
    const stepForAim: PlanStep = typeof step.trackSeat === "string" ? { ...step, trackSeat: resolvedTrack } : step;
    const aim = this.computeAim(stepForAim, me, snap, walls, dynamicUnresolved);
    let fire: boolean | "los" = step.fire;
    if (fire === "los") {
      fire = aim.visible;
      if (!aim.visible && aim.hasTarget && !overlay) this.auditAdd(match, seat, "losBlockedMs", Math.round(TICK_MS));
    }
    let fireBool = fire === true;
    const selfVel = this.estimateSelfVel(me, throttle);
    const selfDanger = (fireBool || step.fire === "los" || step.trackSeat !== undefined)
      ? bulletSelfDanger(me, this.slewTurretDeg(me, aim.bearing), walls, selfVel.vx, selfVel.vy)
      : false;
    if (!overlay) { plan.lastSelfDanger = selfDanger; plan.lastFireSuppressedReason = ""; }
    if (selfDanger && (fireBool || step.fire === "los")) this.auditAdd(match, seat, "selfDangerTicks");
    if (fireBool && selfDanger && step.avoidSelfHit) {
      fireBool = false;
      this.auditAdd(match, seat, "selfHitAvoided");
      if ((me.cooldownMs ?? 0) <= TICK_MS) this.auditAdd(match, seat, "selfHitAvoidedShots");
      if (!overlay) plan.lastFireSuppressedReason = "selfDanger";
    }
    if (fireBool) match.lastShotInfo.set(seat, { tick: match.sim.tick, aimDeg: Math.round(aim.bearing * 10) / 10, danger: selfDanger, avoid: step.avoidSelfHit, action: step.action?.type ?? "legacy" });
    this.applyStepCommand(match, seat, { ...step, throttle, turn, turret: Math.round(aim.bearing * 10) / 10, fire: fireBool }, ticks);
  }

  private maybeTriggerRule(match: ActiveMatch, seat: number, plan: PlanState, step: PlanStep, snap: SimSnapshot, me: TankState): boolean {
    if (plan.rules.length === 0 || plan.overlay) return false;
    const hitTick = match.hitTickBySeat.get(seat) ?? -1;
    const walls = match.sim.walls;
    const targetSeatForNoLos = (rule: PlanRule): number | undefined => {
      if (rule.noLoseSeat !== undefined) return rule.noLoseSeat;
      if (step.trackSeat !== undefined) return this.resolveTrackSeat(match, seat, step.trackSeat, snap);
      let best: TankState | undefined; let bd = Infinity;
      for (const t of snap.tanks) if (t.seat !== seat && t.alive && !t.forfeited) { const d = Math.hypot(t.x - me.x, t.y - me.y); if (d < bd) { bd = d; best = t; } }
      return best?.seat;
    };
    const priority: PlanRule["trigger"][] = ["onBullet", "onHit", "onNoLOS"];
    for (const trig of priority) {
      for (let i = 0; i < plan.rules.length; i++) {
        const rule = plan.rules[i]!;
        if (rule.trigger !== trig) continue;
        if ((plan.ruleUses[i] ?? 0) >= rule.maxTriggers) continue;
        const cdTicks = Math.ceil((rule.cooldownMs / 1000) * RULES.tickHz);
        if (match.sim.tick - (plan.ruleLastTick[i] ?? -99999) < cdTicks) continue;
        let matched = false;
        if (trig === "onBullet") matched = this.evadeMovement(match, snap, me) !== null;
        else if (trig === "onHit") matched = hitTick > plan.lastHitHandledTick;
        else {
          const ts = targetSeatForNoLos(rule);
          const target = ts !== undefined ? snap.tanks.find((t) => t.seat === ts) : undefined;
          if (target && target.alive && !target.forfeited) matched = !losClear(walls, me.x, me.y, target.x, target.y);
        }
        if (!matched) continue;
        const ticks = stepTicks(rule.step);
        const budgetTicks = Math.ceil((RULES.strategy.overlayBudgetMs / 1000) * RULES.tickHz);
        if (plan.overlayTicks + ticks > budgetTicks) continue;
        plan.ruleUses[i] = (plan.ruleUses[i] ?? 0) + 1;
        plan.ruleLastTick[i] = match.sim.tick;
        plan.overlay = { rule, remainingTicks: ticks };
        plan.overlayTicks += ticks;
        plan.ruleFires += 1;
        this.auditAdd(match, seat, "ruleFires");
        this.auditAdd(match, seat, `ruleFires_${trig}`);
        if (trig === "onHit") plan.lastHitHandledTick = hitTick;
        this.applyPlanCommand(match, seat, plan, rule.step, snap, ticks, true);
        return true;
      }
    }
    return false;
  }

  private evaluatePlanTick(match: ActiveMatch, seat: number, plan: PlanState, snap: SimSnapshot): void {
    const me = snap.tanks.find((t) => t.seat === seat);
    if (!me) return;
    for (let guard = 0; guard <= plan.steps.length + 2; guard++) {
      if (match.plans.get(seat) !== plan) return;
      const step = plan.steps[plan.index];
      if (!step) return;
      if (plan.overlay) {
        this.applyPlanCommand(match, seat, plan, plan.overlay.rule.step, snap, plan.overlay.remainingTicks, true);
        return;
      }
      if (this.maybeTriggerRule(match, seat, plan, step, snap, me)) return;
      if (step.until) {
        const hitTick = match.hitTickBySeat.get(seat) ?? -1;
        const ctx: StrategyCtx = {
          me, tanks: snap.tanks, walls: match.sim.walls,
          hitReceivedSinceStep: hitTick >= plan.stepStartTick && hitTick >= 0,
          threat: this.evadeMovement(match, snap, me) !== null,
        };
        const condTrue = evalCondition(step.until.cond, ctx);
        const elapsedMs = (match.sim.tick - plan.stepStartTick) * TICK_MS;
        if (condTrue || elapsedMs >= step.until.timeoutMs) {
          if (condTrue) { plan.untilTriggered += 1; this.auditAdd(match, seat, "untilTriggered"); this.auditAdd(match, seat, `untilTriggered_${step.until.cond.raw}`); }
          else { plan.gateTimeouts += 1; }
          this.auditAdd(match, seat, "stepsExecuted");
          if (!this.advanceStrategyStep(match, seat, plan, snap, condTrue ? `until:${step.until.cond.raw}` : "until_timeout")) return;
          continue;
        }
      }
      if (!plan.overlay && step.action && step.action.type !== "hold") {
        const moved = Math.hypot(me.x - plan.lastX, me.y - plan.lastY);
        if (moved < 0.4) {
          plan.stuckTicks += 1;
          if (plan.stuckTicks >= RULES.strategy.stuckTicks) {
            this.auditAdd(match, seat, "stepsExecuted");
            if (!this.advanceStrategyStep(match, seat, plan, snap, "stuck")) return;
            continue;
          }
        } else plan.stuckTicks = 0;
        plan.lastX = me.x; plan.lastY = me.y;
      }
      this.applyPlanCommand(match, seat, plan, step, snap, Math.max(1, plan.ticksRemaining), false);
      return;
    }
  }

  private applyStepCommand(match: ActiveMatch, seat: number, step: PlanStep, ticks: number): void {
    const ttlMs = clampNum(Math.ceil((ticks * 1000) / RULES.tickHz) + 1, RULES.command.ttlMsMin, RULES.command.ttlMsMax);
    match.sim.applyCommand(seat, { throttle: step.throttle, turn: step.turn, turret: step.turret, fire: step.fire === true, ttlMs });
  }

  private applyStep(match: ActiveMatch, seat: number, step: PlanStep, ticks: number): void {
    // 给 sim 的 ttl 略大于计划步 tick 数，实际换步/停止由 manager 精确驱动。
    this.applyStepCommand(match, seat, step, ticks);
  }

  private estimateSelfVel(me: TankState, throttle: number): { vx: number; vy: number } {
    let sp = me.speed ?? 0;
    if (throttle > 0.2) sp = Math.max(sp, throttle * RULES.tank.speedFwd);
    else if (throttle < -0.2) sp = Math.min(sp, throttle * RULES.tank.speedBack);
    const rad = ((me.hullDeg ?? 0) * Math.PI) / 180;
    return { vx: Math.cos(rad) * sp, vy: Math.sin(rad) * sp };
  }

  private slewTurretDeg(me: TankState, desiredDeg: number): number {
    const maxStep = RULES.tank.turretTurnDegPerSec / RULES.tickHz;
    let diff = normDeg(desiredDeg) - me.turretDeg;
    diff = ((diff + 540) % 360) - 180;
    return normDeg(me.turretDeg + clampNum(diff, -maxStep, maxStep));
  }

  private stopSeat(match: ActiveMatch, seat: number, lastTurret = 0): void {
    match.sim.applyCommand(seat, { throttle: 0, turn: 0, turret: lastTurret, fire: false, ttlMs: 100 });
  }

  private advancePlans(match: ActiveMatch): void {
    for (const [seat, plan] of [...match.plans.entries()]) {
      if (plan.overlay) continue;
      if (plan.ticksRemaining > 0) continue;
      const next = plan.index + 1;
      if (next < plan.steps.length) {
        plan.lastStepEndReason = "duration";
        plan.index = next;
        const step = plan.steps[next]!;
        plan.ticksRemaining = stepTicks(step);
        plan.stepStartTick = match.sim.tick;
        plan.stuckTicks = 0;
        plan.navKey = undefined; plan.navPath = undefined; plan.navAtTick = undefined; plan.lastSelfDanger = false;
        if (this.isReactiveStep(step)) this.applyReactiveStep(match, seat, step, match.sim.snapshot());
        else this.applyStep(match, seat, step, plan.ticksRemaining);
      } else {
        const last = plan.steps[plan.index];
        match.plans.delete(seat);
        if (last && this.hasReactiveFields(last)) {
          // Linger：统一由 makeLinger 生成（仅保留 track/fire:"los"/evade 守势；不延续 fire:true）
          match.lingers.set(seat, this.makeLinger(last));
        } else {
          match.lingers.delete(seat);
          this.stopSeat(match, seat, last?.turret ?? 0);
        }
      }
    }
  }

  private decrementPlans(match: ActiveMatch): void {
    for (const plan of match.plans.values()) {
      if (plan.overlay) {
        plan.overlay.remainingTicks -= 1;
        if (plan.overlay.remainingTicks <= 0) plan.overlay = null;
        continue; // overlay pauses step clock
      }
      if (plan.ticksRemaining > 0) plan.ticksRemaining -= 1;
    }
  }

  private planSummary(match: ActiveMatch, seat: number): Record<string, unknown> | null {
    const plan = match.plans.get(seat);
    if (!plan) {
      if (match.lingers.has(seat)) {
        return { lingering: true, currentStep: 0, totalSteps: 0, remainingSteps: 0, stepRemainingMs: 0, planRemainingMs: 0, note: "linger guard (track/fire/evade)" };
      }
      return null;
    }
    let rem = plan.ticksRemaining;
    for (let i = plan.index + 1; i < plan.steps.length; i++) rem += stepTicks(plan.steps[i]!);
    const step = plan.steps[plan.index];
    let actionState: Record<string, unknown> | null = null;
    if (step && (step.action || step.until || plan.overlay)) {
      const snap = match.sim.snapshot();
      const me = snap.tanks.find((t) => t.seat === seat);
      const as: Record<string, unknown> = {};
      if (plan.overlay) as.overlayTrigger = plan.overlay.rule.trigger;
      if (plan.lastStepEndReason) as.lastStepEndReason = plan.lastStepEndReason;
      if (step.action && me) {
        as.type = step.action.type;
        if (step.action.type === "goto" && step.action.x !== undefined && step.action.y !== undefined) as.distancePx = Math.round(Math.hypot(step.action.x - me.x, step.action.y - me.y));
        if (step.action.type === "orbit") {
          const t = snap.tanks.find((x) => x.seat === step.action!.seat);
          if (t) as.radiusNowPx = Math.round(Math.hypot(me.x - t.x, me.y - t.y));
          as.targetAlive = !!t && t.alive && !t.forfeited;
        }
      }
      if (step.until) {
        as.untilCond = step.until.cond.raw;
        as.untilRemainingMs = Math.max(0, step.until.timeoutMs - Math.round((match.sim.tick - plan.stepStartTick) * TICK_MS));
      }
      if (step.action) as.stuckTicks = plan.stuckTicks;
      as.selfDanger = plan.lastSelfDanger;
      actionState = as;
    }
    return {
      currentStep: plan.index + 1,
      totalSteps: plan.steps.length,
      remainingSteps: plan.steps.length - plan.index,
      stepRemainingMs: Math.max(0, Math.round(plan.ticksRemaining * TICK_MS)),
      planRemainingMs: Math.max(0, Math.round(rem * TICK_MS)),
      note: plan.note,
      ...(actionState ? { actionState } : {}),
      ruleFires: plan.ruleFires,
      untilTriggered: plan.untilTriggered,
      stuckTicks: plan.stuckTicks,
      lastStepEndReason: plan.lastStepEndReason,
      selfDanger: plan.lastSelfDanger,
      expiringSoon: plan.overlay ? false : Math.round(rem * TICK_MS) <= 5000,
      fireSuppressedReason: plan.lastFireSuppressedReason || null,
    };
  }

  // ---------- internals ----------

  private resetToIdle(s: Session): void {
    s.state = "idle";
    s.matchSeat = undefined;
    s.startDelivered = false;
    s.readyCheckDelivered = false;
    s.lastRoundDelivered = 0;
    s.pendingResult = null;
    s.pendingNotice = null;
  }

  private removeFromQueue(s: Session): void {
    const i = this.queue.indexOf(s);
    if (i >= 0) this.queue.splice(i, 1);
  }

  private uniqueName(base: string): string {
    const taken = new Set<string>();
    for (const s of this.queue) taken.add(s.name ?? "");
    for (const s of this.sessions.values()) if (s.state === "in_match") taken.add(s.name ?? "");
    if (!taken.has(base)) return base;
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base}#${i}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${base}#${Date.now() % 1000}`;
  }

  private pickColor(): string {
    const used = new Set<string>();
    for (const s of this.queue) if (s.color) used.add(s.color);
    for (const s of this.sessions.values()) if (s.state === "in_match" && s.color) used.add(s.color);
    for (const c of COLORS) if (!used.has(c)) return c;
    return COLORS[Math.floor(Math.random() * COLORS.length)]!;
  }

  private buildQueued(s: Session): Record<string, unknown> {
    return {
      type: "queued", name: s.name ?? "", model: s.model ?? "", color: s.color ?? COLORS[0],
      position: this.queue.indexOf(s) + 1, queueSize: this.queue.length,
      minPlayers: RULES.minPlayers, maxPlayers: RULES.maxPlayers,
      roundMs: this.roundMs, totalRounds: RULES.maxRounds, intermissionMs: this.intermissionMs,
      message: "已加入等待队列；观战页点击「开始对战」后先 ready_check 确认，全员 tank_ready 后进入 3 秒倒计时。",
    };
  }

  private buildMatchStartedForAgent(s: Session, match: ActiveMatch): Record<string, unknown> {
    const seat = s.matchSeat ?? 0;
    const startsInMs = match.phase === "countdown" ? Math.max(0, Math.round(match.countdownEndsAt - Date.now())) : 0;
    const deal = match.sim.spawnOf(seat);
    // 把出生点直接合并到顶层 spawn（兼容），并保留 spawnInfo 字段。
    const spawn = deal;
    const msg: Record<string, unknown> = {
      type: "match_started",
      matchId: match.matchId,
      round: match.round,
      totalRounds: match.totalRounds,
      seat,
      name: s.name ?? "",
      model: s.model ?? "",
      color: s.color ?? COLORS[seat % COLORS.length],
      rulesVersion: RULES_VERSION,
      phase: match.phase,
      seed: match.seed,
      serverTimeMs: Date.now(),
      startsAtMs: match.phase === "countdown" ? match.countdownEndsAt : 0,
      startsInMs,
      tickMs: TICK_MS,
      wallsVersion: match.sim.wallsVersion,
      walls: match.sim.walls,
      wallGrid: this.buildWallGrid(match),
      spawn,
      players: match.players,
      scores: this.buildScores(match),
      durationMs: this.roundMs,
      intermissionMs: this.intermissionMs,
    };
    s.startDelivered = true;
    s.lastWallsVersion = match.sim.wallsVersion;
    // 注意：不重置 lastEventSeq（事件序号跨局连续，避免重放上一局事件）。
    return msg;
  }

  private buildSpectatorMatchStarted(match: ActiveMatch): Record<string, unknown> {
    const startsInMs = match.phase === "countdown" ? Math.max(0, Math.round(match.countdownEndsAt - Date.now())) : 0;
    return {
      type: "match_started",
      matchId: match.matchId,
      round: match.round,
      totalRounds: match.totalRounds,
      phase: match.phase,
      seed: match.seed,
      serverTimeMs: Date.now(),
      startsAtMs: match.phase === "countdown" ? match.countdownEndsAt : 0,
      startsInMs,
      players: match.players,
      walls: match.sim.walls,
      wallGrid: this.buildWallGrid(match),
      spawns: match.players.map((p) => ({ seat: p.seat, ...match.sim.spawnOf(p.seat) })),
      scores: this.buildScores(match),
      durationMs: this.roundMs,
      intermissionMs: this.intermissionMs,
    };
  }

  private eventsSince(tracker: { lastEventSeq: number }, match: ActiveMatch): SeqEvent[] {
    const out: SeqEvent[] = [];
    for (const ev of match.events) if (ev.seq > tracker.lastEventSeq) out.push(ev);
    if (out.length > 0) tracker.lastEventSeq = out[out.length - 1]!.seq;
    return out;
  }

  private buildState(s: Session, match: ActiveMatch): Record<string, unknown> {
    const seat = s.matchSeat ?? 0;
    const needWalls = s.lastWallsVersion < match.sim.wallsVersion;
    const snap: SimSnapshot = match.sim.snapshot({ includeWalls: needWalls });
    const me = snap.tanks.find((t) => t.seat === seat)!;
    const tanks = snap.tanks.filter((t) => t.seat !== seat).map((t) => {
      const p = match.plans.get(t.seat);
      let pRem = p?.ticksRemaining ?? 0;
      if (p) for (let i = p.index + 1; i < p.steps.length; i++) pRem += stepTicks(p.steps[i]!);
      return { ...t, hasRules: (p?.rules.length ?? 0) > 0, hasPlan: !!p, planExpiringSoon: !!p && !p.overlay && pRem * TICK_MS <= 5000 };
    });
    const events = this.eventsSince(s, match);
    if (snap.walls) s.lastWallsVersion = snap.wallsVersion;
    const now = Date.now();
    const elapsedMs = Math.max(0, Math.round(snap.tick * TICK_MS));
    const dodgeReadyTick = match.evadeReadyAt.get(seat) ?? 0;
    const dodgeReadyInMs = Math.max(0, Math.round((dodgeReadyTick - snap.tick) * TICK_MS));
    const seatGaps = match.planLatencyMs.get(seat) ?? [];
    const avgPlanLatencyMs = seatGaps.length ? Math.round(seatGaps.reduce((a, b) => a + b, 0) / seatGaps.length) : null;
    const planCoveragePct = match.playingTicks > 0 ? Math.round(((match.coverageTicks.get(seat) ?? 0) / match.playingTicks) * 100) : 0;
    const activePlanCoveragePct = match.playingTicks > 0 ? Math.round(((match.activeCoverageTicks.get(seat) ?? 0) / match.playingTicks) * 100) : 0;
    const lingerCoveragePct = match.playingTicks > 0 ? Math.round(((match.lingerCoverageTicks.get(seat) ?? 0) / match.playingTicks) * 100) : 0;
    const meOut = { ...me, plan: this.planSummary(match, seat), dodgeReadyInMs, planCoveragePct, activePlanCoveragePct, lingerCoveragePct, avgPlanLatencyMs, audit: match.audit.get(seat) ?? {} };
    const msg: Record<string, unknown> = {
      type: "state",
      tick: snap.tick,
      phase: "playing",
      round: match.round,
      totalRounds: match.totalRounds,
      seed: match.seed,
      remainingMs: snap.remainingMs,
      elapsedMs,
      tickMs: TICK_MS,
      serverTimeMs: now,
      time: {
        serverTimeMs: now,
        lastTickAtMs: match.lastTickAt,
        phase: "playing",
        round: match.round,
        totalRounds: match.totalRounds,
        roundMs: match.sim.roundMs,
        tick: snap.tick,
        tickMs: TICK_MS,
        elapsedMs,
        remainingMs: snap.remainingMs,
        silenceForfeit: RULES.silenceForfeit,
        commandTtlMaxMs: RULES.command.ttlMsMax,
        planTotalMaxMs: RULES.plan.totalMaxMs,
        planQueueMaxMs: RULES.plan.queueMaxMs,
      },
      rulesVersion: RULES_VERSION,
      me: meOut,
      tanks,
      bullets: snap.bullets,
      scores: this.buildScores(match),
      wallsVersion: snap.wallsVersion,
      wallGrid: this.buildWallGrid(match),
      events,
    };
    msg.walls = match.sim.walls;
    if (snap.walls) msg.walls = snap.walls;
    return msg;
  }

  private buildSpectateState(conn: SpectatorConn, match: ActiveMatch): Record<string, unknown> {
    const needWalls = conn.lastWallsVersion < match.sim.wallsVersion;
    const snap = match.sim.snapshot({ includeWalls: needWalls });
    const events = this.eventsSince(conn, match);
    if (snap.walls) conn.lastWallsVersion = snap.wallsVersion;
    const now = Date.now();
    const elapsedMs = Math.max(0, Math.round(snap.tick * TICK_MS));
    const notes: Record<string, string> = {};
    for (const [seat, plan] of match.plans) if (plan.note) notes[String(seat)] = plan.note;
    const msg: Record<string, unknown> = {
      type: "spectate_state",
      matchId: match.matchId,
      tick: snap.tick,
      phase: "playing",
      round: match.round,
      totalRounds: match.totalRounds,
      seed: match.seed,
      remainingMs: snap.remainingMs,
      elapsedMs,
      tickMs: TICK_MS,
      serverTimeMs: now,
      tanks: snap.tanks,
      bullets: snap.bullets,
      scores: this.buildScores(match),
      notes,
      wallsVersion: snap.wallsVersion,
      wallGrid: this.buildWallGrid(match),
      events,
    };
    if (snap.walls) msg.walls = snap.walls;
    return msg;
  }

  private buildWallGridFromSim(sim: Simulation): string[] {
    const rows = Math.round(RULES.arena.height / RULES.arena.tile);
    const cols = Math.round(RULES.arena.width / RULES.arena.tile);
    const grid: string[][] = Array.from({ length: rows }, () => new Array<string>(cols).fill("."));
    for (const w of sim.walls) {
      const c = Math.round(w.x / RULES.arena.tile);
      const r = Math.round(w.y / RULES.arena.tile);
      if (r >= 0 && r < rows && c >= 0 && c < cols) grid[r]![c] = "#";
    }
    return grid.map((row) => row.join(""));
  }

  private buildWallGrid(match: ActiveMatch): string[] {
    const rows = Math.round(RULES.arena.height / RULES.arena.tile);
    const cols = Math.round(RULES.arena.width / RULES.arena.tile);
    const grid: string[][] = Array.from({ length: rows }, () => new Array<string>(cols).fill("."));
    for (const w of match.sim.walls) {
      const c = Math.round(w.x / RULES.arena.tile);
      const r = Math.round(w.y / RULES.arena.tile);
      if (r >= 0 && r < rows && c >= 0 && c < cols) grid[r]![c] = "#";
    }
    return grid.map((row) => row.join(""));
  }

  private buildCurrentResponse(s: Session): Record<string, unknown> {
    if (s.pendingNotice) {
      const notice = s.pendingNotice;
      s.pendingNotice = null;
      return notice;
    }
    if (s.pendingResult) return s.pendingResult;
    const match = this.activeMatch;
    if (s.state === "in_match" && match && !match.ended && s.matchSeat !== undefined) {
      // MCP 延迟补发尚未送达的 round_end（按完成顺序逐个补发；WS 在推送时已标记）
      if (s.lastRoundDelivered < match.roundResults.length) {
        const nextRound = match.roundResults[s.lastRoundDelivered];
        if (nextRound) {
          s.lastRoundDelivered += 1;
          return this.payloadForSeat(nextRound, s.matchSeat);
        }
      }
      if (match.phase === "preparing") {
        if (!s.readyCheckDelivered) return this.buildReadyCheckForAgent(s, match);
        const summary = this.readySummary(match);
        return {
          type: "ready_waiting", matchId: match.matchId, seat: s.matchSeat, name: s.name ?? "",
          ready: match.readySeats.has(s.matchSeat), readyCount: summary.readyCount, total: summary.total,
          serverTimeMs: Date.now(), readyDeadlineAtMs: match.readyDeadlineAt,
          readyDeadlineInMs: Math.max(0, Math.round(match.readyDeadlineAt - Date.now())),
          plan: this.planSummary(match, s.matchSeat),
          plannedCount: this.planningSummary(match).plannedCount,
          allPlanned: this.planningSummary(match).allPlanned,
          waitingForPlans: this.planningSummary(match).waitingForPlans,
          message: "请先根据 ready_check 的地图/出生点写好开场计划并 tank_plan 提交（round=1, seed=当前），再调用 tank_ready() 确认；全员就绪且都有开场计划后 3 秒倒计时会立刻执行你的计划。",
        };
      }
      if (match.phase === "intermission") {
        const ps = this.planningSummary(match);
        return {
          type: "intermission", matchId: match.matchId, round: match.round, totalRounds: match.totalRounds,
          nextRoundInMs: Math.max(0, Math.round(match.intermissionDeadline - Date.now())),
          nextRound: match.nextSim && match.nextSeed !== undefined ? {
            round: match.round + 1, seed: match.nextSeed, walls: match.nextSim.walls,
            wallGrid: this.buildWallGridFromSim(match.nextSim),
            spawns: match.players.map((p) => ({ seat: p.seat, name: p.name, model: p.model, ...match.nextSim!.spawnOf(p.seat) })),
            maxPlanMs: RULES.plan.totalMaxMs,
          } : null,
          preparedPlan: this.planSummary(match, s.matchSeat),
          plannedCount: ps.plannedCount, allPlanned: ps.allPlanned, waitingForPlans: ps.waitingForPlans,
          scores: this.buildScores(match),
          message: "本局结束；已下发 nextRound 地图/seed：请立刻用 tank_plan(round=nextRound.round, seed=nextRound.seed) 预交下一局计划；全员提交后立即进入下一局（最迟 120s）。",
        };
      }
      if (!s.startDelivered) return this.buildMatchStartedForAgent(s, match);
      if (match.phase === "countdown") {
        const now = Date.now();
        return {
          type: "countdown", matchId: match.matchId, round: match.round, totalRounds: match.totalRounds,
          phase: "countdown", seat: s.matchSeat, serverTimeMs: now,
          startsAtMs: match.countdownEndsAt,
          startsInMs: Math.max(0, Math.round(match.countdownEndsAt - now)),
          rulesVersion: RULES_VERSION,
        };
      }
      return this.buildState(s, match);
    }
    if (s.state === "queued") return this.buildQueued(s);
    return { type: "idle", message: "调用 tank_join(name, model?) 加入等待队列" };
  }

  private activeSeatsOf(match: ActiveMatch): number[] {
    return match.players.filter((p) => !match.forfeitedSeats.has(p.seat)).map((p) => p.seat);
  }

  private planningSummary(match: ActiveMatch): { plannedCount: number; allPlanned: boolean; waitingForPlans: number[] } {
    const active = this.activeSeatsOf(match);
    const waiting = active.filter((seat) => !match.plans.has(seat));
    return { plannedCount: active.length - waiting.length, allPlanned: active.length > 0 && waiting.length === 0, waitingForPlans: waiting };
  }

  private maybeBeginCountdown(match: ActiveMatch): void {
    if (this.activeMatch !== match || match.ended || match.phase !== "preparing") return;
    const summary = this.readySummary(match);
    const plans = this.planningSummary(match);
    if (summary.total >= 2 && summary.readyCount >= summary.total && plans.allPlanned) {
      queueMicrotask(() => {
        if (this.activeMatch !== match || match.ended || match.phase !== "preparing") return;
        const cs = this.readySummary(match);
        const cp = this.planningSummary(match);
        if (cs.total >= 2 && cs.readyCount >= cs.total && cp.allPlanned) this.beginCountdown(match);
      });
    } else {
      this.broadcastReady(match);
    }
  }

  private maybeStartNextRound(match: ActiveMatch): void {
    if (this.activeMatch !== match || match.ended || match.phase !== "intermission") return;
    const active = this.activeSeatsOf(match);
    const allPrepared = active.length >= 2 && active.every((seat) => match.plans.has(seat));
    this.broadcastIntermission(match);
    if (allPrepared && Date.now() >= match.intermissionMinEndsAt) {
      queueMicrotask(() => {
        if (this.activeMatch !== match || match.ended || match.phase !== "intermission") return;
        const a2 = this.activeSeatsOf(match);
        if (a2.length >= 2 && a2.every((seat) => match.plans.has(seat))) {
          if (match.round >= match.totalRounds) this.finishMatchFinal(match, "timeout");
          else this.startNextRound(match);
        }
      });
    }
  }

  private readySummary(match: ActiveMatch): { forfeited: Set<number>; activeSeats: number[]; readyCount: number; total: number } {
    const forfeited = new Set(match.forfeitedSeats);
    for (const t of match.sim.snapshot().tanks) if (t.forfeited) forfeited.add(t.seat);
    const activeSeats: number[] = [];
    for (const p of match.players) if (!forfeited.has(p.seat)) activeSeats.push(p.seat);
    let readyCount = 0;
    for (const seat of activeSeats) if (match.readySeats.has(seat)) readyCount += 1;
    return { forfeited, activeSeats, readyCount, total: activeSeats.length };
  }

  private buildBriefing(): Record<string, unknown> {
    return {
      objective:
        `三局制（每局 ${Math.round(this.roundMs / 1000)} 秒；局间换新地图/新出生点，至少展示约 2.5s、最迟 120s 等计划齐）：每局名次积分 = 参赛人数 − 名次（如 2 人局 1/0 分，4 人局 3/2/1/0 分）；三局总积分最高者胜，同分依次比总击杀、总伤害、种子哈希；单局超时存活者名次依次比击杀→对他人伤害→剩余 HP→种子哈希（主动交战优先于无伤躲藏）。每局全部坦克 HP 重置为 ${RULES.tank.hp}（当前规则 HP=${RULES.tank.hp}）、开局无冷却。`, 
      plan:
        "每轮写一份 30–60s 限时计划（更慢客户端可到 90s）覆盖你的下一次思考（单次最多 24 步、总时长≤120000ms；append 待执行≤48 步/≤240000ms；reaction 1–2 步/≤2000ms 立即打断）。tank_plan({reaction?, steps?, note?, mode?, round?, seed?})；强烈建议带 round/seed，换图后旧计划会被 stale_plan 拒绝。默认 replace 覆盖旧计划（回执 discardedRemainingMs）；想接在旧计划后用 mode:'append'（回执 startsInMs）。步骤字段 throttle/turn/durationMs + turret 或 track:seat（30Hz 跟踪，lead 默认 true 弹道提前量）+ fire:true/false/'los'（有清晰≤720px 弹道才开火）+ evade:true（检测来袭子弹横向闪避，触发后冷却 2000ms，state.me.dodgeReadyInMs 可见；不能无限连闪）；移动/目标/切换均由你写。建议末尾放 8s track+fire:'los' 兜底步（Linger 会保留 reactive 守势）避免到期空转；计划结束自动安全停火但不判负。",
      controls:
        "每步字段：throttle -1..1（前进 150 / 倒车 90 px/s，加速度 300）；turn -1..1（车体角速度 ±180°/s；正值顺时针增加 hullDeg，负值逆时针）；turret 0..360 绝对目标角（提供 track 时可省略）；可写 track:<seat> 让服务端 30Hz 持续把炮塔指向该对手（lead 默认 true 自动算 180px/s 弹道提前量），fire 可为 true/false/'los'（'los' 仅当跟踪目标有清晰弹道且距离≤720 时开火）；turret 0..360 绝对目标角（0°=右，顺时针，90°=下；炮塔 360°/s 最短弧）；fire 可为 true/false/'los'（'los' 仅当 track 目标有清晰弹道且距离≤720px 时开火）；evade:true 可在该步检测来袭子弹并自动横移闪避（仍由模型决定是否启用）；冷却 1500ms，按住会按冷却连发；移动/转向中可开火。",
      rules:
        "子弹 180 px/s、伤害 1；累计总路径 720px（所有反弹段也计入，反弹不重置）或反弹 4 次先到消失；所有墙体/边界不可破坏且按镜面反射（入射角=反射角：竖直面翻 vx、水平面翻 vy、角点双翻）；子弹首次反弹前不会击中发射者，首次反弹后可以击中任何人（包括发射者自己，自伤 1 HP）；坦克被墙阻挡可贴墙滑动。",
      timeAndInfo:
        "每次 tank_observe/tank_plan/tank_act 返回最新 state：serverTimeMs、time{serverTimeMs,lastTickAtMs,tick,tickMs,elapsedMs,remainingMs,round,totalRounds}；me 含 hp、kills、damage（对他人伤害）、damageTaken（被伤）、cooldownMs、command{throttle,turn,fire,turretTargetDeg,ttlRemainingMs}、sinceLastCommandMs、plan{currentStep,totalSteps,remainingSteps,stepRemainingMs,planRemainingMs,note}；tanks 为其他坦克；bullets 含位置/速度/剩余反弹/剩余射程；wallGrid 为 16×16 字符地图（# 墙、. 空，格宽 60px）；scores 为三局累计积分；events 为自上次调用以来事件（hit/destroyed/forfeit）。用两次 serverTimeMs 差值估算思考+传输延迟；预测 Δt 后位置用 tank.speed×hullDeg 与子弹 vx/vy 外推。",
      forfeit:
        "沉默/思考慢不会自动判负：计划或指令到期只会安全停火待机（仍可被击中）。任一参赛者断线或主动 tank_leave 将立即判负并结束整场比赛，其余选手按当前累计积分/击杀/伤害排名；全员离开则本场取消。排队/准备取消不计对局统计。durationMs 只统计 playing tick，不含排队、准备确认、倒计时与局间休息。",
      calculators:
        "服务端不生成完整策略/不替你选目标路线；只提供步内机械原语 track/lead/fire:'los'/evade；若运行环境提供仓库的纯计算工具（agents/pilot_calc.mjs），可用它组合计算 path/los/bullet/intercept/simulate/plancheck/cover 后再由你自己编写 tank_plan。计划 note（≤80 字）仅展示你的意图，不影响规则。",
      readyAction:
        "阅读本消息中的地图 walls/wallGrid、spawn、spawns、玩家名单、rules 与时间信息后，**先写第 1 局开场计划并 tank_plan 提交（round=1、seed=当前 seed；准备阶段接受并保留到开局第 1 tick）**，再调用 tank_ready()（WS {type:'ready'}）确认就绪；全员确认后 3 秒倒计时直接按你的开场计划行动，避免全员开局站桩；120 秒内未全员确认（+全员开场计划）则本场取消并退回等待队列。",
    };
  }

  private buildReadyCheckForAgent(s: Session, match: ActiveMatch): Record<string, unknown> {
    const seat = s.matchSeat ?? 0;
    const summary = this.readySummary(match);
    const msg: Record<string, unknown> = {
      type: "ready_check",
      matchId: match.matchId,
      round: 1,
      totalRounds: match.totalRounds,
      seat,
      name: s.name ?? "",
      model: s.model ?? "",
      color: s.color ?? COLORS[seat % COLORS.length],
      rulesVersion: RULES_VERSION,
      rules: { ...RULES, roundMs: this.roundMs, intermissionMs: this.intermissionMs, countdownMs: this.countdownMs },
      seed: match.seed,
      phase: "preparing",
      serverTimeMs: Date.now(),
      readyDeadlineAtMs: match.readyDeadlineAt,
      readyTimeoutMs: RULES.readyTimeoutMs,
      players: match.players,
      walls: match.sim.walls,
      wallGrid: this.buildWallGrid(match),
      spawn: match.sim.spawnOf(seat),
      spawns: match.players.map((p) => ({ seat: p.seat, name: p.name, model: p.model, ...match.sim.spawnOf(p.seat) })),
      quickOpeningPlan: (() => {
        const enemySeat = match.players.find((p) => p.seat !== seat)?.seat ?? 0;
        const sp = match.sim.spawnOf(seat);
        const cx = RULES.arena.width / 2, cy = RULES.arena.height / 2;
        const dx = cx - sp.x, dy = cy - sp.y, dist = Math.hypot(dx, dy) || 1;
        let target = { x: Math.round(sp.x + (dx / dist) * 170), y: Math.round(sp.y + (dy / dist) * 170) };
        outer: for (const advance of [170, 140, 110, 80]) {
          for (const lateral of [0, 120, -120, 220, -220]) {
            const nx = sp.x + (dx / dist) * advance + (-dy / dist) * lateral;
            const ny = sp.y + (dy / dist) * advance + (dx / dist) * lateral;
            if (pointSafe(match.sim.walls, nx, ny, RULES.tank.radius + 16)) { target = { x: Math.round(nx), y: Math.round(ny) }; break outer; }
          }
        }
        if (!pointSafe(match.sim.walls, target.x, target.y, RULES.tank.radius + 16)) target = { x: Math.round(sp.x), y: Math.round(sp.y) };
        return {
          round: 1,
          seed: match.seed,
          note: "quick opener ~29s: goto inner flank point, then strafe zigzag + track+los+evade",
          steps: [
            { durationMs: 2000, action: { type: "goto", x: target.x, y: target.y, arriveRadius: 28 }, track: enemySeat, fire: "los", evade: true },
            { durationMs: 7000, throttle: 0.55, turn: 0.6, track: enemySeat, fire: "los", evade: true },
            { durationMs: 7000, throttle: 0.55, turn: -0.6, track: enemySeat, fire: "los", evade: true },
            { durationMs: 8000, throttle: 0.55, turn: 0.6, track: enemySeat, fire: "los", evade: true },
            { durationMs: 4200, throttle: 0.35, turn: -0.45, track: enemySeat, fire: "los", evade: true },
          ],
        };
      })(),
      openingHint: "先把 quickOpeningPlan 直接/微调后 tank_plan 提交（不要先跑计算器/plancheck/长计划），再 tank_ready；playing 后再慢慢算长计划。最后一步是 reactive，计划到期会 Linger 守势，不会站桩。",
      briefing: this.buildBriefing(),
      readyDeadlineInMs: Math.max(0, Math.round(match.readyDeadlineAt - Date.now())),
      readyCount: summary.readyCount,
      total: summary.total,
      roundMs: this.roundMs,
      intermissionMs: this.intermissionMs,
      note: `先读地图/spawns/规则/时间信息 → 立刻把 quickOpeningPlan 微调后 tank_plan 提交（round:1, seed；不要先算长计划/plancheck；准备阶段提交保留到开局第一 tick）→ 再调用 tank_ready() 确认就绪；本场每局 ${Math.round(this.roundMs / 1000)}s；局间展示≥2.5s、最迟120s等预交计划，共 3 局；请按实际 roundMs 安排计划时长。`, 
    };
    s.readyCheckDelivered = true;
    s.startDelivered = false;
    s.lastRoundDelivered = 0;
    s.lastEventSeq = 0;
    s.lastWallsVersion = match.sim.wallsVersion;
    return msg;
  }

  private buildSpectatorReady(match: ActiveMatch): Record<string, unknown> {
    const summary = this.readySummary(match);
    return {
      type: "ready_update", matchId: match.matchId, phase: "preparing",
      round: 1, totalRounds: match.totalRounds,
      players: match.players.map((p) => ({
        seat: p.seat, name: p.name, model: p.model, color: p.color,
        ready: match.readySeats.has(p.seat), planned: match.plans.has(p.seat), forfeited: summary.forfeited.has(p.seat),
      })),
      readyCount: summary.readyCount, total: summary.total,
      plannedCount: this.planningSummary(match).plannedCount,
      allPlanned: this.planningSummary(match).allPlanned,
      readyTimeoutMs: RULES.readyTimeoutMs,
      remainingMs: Math.max(0, Math.round(match.readyDeadlineAt - Date.now())),
    };
  }

  private broadcastReady(match: ActiveMatch): void {
    if (this.activeMatch !== match || match.ended) return;
    const msg = this.buildSpectatorReady(match);
    for (const conn of this.spectators) conn.send(msg);
  }

  private addEvents(match: ActiveMatch, events: SimEvent[]): void {
    for (const ev of events) {
      const raw = { ...(ev as unknown as Record<string, unknown>) };
      if (ev.type === "hit") {
        if (ev.target === ev.by) {
          raw.selfHit = true;
          const info = match.lastShotInfo.get(ev.by);
          if (info) raw.selfHitDiag = { firedTick: info.tick, ageTicks: match.sim.tick - info.tick, aimDeg: info.aimDeg, predictedDangerAtFire: info.danger, avoidSelfHit: info.avoid ?? false, action: info.action ?? "legacy" };
          this.auditAdd(match, ev.target, "selfHits"); this.auditAdd(match, ev.target, "hitsTaken");
        }
        else { this.auditAdd(match, ev.by, "hitsDealt"); this.auditAdd(match, ev.target, "hitsTaken"); match.lastAttackerBySeat.set(ev.target, ev.by); }
        match.hitTickBySeat.set(ev.target, match.sim.tick);
      }
      match.events.push({ ...raw, seq: match.nextEventSeq++ } as SeqEvent);
      this.notifyEventWaiters(match, ev);
    }
  }

  private buildScores(match: ActiveMatch): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const p of match.players) {
      const t = match.totals.get(p.seat)!;
      out.push({
        seat: p.seat, name: p.name, model: p.model, color: p.color,
        points: t.points, kills: t.kills, damage: t.damage, damageTaken: t.damageTaken,
        survivedMs: t.survivedMs, roundsPlayed: t.roundsPlayed,
        forfeited: match.forfeitedSeats.has(p.seat),
      });
    }
    return out;
  }

  private payloadForSeat(payload: Record<string, unknown>, seat: number): Record<string, unknown> {
    const ranking = Array.isArray(payload.ranking) ? (payload.ranking as Record<string, unknown>[]) : [];
    const you = ranking.find((r) => r.seat === seat) ?? null;
    return { ...payload, you };
  }

  private recordRound(match: ActiveMatch, reason: EndReason, emit: boolean, nextPreview?: Record<string, unknown> | null): void {
    const entries: RankingEntry[] = match.sim.ranking(reason);
    const n = match.players.length;
    const durationMs = Math.max(0, Math.round(match.sim.tick * TICK_MS));
    match.playingDurationMs += durationMs;
    const ranking = entries.map((e) => {
      const points = Math.max(0, n - e.rank);
      const t = match.totals.get(e.seat)!;
      t.points += points;
      t.kills += e.kills;
      t.damage += e.damage;
      t.damageTaken += e.damageTaken;
      t.survivedMs += e.survivedMs;
      t.roundsPlayed += 1;
      return { ...e, points, totalPoints: t.points };
    });
    const payload: Record<string, unknown> = {
      type: "round_end",
      matchId: match.matchId,
      round: match.round,
      totalRounds: match.totalRounds,
      reason,
      durationMs,
      endedAtMs: Date.now(),
      serverTimeMs: Date.now(),
      ranking,
      winnerSeat: ranking[0]?.seat ?? null,
      winnerName: ranking[0]?.name ?? null,
      scores: this.buildScores(match),
      audit: this.buildRoundAuditDelta(match),
      auditTotal: this.buildAudit(match),
      ...(nextPreview ? { nextRound: nextPreview } : {}),
    };
    this.commitRoundAuditBase(match);
    match.roundResults.push({ ...payload });
    if (!emit) return;
    console.log(JSON.stringify({
      evt: "round_end", matchId: match.matchId, round: match.round, totalRounds: match.totalRounds,
      reason, durationMs, winner: ranking[0]?.name ?? null,
      winnerPoints: ranking[0]?.points ?? 0,
    }));
    for (const conn of this.spectators) conn.send(payload);
    for (let seat = 0; seat < match.seatKeys.length; seat++) {
      const s = this.sessions.get(match.seatKeys[seat]!);
      if (!s || s.state !== "in_match" || s.matchSeat !== seat) continue;
      s.startDelivered = false;
      if (s.kind === "ws") {
        s.send(this.payloadForSeat(payload, seat));
        s.lastRoundDelivered = match.round;
      }
    }
  }

  private buildIntermissionUpdate(match: ActiveMatch): Record<string, unknown> {
    const ps = this.planningSummary(match);
    const active = this.activeSeatsOf(match);
    const now = Date.now();
    return {
      type: "intermission_update",
      matchId: match.matchId,
      round: match.round,
      totalRounds: match.totalRounds,
      nextRound: match.nextSim && match.nextSeed !== undefined ? {
        round: match.round + 1, seed: match.nextSeed, walls: match.nextSim.walls,
        wallGrid: this.buildWallGridFromSim(match.nextSim),
        spawns: match.players.map((p) => ({ seat: p.seat, name: p.name, model: p.model, ...match.nextSim!.spawnOf(p.seat) })),
        maxPlanMs: RULES.plan.totalMaxMs,
      } : null,
      players: match.players.map((p) => ({
        seat: p.seat, name: p.name, model: p.model, color: p.color,
        planned: match.plans.has(p.seat), forfeited: match.forfeitedSeats.has(p.seat),
      })),
      activeSeats: active,
      plannedCount: ps.plannedCount,
      allPlanned: ps.allPlanned,
      waitingForPlans: ps.waitingForPlans,
      deadlineInMs: Math.max(0, Math.round(match.intermissionDeadline - now)),
      allPlannedInMs: ps.allPlanned ? Math.max(0, Math.round(match.intermissionMinEndsAt - now)) : null,
      scores: this.buildScores(match),
    };
  }

  private broadcastIntermission(match: ActiveMatch): void {
    if (this.activeMatch !== match || match.ended || match.phase !== "intermission") return;
    const msg = this.buildIntermissionUpdate(match);
    for (const conn of this.spectators) conn.send(msg);
  }

  private roundEndPayload(match: ActiveMatch, round: number): Record<string, unknown> {
    return match.roundResults[round - 1] ?? { type: "round_end", matchId: match.matchId, round, totalRounds: match.totalRounds };
  }

  private finishRound(match: ActiveMatch, reason: EndReason): void {
    if (this.activeMatch !== match || match.ended) return;
    if (match.round >= match.totalRounds) {
      match.plans.clear();
      match.lingers.clear();
      this.recordRound(match, reason, false);
      this.finishMatchFinal(match, reason);
      return;
    }
    // 局间：立即生成下一局地图/出生点，作为 round_end.nextRound 预览下发，允许 AI 在局间预交下一局计划
    const nextRound = match.round + 1;
    const seed = randomBytes(4).readUInt32BE(0);
    let nextSim: Simulation | null = null;
    try { nextSim = new Simulation({ seed, players: match.players, roundMs: this.roundMs }); }
    catch { try { nextSim = new Simulation({ seed: seed ^ 0x9e3779b9, players: match.players, roundMs: this.roundMs }); } catch { /* fallback later */ } }
    if (nextSim) {
      for (const fseat of match.forfeitedSeats) nextSim.forfeitSeat(fseat, "forfeit");
      match.nextSim = nextSim;
      match.nextSeed = seed;
    }
    const nextPreview = nextSim ? {
      round: nextRound,
      seed,
      walls: nextSim.walls,
      wallGrid: this.buildWallGridFromSim(nextSim),
      spawns: match.players.map((p) => ({ seat: p.seat, name: p.name, model: p.model, ...nextSim!.spawnOf(p.seat) })),
      maxPlanMs: RULES.plan.totalMaxMs,
    } : null;
    match.plans.clear();
    match.lingers.clear();
    this.recordRound(match, reason, true, nextPreview);
    this.notifyKindWaiters(match, "round_end");
    match.phase = "intermission";
    const now = Date.now();
    match.intermissionMinEndsAt = now + Math.min(2500, this.intermissionMs);
    match.intermissionDeadline = now + Math.max(this.roundPrepTimeoutMs, this.intermissionMs);
    match.intermissionEndsAt = match.intermissionDeadline;
    match.lastIntermissionBroadcastAt = now;
    for (const conn of this.spectators) conn.send(this.buildIntermissionUpdate(match));
    console.log(JSON.stringify({
      evt: "intermission_start", matchId: match.matchId,
      nextRound, totalRounds: match.totalRounds, nextSeed: match.nextSeed,
      intermissionMinMs: Math.min(1800, this.intermissionMs), deadlineMs: RULES.readyTimeoutMs,
    }));
    this.broadcastLobby();
  }

  private finalRanking(match: ActiveMatch): Record<string, unknown>[] {
    const rows = match.players.map((p) => {
      const t = match.totals.get(p.seat)!;
      return {
        seat: p.seat, name: p.name, model: p.model, color: p.color,
        points: t.points, kills: t.kills, damage: t.damage, damageTaken: t.damageTaken,
        survivedMs: t.survivedMs, roundsPlayed: t.roundsPlayed,
        forfeited: match.forfeitedSeats.has(p.seat),
        hash: fnv1a32(`${match.matchSeed}:${p.seat}`),
      };
    });
    rows.sort((a, b) => {
      if (a.forfeited !== b.forfeited) return a.forfeited ? 1 : -1;
      if (b.points !== a.points) return b.points - a.points;
      if (b.kills !== a.kills) return b.kills - a.kills;
      if (b.damage !== a.damage) return b.damage - a.damage;
      return a.hash - b.hash;
    });
    return rows.map((r, i) => {
      const { hash: _h, ...rest } = r;
      return { rank: i + 1, ...rest };
    });
  }

  private finishMatchFinal(match: ActiveMatch, reason: EndReason): void {
    if (this.activeMatch !== match || match.ended) return;
    match.ended = true;
    this.activeMatch = null;
    const ranking = this.finalRanking(match);
    const payload: Record<string, unknown> = {
      type: "match_end",
      matchId: match.matchId,
      reason,
      endedAtMs: Date.now(),
      serverTimeMs: Date.now(),
      durationMs: match.playingDurationMs,
      totalRounds: match.totalRounds,
      completedRounds: match.roundResults.length,
      forfeitedSeats: [...match.forfeitedSeats],
      rounds: match.roundResults,
      ranking,
      metrics: match.players.map((p) => {
        const gaps = match.planLatencyMs.get(p.seat) ?? [];
        return {
          seat: p.seat, name: p.name,
          planCoveragePct: match.playingTicks > 0 ? Math.round(((match.coverageTicks.get(p.seat) ?? 0) / match.playingTicks) * 100) : 0,
          activePlanCoveragePct: match.playingTicks > 0 ? Math.round(((match.activeCoverageTicks.get(p.seat) ?? 0) / match.playingTicks) * 100) : 0,
          lingerCoveragePct: match.playingTicks > 0 ? Math.round(((match.lingerCoverageTicks.get(p.seat) ?? 0) / match.playingTicks) * 100) : 0,
          avgPlanLatencyMs: gaps.length ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) : null,
          plansSubmitted: gaps.length,
          audit: match.audit.get(p.seat) ?? {},
        };
      }),
    };
    for (let seat = 0; seat < match.seatKeys.length; seat++) {
      const s = this.sessions.get(match.seatKeys[seat]!);
      if (!s) continue;
      if (s.state === "in_match" && s.matchSeat === seat) {
        s.state = "idle";
        s.matchSeat = undefined;
        s.startDelivered = false;
        s.pendingNotice = null;
        s.pendingResult = payload;
        if (s.kind === "ws") s.send(payload);
      }
    }
    for (const conn of this.spectators) {
      conn.send(payload);
      conn.matchId = null;
      conn.lastEventSeq = 0;
    }
    this.lastAuditBySeat = new Map(match.players.map((p) => [p.seat, { ...(match.audit.get(p.seat) ?? {}) }]));
    const actualRound = typeof payload.completedRounds === "number" ? payload.completedRounds : (Array.isArray(payload.rounds) ? payload.rounds.length : 0);
    for (let seat = 0; seat < match.seatKeys.length; seat++) {
      const k = match.seatKeys[seat];
      const audit = match.audit.get(seat) ?? {};
      if (k) this.lastContextByKey.set(k, { at: Date.now(), matchId: match.matchId, round: actualRound || match.round, audit: { ...audit }, totalRounds: match.totalRounds });
    }
    this.lastResult = { payload, matchId: match.matchId, at: Date.now() };
    this.notifyKindWaiters(match, "round_end");
    this.notifyKindWaiters(match, "match_end");
    const timer = setTimeout(() => {
      if (this.lastResult?.matchId === match.matchId) { this.lastResult = null; this.lastAuditBySeat.clear(); }
    }, 15_000);
    timer.unref?.();
    console.log(JSON.stringify({
      evt: "match_end", matchId: match.matchId, reason,
      durationMs: payload.durationMs, totalRounds: match.totalRounds,
      winner: ranking[0]?.name ?? null,
      ranking: ranking.map((r) => `${r.rank}.${r.name}:${r.points}`),
    }));
    this.broadcastLobby();
  }

  private forfeitSeat(session: Session, seat: number, reason: string): void {
    const match = this.activeMatch;
    if (!match || match.ended) return;
    match.forfeitedSeats.add(seat);
    const ev = match.sim.forfeitSeat(seat, reason);
    if (ev) this.addEvents(match, [ev]);
    if (match.phase === "preparing") {
      this.afterPreparingForfeit(match);
      return;
    }
    // 倒计时 / 对局中 / 局间：断线或离开立即判负整场；若正在 playing 先结算本局部分结果
    if (match.phase === "playing") {
      const partialReason: EndReason = "forfeit";
      const entries = match.sim.ranking(partialReason);
      if (entries.length > 0) this.recordRound(match, partialReason, false);
    }
    const remaining = match.players.filter((p) => !match.forfeitedSeats.has(p.seat));
    if (remaining.length === 0) {
      this.cancelMatch(match, "all_forfeited");
      return;
    }
    this.finishMatchFinal(match, "forfeit");
  }

  private afterPreparingForfeit(match: ActiveMatch): void {
    if (this.activeMatch !== match || match.ended) return;
    const end = match.sim.getEnd();
    if (end.ended) {
      this.cancelMatch(match, "not_enough_players");
      return;
    }
    this.maybeBeginCountdown(match);
  }

  private cancelMatch(match: ActiveMatch, reason: "not_enough_players" | "all_forfeited" | "ready_timeout"): void {
    this.lastAuditBySeat.clear();
    if (this.activeMatch !== match) return;
    match.ended = true;
    this.activeMatch = null;
    const cancelMsg: Record<string, unknown> = { type: "match_canceled", matchId: match.matchId, reason };
    const requeued: Session[] = [];
    if (reason === "not_enough_players" || reason === "ready_timeout") {
      for (let seat = 0; seat < match.seatKeys.length; seat++) {
        const s = this.sessions.get(match.seatKeys[seat]!);
        if (!s || s.state !== "in_match" || s.matchSeat !== seat) continue;
        if (match.forfeitedSeats.has(seat) || this.queue.length >= RULES.maxPlayers) {
          this.resetToIdle(s);
          continue;
        }
        s.state = "queued";
        s.matchSeat = undefined;
        s.startDelivered = false;
        s.readyCheckDelivered = false;
        s.joinedAt = Date.now();
        s.lastEventSeq = 0;
        s.lastWallsVersion = 0;
        s.lastRoundDelivered = 0;
        s.pendingResult = null;
        s.pendingNotice = null;
        this.queue.push(s);
        requeued.push(s);
      }
    }
    for (let seat = 0; seat < match.seatKeys.length; seat++) {
      const s = this.sessions.get(match.seatKeys[seat]!);
      if (!s || s.state !== "in_match") continue;
      this.resetToIdle(s);
      if (s.kind === "ws") s.send(cancelMsg);
      else s.pendingNotice = cancelMsg;
    }
    for (const s of requeued) {
      if (s.kind === "ws") {
        s.send(cancelMsg);
        s.send(this.buildQueued(s));
      } else {
        s.pendingNotice = cancelMsg;
      }
    }
    for (const conn of this.spectators) {
      conn.send(cancelMsg);
      conn.matchId = null;
      conn.lastEventSeq = 0;
    }
    console.log(JSON.stringify({ evt: "match_canceled", matchId: match.matchId, reason }));
    this.broadcastLobby();
  }

  private broadcastState(match: ActiveMatch): void {
    if (this.activeMatch !== match || match.ended) return;
    for (let seat = 0; seat < match.seatKeys.length; seat++) {
      const s = this.sessions.get(match.seatKeys[seat]!);
      if (!s || s.kind !== "ws" || s.state !== "in_match" || s.matchSeat !== seat) continue;
      s.send(this.buildState(s, match));
    }
    for (const conn of this.spectators) conn.send(this.buildSpectateState(conn, match));
  }

  private buildLobby(): Record<string, unknown> {
    const now = Date.now();
    const lanUrls = this.lanBaseUrls();
    const base = lanUrls[0] ?? null;
    return {
      type: "lobby",
      lanUrls,
      mcpUrl: base ? `${base}/mcp` : null,
      wsUrl: base ? `${base.replace(/^http/, "ws")}/ws` : null,
      queue: this.queue.map((s) => ({
        name: s.name ?? "", model: s.model ?? "", color: s.color ?? COLORS[0],
        waitMs: Math.max(0, now - (s.joinedAt ?? now)),
      })),
      size: this.queue.length,
      maxPlayers: RULES.maxPlayers,
      canStart: !this.activeMatch && this.queue.length >= RULES.minPlayers,
      active: this.activeMatch
        ? { matchId: this.activeMatch.matchId, phase: this.activeMatch.phase, round: this.activeMatch.round, totalRounds: this.activeMatch.totalRounds }
        : null,
    };
  }

  private broadcastLobby(): void {
    if (this.spectators.size === 0) return;
    const lobby = this.buildLobby();
    for (const conn of this.spectators) conn.send(lobby);
  }

  debugState(): Record<string, unknown> {
    return {
      queue: this.queue.map((s) => s.name),
      active: this.activeMatch
        ? { matchId: this.activeMatch.matchId, phase: this.activeMatch.phase, round: this.activeMatch.round, totalRounds: this.activeMatch.totalRounds, tick: this.activeMatch.sim.tick }
        : null,
      spectators: this.spectators.size,
    };
  }
}

export type { Wall };
