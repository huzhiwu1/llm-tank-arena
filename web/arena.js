// Canvas 2D arena renderer: procedural neon arcade visuals, 15Hz snapshot
// interpolation to 60fps, bullet extrapolation, particles, shake and trails.

const ARENA = 960;
const DEG = Math.PI / 180;
const TAU = Math.PI * 2;
const INTERP_DELAY_MS = 100;
const MAX_PARTICLES = 420;
const MAX_RINGS = 26;
const MAX_SNAPSHOTS = 12;
const MAX_HP = 3;
const COOLDOWN_MS = 1500;
const FLASH_MS = 160;

const FALLBACK_COLORS = [
  '#63d8ff', '#ffb347', '#b388ff', '#7dff8a', '#ff6b9d', '#ffe066',
  '#ff8a5c', '#5ce1e6', '#c4a1ff', '#9dff6b', '#ff7ad9', '#ffffff',
];

const FONT_NAME = '700 11px system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const FONT_MODEL = '600 8.5px ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace';
const FONT_IDLE_TITLE = '800 34px system-ui, -apple-system, "Segoe UI", "PingFang SC", sans-serif';
const FONT_IDLE_SUB = '600 11px ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace';

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function lerp(a, b, t) { return a + (b - a) * t; }
function rand(a, b) { return a + Math.random() * (b - a); }
function toNum(v, d = 0) { return typeof v === 'number' && Number.isFinite(v) ? v : d; }
function toStr(v, d = '') { return typeof v === 'string' ? v : d; }

function parseHex(hex) {
  if (typeof hex !== 'string') return [99, 216, 255];
  let s = hex.trim();
  if (s[0] !== '#') return [99, 216, 255];
  s = s.slice(1);
  if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
  if (s.length < 6) return [99, 216, 255];
  const n = parseInt(s.slice(0, 6), 16);
  if (!Number.isFinite(n)) return [99, 216, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function safeColor(c, fallback = '#63d8ff') {
  if (typeof c === 'string') {
    const t = c.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(t)) return t;
    if (/^#[0-9a-fA-F]{3}$/.test(t)) return t;
    if (/^#[0-9a-fA-F]{8}$/.test(t)) return t.slice(0, 7);
  }
  return fallback;
}

function rgba(c, a = 1) {
  const [r, g, b] = parseHex(safeColor(c));
  return `rgba(${r},${g},${b},${a})`;
}
function shade(c, f) {
  const [r, g, b] = parseHex(safeColor(c));
  return `rgb(${Math.round(r * f)},${Math.round(g * f)},${Math.round(b * f)})`;
}
function lighten(c, f) {
  const [r, g, b] = parseHex(safeColor(c));
  return `rgb(${Math.round(r + (255 - r) * f)},${Math.round(g + (255 - g) * f)},${Math.round(b + (255 - b) * f)})`;
}

function normDeg(d) {
  let a = d % 360;
  if (a < 0) a += 360;
  return a;
}
function shortestDeltaDeg(from, to) {
  let d = (to - from) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}
function lerpAngle(a, b, t) {
  return normDeg(a + shortestDeltaDeg(a, b) * t);
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

function truncateText(ctx, text, maxWidth) {
  let s = String(text == null ? '' : text);
  if (ctx.measureText(s).width <= maxWidth) return s;
  while (s.length > 1 && ctx.measureText(s + '…').width > maxWidth) s = s.slice(0, -1);
  return s + '…';
}

function sanitizeWalls(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const w of raw) {
    if (!w || typeof w !== 'object') continue;
    const x = toNum(w.x, NaN);
    const y = toNum(w.y, NaN);
    const ww = toNum(w.w, 60);
    const hh = toNum(w.h, 60);
    if (!Number.isFinite(x) || !Number.isFinite(y) || ww <= 0 || hh <= 0) continue;
    const type = w.type === 'brick' ? 'brick' : 'steel';
    const hp = toNum(w.hp, type === 'brick' ? 2 : -1);
    // 钢墙/不可破坏墙 hp=-1：只有砖墙 hp<=0 才视为已破坏；钢墙必须保留渲染
    if (type === 'brick' && hp <= 0) continue;
    out.push({ x, y, w: ww, h: hh, type, hp });
  }
  return out;
}

function wallKey(w) {
  return `${Math.round(w.x)}:${Math.round(w.y)}`;
}

export class ArenaRenderer {
  constructor(canvas, hooks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.hooks = hooks || {};

    this.mode = 'idle';
    this.players = new Map();
    this.spawns = new Map();
    this.initialTanks = [];
    this.walls = [];
    this.snaps = [];
    this.latestTankMap = new Map();
    this.prevBullets = new Map();
    this.bulletTrails = new Map();
    this.snapshotCount = 0;
    this.bulletsInitialized = false;

    this.particles = [];
    this.rings = [];
    this.muzzles = [];
    this.flashes = new Map();
    this.shake = { mag: 0, dur: 1, until: 0 };
    this.nextWreckSmoke = 0;
    this.treadLast = new Map();
    this.lastRender = 0;
    this.scaleX = 1;
    this.scaleY = 1;

    try {
      this.treads = document.createElement('canvas');
      this.treads.width = ARENA;
      this.treads.height = ARENA;
      this.treadsCtx = this.treads.getContext('2d');
    } catch {
      this.treads = null;
      this.treadsCtx = null;
    }
  }

  getLatestTanks() {
    if (this.mode !== 'match') return [];
    return [...this.latestTankMap.values()].sort((a, b) => a.seat - b.seat);
  }

  setMatch({ players, walls, spawns } = {}) {
    this.mode = 'match';
    this.players = new Map();
    for (const p of Array.isArray(players) ? players : []) {
      if (!p || typeof p !== 'object') continue;
      const seat = toNum(p.seat, -1);
      if (seat < 0 || !Number.isInteger(seat)) continue;
      this.players.set(seat, {
        seat,
        name: toStr(p.name, `Tank ${seat}`),
        model: toStr(p.model, ''),
        color: safeColor(p.color, FALLBACK_COLORS[seat % FALLBACK_COLORS.length]),
      });
    }
    this.spawns = new Map();
    for (const s of Array.isArray(spawns) ? spawns : []) {
      if (!s || typeof s !== 'object') continue;
      const seat = toNum(s.seat, -1);
      if (seat < 0 || !Number.isInteger(seat)) continue;
      this.spawns.set(seat, {
        x: toNum(s.x, 480),
        y: toNum(s.y, 480),
        hullDeg: normDeg(toNum(s.hullDeg, 0)),
        turretDeg: normDeg(toNum(s.turretDeg, 0)),
      });
    }
    this.walls = sanitizeWalls(walls);
    this.initialTanks = [];
    for (const [seat, meta] of this.players) {
      const sp = this.spawns.get(seat) || { x: 480, y: 480, hullDeg: 0, turretDeg: 0 };
      this.initialTanks.push({
        seat,
        name: meta.name,
        model: meta.model,
        color: meta.color,
        x: sp.x,
        y: sp.y,
        hullDeg: sp.hullDeg,
        turretDeg: sp.turretDeg,
        speed: 0,
        hp: MAX_HP,
        cooldownMs: 0,
        alive: true,
        forfeited: false,
        kills: 0,
        damage: 0,
      });
    }
    this.initialTanks.sort((a, b) => a.seat - b.seat);
    this.latestTankMap = new Map(this.initialTanks.map((t) => [t.seat, t]));
    this.snaps = [];
    this.prevBullets = new Map();
    this.bulletTrails = new Map();
    this.snapshotCount = 0;
    this.bulletsInitialized = false;
    this.particles.length = 0;
    this.rings.length = 0;
    this.muzzles.length = 0;
    this.flashes.clear();
    this.shake = { mag: 0, dur: 1, until: 0 };
    this.treadLast.clear();
    this.nextWreckSmoke = 0;
    this._clearTreads();
  }

  clearMatch() {
    this.mode = 'idle';
    this.players = new Map();
    this.spawns = new Map();
    this.initialTanks = [];
    this.walls = [];
    this.snaps = [];
    this.latestTankMap = new Map();
    this.prevBullets = new Map();
    this.bulletTrails = new Map();
    this.snapshotCount = 0;
    this.bulletsInitialized = false;
    this.particles.length = 0;
    this.rings.length = 0;
    this.muzzles.length = 0;
    this.flashes.clear();
    this.shake = { mag: 0, dur: 1, until: 0 };
    this.treadLast.clear();
    this._clearTreads();
  }

  setWalls(raw) {
    const next = sanitizeWalls(raw);
    const prevMap = new Map(this.walls.map((w) => [wallKey(w), w]));
    for (const w of next) {
      const prev = prevMap.get(wallKey(w));
      if (prev && w.hp < prev.hp && w.hp > 0) {
        this._spawnBrickDust(w.x + w.w / 2, w.y + w.h / 2, w.w, w.h, 8);
        if (typeof this.hooks.onBrickDamage === 'function') {
          try { this.hooks.onBrickDamage(w); } catch { /* ignore */ }
        }
      }
    }
    this.walls = next;
  }

  wallBreak(x, y) {
    const ix = toNum(x, NaN);
    const iy = toNum(y, NaN);
    let w = null;
    if (Number.isFinite(ix) && Number.isFinite(iy)) {
      const idx = this.walls.findIndex((q) => Math.abs(q.x - ix) < 1.5 && Math.abs(q.y - iy) < 1.5);
      if (idx >= 0) {
        w = this.walls[idx];
        this.walls.splice(idx, 1);
      }
    }
    const cx = w ? w.x + w.w / 2 : ix + 30;
    const cy = w ? w.y + w.h / 2 : iy + 30;
    this._spawnDebris(cx, cy, w ? w.w : 60, w ? w.h : 60);
  }

  pushState(state, now, opts = {}) {
    const rawTanks = Array.isArray(state.tanks) ? state.tanks : [];
    const tanks = [];
    const tankMap = new Map();
    for (const rt of rawTanks) {
      if (!rt || typeof rt !== 'object') continue;
      const seat = toNum(rt.seat, -1);
      if (seat < 0 || !Number.isInteger(seat)) continue;
      const prevMeta = this.players.get(seat) || {};
      const name = toStr(rt.name, prevMeta.name || `Tank ${seat}`);
      const model = toStr(rt.model, prevMeta.model || '');
      const color = safeColor(rt.color, prevMeta.color || FALLBACK_COLORS[seat % FALLBACK_COLORS.length]);
      if (!this.players.has(seat)) {
        this.players.set(seat, { seat, name, model, color });
      } else {
        const m = this.players.get(seat);
        if (!m.name) m.name = name;
        if (!m.model && model) m.model = model;
        if (!m.color) m.color = color;
      }
      const t = {
        seat,
        name,
        model,
        color,
        x: toNum(rt.x, 480),
        y: toNum(rt.y, 480),
        hullDeg: normDeg(toNum(rt.hullDeg, 0)),
        turretDeg: normDeg(toNum(rt.turretDeg, 0)),
        speed: toNum(rt.speed, 0),
        hp: Math.max(0, toNum(rt.hp, 0)),
        cooldownMs: Math.max(0, toNum(rt.cooldownMs, 0)),
        alive: typeof rt.alive === 'boolean' ? rt.alive : true,
        forfeited: rt.forfeited === true,
        kills: Math.max(0, toNum(rt.kills, 0)),
        damage: Math.max(0, toNum(rt.damage, 0)),
      };
      tanks.push(t);
      tankMap.set(seat, t);
    }

    const rawBullets = Array.isArray(state.bullets) ? state.bullets : [];
    const bullets = [];
    const bulletMap = new Map();
    for (const rb of rawBullets) {
      if (!rb || typeof rb !== 'object') continue;
      const id = toNum(rb.id, NaN);
      if (!Number.isFinite(id)) continue;
      const b = {
        id,
        owner: toNum(rb.owner, -1),
        x: toNum(rb.x, 0),
        y: toNum(rb.y, 0),
        vx: toNum(rb.vx, 0),
        vy: toNum(rb.vy, 0),
        bouncesLeft: toNum(rb.bouncesLeft, 0),
        distanceLeftPx: toNum(rb.distanceLeftPx, 0),
        bounced: rb.bounced === true,
      };
      bullets.push(b);
      bulletMap.set(id, b);
    }

    const firstBulletSnap = !this.bulletsInitialized;
    for (const b of bullets) {
      const prev = this.prevBullets.get(b.id);
      if (!prev) {
        if (!(firstBulletSnap && opts.suppressInitialShots)) {
          this._spawnMuzzle(b, now);
          if (typeof this.hooks.onShoot === 'function') {
            try { this.hooks.onShoot(b.owner, b); } catch { /* ignore */ }
          }
        }
      } else {
        const flipped = prev.vx * b.vx < -1e-3 || prev.vy * b.vy < -1e-3;
        const bounced = b.bouncesLeft < prev.bouncesLeft || (b.bounced && !prev.bounced) || flipped;
        if (bounced) {
          this._spawnBounce(b, now);
          if (typeof this.hooks.onBounce === 'function') {
            try { this.hooks.onBounce(b); } catch { /* ignore */ }
          }
        }
      }
    }
    this.bulletsInitialized = true;
    this.prevBullets = bulletMap;
    for (const id of [...this.bulletTrails.keys()]) {
      if (!bulletMap.has(id)) this.bulletTrails.delete(id);
    }

    if (tanks.length) {
      const snap = {
        t: now,
        tick: toNum(state.tick, 0),
        remainingMs: Math.max(0, toNum(state.remainingMs, 0)),
        tankMap,
        tanks,
        bullets,
        bulletMap,
      };
      this.snaps.push(snap);
      if (this.snaps.length > MAX_SNAPSHOTS) this.snaps.splice(0, this.snaps.length - MAX_SNAPSHOTS);
      while (this.snaps.length > 3 && this.snaps[0].t < now - 1200) this.snaps.shift();
      this.latestTankMap = tankMap;
      this.snapshotCount++;
      if (!this.initialTanks.length) this.initialTanks = tanks;
      this.latestBullets = bullets;
    }
  }

  hit(target, hp, now) {
    const seat = toNum(target, -1);
    this.flashes.set(seat, now + FLASH_MS);
    const t = this._tankPos(seat);
    if (t) {
      this._spawnSparks(t.x, t.y, 10, [t.color || '#ffb347', '#ffffff', '#ffb347'], 70, 260);
      this.rings.push({ x: t.x, y: t.y, r0: 4, r1: 26, life: 0, maxLife: 0.26, color: '#ffe9b8', width: 2 });
    }
    this._addShake(3.2, 120, now);
  }

  destroyed(target, by, now) {
    const seat = toNum(target, -1);
    this.flashes.set(seat, now + FLASH_MS * 1.6);
    const t = this._tankPos(seat);
    if (!t) return;
    this._spawnExplosion(t.x, t.y, t.color || '#ffb347');
    this._addShake(11, 430, now);
  }

  forfeit(seat, now) {
    const t = this._tankPos(toNum(seat, -1));
    if (!t) return;
    this.flashes.set(t.seat, now + FLASH_MS);
    this._spawnSmoke(t.x, t.y, 6, ['#586174', '#8b93a6']);
    this.rings.push({ x: t.x, y: t.y, r0: 6, r1: 38, life: 0, maxLife: 0.4, color: '#ff6b9d', width: 2 });
  }

  _tankPos(seat) {
    const t = this.latestTankMap.get(seat);
    if (t) return t;
    return this.initialTanks.find((q) => q.seat === seat) || null;
  }

  _addShake(mag, dur, now) {
    const cur = this.shake.until > now ? this.shake.mag * ((this.shake.until - now) / this.shake.dur) : 0;
    if (mag >= cur) this.shake = { mag, dur, until: now + dur };
  }

  _addParticle(p) {
    if (this.particles.length >= MAX_PARTICLES) this.particles.splice(0, 10);
    this.particles.push(p);
  }

  _spawnSparks(x, y, count, colors, speedMin, speedMax) {
    const palette = Array.isArray(colors) && colors.length ? colors : ['#ffe066', '#63d8ff', '#ffffff'];
    for (let i = 0; i < count; i++) {
      const a = rand(0, TAU);
      const sp = rand(speedMin, speedMax);
      this._addParticle({
        type: Math.random() < 0.7 ? 'spark' : 'dot',
        x, y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp,
        life: rand(0.16, 0.42),
        maxLife: 0.42,
        size: rand(1.1, 2.4),
        color: palette[(Math.random() * palette.length) | 0],
        drag: 2.4,
      });
    }
  }

  _spawnSmoke(x, y, count, colors) {
    const palette = Array.isArray(colors) && colors.length ? colors : ['#586174', '#6c7488', '#474f61'];
    for (let i = 0; i < count; i++) {
      this._addParticle({
        type: 'smoke',
        x: x + rand(-6, 6),
        y: y + rand(-6, 6),
        vx: rand(-14, 14),
        vy: rand(-22, -4),
        life: rand(0.45, 0.95),
        maxLife: 0.95,
        size: rand(4, 8),
        grow: rand(10, 20),
        color: palette[(Math.random() * palette.length) | 0],
        drag: 0.8,
      });
    }
  }

  _spawnBrickDust(x, y, w, h, count) {
    for (let i = 0; i < count; i++) {
      const a = rand(0, TAU);
      const sp = rand(18, 90);
      this._addParticle({
        type: Math.random() < 0.5 ? 'dust' : 'debris',
        x: x + rand(-w * 0.32, w * 0.32),
        y: y + rand(-h * 0.32, h * 0.32),
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp - 12,
        life: rand(0.28, 0.65),
        maxLife: 0.65,
        size: rand(1.8, 4.2),
        rot: rand(0, TAU),
        vr: rand(-6, 6),
        color: ['#e08a5a', '#ffb347', '#b85d33', '#c96a3a'][(Math.random() * 4) | 0],
        drag: 2.2,
      });
    }
  }

  _spawnDebris(cx, cy, w, h) {
    const n = 16;
    for (let i = 0; i < n; i++) {
      const a = rand(0, TAU);
      const sp = rand(60, 280);
      this._addParticle({
        type: Math.random() < 0.55 ? 'debris' : 'spark',
        x: cx + rand(-w * 0.36, w * 0.36),
        y: cy + rand(-h * 0.36, h * 0.36),
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp,
        life: rand(0.4, 0.95),
        maxLife: 0.95,
        size: rand(2.6, 7),
        rot: rand(0, TAU),
        vr: rand(-10, 10),
        color: ['#d77a4a', '#b85d33', '#ffb347', '#7d3a20', '#ffd9a8'][(Math.random() * 5) | 0],
        drag: 1.8,
      });
    }
    this._spawnBrickDust(cx, cy, w, h, 10);
    this.rings.push({ x: cx, y: cy, r0: 8, r1: 50, life: 0, maxLife: 0.3, color: '#ffb347', width: 2.2 });
    this._addShake(2.6, 110, performance.now());
  }

  _spawnExplosion(x, y, color) {
    const palette = ['#fff6d6', '#ffe066', '#ffb347', '#ff7a3c', color || '#ff4bd8'];
    this._spawnSparks(x, y, 24, palette, 90, 440);
    for (let i = 0; i < 12; i++) {
      const a = rand(0, TAU);
      const sp = rand(50, 300);
      this._addParticle({
        type: 'debris',
        x: x + rand(-6, 6),
        y: y + rand(-6, 6),
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp,
        life: rand(0.5, 1.0),
        maxLife: 1.0,
        size: rand(2.4, 6),
        rot: rand(0, TAU),
        vr: rand(-12, 12),
        color: ['#3d4658', '#59627a', '#ffb347', '#2b303a'][(Math.random() * 4) | 0],
        drag: 1.6,
      });
    }
    this._spawnSmoke(x, y, 9, ['#4a5064', '#646b80', '#2b303c']);
    this.rings.push({ x, y, r0: 6, r1: 68, life: 0, maxLife: 0.42, color: '#ffd98a', width: 3 });
    this.rings.push({ x, y, r0: 4, r1: 104, life: 0, maxLife: 0.58, color: color || '#ff6b9d', width: 2 });
  }

  _spawnBounce(bullet, now) {
    const x = clamp(bullet.x, 0, ARENA);
    const y = clamp(bullet.y, 0, ARENA);
    const ownerColor = this.players.get(bullet.owner)?.color || '#63d8ff';
    this._spawnSparks(x, y, 9, ['#d8f4ff', '#ffe066', ownerColor], 50, 230);
    this.rings.push({ x, y, r0: 2, r1: 17, life: 0, maxLife: 0.22, color: '#d8f4ff', width: 1.6 });
    this._addShake(0.8, 60, now);
  }

  _spawnMuzzle(bullet, now) {
    const owner = this._tankPos(bullet.owner);
    let angle;
    let x;
    let y;
    let color = this.players.get(bullet.owner)?.color || '#ffb347';
    if (owner) {
      angle = owner.turretDeg;
      x = owner.x + Math.cos(angle * DEG) * 18;
      y = owner.y + Math.sin(angle * DEG) * 18;
      color = owner.color || color;
    } else {
      angle = (Math.atan2(bullet.vy, bullet.vx) / DEG) || 0;
      x = bullet.x;
      y = bullet.y;
    }
    if (this.muzzles.length >= 20) this.muzzles.splice(0, 4);
    this.muzzles.push({ x, y, angle, start: now, dur: 95, color });
  }

  _updateEffects(dt, now) {
    const ps = this.particles;
    for (let i = ps.length - 1; i >= 0; i--) {
      const p = ps[i];
      p.life -= dt;
      if (p.life <= 0) {
        ps.splice(i, 1);
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      const drag = Math.exp(-(p.drag || 0) * dt);
      p.vx *= drag;
      p.vy *= drag;
      if (p.vr) p.rot += p.vr * dt;
      if (p.grow) p.size += p.grow * dt;
    }
    const rings = this.rings;
    for (let i = rings.length - 1; i >= 0; i--) {
      const r = rings[i];
      r.life += dt;
      if (r.life >= r.maxLife) {
        rings.splice(i, 1);
        continue;
      }
      if (r.x < -80 || r.x > ARENA + 80 || r.y < -80 || r.y > ARENA + 80) rings.splice(i, 1);
    }
    if (this.rings.length > MAX_RINGS) this.rings.splice(0, this.rings.length - MAX_RINGS);
    for (let i = this.muzzles.length - 1; i >= 0; i--) {
      if (now - this.muzzles[i].start >= this.muzzles[i].dur) this.muzzles.splice(i, 1);
    }
    for (const [seat, exp] of this.flashes) {
      if (exp < now - 80) this.flashes.delete(seat);
    }
    if (this.mode === 'match' && this.players.size && dt > 0 && now >= this.nextWreckSmoke) {
      this.nextWreckSmoke = now + 95;
      for (const t of this.latestTankMap.values()) {
        if (t.alive === false && Math.random() < 0.55) {
          this._addParticle({
            type: 'smoke',
            x: t.x + rand(-5, 5),
            y: t.y + rand(-5, 5),
            vx: rand(-8, 8),
            vy: rand(-18, -5),
            life: rand(0.5, 0.95),
            maxLife: 0.95,
            size: rand(3.5, 6.5),
            grow: 14,
            color: Math.random() < 0.5 ? '#4d5568' : '#6a7287',
            drag: 0.7,
          });
        }
      }
    }
  }

  _prepareCanvas() {
    const canvas = this.canvas;
    if (!canvas) return;
    let rect;
    try {
      rect = canvas.getBoundingClientRect();
    } catch {
      rect = { width: ARENA, height: ARENA };
    }
    let cssW = rect.width || canvas.clientWidth || ARENA;
    let cssH = rect.height || canvas.clientHeight || cssW || ARENA;
    if (!(cssW > 1)) cssW = ARENA;
    if (!(cssH > 1)) cssH = ARENA;
    const dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2);
    const bw = Math.max(1, Math.round(cssW * dpr));
    const bh = Math.max(1, Math.round(cssH * dpr));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    this.scaleX = bw / ARENA;
    this.scaleY = bh / ARENA;
  }

  _clearTreads() {
    if (!this.treadsCtx) return;
    try {
      this.treadsCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.treadsCtx.globalCompositeOperation = 'source-over';
      this.treadsCtx.clearRect(0, 0, ARENA, ARENA);
    } catch { /* ignore */ }
  }

  _updateTreads(tanks, now, dt) {
    const tctx = this.treadsCtx;
    if (!tctx) return;
    try {
      if (dt > 0) {
        tctx.setTransform(1, 0, 0, 1, 0, 0);
        tctx.globalCompositeOperation = 'destination-out';
        tctx.fillStyle = `rgba(0,0,0,${Math.min(0.3, dt * 0.22)})`;
        tctx.fillRect(0, 0, ARENA, ARENA);
      }
      tctx.globalCompositeOperation = 'source-over';
      for (const t of tanks) {
        if (t.alive === false) continue;
        if (Math.abs(t.speed) < 8) continue;
        const last = this.treadLast.get(t.seat) || 0;
        if (now - last < 28) continue;
        this.treadLast.set(t.seat, now);
        const rad = t.hullDeg * DEG;
        const fx = Math.cos(rad);
        const fy = Math.sin(rad);
        const rx = -fy;
        const ry = fx;
        const col = rgba(t.color, 0.22);
        for (const side of [-9, 9]) {
          const px = t.x + fx * -9 + rx * side;
          const py = t.y + fy * -9 + ry * side;
          tctx.save();
          tctx.translate(px, py);
          tctx.rotate(rad);
          tctx.fillStyle = col;
          tctx.fillRect(-4.5, -2.2, 9, 4.4);
          tctx.restore();
        }
      }
    } catch { /* ignore */ }
  }

  _getPair(now) {
    const snaps = this.snaps;
    if (!snaps.length) return null;
    const renderTime = now - INTERP_DELAY_MS;
    if (snaps.length === 1) return { A: snaps[0], B: snaps[0], alpha: 0, renderTime };
    let ai = -1;
    for (let i = 0; i < snaps.length; i++) {
      if (snaps[i].t <= renderTime) ai = i;
      else break;
    }
    if (ai === -1) return { A: snaps[0], B: snaps[1], alpha: 0, renderTime };
    if (ai >= snaps.length - 1) {
      const last = snaps[snaps.length - 1];
      const prev = snaps[snaps.length - 2];
      return { A: prev, B: last, alpha: 1, renderTime };
    }
    const A = snaps[ai];
    const B = snaps[ai + 1];
    const span = B.t - A.t;
    const alpha = span > 0 ? clamp((renderTime - A.t) / span, 0, 1) : 0;
    return { A, B, alpha, renderTime };
  }

  _renderTanks(now, pair) {
    if (!pair) {
      return this.initialTanks.map((t) => ({
        ...t,
        speed: 0,
        cooldownMs: 0,
        flashUntil: this.flashes.get(t.seat) || 0,
      }));
    }
    const { A, B, alpha, renderTime } = pair;
    const seats = new Set([...A.tankMap.keys(), ...B.tankMap.keys()]);
    const out = [];
    for (const seat of seats) {
      const ta = A.tankMap.get(seat) || B.tankMap.get(seat);
      const tb = B.tankMap.get(seat) || A.tankMap.get(seat);
      if (!ta || !tb) continue;
      const meta = this.players.get(seat) || {};
      const elapsedSinceA = Math.max(0, renderTime - A.t);
      out.push({
        seat,
        name: ta.name || meta.name || `Tank ${seat}`,
        model: ta.model != null && ta.model !== '' ? ta.model : (meta.model || ''),
        color: safeColor(ta.color || meta.color, FALLBACK_COLORS[seat % FALLBACK_COLORS.length]),
        x: lerp(ta.x, tb.x, alpha),
        y: lerp(ta.y, tb.y, alpha),
        hullDeg: lerpAngle(ta.hullDeg, tb.hullDeg, alpha),
        turretDeg: lerpAngle(ta.turretDeg, tb.turretDeg, alpha),
        speed: lerp(ta.speed, tb.speed, alpha),
        hp: Math.max(0, Math.round(ta.hp)),
        cooldownMs: Math.max(0, ta.cooldownMs - elapsedSinceA),
        alive: ta.alive !== false,
        forfeited: ta.forfeited === true,
        kills: ta.kills || 0,
        damage: ta.damage || 0,
        flashUntil: this.flashes.get(seat) || 0,
      });
    }
    out.sort((a, b) => a.seat - b.seat);
    return out;
  }

  _renderBullets(pair) {
    if (!pair || !this.snaps.length) return [];
    const snaps = this.snaps;
    let base = snaps[0];
    for (let i = snaps.length - 1; i >= 0; i--) {
      if (snaps[i].t <= pair.renderTime) {
        base = snaps[i];
        break;
      }
    }
    const dtMs = clamp(pair.renderTime - base.t, -40, 160);
    const dtSec = dtMs / 1000;
    const out = [];
    const seen = new Set();
    for (const b of base.bullets) {
      seen.add(b.id);
      const x = clamp(b.x + b.vx * dtSec, 0, ARENA);
      const y = clamp(b.y + b.vy * dtSec, 0, ARENA);
      out.push(bulletView(b, x, y, this));
    }
    const B = pair.B;
    if (B && B !== base) {
      const extraDt = clamp(pair.renderTime - B.t, -40, 0) / 1000;
      for (const b of B.bullets) {
        if (seen.has(b.id)) continue;
        const x = clamp(b.x + b.vx * extraDt, 0, ARENA);
        const y = clamp(b.y + b.vy * extraDt, 0, ARENA);
        out.push(bulletView(b, x, y, this));
      }
    }
    return out;
  }

  render(now) {
    const ctx = this.ctx;
    if (!ctx) return;
    this._prepareCanvas();
    const prev = this.lastRender || now;
    const dt = clamp((now - prev) / 1000, 0, 0.05);
    this.lastRender = now;
    this._updateEffects(dt, now);

    ctx.setTransform(this.scaleX, 0, 0, this.scaleY, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.shadowBlur = 0;
    ctx.shadowColor = 'transparent';
    ctx.fillStyle = '#04060f';
    ctx.fillRect(0, 0, ARENA, ARENA);

    let mag = 0;
    if (this.shake.until > now) {
      const k = (this.shake.until - now) / this.shake.dur;
      mag = this.shake.mag * k * k;
    }
    const ox = (Math.random() * 2 - 1) * mag;
    const oy = (Math.random() * 2 - 1) * mag;

    ctx.save();
    ctx.translate(ox, oy);

    if (this.mode !== 'match' || !this.players.size) {
      this._drawIdle(ctx, now);
      ctx.restore();
      return;
    }

    const pair = this._getPair(now);
    const tanks = this._renderTanks(now, pair);
    const bullets = this._renderBullets(pair);

    this._drawFloor(ctx, now);
    this._updateTreads(tanks, now, dt);
    if (this.treads) {
      ctx.save();
      ctx.globalAlpha = 0.62;
      ctx.drawImage(this.treads, 0, 0, ARENA, ARENA);
      ctx.restore();
    }
    this._drawWalls(ctx, now);
    for (const t of tanks) this._drawTank(ctx, t, now);
    this._drawBullets(ctx, bullets, now);
    this._drawNameplates(ctx, tanks, now);
    this._drawEffects(ctx, now);
    this._drawFrame(ctx, now);

    ctx.restore();
  }

  _drawFloor(ctx, now) {
    const HALF = ARENA / 2;
    const g = ctx.createRadialGradient(HALF, HALF * 0.8333, 30, HALF, HALF, ARENA * 0.75);
    g.addColorStop(0, '#101c39');
    g.addColorStop(0.5, '#081022');
    g.addColorStop(1, '#03050d');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, ARENA, ARENA);

    ctx.save();
    ctx.strokeStyle = 'rgba(99,216,255,0.065)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 60; i < ARENA; i += 60) {
      ctx.moveTo(i + 0.5, 0);
      ctx.lineTo(i + 0.5, ARENA);
      ctx.moveTo(0, i + 0.5);
      ctx.lineTo(ARENA, i + 0.5);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(124,92,255,0.10)';
    ctx.beginPath();
    ctx.moveTo(HALF + 0.5, 0);
    ctx.lineTo(HALF + 0.5, ARENA);
    ctx.moveTo(0, HALF + 0.5);
    ctx.lineTo(ARENA, HALF + 0.5);
    ctx.stroke();

    const pulse = 0.5 + 0.5 * Math.sin(now / 900);
    ctx.strokeStyle = `rgba(99,216,255,${0.08 + pulse * 0.05})`;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(HALF, HALF, 96, 0, TAU);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(99,216,255,0.04)';
    ctx.beginPath();
    ctx.arc(HALF, HALF, 165, 0, TAU);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(255,179,71,0.18)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    const corners = [[16, 16, 1, 1], [ARENA - 16, 16, -1, 1], [16, ARENA - 16, 1, -1], [ARENA - 16, ARENA - 16, -1, -1]];
    for (const [cx, cy, sx, sy] of corners) {
      ctx.moveTo(cx + 26 * sx, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + 26 * sy);
    }
    ctx.stroke();

    const vg = ctx.createRadialGradient(HALF, HALF, 267, HALF, HALF, 747);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, 'rgba(0,0,0,0.45)');
    ctx.fillStyle = vg;
    ctx.fillRect(0, 0, ARENA, ARENA);
    ctx.restore();
  }

  _drawFrame(ctx, now) {
    const pulse = 0.5 + 0.5 * Math.sin(now / 1100);
    ctx.save();
    ctx.lineWidth = 8;
    ctx.strokeStyle = 'rgba(15,23,42,0.92)';
    ctx.strokeRect(1, 1, ARENA - 2, ARENA - 2);

    ctx.lineWidth = 2;
    ctx.strokeStyle = `rgba(99,216,255,${0.55 + pulse * 0.18})`;
    ctx.shadowColor = '#63d8ff';
    ctx.shadowBlur = 12;
    ctx.strokeRect(3.5, 3.5, ARENA - 7, ARENA - 7);
    ctx.shadowBlur = 0;

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(124,92,255,0.4)';
    ctx.strokeRect(7.5, 7.5, ARENA - 15, ARENA - 15);

    ctx.lineWidth = 2.5;
    ctx.strokeStyle = 'rgba(255,179,71,0.75)';
    ctx.beginPath();
    const corners = [[11, 11, 1, 1], [ARENA - 11, 11, -1, 1], [11, ARENA - 11, 1, -1], [ARENA - 11, ARENA - 11, -1, -1]];
    for (const [cx, cy, sx, sy] of corners) {
      ctx.moveTo(cx + 24 * sx, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + 24 * sy);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(99,216,255,0.24)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let p = 60; p < ARENA; p += 60) {
      ctx.moveTo(p, 3);
      ctx.lineTo(p, 9);
      ctx.moveTo(p, ARENA - 3);
      ctx.lineTo(p, ARENA - 9);
      ctx.moveTo(3, p);
      ctx.lineTo(9, p);
      ctx.moveTo(ARENA - 3, p);
      ctx.lineTo(ARENA - 9, p);
    }
    ctx.stroke();
    ctx.restore();
  }

  _drawWalls(ctx, now) {
    for (const w of this.walls) {
      if (w.type === 'steel') this._drawSteelWall(ctx, w);
      else this._drawBrickWall(ctx, w, now);
    }
  }

  _drawSteelWall(ctx, w) {
    const { x, y, w: ww, h: hh } = w;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.6)';
    ctx.shadowBlur = 9;
    ctx.shadowOffsetY = 3;
    const g = ctx.createLinearGradient(x, y, x + ww, y + hh);
    g.addColorStop(0, '#40536f');
    g.addColorStop(0.45, '#26344b');
    g.addColorStop(1, '#101827');
    ctx.fillStyle = g;
    roundRectPath(ctx, x + 1, y + 1, ww - 2, hh - 2, 4);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    ctx.strokeStyle = 'rgba(170,205,255,0.30)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x + 3, y + hh - 4);
    ctx.lineTo(x + 3, y + 3);
    ctx.lineTo(x + ww - 4, y + 3);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.beginPath();
    ctx.moveTo(x + ww - 3, y + 4);
    ctx.lineTo(x + ww - 3, y + hh - 3);
    ctx.lineTo(x + 4, y + hh - 3);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(120,160,210,0.16)';
    ctx.lineWidth = 1;
    roundRectPath(ctx, x + 8, y + 8, ww - 16, hh - 16, 3);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(120,200,255,0.10)';
    ctx.beginPath();
    ctx.moveTo(x + 12, y + hh - 12);
    ctx.lineTo(x + ww - 12, y + 12);
    ctx.stroke();

    ctx.fillStyle = 'rgba(190,220,255,0.45)';
    const pts = [[x + 8, y + 8], [x + ww - 8, y + 8], [x + 8, y + hh - 8], [x + ww - 8, y + hh - 8]];
    for (const [px, py] of pts) {
      ctx.beginPath();
      ctx.arc(px, py, 1.4, 0, TAU);
      ctx.fill();
    }
    ctx.restore();
  }

  _drawBrickWall(ctx, w, now) {
    const { x, y, w: ww, h: hh } = w;
    const cracked = w.hp <= 1;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.55)';
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 3;
    const g = ctx.createLinearGradient(x, y, x + ww, y + hh);
    if (cracked) {
      g.addColorStop(0, '#b9663d');
      g.addColorStop(0.5, '#97482a');
      g.addColorStop(1, '#5f2a16');
    } else {
      g.addColorStop(0, '#dc7f4d');
      g.addColorStop(0.5, '#b85d33');
      g.addColorStop(1, '#7d3a20');
    }
    ctx.fillStyle = g;
    roundRectPath(ctx, x + 1, y + 1, ww - 2, hh - 2, 3);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    ctx.save();
    roundRectPath(ctx, x + 1, y + 1, ww - 2, hh - 2, 3);
    ctx.clip();
    ctx.strokeStyle = 'rgba(58,22,10,0.48)';
    ctx.lineWidth = 1.3;
    const rows = Math.max(2, Math.round(hh / 15));
    const rowH = hh / rows;
    ctx.beginPath();
    for (let r = 1; r < rows; r++) {
      ctx.moveTo(x + 1, y + r * rowH);
      ctx.lineTo(x + ww - 1, y + r * rowH);
    }
    for (let r = 0; r < rows; r++) {
      const offset = r % 2 ? ww * 0.25 : ww * 0.5;
      for (let cx = x + offset; cx < x + ww - 2; cx += ww * 0.5) {
        ctx.moveTo(cx, y + r * rowH);
        ctx.lineTo(cx, y + (r + 1) * rowH);
      }
    }
    ctx.stroke();
    ctx.restore();

    ctx.strokeStyle = 'rgba(255,205,160,0.30)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(x + 2.5, y + hh - 4);
    ctx.lineTo(x + 2.5, y + 2.5);
    ctx.lineTo(x + ww - 4, y + 2.5);
    ctx.stroke();

    if (cracked) {
      const pulse = 0.7 + 0.3 * Math.sin(now / 320 + x * 0.05);
      ctx.strokeStyle = 'rgba(20,10,6,0.9)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x + ww * 0.26, y + 3);
      ctx.lineTo(x + ww * 0.42, y + hh * 0.32);
      ctx.lineTo(x + ww * 0.34, y + hh * 0.52);
      ctx.lineTo(x + ww * 0.54, y + hh * 0.72);
      ctx.lineTo(x + ww * 0.48, y + hh - 3);
      ctx.moveTo(x + ww * 0.42, y + hh * 0.32);
      ctx.lineTo(x + ww * 0.7, y + hh * 0.44);
      ctx.lineTo(x + ww * 0.82, y + hh * 0.38);
      ctx.stroke();
      ctx.strokeStyle = `rgba(255,190,120,${0.32 * pulse})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x + ww * 0.28, y + 4);
      ctx.lineTo(x + ww * 0.44, y + hh * 0.33);
      ctx.lineTo(x + ww * 0.36, y + hh * 0.53);
      ctx.stroke();
      ctx.fillStyle = 'rgba(20,10,6,0.55)';
      ctx.beginPath();
      ctx.moveTo(x + ww - 2, y + hh * 0.12);
      ctx.lineTo(x + ww * 0.8, y + hh * 0.18);
      ctx.lineTo(x + ww * 0.86, y + hh * 0.34);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  _drawTank(ctx, t, now) {
    const flash = clamp((t.flashUntil - now) / FLASH_MS, 0, 1);
    const alive = t.alive !== false;
    const color = t.color;

    ctx.save();
    ctx.translate(t.x, t.y);

    if (!alive) {
      ctx.fillStyle = 'rgba(0,0,0,0.4)';
      ctx.beginPath();
      ctx.ellipse(0, 4, 20, 15, 0, 0, TAU);
      ctx.fill();
      ctx.rotate(t.hullDeg * DEG);
      ctx.fillStyle = '#2b303a';
      roundRectPath(ctx, -15, -12, 30, 24, 5);
      ctx.fill();
      ctx.strokeStyle = 'rgba(150,158,172,0.55)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = '#15181f';
      roundRectPath(ctx, -16, -14, 32, 4, 2);
      ctx.fill();
      roundRectPath(ctx, -16, 10, 32, 4, 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(8,10,14,0.9)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(-8, -6);
      ctx.lineTo(0, 1);
      ctx.lineTo(6, -4);
      ctx.moveTo(-2, 2);
      ctx.lineTo(4, 8);
      ctx.stroke();
      ctx.rotate(-t.hullDeg * DEG);
      ctx.fillStyle = '#1d222c';
      ctx.beginPath();
      ctx.arc(0, 0, 8, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = 'rgba(150,160,175,0.35)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(0, 0, 8, 0, TAU);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,120,90,0.45)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(-4, -4);
      ctx.lineTo(4, 4);
      ctx.moveTo(4, -4);
      ctx.lineTo(-4, 4);
      ctx.stroke();
      if (flash > 0) {
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = flash * 0.8;
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(0, 0, 18, 0, TAU);
        ctx.fill();
        ctx.restore();
      }
      ctx.restore();
      return;
    }

    ctx.fillStyle = 'rgba(0,0,0,0.42)';
    ctx.beginPath();
    ctx.ellipse(1, 5, 20, 14, 0, 0, TAU);
    ctx.fill();

    const glow = ctx.createRadialGradient(0, 0, 4, 0, 0, 27);
    glow.addColorStop(0, rgba(color, 0.26));
    glow.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(0, 0, 27, 0, TAU);
    ctx.fill();

    if (t.cooldownMs > 1) {
      const ratio = clamp(t.cooldownMs / COOLDOWN_MS, 0, 1);
      ctx.strokeStyle = 'rgba(255,179,71,0.14)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, 23, 0, TAU);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,179,71,0.82)';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(0, 0, 23, -Math.PI / 2, -Math.PI / 2 + TAU * (1 - ratio));
      ctx.stroke();
      ctx.lineCap = 'butt';
    } else {
      ctx.fillStyle = 'rgba(125,255,138,0.55)';
      ctx.beginPath();
      ctx.arc(0, -23, 1.7, 0, TAU);
      ctx.fill();
    }

    ctx.save();
    ctx.rotate(t.hullDeg * DEG);
    ctx.fillStyle = '#0a0e18';
    roundRectPath(ctx, -16, -14, 32, 5, 2);
    ctx.fill();
    roundRectPath(ctx, -16, 9, 32, 5, 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(160,185,220,0.18)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = -12; i <= 12; i += 4) {
      ctx.moveTo(i, -13.5);
      ctx.lineTo(i, -10);
      ctx.moveTo(i, 10);
      ctx.lineTo(i, 13.5);
    }
    ctx.stroke();

    const hg = ctx.createLinearGradient(0, -12, 0, 12);
    hg.addColorStop(0, lighten(color, 0.34));
    hg.addColorStop(0.48, shade(color, 0.85));
    hg.addColorStop(1, shade(color, 0.42));
    ctx.fillStyle = hg;
    roundRectPath(ctx, -15, -11, 30, 22, 5);
    ctx.fill();
    ctx.strokeStyle = rgba(color, 0.95);
    ctx.lineWidth = 1.6;
    ctx.shadowColor = color;
    ctx.shadowBlur = 8;
    ctx.stroke();
    ctx.shadowBlur = 0;

    ctx.fillStyle = 'rgba(255,255,255,0.10)';
    roundRectPath(ctx, 2, -8, 9, 16, 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.28)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(-11, -7.5);
    ctx.lineTo(9, -7.5);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(0,0,0,0.32)';
    ctx.beginPath();
    ctx.moveTo(-10, -4.5);
    ctx.lineTo(-4, -4.5);
    ctx.moveTo(-10, 4.5);
    ctx.lineTo(-4, 4.5);
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.rotate(t.turretDeg * DEG);
    const bg = ctx.createLinearGradient(6, 0, 30, 0);
    bg.addColorStop(0, '#2b3a55');
    bg.addColorStop(0.6, '#a7c7ee');
    bg.addColorStop(1, '#eff8ff');
    ctx.fillStyle = bg;
    roundRectPath(ctx, 4, -2.5, 25, 5, 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.5)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = color;
    roundRectPath(ctx, 25, -3.2, 4.5, 6.4, 1.5);
    ctx.fill();

    const tg = ctx.createRadialGradient(-2.5, -3, 1, 0, 0, 11);
    tg.addColorStop(0, lighten(color, 0.55));
    tg.addColorStop(0.65, shade(color, 0.78));
    tg.addColorStop(1, shade(color, 0.42));
    ctx.fillStyle = tg;
    ctx.beginPath();
    ctx.arc(0, 0, 9.5, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = rgba(color, 1);
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(5,10,20,0.55)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(0, 0, 4.2, 0, TAU);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.38)';
    ctx.beginPath();
    ctx.arc(-2.2, -2.4, 1.7, 0, TAU);
    ctx.fill();
    ctx.restore();

    if (flash > 0) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = flash * 0.85;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(0, 0, 20, 0, TAU);
      ctx.fill();
      ctx.restore();
    }
    ctx.restore();
  }

  _drawBullets(ctx, bullets, now) {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const b of bullets) {
      const color = b.color;
      let hist = this.bulletTrails.get(b.id);
      if (!hist) {
        hist = [];
        this.bulletTrails.set(b.id, hist);
      }
      hist.push({ x: b.x, y: b.y, t: now });
      while (hist.length > 7 || (hist.length > 1 && now - hist[0].t > 115)) hist.shift();

      if (hist.length > 1) {
        for (let i = 1; i < hist.length; i++) {
          const p0 = hist[i - 1];
          const p1 = hist[i];
          const k = i / hist.length;
          ctx.strokeStyle = rgba(color, 0.5 * k);
          ctx.lineWidth = 1.2 + 4 * k;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.stroke();
        }
      }

      const speed = Math.hypot(b.vx, b.vy) || 1;
      const nx = b.vx / speed;
      const ny = b.vy / speed;
      const tailX = b.x - nx * 28;
      const tailY = b.y - ny * 28;
      const grd = ctx.createLinearGradient(tailX, tailY, b.x, b.y);
      grd.addColorStop(0, rgba(color, 0));
      grd.addColorStop(0.65, rgba(color, 0.45));
      grd.addColorStop(1, '#ffffff');
      ctx.strokeStyle = grd;
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(tailX, tailY);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();

      const g = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, 16);
      g.addColorStop(0, 'rgba(255,255,255,0.95)');
      g.addColorStop(0.3, rgba(color, 0.8));
      g.addColorStop(1, rgba(color, 0));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(b.x, b.y, 16, 0, TAU);
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(b.x, b.y, 3.2, 0, TAU);
      ctx.fill();
    }
    ctx.restore();
  }

  _drawNameplates(ctx, tanks, now) {
    const placed = [];
    const ordered = [...tanks].sort((a, b) => Number(a.alive === false) - Number(b.alive === false));
    const pipsW = MAX_HP * 6 + (MAX_HP - 1) * 2;

    for (const t of ordered) {
      const alive = t.alive !== false;
      const forfeited = t.forfeited === true;
      ctx.font = FONT_NAME;
      const nameText = truncateText(ctx, t.name || `Tank ${t.seat}`, 96);
      const nameW = ctx.measureText(nameText).width;
      ctx.font = FONT_MODEL;
      let secondText;
      if (alive) {
        secondText = t.model ? truncateText(ctx, t.model, 84) : '';
      } else {
        secondText = forfeited ? 'OUT · 失联' : 'OUT';
      }
      const secondW = ctx.measureText(secondText).width;
      const showPips = alive;
      const contentW = Math.max(nameW, secondW + (showPips && secondText ? pipsW + 7 : 0));
      const w = Math.max(58, contentW + 22);
      const h = 30;
      const cx = t.x;
      const cy = t.y;
      const prefBelow = cy < 140;
      const prefAbove = cy > 590;

      const rawCandidates = [];
      const above = { x: cx - w / 2, y: cy - 24 - h };
      const below = { x: cx - w / 2, y: cy + 24 };
      const right = { x: cx + 25, y: cy - h / 2 };
      const left = { x: cx - 25 - w, y: cy - h / 2 };
      const aboveL = { x: cx - w * 0.78, y: cy - 28 - h };
      const aboveR = { x: cx - w * 0.22, y: cy - 28 - h };
      const belowL = { x: cx - w * 0.78, y: cy + 28 };
      const belowR = { x: cx - w * 0.22, y: cy + 28 };
      if (prefBelow) {
        rawCandidates.push(below, belowL, belowR, right, left, above, aboveL, aboveR);
      } else if (prefAbove) {
        rawCandidates.push(above, aboveL, aboveR, left, right, below, belowL, belowR);
      } else {
        rawCandidates.push(above, below, aboveL, aboveR, belowL, belowR, right, left);
      }

      let chosen = null;
      let bestOverlap = Infinity;
      for (const c of rawCandidates) {
        const rect = {
          x: clamp(c.x, 4, ARENA - 4 - w),
          y: clamp(c.y, 4, ARENA - 4 - h),
          w, h,
        };
        let overlap = 0;
        for (const p of placed) {
          const ox = Math.max(0, Math.min(rect.x + rect.w, p.x + p.w) - Math.max(rect.x, p.x));
          const oy = Math.max(0, Math.min(rect.y + rect.h, p.y + p.h) - Math.max(rect.y, p.y));
          overlap += ox * oy;
        }
        if (overlap === 0) {
          chosen = rect;
          break;
        }
        if (overlap < bestOverlap) {
          bestOverlap = overlap;
          chosen = rect;
        }
      }
      if (!chosen) continue;
      placed.push(chosen);

      const rx = chosen.x;
      const ry = chosen.y;
      const color = t.color;

      ctx.save();
      if (!alive) ctx.globalAlpha = 0.72;
      roundRectPath(ctx, rx, ry, w, h, 6);
      ctx.fillStyle = 'rgba(5,9,22,0.82)';
      ctx.fill();
      ctx.strokeStyle = alive ? rgba(color, 0.55) : 'rgba(150,160,180,0.3)';
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = alive ? color : 'rgba(140,150,170,0.65)';
      roundRectPath(ctx, rx, ry + 4, 3, h - 8, 1.5);
      ctx.fill();

      const flash = clamp((t.flashUntil - now) / FLASH_MS, 0, 1);
      if (flash > 0) {
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = flash * 0.35;
        ctx.fillStyle = '#ffffff';
        roundRectPath(ctx, rx, ry, w, h, 6);
        ctx.fill();
        ctx.restore();
      }

      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.font = FONT_NAME;
      ctx.fillStyle = alive ? '#eef6ff' : '#b8c0d0';
      ctx.fillText(nameText, rx + 10, ry + 10.5);

      ctx.font = FONT_MODEL;
      ctx.fillStyle = alive ? 'rgba(168,190,225,0.85)' : 'rgba(255,179,71,0.95)';
      ctx.fillText(secondText, rx + 10, ry + 21.5);

      if (showPips) {
        const px0 = rx + w - pipsW - 7;
        const pipY = ry + 19.5;
        const hpColors = ['#ff6b9d', '#ffe066', '#7dff8a'];
        for (let i = 0; i < MAX_HP; i++) {
          const px = px0 + i * 8;
          roundRectPath(ctx, px, pipY, 6, 3.4, 1.2);
          ctx.fillStyle = i < t.hp ? hpColors[clamp(t.hp - 1, 0, 2)] || color : 'rgba(255,255,255,0.13)';
          ctx.fill();
        }
      }
      ctx.restore();
    }
  }

  _drawEffects(ctx, now) {
    // rings
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const r of this.rings) {
      const k = clamp(r.life / r.maxLife, 0, 1);
      const ease = 1 - (1 - k) * (1 - k);
      const radius = r.r0 + (r.r1 - r.r0) * ease;
      ctx.strokeStyle = rgba(r.color, (1 - k) * 0.78);
      ctx.lineWidth = Math.max(0.4, r.width * (1 - k * 0.55));
      ctx.beginPath();
      ctx.arc(r.x, r.y, Math.max(0.1, radius), 0, TAU);
      ctx.stroke();
    }
    ctx.restore();

    // particles
    for (const p of this.particles) {
      const k = clamp(p.life / p.maxLife, 0, 1);
      const alpha = k;
      if (p.type === 'spark') {
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.strokeStyle = rgba(p.color, alpha * 0.95);
        ctx.lineWidth = p.size;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - p.vx * 0.024, p.y - p.vy * 0.024);
        ctx.stroke();
        ctx.restore();
      } else if (p.type === 'dot' || p.type === 'dust') {
        ctx.save();
        if (p.type === 'dot') ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = rgba(p.color, alpha * (p.type === 'dot' ? 0.95 : 0.75));
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, TAU);
        ctx.fill();
        ctx.restore();
      } else if (p.type === 'smoke') {
        ctx.save();
        ctx.fillStyle = rgba(p.color, alpha * 0.24);
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, TAU);
        ctx.fill();
        ctx.restore();
      } else if (p.type === 'debris') {
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot || 0);
        ctx.fillStyle = rgba(p.color, Math.min(1, alpha * 1.3));
        ctx.fillRect(-p.size / 2, -p.size * 0.35, p.size, p.size * 0.7);
        ctx.strokeStyle = 'rgba(0,0,0,0.35)';
        ctx.lineWidth = 1;
        ctx.strokeRect(-p.size / 2, -p.size * 0.35, p.size, p.size * 0.7);
        ctx.restore();
      }
    }

    // muzzle flashes
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const m of this.muzzles) {
      const k = clamp((now - m.start) / m.dur, 0, 1);
      const alpha = (1 - k) * (1 - k);
      ctx.save();
      ctx.translate(m.x, m.y);
      ctx.rotate(m.angle * DEG);
      const len = 18 + 16 * (1 - k);
      const spread = 7 + 5 * (1 - k);
      const grd = ctx.createLinearGradient(0, 0, len, 0);
      grd.addColorStop(0, `rgba(255,250,220,${0.9 * alpha})`);
      grd.addColorStop(0.35, rgba(m.color, 0.75 * alpha));
      grd.addColorStop(1, rgba(m.color, 0));
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.moveTo(8, 0);
      ctx.lineTo(len, -spread);
      ctx.lineTo(len + 5, 0);
      ctx.lineTo(len, spread);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = `rgba(255,240,200,${0.7 * alpha})`;
      ctx.beginPath();
      ctx.arc(11, 0, 4 + 4 * (1 - k), 0, TAU);
      ctx.fill();
      ctx.restore();
    }
    ctx.restore();
  }

  _drawIdle(ctx, now) {
    // 旧 UI 以 720 为基准设计：用缩放映射到 960 逻辑场地。
    ctx.save();
    ctx.scale(ARENA / 720, ARENA / 720);
    const g = ctx.createRadialGradient(360, 320, 30, 360, 360, 540);
    g.addColorStop(0, '#111d3e');
    g.addColorStop(0.5, '#070c1d');
    g.addColorStop(1, '#03050d');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, ARENA, ARENA);

    const off = (now * 0.012) % 60;
    ctx.save();
    ctx.strokeStyle = 'rgba(99,216,255,0.07)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = -60 + off; x < ARENA; x += 60) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, ARENA);
    }
    for (let y = -60 + off; y < ARENA; y += 60) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(ARENA, y + 0.5);
    }
    ctx.stroke();
    ctx.restore();

    const pulse = 0.5 + 0.5 * Math.sin(now / 1100);
    ctx.save();
    ctx.translate(360, 350);
    ctx.strokeStyle = `rgba(99,216,255,${0.16 + pulse * 0.12})`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, 178, 0, TAU);
    ctx.stroke();

    ctx.save();
    ctx.setLineDash([8, 16]);
    ctx.lineDashOffset = -now * 0.022;
    ctx.strokeStyle = 'rgba(124,92,255,0.42)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, 0, 232, 0, TAU);
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.setLineDash([3, 22]);
    ctx.lineDashOffset = now * 0.016;
    ctx.strokeStyle = 'rgba(255,179,71,0.28)';
    ctx.beginPath();
    ctx.arc(0, 0, 132, 0, TAU);
    ctx.stroke();
    ctx.restore();

    // faint tank reticle silhouette
    ctx.save();
    ctx.globalAlpha = 0.35;
    ctx.strokeStyle = 'rgba(99,216,255,0.35)';
    ctx.lineWidth = 1.4;
    ctx.save();
    ctx.rotate(now * 0.00008);
    ctx.strokeRect(-34, -26, 68, 52);
    ctx.beginPath();
    ctx.arc(0, 0, 17, 0, TAU);
    ctx.stroke();
    ctx.strokeRect(17, -5, 46, 10);
    ctx.restore();
    ctx.restore();
    ctx.restore();

    // scan sweep
    const sweepY = (now * 0.045) % (ARENA + 160) - 80;
    const sw = ctx.createLinearGradient(0, sweepY - 40, 0, sweepY + 40);
    sw.addColorStop(0, 'rgba(99,216,255,0)');
    sw.addColorStop(0.5, 'rgba(99,216,255,0.07)');
    sw.addColorStop(1, 'rgba(99,216,255,0)');
    ctx.fillStyle = sw;
    ctx.fillRect(0, sweepY - 40, ARENA, 80);

    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(234,246,255,0.94)';
    ctx.font = FONT_IDLE_TITLE;
    ctx.shadowColor = 'rgba(99,216,255,0.55)';
    ctx.shadowBlur = 22;
    ctx.fillText('ARENA STANDBY', 360, 458);
    ctx.shadowBlur = 0;
    ctx.font = FONT_IDLE_SUB;
    ctx.fillStyle = 'rgba(155,185,220,0.85)';
    ctx.fillText('等 待  A I 入 场  ·  WAITING FOR CHALLENGERS', 360, 500);

    const dots = 3;
    for (let i = 0; i < dots; i++) {
      const ph = (now / 420 + i * 0.9) % 3;
      const alpha = ph < 1 ? 0.25 + ph * 0.75 : Math.max(0.12, 1 - (ph - 1) * 0.6);
      ctx.fillStyle = `rgba(99,216,255,${alpha})`;
      ctx.beginPath();
      ctx.arc(360 + (i - 1) * 16, 534, 3.2, 0, TAU);
      ctx.fill();
    }
    ctx.restore();

    const vg = ctx.createRadialGradient(360, 360, 220, 360, 360, 560);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, 'rgba(0,0,0,0.5)');
    ctx.fillStyle = vg;
    ctx.fillRect(0, 0, ARENA, ARENA);
    ctx.restore();
    this._drawFrame(ctx, now);
  }
}

function bulletView(b, x, y, renderer) {
  const meta = renderer.players.get(b.owner);
  return {
    id: b.id,
    owner: b.owner,
    x,
    y,
    vx: b.vx,
    vy: b.vy,
    color: safeColor(meta?.color, FALLBACK_COLORS[((b.owner | 0) % FALLBACK_COLORS.length + FALLBACK_COLORS.length) % FALLBACK_COLORS.length]),
  };
}
