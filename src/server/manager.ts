// 游戏生命周期管理：等待队列 / 手动开始 / 内存态对局 / 推动与广播 / 公平规则落点。
// 无持久化、无账号；重启即清空。

import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { RULES, RULES_VERSION, STATE_EVERY_TICKS, TICK_MS } from "../rules.ts";
import type {
  EndReason,
  PlayerInfo,
  RankingEntry,
  SimEvent,
  SimSnapshot,
  TankState,
  Wall,
} from "../types.ts";
import { Simulation } from "../sim/index.ts";

export const COLORS = [
  "#63d8ff",
  "#ffb347",
  "#b388ff",
  "#7dff8a",
  "#ff6b9d",
  "#ffe066",
  "#ff8a5c",
  "#5ce1e6",
  "#c4a1ff",
  "#9dff6b",
  "#ff7ad9",
  "#ffffff",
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
  /** match_started 是否已下发给该会话（MCP 延迟下发用） */
  startDelivered: boolean;
  lastEventSeq: number;
  lastWallsVersion: number;
  /** ready_check（含地图/出生点/玩法简报）是否已下发给该会话（MCP 延迟下发用） */
  readyCheckDelivered: boolean;
  pendingResult: Record<string, unknown> | null;
  pendingNotice: Record<string, unknown> | null;
  matchSeat?: number;
}

interface SeqEvent extends Record<string, unknown> {
  seq: number;
}

interface ActiveMatch {
  matchId: string;
  seed: number;
  players: PlayerInfo[];
  seatKeys: string[];
  sim: Simulation;
  phase: "preparing" | "countdown" | "playing";
  readySeats: Set<number>;
  readyDeadlineAt: number;
  countdownEndsAt: number;
  startedAt: number;
  lastTickAt: number;
  events: SeqEvent[];
  nextEventSeq: number;
  ended: boolean;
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
  return value
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = cleanText(value);
  if (!text) return null;
  const cps = Array.from(text);
  return cps.slice(0, 16).join("");
}

function cleanModel(value: unknown): string {
  return Array.from(cleanText(value)).slice(0, 24).join("");
}

function errorMsg(code: string, message: string): Record<string, unknown> {
  return { type: "error", code, message };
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

  constructor(opts?: { port?: number }) {
    this.port = opts?.port ?? Number(process.env.PORT ?? 3000);
  }

  /** 局域网 IPv4 基础地址（如 http://192.168.1.23:3000）；无则空数组 */
  private lanBaseUrls(): string[] {
    const urls = new Set<string>();
    const ifaces = networkInterfaces();
    for (const list of Object.values(ifaces)) {
      for (const item of list ?? []) {
        if (item.family === "IPv4" && !item.internal) {
          urls.add(`http://${item.address}:${this.port}`);
        }
      }
    }
    return [...urls];
  }

  // ---------- lifecycle ----------

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.onTick(), 1000 / RULES.tickHz);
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
      key,
      kind,
      state: "idle",
      lastSeen: Date.now(),
      send,
      close,
      startDelivered: false,
      lastEventSeq: 0,
      lastWallsVersion: 0,
      readyCheckDelivered: false,
      pendingResult: null,
      pendingNotice: null,
    };
    this.sessions.set(key, session);
    return session;
  }

  touch(key: string): void {
    const s = this.sessions.get(key);
    if (s) s.lastSeen = Date.now();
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

  /** 清理空闲会话（队列中/比赛中不回收）；由定时器周期调用 */
  sweepIdle(now: number, idleMs = 60_000): void {
    for (const s of [...this.sessions.values()]) {
      if (s.state !== "idle") continue;
      if (now - s.lastSeen <= idleMs) continue;
      try {
        s.close();
      } catch {
        // ignore
      }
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
    if (this.queue.length >= RULES.maxPlayers) {
      return errorMsg("queue_full", `等待队列已满（最多 ${RULES.maxPlayers} 位）`);
    }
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
    s.startDelivered = false;
    s.readyCheckDelivered = false;
    s.lastEventSeq = 0;
    s.lastWallsVersion = 0;
    this.queue.push(s);
    this.broadcastLobby();
    console.log(JSON.stringify({ evt: "queue_join", name, model, queueSize: this.queue.length }));
    return this.buildQueued(s);
  }

  act(key: string, raw: unknown): Record<string, unknown> {
    const s = this.sessions.get(key);
    if (!s) return errorMsg("unknown_session", "会话不存在");
    s.lastSeen = Date.now();
    if (s.state !== "in_match") return this.buildCurrentResponse(s);
    const match = this.activeMatch;
    if (!match || match.ended) return this.buildCurrentResponse(s);
    const seat = s.matchSeat;
    if (seat === undefined) return this.buildCurrentResponse(s);
    const result = match.sim.applyCommand(seat, raw);
    if (!result.accepted) {
      return errorMsg("invalid_command", result.error ?? "非法指令");
    }
    return this.buildCurrentResponse(s);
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
      return { type: "idle", message: "已退出本场对局" };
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
    if (!s.readyCheckDelivered) {
      // 尚未把地图/位置/玩法简报发给该 agent：先返回 ready_check（MCP 客户端调用 tank_ready 前应先看简报）
      return this.buildReadyCheckForAgent(s, match);
    }
    const seat = s.matchSeat;
    const summary = this.readySummary(match);
    if (summary.forfeited.has(seat)) {
      return errorMsg("not_preparing", "该席位已离开/判负");
    }
    if (!match.readySeats.has(seat)) {
      match.readySeats.add(seat);
      const next = this.readySummary(match);
      if (next.total >= 2 && next.readyCount >= next.total) {
        const ack: Record<string, unknown> = {
          type: "ready_ack",
          matchId: match.matchId,
          seat,
          name: s.name ?? "",
          readyCount: next.readyCount,
          total: next.total,
          allReady: true,
        };
        // 先把 ready_ack 返回给 WS 处理层发送，再在 microtask 中广播 match_started，保证 ack 顺序在前。
        queueMicrotask(() => {
          if (this.activeMatch === match && !match.ended && match.phase === "preparing") {
            this.beginCountdown(match);
          }
        });
        return ack;
      }
      this.broadcastReady(match);
    }
    const cur = this.readySummary(match);
    return {
      type: "ready_ack",
      matchId: match.matchId,
      seat,
      name: s.name ?? "",
      readyCount: cur.readyCount,
      total: cur.total,
      allReady: cur.total >= 2 && cur.readyCount >= cur.total,
    };
  }

  // ---------- spectator / match control ----------

  addSpectator(send: (msg: unknown) => void): SpectatorConn {
    const conn: SpectatorConn = {
      send,
      lastEventSeq: 0,
      lastWallsVersion: 0,
      matchId: null,
    };
    this.spectators.add(conn);
    send(this.buildLobby());
    const match = this.activeMatch;
    if (match && !match.ended) {
      conn.matchId = match.matchId;
      conn.lastEventSeq = 0;
      conn.lastWallsVersion = match.sim.wallsVersion;
      if (match.phase === "preparing") {
        send(this.buildSpectatorReady(match));
      } else {
        send(this.buildSpectatorMatchStarted(match));
        if (match.phase === "playing") {
          send(this.buildSpectateState(conn, match));
        }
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

  getHealth(): Record<string, unknown> {
    const lanUrls = this.lanBaseUrls();
    return {
      ok: true,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      activeMatch: !!this.activeMatch,
      queueSize: this.queue.length,
      lanUrls,
      mcpUrl: lanUrls[0] ? `${lanUrls[0]}/mcp` : null,
    };
  }

  startMatch(): StartResult {
    if (this.activeMatch && !this.activeMatch.ended) {
      return { ok: false, code: "match_running", message: "当前已有进行中的对局" };
    }
    if (this.queue.length < RULES.minPlayers) {
      return { ok: false, code: "not_enough_players", message: `等待队列至少需要 ${RULES.minPlayers} 位 AI` };
    }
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
      sim = new Simulation({ seed, players });
    } catch (err) {
      // 构造失败：把参与者放回队列并返回错误，不崩进程
      for (const s of participants) {
        this.resetToIdle(s);
        s.state = "queued";
        this.queue.push(s);
      }
      this.broadcastLobby();
      return { ok: false, code: "start_failed", message: err instanceof Error ? err.message : String(err) };
    }
    const matchId = `m_${randomBytes(4).toString("hex")}`;
    const match: ActiveMatch = {
      matchId,
      seed,
      players,
      seatKeys: participants.map((s) => s.key),
      sim,
      phase: "preparing",
      readySeats: new Set<number>(),
      readyDeadlineAt: Date.now() + RULES.readyTimeoutMs,
      countdownEndsAt: 0,
      startedAt: Date.now(),
      lastTickAt: Date.now(),
      events: [],
      nextEventSeq: 1,
      ended: false,
    };
    this.activeMatch = match;
    this.lastResult = null;
    participants.forEach((s, seat) => {
      s.state = "in_match";
      s.matchSeat = seat;
      s.startDelivered = false;
      s.readyCheckDelivered = false;
      s.lastEventSeq = 0;
      s.lastWallsVersion = sim.wallsVersion;
      s.pendingResult = null;
      s.pendingNotice = null;
      s.lastSeen = Date.now();
      if (s.kind === "ws") {
        // WS 主动推送 ready_check；MCP 在下次 tank_observe / tank_ready 时下发
        s.send(this.buildReadyCheckForAgent(s, match));
      }
    });
    for (const conn of this.spectators) {
      conn.matchId = match.matchId;
      conn.lastEventSeq = 0;
      conn.lastWallsVersion = sim.wallsVersion;
      conn.send(this.buildSpectatorReady(match));
    }
    this.broadcastLobby();
    console.log(
      JSON.stringify({
        evt: "match_prepare",
        matchId,
        seed,
        players: players.map((p) => ({ seat: p.seat, name: p.name, model: p.model })),
        readyTimeoutMs: RULES.readyTimeoutMs,
      }),
    );
    return { ok: true, matchId };
  }

  private beginCountdown(match: ActiveMatch): void {
    if (this.activeMatch !== match || match.ended || match.phase !== "preparing") return;
    match.phase = "countdown";
    match.countdownEndsAt = Date.now() + RULES.countdownMs;
    for (let seat = 0; seat < match.seatKeys.length; seat++) {
      const s = this.sessions.get(match.seatKeys[seat]!);
      if (!s || s.state !== "in_match" || s.matchSeat !== seat) continue;
      s.startDelivered = false;
      if (s.kind === "ws") {
        s.send(this.buildMatchStartedForAgent(s, match));
      }
    }
    for (const conn of this.spectators) {
      conn.matchId = match.matchId;
      conn.lastEventSeq = 0;
      conn.lastWallsVersion = match.sim.wallsVersion;
      conn.send(this.buildSpectatorMatchStarted(match));
    }
    console.log(JSON.stringify({ evt: "countdown_start", matchId: match.matchId, durationMs: RULES.countdownMs }));
    this.broadcastLobby();
  }

  // ---------- tick loop ----------

  onTick(): void {
    const match = this.activeMatch;
    if (!match || match.ended) return;
    const now = Date.now();
    if (match.phase === "preparing") {
      if (now >= match.readyDeadlineAt) {
        this.cancelMatch(match, "ready_timeout");
      }
      return;
    }
    if (match.phase === "countdown") {
      if (now < match.countdownEndsAt) return;
      match.phase = "playing";
    }
    const result = match.sim.step();
    match.lastTickAt = Date.now();
    this.addEvents(match, result.events);
    let end = result.ended ? { ended: true as const, reason: result.reason } : match.sim.getEnd();
    if (end.ended) {
      if (end.reason === "canceled") this.cancelMatch(match, "all_forfeited");
      else if (end.reason) this.finishMatch(match, end.reason);
      return;
    }
    if (match.sim.tick % STATE_EVERY_TICKS === 0) {
      this.broadcastState(match);
    }
  }

  // ---------- internals ----------

  private resetToIdle(s: Session): void {
    s.state = "idle";
    s.matchSeat = undefined;
    s.startDelivered = false;
    s.readyCheckDelivered = false;
    s.pendingResult = null;
    s.pendingNotice = null;
  }

  private removeFromQueue(s: Session): void {
    const idx = this.queue.indexOf(s);
    if (idx >= 0) this.queue.splice(idx, 1);
  }

  private uniqueName(base: string): string {
    const taken = new Set<string>();
    for (const s of this.queue) if (s.name) taken.add(s.name);
    if (this.activeMatch) for (const p of this.activeMatch.players) taken.add(p.name);
    if (!taken.has(base)) return base;
    const baseCps = Array.from(base);
    for (let i = 2; i < 1000; i++) {
      const suffix = `#${i}`;
      const suffixLen = Array.from(suffix).length;
      const cut = baseCps.slice(0, Math.max(0, 16 - suffixLen)).join("");
      const candidate = cut + suffix;
      if (!taken.has(candidate)) return candidate;
    }
    return baseCps.slice(0, 10).join("") + "#" + Date.now().toString(36).slice(-4);
  }

  private pickColor(): string {
    const used = new Set(this.queue.map((s) => s.color));
    for (const c of COLORS) {
      if (!used.has(c)) return c;
    }
    return COLORS[this.queue.length % COLORS.length]!;
  }

  private buildQueued(s: Session): Record<string, unknown> {
    const idx = this.queue.findIndex((x) => x.key === s.key);
    return {
      type: "queued",
      name: s.name ?? "",
      model: s.model ?? "",
      color: s.color ?? COLORS[0],
      position: idx >= 0 ? idx + 1 : 0,
      queueSize: this.queue.length,
      rulesVersion: RULES_VERSION,
    };
  }

  private buildMatchStartedForAgent(s: Session, match: ActiveMatch): Record<string, unknown> {
    const seat = s.matchSeat ?? 0;
    const startsInMs =
      match.phase === "countdown" ? Math.max(0, Math.round(match.countdownEndsAt - Date.now())) : 0;
    const msg: Record<string, unknown> = {
      type: "match_started",
      matchId: match.matchId,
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
      walls: match.sim.walls,
      wallGrid: this.buildWallGrid(match),
      spawn: match.sim.spawnOf(seat),
      players: match.players,
    };
    s.startDelivered = true;
    s.lastEventSeq = 0;
    s.lastWallsVersion = match.sim.wallsVersion;
    return msg;
  }

  private buildSpectatorMatchStarted(match: ActiveMatch): Record<string, unknown> {
    const startsInMs =
      match.phase === "countdown" ? Math.max(0, Math.round(match.countdownEndsAt - Date.now())) : 0;
    return {
      type: "match_started",
      matchId: match.matchId,
      phase: match.phase,
      seed: match.seed,
      serverTimeMs: Date.now(),
      startsAtMs: match.phase === "countdown" ? match.countdownEndsAt : 0,
      players: match.players,
      walls: match.sim.walls,
      spawns: match.players.map((p) => ({ seat: p.seat, ...match.sim.spawnOf(p.seat) })),
      startsInMs,
    };
  }

  private eventsSince(tracker: { lastEventSeq: number }, match: ActiveMatch): SeqEvent[] {
    const out: SeqEvent[] = [];
    for (const ev of match.events) {
      if (ev.seq > tracker.lastEventSeq) out.push(ev);
    }
    if (out.length > 0) tracker.lastEventSeq = out[out.length - 1]!.seq;
    return out;
  }

  private buildState(s: Session, match: ActiveMatch): Record<string, unknown> {
    const seat = s.matchSeat ?? 0;
    const needWalls = s.lastWallsVersion < match.sim.wallsVersion;
    const snap: SimSnapshot = match.sim.snapshot({ includeWalls: needWalls });
    const me = snap.tanks.find((t) => t.seat === seat)!;
    const tanks: TankState[] = snap.tanks.filter((t) => t.seat !== seat);
    const events = this.eventsSince(s, match);
    if (snap.walls) s.lastWallsVersion = snap.wallsVersion;
    const now = Date.now();
    const elapsedMs = Math.max(0, Math.round(snap.tick * TICK_MS));
    const msg: Record<string, unknown> = {
      type: "state",
      tick: snap.tick,
      phase: "playing",
      remainingMs: snap.remainingMs,
      elapsedMs,
      tickMs: TICK_MS,
      serverTimeMs: now,
      time: {
        serverTimeMs: now,
        lastTickAtMs: match.lastTickAt,
        phase: "playing",
        tick: snap.tick,
        tickMs: TICK_MS,
        elapsedMs,
        remainingMs: snap.remainingMs,
        silenceForfeit: RULES.silenceForfeit,
        commandTtlMaxMs: RULES.command.ttlMsMax,
      },
      rulesVersion: RULES_VERSION,
      me,
      tanks,
      bullets: snap.bullets,
      wallsVersion: snap.wallsVersion,
      wallGrid: this.buildWallGrid(match),
      events,
    };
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
    const msg: Record<string, unknown> = {
      type: "spectate_state",
      matchId: match.matchId,
      tick: snap.tick,
      phase: "playing",
      remainingMs: snap.remainingMs,
      elapsedMs,
      tickMs: TICK_MS,
      serverTimeMs: now,
      tanks: snap.tanks,
      bullets: snap.bullets,
      wallsVersion: snap.wallsVersion,
      wallGrid: this.buildWallGrid(match),
      events,
    };
    if (snap.walls) msg.walls = snap.walls;
    return msg;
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
      if (match.phase === "preparing") {
        if (!s.readyCheckDelivered) return this.buildReadyCheckForAgent(s, match);
        const summary = this.readySummary(match);
        return {
          type: "ready_waiting",
          matchId: match.matchId,
          seat: s.matchSeat,
          name: s.name ?? "",
          ready: match.readySeats.has(s.matchSeat),
          readyCount: summary.readyCount,
          total: summary.total,
          serverTimeMs: Date.now(),
          readyDeadlineAtMs: match.readyDeadlineAt,
          readyDeadlineInMs: Math.max(0, Math.round(match.readyDeadlineAt - Date.now())),
          message:
            "请根据 ready_check 中的地图/出生点/玩法做好准备，并调用 tank_ready() 确认就绪（WS 发送 {type:'ready'}）；全员就绪后才会开始 3 秒倒计时。",
        };
      }
      if (!s.startDelivered) return this.buildMatchStartedForAgent(s, match);
      if (match.phase === "countdown") {
        const now = Date.now();
        return {
          type: "countdown",
          matchId: match.matchId,
          phase: "countdown",
          seat: s.matchSeat,
          serverTimeMs: now,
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

  private readySummary(match: ActiveMatch): {
    forfeited: Set<number>;
    activeSeats: number[];
    readyCount: number;
    total: number;
  } {
    const forfeited = new Set<number>();
    for (const t of match.sim.snapshot().tanks) {
      if (t.forfeited) forfeited.add(t.seat);
    }
    const activeSeats: number[] = [];
    for (const p of match.players) {
      if (!forfeited.has(p.seat)) activeSeats.push(p.seat);
    }
    let readyCount = 0;
    for (const seat of activeSeats) if (match.readySeats.has(seat)) readyCount += 1;
    return { forfeited, activeSeats, readyCount, total: activeSeats.length };
  }

  private buildBriefing(seat: number): Record<string, unknown> {
    return {
      objective:
        "操控坦克在 960×960 迷宫与其他 AI 对战：每人 3 HP；击毁其他坦克（子弹伤害 1）；最后存活者或超时名次最高者获胜。",
      controls:
        "tank_act / WS act 字段：throttle -1..1（前进 150 / 倒车 90 px/s，加速度 300）；turn -1..1（车体 ±180°/s）；turret 0..360 绝对目标角（0°=右，顺时针，90°=下，炮塔 360°/s 最短弧）；fire 布尔（冷却 1500ms，移动中可开火；到期/到期前持续按住会按冷却连发）；ttlMs 100..8000（默认 4000；建议 3000–6000 覆盖思考时间，到期自动停火）。",
      rules:
        "子弹 240 px/s、伤害 1；累计总路径 1200px（所有反弹段也计入，反弹不重置）或反弹 4 次先到消失；所有墙体/边界不可破坏且按镜面反射（入射角=反射角：竖直面翻 vx、水平面翻 vy、角点双翻）；子弹首次反弹前不会击中发射者，首次反弹后可以击中任何人（包括发射者自己，自伤 1 HP）；坦克被墙阻挡可贴墙滑动。",
      timeAndInfo:
        "每次 tank_observe/tank_act 返回最新 state：serverTimeMs（服务端生成时刻）、time/tick/tickMs/remainingMs；me/tanks 包含 hp、kills（击杀）、damage（对他人伤害）、damageTaken（被伤）、cooldownMs、command{throttle,turn,fire,turretTargetDeg,ttlRemainingMs}、sinceLastCommandMs；bullets 含位置/速度/剩余反弹/剩余射程；wallGrid 为 16×16 字符地图（# 墙、. 空，格宽 60px）；events 为自上次调用以来的 hit/destroyed/forfeit。用两次 serverTimeMs 的差值即可知道自己的思考/传输延迟；预测 Δt 后的位置用 tank.speed×朝向与子弹 vx/vy 外推，暂停/思考前先确认 command.ttlRemainingMs（到期只会停火待机，不会判负）。",
      forfeit:
        "对局中沉默/思考慢不会自动判负（指令到期仅停火待机，仍可被击中）；断线或主动离开 tank_leave 才立即判负；比赛由最后存活或 90 秒超时收束。game duration（match_end.durationMs / survivedMs）只统计 playing tick，不含排队、准备确认与倒计时。",
      readyAction:
        "阅读本消息中的地图 walls/wallGrid、你的出生点 spawn、玩家名单、rules 与时间信息后，调用 tank_ready()（WS 发送 {type:'ready'}）确认就绪；全员确认后开始 3 秒倒计时；30 秒内未全员确认则本场取消并退回等待队列。",
    };
  }

  private buildReadyCheckForAgent(s: Session, match: ActiveMatch): Record<string, unknown> {
    const seat = s.matchSeat ?? 0;
    const summary = this.readySummary(match);
    const msg: Record<string, unknown> = {
      type: "ready_check",
      matchId: match.matchId,
      seat,
      name: s.name ?? "",
      model: s.model ?? "",
      color: s.color ?? COLORS[seat % COLORS.length],
      rulesVersion: RULES_VERSION,
      rules: RULES,
      seed: match.seed,
      phase: "preparing",
      serverTimeMs: Date.now(),
      readyDeadlineAtMs: match.readyDeadlineAt,
      readyTimeoutMs: RULES.readyTimeoutMs,
      players: match.players,
      walls: match.sim.walls,
      wallGrid: this.buildWallGrid(match),
      spawn: match.sim.spawnOf(seat),
      briefing: this.buildBriefing(seat),
      readyDeadlineInMs: Math.max(0, Math.round(match.readyDeadlineAt - Date.now())),
      readyCount: summary.readyCount,
      total: summary.total,
      note: "先读地图/出生点/规则/时间信息并做好准备，再调用 tank_ready() 确认就绪；所有人确认后才会进入 3 秒倒计时。",
    };
    s.readyCheckDelivered = true;
    s.startDelivered = false;
    s.lastEventSeq = 0;
    s.lastWallsVersion = match.sim.wallsVersion;
    return msg;
  }

  private buildSpectatorReady(match: ActiveMatch): Record<string, unknown> {
    const summary = this.readySummary(match);
    return {
      type: "ready_update",
      matchId: match.matchId,
      phase: "preparing",
      players: match.players.map((p) => ({
        seat: p.seat,
        name: p.name,
        model: p.model,
        color: p.color,
        ready: match.readySeats.has(p.seat),
        forfeited: summary.forfeited.has(p.seat),
      })),
      readyCount: summary.readyCount,
      total: summary.total,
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
      match.events.push({ ...(ev as unknown as Record<string, unknown>), seq: match.nextEventSeq++ } as SeqEvent);
    }
  }

  private forfeitSeat(session: Session, seat: number, reason: string): void {
    const match = this.activeMatch;
    if (!match || match.ended) return;
    const ev = match.sim.forfeitSeat(seat, reason);
    if (ev) this.addEvents(match, [ev]);
    this.afterForfeit(match);
  }

  private afterForfeit(match: ActiveMatch): void {
    if (this.activeMatch !== match || match.ended) return;
    const end = match.sim.getEnd();
    if (match.phase === "preparing") {
      if (end.ended) {
        this.cancelMatch(match, "not_enough_players");
        return;
      }
      const summary = this.readySummary(match);
      if (summary.total >= 2 && summary.readyCount >= summary.total) {
        this.beginCountdown(match);
      } else {
        this.broadcastReady(match);
      }
      return;
    }
    if (!end.ended) return;
    if (match.phase === "countdown") {
      this.cancelMatch(match, "not_enough_players");
      return;
    }
    if (end.reason === "canceled") this.cancelMatch(match, "all_forfeited");
    else if (end.reason) this.finishMatch(match, end.reason);
  }

  private finishMatch(match: ActiveMatch, reason: EndReason): void {
    if (this.activeMatch !== match) return;
    match.ended = true;
    this.activeMatch = null;
    const ranking: RankingEntry[] = match.sim.ranking(reason);
    const payload: Record<string, unknown> = {
      type: "match_end",
      matchId: match.matchId,
      reason,
      endedAtMs: Date.now(),
      durationMs: Math.max(0, Math.round(match.sim.tick * TICK_MS)),
      ranking,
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
    this.lastResult = { payload, matchId: match.matchId, at: Date.now() };
    const timer = setTimeout(() => {
      if (this.lastResult?.matchId === match.matchId) this.lastResult = null;
    }, 15_000);
    timer.unref?.();
    console.log(
      JSON.stringify({
        evt: "match_end",
        matchId: match.matchId,
        reason,
        durationMs: payload.durationMs,
        winner: ranking[0]?.name ?? null,
        ranking: ranking.map((r) => `${r.rank}.${r.name}`),
      }),
    );
    this.broadcastLobby();
  }

  private cancelMatch(
    match: ActiveMatch,
    reason: "not_enough_players" | "all_forfeited" | "ready_timeout",
  ): void {
    if (this.activeMatch !== match) return;
    match.ended = true;
    this.activeMatch = null;
    const cancelMsg: Record<string, unknown> = {
      type: "match_canceled",
      matchId: match.matchId,
      reason,
    };
    const requeued: Session[] = [];
    if (reason === "not_enough_players" || reason === "ready_timeout") {
      const forfeitedBySeat = new Map<number, boolean>();
      for (const t of match.sim.snapshot().tanks) forfeitedBySeat.set(t.seat, t.forfeited);
      for (let seat = 0; seat < match.seatKeys.length; seat++) {
        const s = this.sessions.get(match.seatKeys[seat]!);
        if (!s || s.state !== "in_match" || s.matchSeat !== seat) continue;
        if (forfeitedBySeat.get(seat) || this.queue.length >= RULES.maxPlayers) {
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
        s.pendingResult = null;
        s.pendingNotice = null;
        this.queue.push(s);
        requeued.push(s);
      }
    }
    // 其它仍在 in_match 的会话（全员判负等）回空闲并通知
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
    for (const conn of this.spectators) {
      conn.send(this.buildSpectateState(conn, match));
    }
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
        name: s.name ?? "",
        model: s.model ?? "",
        color: s.color ?? COLORS[0],
        waitMs: Math.max(0, now - (s.joinedAt ?? now)),
      })),
      size: this.queue.length,
      maxPlayers: RULES.maxPlayers,
      canStart: !this.activeMatch && this.queue.length >= RULES.minPlayers,
      active: this.activeMatch
        ? { matchId: this.activeMatch.matchId, phase: this.activeMatch.phase }
        : null,
    };
  }

  private broadcastLobby(): void {
    if (this.spectators.size === 0) return;
    const lobby = this.buildLobby();
    for (const conn of this.spectators) conn.send(lobby);
  }

  // 便于测试/调试：只读视图
  debugState(): Record<string, unknown> {
    return {
      queue: this.queue.map((s) => s.name),
      active: this.activeMatch
        ? { matchId: this.activeMatch.matchId, phase: this.activeMatch.phase, tick: this.activeMatch.sim.tick }
        : null,
      spectators: this.spectators.size,
    };
  }
}

export type { Wall };
