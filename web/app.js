// LLM TANK ARENA — spectator controller.
// WebSocket protocol (docs/ENGINEERING.md §2.4), lobby/countdown/playing/result UI.

import { ArenaRenderer, safeColor } from './arena.js';
import { SoundFX } from './audio.js';

const MAX_PLAYERS = 12;
const MIN_PLAYERS = 2;
const ROUND_MS = 180000;
const MAX_HP = 3;
const RECONNECT_MS = 1500;
const RESULT_MS = 8000;
const PALETTE = [
  '#63d8ff', '#ffb347', '#b388ff', '#7dff8a', '#ff6b9d', '#ffe066',
  '#ff8a5c', '#5ce1e6', '#c4a1ff', '#9dff6b', '#ff7ad9', '#ffffff',
];

const $ = (id) => document.getElementById(id);
const els = {
  connPill: $('connPill'),
  connText: $('connText'),
  muteBtn: $('muteBtn'),
  muteLabel: $('muteLabel'),
  arena: $('arena'),
  stageHud: $('stageHud'),
  hudMatch: $('hudMatch'),
  hudTime: $('hudTime'),
  hudAlive: $('hudAlive'),
  hudAliveTotal: $('hudAliveTotal'),
  killBanner: $('killBanner'),
  readyOverlay: $('readyOverlay'),
  readySub: $('readySub'),
  readyList: $('readyList'),
  countdownOverlay: $('countdownOverlay'),
  countdownDigits: $('countdownDigits'),
  rosterChips: $('rosterChips'),
  resultOverlay: $('resultOverlay'),
  roundBreak: $('roundBreak'),
  rbTitle: $('rbTitle'),
  rbRank: $('rbRank'),
  rbPreview: $('rbPreview'),
  rbPlan: $('rbPlan'),
  rbHint: $('rbHint'),
  resultReason: $('resultReason'),
  resultDuration: $('resultDuration'),
  winnerSpot: $('winnerSpot'),
  rankingList: $('rankingList'),
  resultProgress: $('resultProgress'),
  cancelBanner: $('cancelBanner'),
  cancelText: $('cancelText'),
  stageMeta: $('stageMeta'),
  lobbyPanel: $('lobbyPanel'),
  queueCount: $('queueCount'),
  queuePips: $('queuePips'),
  queueList: $('queueList'),
  queueEmpty: $('queueEmpty'),
  startBtn: $('startBtn'),
  mcpEndpoint: $('mcpEndpoint'),
  wsEndpoint: $('wsEndpoint'),
  battlePanel: $('battlePanel'),
  scoreboard: $('scoreboard'),
  feed: $('feed'),
  feedCount: $('feedCount'),
  toastStack: $('toastStack'),
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const asNum = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const asStr = (v, d = '') => (typeof v === 'string' ? v : d);
const asArr = (v) => (Array.isArray(v) ? v : []);
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function pad2(n) { return n < 10 ? '0' + n : String(n); }
function formatClock(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}
function formatWait(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}
function formatSurvived(ms) {
  const v = Math.max(0, asNum(ms, 0));
  if (v < 60000) return `${(v / 1000).toFixed(1)}s`;
  const total = v / 1000;
  const m = Math.floor(total / 60);
  const s = total - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}
function reasonLabel(reason) {
  switch (reason) {
    case 'last_alive': return '淘汰赛获胜';
    case 'timeout': return '时间到';
    case 'forfeit': return '对手失联判负';
    default: return asStr(reason, '对局结束');
  }
}
function cancelLabel(reason) {
  switch (reason) {
    case 'not_enough_players': return '人数不足（剩余不足 2 位）';
    case 'ready_timeout': return '准备超时（有 AI 未确认就绪）';
    case 'all_forfeited': return '全员失联判负';
    default: return asStr(reason, '未知原因');
  }
}
function forfeitReasonText(reason) {
  switch (reason) {
    case 'silence': return '15 秒无指令';
    case 'disconnect': return '连接断开';
    case 'leave': return '主动离开';
    default: return reason ? asStr(reason, '') : '';
  }
}
function sanitizeWallsClient(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const w of raw) {
    if (!w || typeof w !== 'object') continue;
    const x = asNum(w.x, NaN);
    const y = asNum(w.y, NaN);
    const ww = asNum(w.w, 60);
    const hh = asNum(w.h, 60);
    if (!Number.isFinite(x) || !Number.isFinite(y) || ww <= 0 || hh <= 0) continue;
    const type = w.type === 'brick' ? 'brick' : 'steel';
    const hp = asNum(w.hp, type === 'brick' ? 2 : -1);
    // 钢墙/不可破坏墙 hp=-1：只有砖墙 hp<=0 才视为已破坏；钢墙必须保留渲染
    if (type === 'brick' && hp <= 0) continue;
    out.push({ x, y, w: ww, h: hh, type, hp });
  }
  return out;
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}
function setText(node, text) {
  if (!node) return;
  const s = String(text);
  if (node.textContent !== s) node.textContent = s;
}
function fallbackColor(seat) {
  const i = ((Math.trunc(asNum(seat, 0)) % PALETTE.length) + PALETTE.length) % PALETTE.length;
  return PALETTE[i];
}

// ---------------------------------------------------------------------------
// sound + mute
// ---------------------------------------------------------------------------
const sound = new SoundFX();
let muted = false;
try { muted = localStorage.getItem('llm-tank-arena-muted') === '1'; } catch { /* ignore */ }
sound.setMuted(muted);

function updateMuteUI() {
  els.muteBtn.classList.toggle('is-muted', muted);
  els.muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
  setText(els.muteLabel, muted ? '已静音' : '音效 开');
  els.muteBtn.title = muted ? '取消静音' : '静音';
}
function unlockAudio() {
  try { sound.unlock(); } catch { /* ignore */ }
}
els.muteBtn.addEventListener('click', () => {
  muted = !muted;
  try { localStorage.setItem('llm-tank-arena-muted', muted ? '1' : '0'); } catch { /* ignore */ }
  unlockAudio();
  sound.setMuted(muted);
  updateMuteUI();
});
window.addEventListener('pointerdown', unlockAudio, { passive: true });
window.addEventListener('keydown', unlockAudio);

// ---------------------------------------------------------------------------
// view state
// ---------------------------------------------------------------------------
const view = {
  phase: 'lobby', // lobby | countdown | playing | result
  queue: [],
  queueAt: 0,
  queueSize: 0,
  canStart: false,
  active: null,
  lobby: null,
  match: null,
  result: null,
  countdownEndsAt: 0,
  countdownLastDigit: null,
  countdownDone: false,
  serverRemainingMs: ROUND_MS,
  remainingAt: 0,
  lastStateAt: 0,
  lastTick: -1,
  suppressInitialShots: false,
  startPendingUntil: 0,
  ws: null,
  connected: false,
  reconnectTimer: null,
  resultTimer: null,
  cancelTimer: null,
  goTimer: null,
  killTimer: null,
  lastEventSeq: -Infinity,
  feedEntries: [],
  scoreRows: new Map(),
  scoreOrder: '',
  queueCards: [],
  queueSignature: '',
  queuePips: [],
  mcpUrl: '',
  wsUrl: '',
};

const renderer = new ArenaRenderer(els.arena, {
  onShoot() { sound.shoot(); },
  onBounce() { sound.bounce(); },
  onBrickDamage() { sound.brickHit(); },
});

// ---------------------------------------------------------------------------
// seat metadata
// ---------------------------------------------------------------------------
function getSeatInfo(seat) {
  const s = asNum(seat, -1);
  if (view.match) {
    const p = view.match.playersBySeat.get(s);
    if (p) return p;
  }
  return { seat: s, name: `Tank ${s}`, model: '', color: fallbackColor(s) };
}
function nameFor(seat) {
  return getSeatInfo(seat).name || `Tank ${asNum(seat, 0)}`;
}
function colorFor(seat) {
  return getSeatInfo(seat).color || fallbackColor(seat);
}

// ---------------------------------------------------------------------------
// connection
// ---------------------------------------------------------------------------
function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/ws/spectate`;
}
function setConnStatus(status) {
  if (els.connPill.dataset.status === status) return;
  els.connPill.dataset.status = status;
  els.connPill.classList.remove('is-connecting', 'is-online', 'is-offline');
  els.connPill.classList.add(status);
  if (status === 'is-online') setText(els.connText, '实时在线');
  else if (status === 'is-offline') setText(els.connText, '重连中…');
  else setText(els.connText, '连接中');
}
function scheduleReconnect() {
  if (view.reconnectTimer) return;
  view.reconnectTimer = setTimeout(() => {
    view.reconnectTimer = null;
    connect();
  }, RECONNECT_MS);
}
function connect() {
  if (view.reconnectTimer) {
    clearTimeout(view.reconnectTimer);
    view.reconnectTimer = null;
  }
  let socket;
  try {
    socket = new WebSocket(wsUrl());
  } catch {
    setConnStatus('is-offline');
    scheduleReconnect();
    return;
  }
  view.ws = socket;
  setConnStatus('is-connecting');
  socket.onopen = () => {
    if (view.ws !== socket) return;
    view.connected = true;
    setConnStatus('is-online');
  };
  socket.onmessage = (ev) => {
    if (view.ws !== socket) return;
    handleRaw(ev.data);
  };
  socket.onclose = () => {
    if (view.ws !== socket) return;
    view.ws = null;
    view.connected = false;
    setConnStatus('is-offline');
    resetOnDisconnect();
    scheduleReconnect();
  };
  socket.onerror = () => {
    if (view.ws !== socket) return;
    setConnStatus('is-offline');
    try { socket.close(); } catch { /* ignore */ }
  };
}
function send(payload) {
  const socket = view.ws;
  if (!socket || socket.readyState !== 1) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function handleRaw(data) {
  let msg;
  try {
    msg = JSON.parse(typeof data === 'string' ? data : String(data));
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
  const type = asStr(msg.type, '');
  try {
    switch (type) {
      case 'lobby': onLobby(msg); break;
      case 'ready_update': onReadyUpdate(msg); break;
      case 'match_started': onMatchStarted(msg); break;
      case 'round_end': onRoundEnd(msg); break;
      case 'intermission': onIntermission(msg); break;
      case 'intermission_update': onIntermissionUpdate(msg); break;
      case 'spectate_state': onSpectateState(msg); break;
      case 'match_end': onMatchEnd(msg); break;
      case 'match_canceled': onMatchCanceled(msg); break;
      case 'error': onError(msg); break;
      default: break; // welcome / idle / unknown: tolerate
    }
  } catch (err) {
    if (!handleRaw._warned) {
      handleRaw._warned = true;
      try { console.warn('[spectate] message error', err); } catch { /* ignore */ }
    }
  }
}

// ---------------------------------------------------------------------------
// timers + overlays
// ---------------------------------------------------------------------------
function clearGoTimer() {
  if (view.goTimer) {
    clearTimeout(view.goTimer);
    view.goTimer = null;
  }
}
function clearResultTimers() {
  if (view.resultTimer) {
    clearTimeout(view.resultTimer);
    view.resultTimer = null;
  }
  if (view.cancelTimer) {
    clearTimeout(view.cancelTimer);
    view.cancelTimer = null;
  }
  if (view.killTimer) {
    clearTimeout(view.killTimer);
    view.killTimer = null;
  }
  clearGoTimer();
}
function clearKillBanner() {
  if (view.killTimer) {
    clearTimeout(view.killTimer);
    view.killTimer = null;
  }
  els.killBanner.classList.remove('is-show');
  els.killBanner.textContent = '';
}
function hideCancelBanner() {
  els.cancelBanner.hidden = true;
  els.cancelBanner.classList.remove('is-show');
}
function hideResultOverlay() {
  els.resultOverlay.hidden = true;
  els.resultOverlay.classList.remove('is-show');
}
function showResultOverlay() {
  els.resultOverlay.hidden = false;
  els.resultOverlay.classList.remove('is-show');
  void els.resultOverlay.offsetWidth;
  els.resultOverlay.classList.add('is-show');
}

function showToast(text) {
  const t = el('div', 'toast', text);
  els.toastStack.appendChild(t);
  while (els.toastStack.children.length > 4) {
    els.toastStack.removeChild(els.toastStack.firstElementChild);
  }
  setTimeout(() => {
    t.classList.add('is-leaving');
    setTimeout(() => { if (t.parentNode) t.parentNode.removeChild(t); }, 320);
  }, 3800);
}

function showCancelBanner(label) {
  setText(els.cancelText, `比赛取消：${label}`);
  els.cancelBanner.hidden = false;
  els.cancelBanner.classList.remove('is-show');
  void els.cancelBanner.offsetWidth;
  els.cancelBanner.classList.add('is-show');
  if (view.cancelTimer) clearTimeout(view.cancelTimer);
  view.cancelTimer = setTimeout(() => {
    view.cancelTimer = null;
    hideCancelBanner();
  }, 3600);
}

function setStageMeta(text) {
  setText(els.stageMeta, text);
}

function updateStageMetaLobby() {
  if (view.phase !== 'lobby') return;
  if (view.active) {
    setStageMeta('对局进行中 · 等待下一场');
  } else if (view.queueSize >= MIN_PLAYERS && view.canStart) {
    setStageMeta(`已就绪 · ${view.queueSize} 位选手等待开战`);
  } else if (view.queueSize > 0) {
    setStageMeta(`等待 AI 加入 · 还需 ${Math.max(0, MIN_PLAYERS - view.queueSize)} 位`);
  } else {
    setStageMeta('等待 AI 加入 · 准备开赛');
  }
}

// ---------------------------------------------------------------------------
// lobby UI
// ---------------------------------------------------------------------------
function initQueuePips() {
  els.queuePips.textContent = '';
  view.queuePips = [];
  for (let i = 0; i < MAX_PLAYERS; i++) {
    const p = el('span', 'q-pip');
    els.queuePips.appendChild(p);
    view.queuePips.push(p);
  }
}
function updateQueuePips() {
  view.queuePips.forEach((p, i) => {
    const on = i < view.queueSize;
    p.classList.toggle('is-on', on);
    const q = view.queue[i];
    if (on && q) p.style.background = q.color;
    else p.style.background = '';
  });
}

function renderQueueCards() {
  els.queueList.textContent = '';
  view.queueCards = [];
  view.queue.forEach((q, idx) => {
    const card = el('div', 'queue-card');
    card.style.setProperty('--pcolor', q.color);
    card.style.animationDelay = `${Math.min(idx * 45, 420)}ms`;
    const index = el('div', 'q-index', pad2(idx + 1));
    const chip = el('div', 'q-color');
    chip.style.background = q.color;
    chip.style.boxShadow = `0 0 12px ${q.color}`;
    const main = el('div', 'q-main');
    const name = el('div', 'q-name', q.name);
    const model = el('div', 'q-model', q.model || '未标注模型');
    main.append(name, model);
    const wait = el('div', 'q-wait', formatWait(q.baseWaitMs));
    card.append(index, chip, main, wait);
    els.queueList.appendChild(card);
    view.queueCards.push({ el: card, wait, q });
  });
}

function updateQueueWaitLabels(now) {
  for (const item of view.queueCards) {
    const elapsed = Math.max(0, item.q.baseWaitMs + (now - item.q.at));
    setText(item.wait, formatWait(elapsed));
  }
}

function updateStartButton(now) {
  let label;
  let disabled;
  let ready = false;
  if (now < view.startPendingUntil) {
    label = '正在开始…';
    disabled = true;
  } else if (view.active) {
    label = '对局进行中…';
    disabled = true;
  } else if (view.queueSize < MIN_PLAYERS || !view.canStart) {
    label = '等待 AI 加入（至少 2 位）';
    disabled = true;
  } else {
    label = `开始对战 (${view.queueSize} 人)`;
    disabled = false;
    ready = true;
  }
  els.startBtn.disabled = disabled;
  els.startBtn.classList.toggle('is-ready', ready);
  setText(els.startBtn, label);
}

function updateLobbyUI(now, force) {
  const sig = view.queue.map((q) => `${q.name}|${q.model}|${q.color}|${Math.round(q.baseWaitMs)}`).join('||');
  if (force || sig !== view.queueSignature) {
    view.queueSignature = sig;
    renderQueueCards();
  }
  updateQueueWaitLabels(now);
  setText(els.queueCount, String(view.queueSize));
  updateQueuePips();
  els.queueEmpty.hidden = view.queueSize > 0;
  updateStartButton(now);
  updateStageMetaLobby();
}

// ---------------------------------------------------------------------------
// feed
// ---------------------------------------------------------------------------
function addFeed({ kind = 'system', time = 0, parts = [] } = {}) {
  const item = el('div', 'feed-item');
  item.dataset.kind = kind;
  const timeEl = el('span', 'feed-time', `+${Math.max(0, asNum(time, 0)).toFixed(1)}s`);
  const textEl = el('span', 'feed-text');
  for (const part of parts) {
    if (!part) continue;
    const span = el('span', null, part.text == null ? '' : part.text);
    if (part.color) span.style.color = part.color;
    if (part.bold) span.style.fontWeight = '700';
    if (part.muted) span.style.color = 'rgba(160,180,215,0.72)';
    textEl.appendChild(span);
  }
  item.append(timeEl, textEl);
  els.feed.prepend(item);
  view.feedEntries.unshift(item);
  while (view.feedEntries.length > 36) {
    const old = view.feedEntries.pop();
    if (old && old.parentNode) old.parentNode.removeChild(old);
  }
  setText(els.feedCount, String(view.feedEntries.length));
}
function resetFeed() {
  els.feed.textContent = '';
  view.feedEntries = [];
  setText(els.feedCount, '0');
}

function showKillBanner(bySeat, targetSeat) {
  const banner = els.killBanner;
  banner.textContent = '';
  const byValid = typeof bySeat === 'number' && Number.isFinite(bySeat) && bySeat >= 0 && bySeat !== targetSeat;
  if (byValid) {
    const a = el('span', 'kb-name', nameFor(bySeat));
    a.style.color = colorFor(bySeat);
    const word = el('span', 'kb-word', 'KILL');
    const b = el('span', 'kb-name', nameFor(targetSeat));
    b.style.color = colorFor(targetSeat);
    banner.append(a, word, b);
  } else {
    const word = el('span', 'kb-word', 'OUT');
    const b = el('span', 'kb-name', nameFor(targetSeat));
    b.style.color = colorFor(targetSeat);
    banner.append(word, b);
  }
  banner.classList.remove('is-show');
  void banner.offsetWidth;
  banner.classList.add('is-show');
  if (view.killTimer) clearTimeout(view.killTimer);
  view.killTimer = setTimeout(() => {
    view.killTimer = null;
    banner.classList.remove('is-show');
    banner.textContent = '';
  }, 1950);
}

// ---------------------------------------------------------------------------
// scoreboard
// ---------------------------------------------------------------------------
function buildScoreRow(seat) {
  const rowEl = el('div', 'score-row');
  rowEl.dataset.seat = String(seat);
  const rank = el('div', 'score-rank', '1');
  const main = el('div', 'score-main');
  const nameLine = el('div', 'score-name-line');
  const name = el('span', 'score-name', '');
  const tag = el('span', 'score-tag', '');
  tag.hidden = true;
  const model = el('span', 'score-model', '');
  nameLine.append(name, tag, model);
  const hpBar = el('div', 'hp-bar');
  const hpFill = el('i');
  hpBar.appendChild(hpFill);
  main.append(nameLine, hpBar);
  const stats = el('div', 'score-stats');
  const mkStat = (label) => {
    const wrap = el('span', 'stat');
    const l = el('span', 'stat-label', label);
    const v = el('b', 'stat-val', '0');
    wrap.append(l, v);
    return { wrap, v };
  };
  const k = mkStat('K');
  const d = mkStat('DMG');
  const h = mkStat('HP');
  stats.append(k.wrap, d.wrap, h.wrap);
  rowEl.append(rank, main, stats);
  return {
    el: rowEl, seat, rank, name, tag, model, hpFill,
    kVal: k.v, dVal: d.v, hVal: h.v,
    lastWidth: '', lastHpColor: '',
  };
}
function updateScoreRow(row, t, meta) {
  const color = safeColor(t.color || meta.color, fallbackColor(row.seat));
  if (row.lastColor !== color) {
    row.lastColor = color;
    row.el.style.setProperty('--pcolor', color);
  }
  setText(row.name, t.name || meta.name || `Tank ${row.seat}`);
  setText(row.model, t.model || meta.model || 'AI');
  const alive = t.alive !== false;
  const forfeited = !!t.forfeited;
  row.el.classList.toggle('is-out', !alive || forfeited);
  row.el.classList.toggle('is-forfeited', forfeited);
  const tagText = !alive ? (forfeited ? '失联' : 'OUT') : '';
  if (row.lastTag !== tagText) {
    row.lastTag = tagText;
    setText(row.tag, tagText);
    row.tag.hidden = tagText === '';
  }
  const pct = `${clamp((Math.max(0, Math.round(t.hp)) / MAX_HP) * 100, 0, 100)}%`;
  if (row.lastWidth !== pct) {
    row.lastWidth = pct;
    row.hpFill.style.width = pct;
  }
  const hpColor = t.hp >= 3 ? '#7dff8a' : t.hp === 2 ? '#ffe066' : '#ff6b9d';
  if (row.lastHpColor !== hpColor) {
    row.lastHpColor = hpColor;
    row.hpFill.style.background = hpColor;
  }
  setText(row.kVal, String(t.kills || 0));
  setText(row.dVal, String(t.damage || 0));
  setText(row.hVal, String(t.hp || 0));
}
function resetScoreboard() {
  els.scoreboard.textContent = '';
  view.scoreRows = new Map();
  view.scoreOrder = '';
}
function updateScoreboard() {
  if (!view.match) return;
  const tanks = renderer.getLatestTanks();
  if (!tanks.length) return;
  const sorted = [...tanks].sort((a, b) =>
    (b.kills - a.kills) || (b.hp - a.hp) || (b.damage - a.damage) || (a.seat - b.seat));
  for (const t of sorted) {
    let row = view.scoreRows.get(t.seat);
    if (!row) {
      row = buildScoreRow(t.seat);
      view.scoreRows.set(t.seat, row);
    }
    updateScoreRow(row, t, getSeatInfo(t.seat));
  }
  for (const [seat, row] of [...view.scoreRows]) {
    if (!sorted.some((t) => t.seat === seat)) {
      if (row.el.parentNode) row.el.parentNode.removeChild(row.el);
      view.scoreRows.delete(seat);
    }
  }
  const orderSig = sorted.map((t) => t.seat).join(',');
  if (orderSig !== view.scoreOrder) {
    view.scoreOrder = orderSig;
    for (const t of sorted) {
      const row = view.scoreRows.get(t.seat);
      if (row) els.scoreboard.appendChild(row.el);
    }
  }
  sorted.forEach((t, i) => {
    const row = view.scoreRows.get(t.seat);
    if (row) setText(row.rank, String(i + 1));
  });
}
function updateAliveHud() {
  const tanks = renderer.getLatestTanks();
  let alive = 0;
  for (const t of tanks) if (t.alive !== false && !t.forfeited) alive++;
  setText(els.hudAlive, String(alive));
  setText(els.hudAliveTotal, `/${tanks.length}`);
}

// ---------------------------------------------------------------------------
// protocol handlers
// ---------------------------------------------------------------------------
function onLobby(msg) {
  const now = performance.now();
  // 服务端下发局域网 MCP / WS 地址（优先于 location.host，避免显示 localhost / 127.0.0.1）
  if (typeof msg.mcpUrl === 'string' && msg.mcpUrl) view.mcpUrl = msg.mcpUrl;
  if (typeof msg.wsUrl === 'string' && msg.wsUrl) view.wsUrl = msg.wsUrl;
  if (view.mcpUrl || view.wsUrl) setEndpoints();
  const rawQueue = asArr(msg.queue);
  view.queue = rawQueue.map((q, i) => {
    if (!q || typeof q !== 'object') return null;
    return {
      name: asStr(q.name, `Agent ${i + 1}`),
      model: asStr(q.model, ''),
      color: safeColor(q.color, fallbackColor(i)),
      baseWaitMs: Math.max(0, asNum(q.waitMs, 0)),
      at: now,
    };
  }).filter(Boolean);
  view.queueAt = now;
  const parsedSize = asNum(msg.size, view.queue.length);
  view.queueSize = clamp(Math.round(parsedSize), 0, MAX_PLAYERS);
  view.canStart = msg.canStart === true;
  view.active = msg.active && typeof msg.active === 'object'
    ? { matchId: asStr(msg.active.matchId, ''), phase: asStr(msg.active.phase, '') }
    : null;
  view.lobby = { queue: view.queue, size: view.queueSize, canStart: view.canStart, active: view.active };
  if (view.canStart && !view.active) {
    // keep pending lock until the click resolves or expires naturally
  } else {
    view.startPendingUntil = 0;
  }
  if (view.phase === 'lobby' || view.phase === 'countdown') {
    updateLobbyUI(now, true);
  }
}

function onReadyUpdate(msg) {
  const now = performance.now();
  clearResultTimers();
  hideResultOverlay();
  hideCancelBanner();
  clearKillBanner();
  const matchId = asStr(msg.matchId, '');
  const rawPlayers = asArr(msg.players);
  const players = rawPlayers.map((p, i) => {
    if (!p || typeof p !== 'object') return null;
    return {
      seat: asNum(p.seat, i),
      name: asStr(p.name, `Tank ${i}`),
      model: asStr(p.model, ''),
      color: safeColor(p.color, fallbackColor(i)),
      ready: p.ready === true,
      planned: p.planned === true,
      forfeited: p.forfeited === true,
    };
  }).filter(Boolean).sort((a, b) => a.seat - b.seat);
  const readyCount = Math.max(0, Math.round(asNum(msg.readyCount, 0)));
  const total = Math.max(0, Math.round(asNum(msg.total, players.length)));
  const remainingMs = Math.max(0, asNum(msg.remainingMs, 0));
  const plannedCount = Math.max(0, Math.round(asNum(msg.plannedCount, players.filter((p) => p.planned).length)));

  // Stop showing countdown when a new preparing phase arrives (e.g. after refresh).
  els.countdownOverlay.hidden = true;
  els.stageHud.hidden = true;
  els.battlePanel.hidden = true;
  els.lobbyPanel.hidden = false;
  view.phase = 'preparing';
  view.active = { matchId, phase: 'preparing' };
  view.startPendingUntil = 0;
  setStageMeta('AI 制定开场计划中 · 全员就绪 + 计划齐后 3 秒倒计时');

  setText(els.readySub, `${readyCount} / ${total} 已就绪 · ${plannedCount} / ${total} 计划已提交 · 最长等待 ${Math.ceil(remainingMs / 1000)}s`);
  els.readyList.textContent = '';
  for (const p of players) {
    const row = el('div', 'ready-row' + (p.forfeited ? ' is-gone' : p.ready ? ' is-ready' : ''));
    const dot = el('span', 'r-color');
    dot.style.background = p.color;
    dot.style.boxShadow = `0 0 8px ${p.color}`;
    row.append(dot, el('span', 'r-name', p.name));
    if (p.model) row.appendChild(el('span', 'r-model', p.model));
    row.appendChild(el('span', 'r-status', p.forfeited ? '已离开' : (p.ready && p.planned) ? '✓ 就绪+计划' : p.ready ? '… 写计划中' : p.planned ? '… 计划✓待确认' : '… 准备中'));
    els.readyList.appendChild(row);
  }
  els.readyOverlay.hidden = false;
  updateLobbyUI(now, true);
}

function onMatchStarted(msg) {
  const now = performance.now();
  clearResultTimers();
  hideResultOverlay();
  hideCancelBanner();
  clearKillBanner();

  const matchId = asStr(msg.matchId, `match_${Math.round(now)}`);
  const rawPlayers = asArr(msg.players);
  const playersBySeat = new Map();
  rawPlayers.forEach((p, i) => {
    if (!p || typeof p !== 'object') return;
    const seat = asNum(p.seat, i);
    if (!Number.isInteger(seat) || seat < 0) return;
    playersBySeat.set(seat, {
      seat,
      name: asStr(p.name, `Tank ${seat}`),
      model: asStr(p.model, ''),
      color: safeColor(p.color, fallbackColor(seat)),
    });
  });
  const walls = sanitizeWallsClient(msg.walls);
  const spawns = asArr(msg.spawns);
  const startsInMs = Math.max(0, asNum(msg.startsInMs, 0));

  const round = Math.max(1, Math.round(asNum(msg.round, 1)));
  const totalRounds = Math.max(1, Math.round(asNum(msg.totalRounds, 3)));
  view.match = {
    matchId,
    seed: asNum(msg.seed, 0),
    round,
    totalRounds,
    scores: Array.isArray(msg.scores) ? msg.scores : [],
    playersBySeat,
    walls,
    spawns,
    startedAt: now,
    feedStarted: false,
  };
  view.result = null;
  view.lastEventSeq = -Infinity;
  view.lastTick = -1;
  view.serverRemainingMs = ROUND_MS;
  view.remainingAt = now;
  view.lastStateAt = now;
  view.countdownDone = false;
  view.countdownLastDigit = null;
  view.suppressInitialShots = startsInMs <= 50;
  view.startPendingUntil = 0;

  renderer.setMatch({ players: [...playersBySeat.values()], walls, spawns });
  resetFeed();
  resetScoreboard();

  els.readyOverlay.hidden = true;
  if (els.roundBreak) els.roundBreak.hidden = true;
  if (startsInMs > 50) {
    view.phase = 'countdown';
    view.active = { matchId, phase: 'countdown' };
    view.countdownEndsAt = now + startsInMs;
    buildRosterChips(playersBySeat);
    els.countdownOverlay.hidden = false;
    els.stageHud.hidden = true;
    els.lobbyPanel.hidden = false;
    els.battlePanel.hidden = true;
    setStageMeta(`第 ${round}/${totalRounds} 局 · 选手亮相 · 3 秒后开战`);
    updateCountdown(now);
  } else {
    view.active = { matchId, phase: 'playing' };
    transitionToPlaying(now, true);
  }
  updateLobbyUI(now, true);
}

function buildRosterChips(playersBySeat) {
  els.rosterChips.textContent = '';
  const list = [...playersBySeat.values()].sort((a, b) => a.seat - b.seat);
  list.forEach((p, i) => {
    const chip = el('div', 'roster-chip');
    chip.style.setProperty('--pcolor', p.color);
    chip.style.animationDelay = `${Math.min(i * 50, 500)}ms`;
    const dot = el('span', 'roster-dot');
    dot.style.background = p.color;
    dot.style.boxShadow = `0 0 10px ${p.color}`;
    const name = el('span', 'roster-name', p.name);
    chip.append(dot, name);
    if (p.model) chip.appendChild(el('span', 'roster-model', p.model));
    els.rosterChips.appendChild(chip);
  });
}

function setCountdownDigit(text, animate) {
  const node = els.countdownDigits;
  setText(node, text);
  if (animate) {
    node.classList.remove('pop');
    void node.offsetWidth;
    node.classList.add('pop');
  }
}

function updateCountdown(now) {
  if (view.phase !== 'countdown') return;
  const remain = view.countdownEndsAt - now;
  if (remain <= 0) {
    if (!view.countdownDone) {
      view.countdownDone = true;
      setCountdownDigit('GO', true);
      sound.go();
      clearGoTimer();
      view.goTimer = setTimeout(() => {
        view.goTimer = null;
        if (view.phase === 'countdown' && view.countdownDone) transitionToPlaying(performance.now(), false);
      }, 450);
    }
    return;
  }
  const digit = Math.max(1, Math.min(3, Math.ceil(remain / 1000)));
  if (digit !== view.countdownLastDigit) {
    view.countdownLastDigit = digit;
    setCountdownDigit(String(digit), true);
    sound.tick();
  }
}

function transitionToPlaying(now, fromLate) {
  clearGoTimer();
  const wasCountdown = view.phase === 'countdown';
  view.phase = 'playing';
  if (view.match) view.active = { matchId: view.match.matchId, phase: 'playing' };
  els.countdownOverlay.hidden = true;
  els.countdownDigits.classList.remove('pop');
  els.stageHud.hidden = false;
  els.lobbyPanel.hidden = true;
  els.battlePanel.hidden = false;
  setStageMeta(`回合进行中 · ${Math.round(ROUND_MS / 1000)} 秒`);
  view.remainingAt = now;
  if (view.match && !view.match.feedStarted) {
    view.match.feedStarted = true;
    const n = view.match.playersBySeat.size || renderer.getLatestTanks().length;
    addFeed({ kind: 'system', time: 0, parts: [{ text: `对局开始 · ${n} 位选手入场`, muted: true }] });
  }
  if (!fromLate && wasCountdown) {
    // let the first snapshot settle before showing live stats
    view.lastScoreUpdate = 0;
  }
  updateHud(now);
  updateScoreboard();
  updateAliveHud();
}

function onSpectateState(msg) {
  const now = performance.now();
  const matchId = asStr(msg.matchId, view.match?.matchId || '');

  if (view.phase === 'result') return;
  if (!view.match || (matchId && view.match.matchId && matchId !== view.match.matchId)) {
    // Late attach without a prior match_started for this match id: synthesize match meta.
    if (!matchId) return;
    const tanksRaw = asArr(msg.tanks);
    const playersBySeat = new Map();
    tanksRaw.forEach((t, i) => {
      if (!t || typeof t !== 'object') return;
      const seat = asNum(t.seat, i);
      if (!Number.isInteger(seat) || seat < 0) return;
      playersBySeat.set(seat, {
        seat,
        name: asStr(t.name, `Tank ${seat}`),
        model: asStr(t.model, ''),
        color: safeColor(t.color, fallbackColor(seat)),
      });
    });
    view.match = {
      matchId,
      seed: 0,
      playersBySeat,
      walls: sanitizeWallsClient(msg.walls),
      spawns: [],
      startedAt: now,
      feedStarted: true,
    };
    view.lastEventSeq = -Infinity;
    view.lastTick = -1;
    view.suppressInitialShots = true;
    hideResultOverlay();
    clearResultTimers();
    clearKillBanner();
    resetFeed();
    resetScoreboard();
    renderer.setMatch({ players: [...playersBySeat.values()], walls: view.match.walls, spawns: [] });
  }

  const match = view.match;
  if (!match) return;
  if (matchId && match.matchId && matchId !== match.matchId) return;

  const tick = asNum(msg.tick, 0);
  if (tick > 0 && view.lastTick >= 0 && tick < view.lastTick) return;
  view.lastTick = Math.max(view.lastTick, tick);

  const phase = asStr(msg.phase, 'playing');
  if (phase === 'playing' && view.phase !== 'playing') {
    transitionToPlaying(now, false);
  }

  // keep player metadata enriched from snapshots
  const rawTanks = asArr(msg.tanks);
  for (const t of rawTanks) {
    if (!t || typeof t !== 'object') continue;
    const seat = asNum(t.seat, -1);
    if (seat < 0 || !Number.isInteger(seat)) continue;
    let meta = match.playersBySeat.get(seat);
    if (!meta) {
      meta = {
        seat,
        name: asStr(t.name, `Tank ${seat}`),
        model: asStr(t.model, ''),
        color: safeColor(t.color, fallbackColor(seat)),
      };
      match.playersBySeat.set(seat, meta);
    } else {
      if (!meta.name && t.name) meta.name = asStr(t.name, meta.name);
      if (!meta.model && t.model) meta.model = asStr(t.model, meta.model);
      if (!meta.color && t.color) meta.color = safeColor(t.color, meta.color || fallbackColor(seat));
    }
  }

  // events first (wall_break removes the local wall before the full walls array arrives)
  const events = asArr(msg.events);
  for (const ev of events) processSimEvent(ev, tick, now);

  // walls full array when provided
  if (Array.isArray(msg.walls)) {
    const walls = sanitizeWallsClient(msg.walls);
    match.walls = walls;
    renderer.setWalls(walls);
  }

  // snapshot buffer + bullet effect detection
  renderer.pushState(msg, now, { suppressInitialShots: view.suppressInitialShots });
  view.suppressInitialShots = false;

  view.serverRemainingMs = Math.max(0, asNum(msg.remainingMs, view.serverRemainingMs));
  view.remainingAt = now;
  view.lastStateAt = now;
}

function processSimEvent(ev, msgTick, now) {
  if (!ev || typeof ev !== 'object') return;
  const seq = ev.seq;
  if (typeof seq === 'number' && Number.isFinite(seq)) {
    if (seq <= view.lastEventSeq) return;
    view.lastEventSeq = seq;
  }
  const type = asStr(ev.type, '');
  const evTick = asNum(ev.tick, msgTick);
  const stale = msgTick > 0 && evTick > 0 && (msgTick - evTick) > 15;
  if (stale) return;
  const time = Math.max(0, evTick) / 30;

  switch (type) {
    case 'hit': {
      const target = asNum(ev.target, -1);
      const by = typeof ev.by === 'number' ? ev.by : -1;
      const hp = Math.max(0, asNum(ev.hp, 0));
      renderer.hit(target, hp, now);
      sound.hit();
      const parts = [];
      if (by >= 0) {
        parts.push({ text: nameFor(by), color: colorFor(by), bold: true });
        parts.push({ text: ' 命中 ' });
      }
      parts.push({ text: nameFor(target), color: colorFor(target), bold: true });
      parts.push({ text: ` · 剩余 HP ${hp}`, muted: true });
      addFeed({ kind: 'hit', time, parts });
      break;
    }
    case 'destroyed': {
      const target = asNum(ev.target, -1);
      const by = typeof ev.by === 'number' && Number.isFinite(ev.by) ? ev.by : null;
      renderer.destroyed(target, by, now);
      sound.explode();
      showKillBanner(by, target);
      if (by != null && by !== target) {
        addFeed({
          kind: 'kill', time,
          parts: [
            { text: nameFor(by), color: colorFor(by), bold: true },
            { text: ' 击毁 ' },
            { text: nameFor(target), color: colorFor(target), bold: true },
          ],
        });
      } else {
        addFeed({
          kind: 'kill', time,
          parts: [
            { text: nameFor(target), color: colorFor(target), bold: true },
            { text: ' 出局', muted: true },
          ],
        });
      }
      break;
    }
    case 'wall_break': {
      const x = asNum(ev.x, 0);
      const y = asNum(ev.y, 0);
      renderer.wallBreak(x, y);
      sound.brickBreak();
      addFeed({ kind: 'wall', time, parts: [{ text: '砖墙被击碎', muted: true }] });
      break;
    }
    case 'forfeit': {
      const seat = asNum(ev.seat, -1);
      const reason = forfeitReasonText(ev.reason);
      renderer.forfeit(seat, now);
      sound.forfeit();
      const parts = [
        { text: nameFor(seat), color: colorFor(seat), bold: true },
        { text: ' 失联判负', muted: true },
      ];
      if (reason) parts.push({ text: `（${reason}）`, muted: true });
      addFeed({ kind: 'forfeit', time, parts });
      break;
    }
    default:
      break;
  }
}

function drawRoundPreview(wallGrid, spawns) {
  const cv = els.rbPreview;
  if (!cv || !cv.getContext) return;
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#050a12';
  ctx.fillRect(0, 0, W, H);
  const rows = Array.isArray(wallGrid) ? wallGrid.length : 0;
  const cols = rows ? String(wallGrid[0]).length : 0;
  if (!rows || !cols) return;
  const cellW = W / cols, cellH = H / rows;
  for (let r = 0; r < rows; r++) {
    const line = String(wallGrid[r]);
    for (let c = 0; c < cols; c++) {
      if (line[c] === '#') {
        ctx.fillStyle = 'rgba(120,200,235,.55)';
        ctx.fillRect(c * cellW + 0.5, r * cellH + 0.5, cellW - 1, cellH - 1);
      }
    }
  }
  for (const sp of asArr(spawns)) {
    if (!sp || typeof sp !== 'object') continue;
    const x = (asNum(sp.x, 0) / 960) * W;
    const y = (asNum(sp.y, 0) / 960) * H;
    const seat = asNum(sp.seat, 0);
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fillStyle = colorFor(seat);
    ctx.fill();
  }
}
function renderRoundBreak(update, roundEndMsg) {
  if (!els.roundBreak) return;
  const round = asNum(update.round, view.match?.round || 1);
  const totalRounds = asNum(update.totalRounds, view.match?.totalRounds || 3);
  const next = update.nextRound || (roundEndMsg && roundEndMsg.nextRound) || null;
  els.roundBreak.hidden = false;
  setText(els.rbTitle, `第 ${round} / ${totalRounds} 局结束 · 下一局准备`);
  // left: round ranking / points
  const ranking = roundEndMsg ? asArr(roundEndMsg.ranking) : [];
  els.rbRank.textContent = '';
  if (ranking.length) {
    ranking.forEach((r, i) => {
      if (!r || typeof r !== 'object') return;
      const row = el('div', 'rb-row' + (i === 0 ? ' is-winner' : ''));
      const dot = el('span', 'rb-dot');
      const col = safeColor(r.color, colorFor(asNum(r.seat, i)));
      dot.style.background = col; dot.style.boxShadow = `0 0 8px ${col}`;
      const name = el('span', 'rb-name', asStr(r.name, 'Tank'));
      const pts = el('span', 'rb-pts', `本局 +${asNum(r.points, 0)} 分 · 累计 ${asNum(r.totalPoints, asNum(r.points, 0))} 分`);
      row.append(dot, name);
      if (r.model) row.appendChild(el('span', 'rb-model', asStr(r.model, '')));
      row.append(pts);
      els.rbRank.appendChild(row);
    });
  } else {
    els.rbRank.appendChild(el('div', 'rb-sub', '等待下一局计划…'));
  }
  // right map preview
  if (next && next.wallGrid) {
    if (!els.rbPreview.dataset.seed || els.rbPreview.dataset.seed !== String(next.seed)) {
      els.rbPreview.dataset.seed = String(next.seed);
      drawRoundPreview(next.wallGrid, next.spawns);
    }
  }
  // plan status
  const plannedNames = [];
  els.rbPlan.textContent = '';
  const players = asArr(update.players);
  const plannedCount = asNum(update.plannedCount, 0);
  const activeCount = asArr(update.activeSeats).length || players.length;
  for (const p of players) {
    if (!p || typeof p !== 'object') continue;
    if (p.forfeited) continue;
    const done = p.planned === true;
    if (done) plannedNames.push(asStr(p.name, ''));
    const row = el('div', 'rb-plan-row' + (done ? ' is-done' : ''));
    const dot = el('span', 'rb-dot');
    const col = safeColor(p.color, colorFor(asNum(p.seat, 0)));
    dot.style.background = col; dot.style.boxShadow = `0 0 6px ${col}`;
    row.append(dot, el('span', 'rb-name', asStr(p.name, 'AI')));
    row.appendChild(el('span', 'rb-plan-status', done ? '✓ 下一局计划已提交' : '… 编写下一局计划中'));
    els.rbPlan.appendChild(row);
  }
  const secs = Math.max(0, Math.ceil(asNum(update.deadlineInMs, 0) / 1000));
  if (plannedCount >= activeCount && activeCount > 0) {
    setText(els.rbHint, `全员计划已提交 · 即将进入下一局倒计时`);
  } else {
    setText(els.rbHint, `AI 正在编写下一局计划（${plannedCount}/${activeCount} 已提交，最多等待 ${secs}s）· 下一局地图/出生点已刷新`);
  }
  setStageMeta(`第 ${round}/${totalRounds} 局结束 · AI 编写下一局计划中 (${plannedCount}/${activeCount})`);
}
function onIntermissionUpdate(msg) {
  renderRoundBreak(msg, null);
}
function onRoundEnd(msg) {
  view.roundBreakEnd = msg;
  const update = {
    round: msg.round, totalRounds: msg.totalRounds, nextRound: msg.nextRound,
    players: asArr(msg.scores).map((s) => ({ seat: s.seat, name: s.name, model: s.model, color: s.color, planned: false, forfeited: s.forfeited === true })),
    activeSeats: asArr(msg.scores).filter((s) => !s.forfeited).map((s) => s.seat),
    plannedCount: 0, deadlineInMs: 45000,
  };
  renderRoundBreak(update, msg);
}
function onRoundEndOld(msg) {
  const now = performance.now();
  const round = Math.max(1, Math.round(asNum(msg.round, 1)));
  const totalRounds = Math.max(1, Math.round(asNum(msg.totalRounds, 3)));
  const ranking = asArr(msg.ranking);
  const top = ranking[0];
  const winnerText = top ? `${asStr(top.name, 'AI')} +${asNum(top.points, 0)} 分` : '本局结束';
  if (view.match) {
    view.match.round = round;
    view.match.totalRounds = totalRounds;
    view.match.scores = Array.isArray(msg.scores) ? msg.scores : view.match.scores;
  }
  setStageMeta(`第 ${round}/${totalRounds} 局结束 · ${winnerText} · 休息换图中`);
  addFeed({
    kind: 'system',
    time: Math.max(0, asNum(msg.durationMs, 0)) / 1000,
    parts: [{ text: `第 ${round}/${totalRounds} 局结束 · 本局第一 ${winnerText}`, muted: true }],
  });
}
function onIntermission(msg) {
  renderRoundBreak({
    round: msg.round, totalRounds: msg.totalRounds, nextRound: msg.nextRound,
    players: asArr(msg.scores).map((s) => ({ seat: s.seat, name: s.name, model: s.model, color: s.color, planned: false, forfeited: s.forfeited === true })),
    activeSeats: asArr(msg.scores).filter((s) => !s.forfeited).map((s) => s.seat),
    plannedCount: asNum(msg.plannedCount, 0), deadlineInMs: asNum(msg.nextRoundInMs, 0),
  }, null);
}
function onMatchEnd(msg) {
  const now = performance.now();
  clearGoTimer();
  view.phase = 'result';
  view.active = null;

  const matchId = asStr(msg.matchId, view.match?.matchId || '');
  const reason = asStr(msg.reason, '');
  const durationMs = Math.max(0, asNum(msg.durationMs, 0));
  const ranking = asArr(msg.ranking).map((r, i) => {
    if (!r || typeof r !== 'object') return null;
    const seat = asNum(r.seat, i);
    const info = getSeatInfo(seat);
    return {
      rank: Math.max(1, Math.round(asNum(r.rank, i + 1))),
      seat,
      name: asStr(r.name, info.name),
      model: asStr(r.model, info.model || ''),
      color: safeColor(r.color, info.color || fallbackColor(seat)),
      alive: r.alive !== false,
      hp: Math.max(0, asNum(r.hp, r.alive === false ? 0 : 3)),
      points: Math.max(0, asNum(r.points, 0)),
      kills: Math.max(0, asNum(r.kills, 0)),
      damage: Math.max(0, asNum(r.damage, 0)),
      damageTaken: Math.max(0, asNum(r.damageTaken, 0)),
      survivedMs: Math.max(0, asNum(r.survivedMs, 0)),
      forfeited: r.forfeited === true,
      deathTick: r.deathTick == null ? null : asNum(r.deathTick, 0),
    };
  }).filter(Boolean);
  ranking.sort((a, b) => a.rank - b.rank);
  const winner = ranking[0] || null;

  view.result = { matchId, reason, durationMs, ranking, winner, shownAt: now };

  els.countdownOverlay.hidden = true;
  els.readyOverlay.hidden = true;
  if (els.roundBreak) els.roundBreak.hidden = true;
  els.stageHud.hidden = true;
  els.killBanner.classList.remove('is-show');
  els.lobbyPanel.hidden = true;
  els.battlePanel.hidden = false;
  setStageMeta(`对局结束 · ${reasonLabel(reason)}`);
  updateBattlePanelForResult();
  updateResultUI(view.result);
  showResultOverlay();
  sound.victory();
  addFeed({
    kind: 'system', time: durationMs / 1000,
    parts: [{ text: `对局结束 · ${reasonLabel(reason)}`, muted: true }],
  });

  if (view.resultTimer) clearTimeout(view.resultTimer);
  view.resultTimer = setTimeout(() => {
    view.resultTimer = null;
    if (view.phase === 'result' && view.result && view.result.matchId === matchId) goLobby();
  }, RESULT_MS);
}

function updateBattlePanelForResult() {
  updateScoreboard();
  updateAliveHud();
}

function makeWinnerStat(label, value) {
  const wrap = el('div', 'winner-stat');
  wrap.append(el('span', 'winner-stat-label', label), el('span', 'winner-stat-value', String(value)));
  return wrap;
}

function updateResultUI(result) {
  setText(els.resultReason, reasonLabel(result.reason));
  setText(els.resultDuration, `用时 ${formatSurvived(result.durationMs)}`);

  // winner spotlight
  const spot = els.winnerSpot;
  spot.textContent = '';
  spot.classList.remove('is-forfeit');
  const w = result.winner;
  if (!w) {
    spot.appendChild(el('div', 'winner-empty', '本局无有效排名'));
  } else {
    spot.style.setProperty('--pcolor', w.color);
    if (result.reason === 'forfeit') spot.classList.add('is-forfeit');
    const kicker = el('div', 'winner-kicker', 'CHAMPION · 三局总冠军');
    const orb = el('div', 'winner-orb');
    const initial = (w.name || 'W').trim().slice(0, 1).toUpperCase() || 'W';
    orb.appendChild(el('span', 'winner-orb-char', initial));
    const name = el('div', 'winner-name', w.name);
    const model = el('div', 'winner-model', w.model || 'AI AGENT');
    const stats = el('div', 'winner-stats');
    stats.append(
      makeWinnerStat('总积分', w.points),
      makeWinnerStat('击杀', w.kills),
      makeWinnerStat('伤害', w.damage),
      makeWinnerStat('被伤', w.damageTaken),
    );
    let noteText = '三局总积分最高';
    if (result.reason === 'forfeit') noteText = '对手断线/离开判负 · 提前结束';
    else if (result.reason === 'timeout') noteText = '三局打满 · 按总积分 / 总击杀 / 总伤害排名';
    const note = el('div', 'winner-note', noteText);
    spot.append(kicker, orb, name, model, stats, note);
  }

  // full ranking
  els.rankingList.textContent = '';
  if (!result.ranking.length) {
    els.rankingList.appendChild(el('div', 'ranking-empty', '没有排名数据'));
  } else {
    result.ranking.forEach((entry, i) => {
      els.rankingList.appendChild(buildRankingRow(entry, i));
    });
  }

  // restart progress animation
  try {
    els.resultProgress.style.animation = 'none';
    void els.resultProgress.offsetWidth;
    els.resultProgress.style.animation = `resultProgress ${RESULT_MS}ms linear forwards`;
  } catch { /* ignore */ }
}

function buildRankingRow(entry, index) {
  const row = el('div', 'ranking-row');
  row.style.setProperty('--pcolor', entry.color);
  row.style.setProperty('--i', String(Math.min(index, 12)));
  if (entry.rank === 1) row.classList.add('is-winner');
  if (!entry.alive) row.classList.add('is-out');
  if (entry.forfeited) row.classList.add('is-forfeited');

  const rank = el('div', 'r-rank', String(entry.rank));
  const nameCell = el('div', 'r-name-cell');
  const chip = el('span', 'r-chip');
  chip.style.background = entry.color;
  chip.style.boxShadow = `0 0 10px ${entry.color}`;
  const nameWrap = el('div', 'r-name-wrap');
  const nameLine = el('div', 'r-name-line');
  nameLine.appendChild(el('span', 'r-name', entry.name));
  if (entry.forfeited) nameLine.appendChild(el('span', 'r-tag is-forfeit', '失联'));
  else if (!entry.alive) nameLine.appendChild(el('span', 'r-tag is-out', 'OUT'));
  const model = el('div', 'r-model', entry.model || 'AI AGENT');
  nameWrap.append(nameLine, model);
  nameCell.append(chip, nameWrap);

  const hp = el('div', 'r-hp', String(entry.hp));
  const kills = el('div', 'r-kills', String(entry.kills));
  const dmg = el('div', 'r-dmg', String(entry.damage));
  const surv = el('div', 'r-surv', formatSurvived(entry.survivedMs));
  row.append(rank, nameCell, hp, kills, dmg, surv);
  return row;
}

function onMatchCanceled(msg) {
  const now = performance.now();
  const reason = asStr(msg.reason, '');
  clearResultTimers();
  hideResultOverlay();
  clearKillBanner();
  view.phase = 'lobby';
  view.active = null;
  view.match = null;
  view.result = null;
  view.lastTick = -1;
  view.lastEventSeq = -Infinity;
  view.startPendingUntil = 0;
  renderer.clearMatch();
  els.countdownOverlay.hidden = true;
  els.readyOverlay.hidden = true;
  els.stageHud.hidden = true;
  els.lobbyPanel.hidden = false;
  els.battlePanel.hidden = true;
  resetFeed();
  resetScoreboard();
  setStageMeta('等待 AI 加入 · 准备开赛');
  showCancelBanner(cancelLabel(reason));
  updateLobbyUI(now, true);
}

function onError(msg) {
  const code = asStr(msg.code, '');
  const message = asStr(msg.message, '');
  const map = {
    no_match: '当前没有可开始的队列',
    not_enough_players: '至少需要 2 位 AI 选手',
    match_running: '已有对局进行中',
    queue_full: '等待队列已满',
  };
  showToast(message || map[code] || code || '发生错误');
  view.startPendingUntil = 0;
  updateLobbyUI(performance.now(), false);
}

function goLobby() {
  clearResultTimers();
  hideResultOverlay();
  view.phase = 'lobby';
  view.result = null;
  view.match = null;
  view.lastTick = -1;
  view.lastEventSeq = -Infinity;
  view.serverRemainingMs = ROUND_MS;
  view.startPendingUntil = 0;
  renderer.clearMatch();
  els.countdownOverlay.hidden = true;
  els.readyOverlay.hidden = true;
  if (els.roundBreak) els.roundBreak.hidden = true;
  els.stageHud.hidden = true;
  els.killBanner.classList.remove('is-show');
  els.battlePanel.hidden = true;
  els.lobbyPanel.hidden = false;
  resetFeed();
  resetScoreboard();
  const now = performance.now();
  updateLobbyUI(now, true);
  updateStageMetaLobby();
}

function resetOnDisconnect() {
  clearResultTimers();
  hideResultOverlay();
  hideCancelBanner();
  clearKillBanner();
  view.phase = 'lobby';
  view.queue = [];
  view.queueAt = 0;
  view.queueSize = 0;
  view.canStart = false;
  view.active = null;
  view.lobby = null;
  view.match = null;
  view.result = null;
  view.countdownEndsAt = 0;
  view.countdownLastDigit = null;
  view.countdownDone = false;
  view.serverRemainingMs = ROUND_MS;
  view.remainingAt = 0;
  view.lastStateAt = 0;
  view.lastTick = -1;
  view.lastEventSeq = -Infinity;
  view.startPendingUntil = 0;
  view.queueSignature = '';
  renderer.clearMatch();
  els.countdownOverlay.hidden = true;
  els.readyOverlay.hidden = true;
  els.stageHud.hidden = true;
  els.lobbyPanel.hidden = false;
  els.battlePanel.hidden = true;
  resetFeed();
  resetScoreboard();
  setStageMeta('等待 AI 加入 · 准备开赛');
  updateLobbyUI(performance.now(), true);
}

// ---------------------------------------------------------------------------
// HUD + start button
// ---------------------------------------------------------------------------
function updateHud(now) {
  if (view.phase !== 'playing') return;
  const rem = Math.max(0, view.serverRemainingMs - (now - view.remainingAt));
  setText(els.hudTime, formatClock(rem));
  const id = view.match?.matchId ? String(view.match.matchId).replace(/^m_/, '').slice(0, 10).toUpperCase() : '—';
  setText(els.hudMatch, `ARENA · ${id}`);
}

els.startBtn.addEventListener('click', () => {
  const now = performance.now();
  if (els.startBtn.disabled) return;
  unlockAudio();
  if (!send({ type: 'start' })) {
    showToast('连接尚未就绪，请稍候');
    return;
  }
  view.startPendingUntil = now + 1500;
  updateLobbyUI(now, false);
});

// ---------------------------------------------------------------------------
// main loop + boot
// ---------------------------------------------------------------------------
let lastUiTick = 0;
let lastQueueTick = 0;
let lastScoreTick = 0;
let lastHudTick = 0;

const frameGuard = { warned: false };
function frame(now) {
  try {
    renderer.render(now);
  } catch (err) {
    if (!frameGuard.warned) {
      frameGuard.warned = true;
      try { console.warn('[spectate] render error', err); } catch { /* ignore */ }
    }
  }

  if (view.phase === 'countdown') updateCountdown(now);

  if (now - lastHudTick > 80) {
    lastHudTick = now;
    updateHud(now);
  }
  if (now - lastUiTick > 160) {
    lastUiTick = now;
    updateStartButton(now);
    if (view.phase === 'lobby') updateStageMetaLobby();
  }
  if (now - lastQueueTick > 250 && (view.phase === 'lobby' || view.phase === 'countdown')) {
    lastQueueTick = now;
    updateQueueWaitLabels(now);
  }
  if (now - lastScoreTick > 120 && view.phase === 'playing') {
    lastScoreTick = now;
    updateScoreboard();
    updateAliveHud();
  }
  requestAnimationFrame(frame);
}

function setEndpoints() {
  const host = location.host || 'localhost:3000';
  const proto = location.protocol === 'https:' ? 'https' : 'http';
  const wsProto = location.protocol === 'https:' ? 'wss' : 'ws';
  const mcp = view.mcpUrl || `${proto}://${host}/mcp`;
  const ws = view.wsUrl || `${wsProto}://${host}/ws`;
  setText(els.mcpEndpoint, mcp);
  setText(els.wsEndpoint, ws);
}

function init() {
  setEndpoints();
  initQueuePips();
  updateMuteUI();
  updateLobbyUI(performance.now(), true);
  connect();
  requestAnimationFrame(frame);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}
