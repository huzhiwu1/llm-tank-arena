#!/usr/bin/env python3
"""Python sample agent for LLM Tank Arena (requires `pip install websockets`).

Run:  python3 agents/python_ws_agent.py
Env:  TANK_WS      WebSocket endpoint        (default ws://127.0.0.1:3000/ws)
      AGENT_NAME   display name              (default PyBot)
      AGENT_MODEL  self-reported model tag   (default python-sample)
      REJOIN=1     auto re-join after match_end (default: print result and exit 0)
Args: --ws=... --name=... --model=... override the env vars.
"""

import asyncio
import json
import math
import os
import sys
import time

try:
    import websockets
    from websockets.exceptions import ConnectionClosed
except ImportError:
    print("missing dependency: pip install websockets", file=sys.stderr)
    sys.exit(1)

ARENA = 960.0
MARGIN = 18.0  # tank radius 16 + 2px padding
SEND_GAP_S = 0.4  # send at most ~every 400ms (don't flood)
CHANGE_GAP_S = 0.12  # ...but react quickly when the decision changes
TTL_MS = 1500  # command lives 1.5s; refreshed far more often than that


def arg(key, fallback):
    prefix = f"--{key}="
    for a in sys.argv[1:]:
        if a.startswith(prefix):
            return a[len(prefix):]
    return fallback


def norm360(deg):
    return deg % 360.0


def clamp(v, lo, hi):
    return min(hi, max(lo, v))


def angle_delta(frm, to):
    """Shortest signed rotation from `frm` to `to`, in (-180, 180]."""
    d = norm360(to - frm)
    if d > 180.0:
        d -= 360.0
    return d


class Agent:
    def __init__(self, ws_url, name, model, rejoin):
        self.ws_url = ws_url
        self.name = name
        self.model = model
        self.rejoin = rejoin
        self.ws = None
        self.seq = 0
        self.my_seat = None
        self.last_state = None
        self.walls = []
        self.last_sent = -1e9
        self.last_sig = ""
        self.closing = False
        self.act_task = None
        self.pending_task = None

    async def send(self, obj):
        if self.ws is None or self.closing:
            return False
        try:
            await self.ws.send(json.dumps(obj))
            return True
        except ConnectionClosed:
            return False

    async def join(self):
        if await self.send({"type": "join", "name": self.name, "model": self.model}):
            print(f"[agent] joining queue as {self.name} ({self.model})", flush=True)

    def blocked(self, x, y):
        if x < MARGIN or x > ARENA - MARGIN or y < MARGIN or y > ARENA - MARGIN:
            return True
        for w in self.walls:
            if (
                x > w["x"] - MARGIN
                and x < w["x"] + w["w"] + MARGIN
                and y > w["y"] - MARGIN
                and y < w["y"] + w["h"] + MARGIN
            ):
                return True
        return False

    def decide(self, state):
        me = state.get("me")
        enemies = [
            t for t in (state.get("tanks") or []) if t.get("alive") and not t.get("forfeited")
        ]
        if not me or not me.get("alive") or not enemies:
            return {
                "target": -1,
                "throttle": 0.0,
                "turn": 0.0,
                "turret": norm360(float(me.get("turretDeg", 0)) if me else 0.0),
                "fire": False,
            }

        target = min(
            enemies, key=lambda t: math.hypot(t["x"] - me["x"], t["y"] - me["y"])
        )
        dist = math.hypot(target["x"] - me["x"], target["y"] - me["y"])
        bearing = norm360(math.degrees(math.atan2(target["y"] - me["y"], target["x"] - me["x"])))
        turret_err = angle_delta(me["turretDeg"], bearing)
        hull_err = angle_delta(me["hullDeg"], bearing)

        # Hull turns toward the enemy; turret aims via shortest arc.
        turn = clamp(hull_err / 45.0, -1.0, 1.0)
        throttle = 1.0 if dist > 280 else (-0.8 if dist < 150 else 0.15)

        # Light wall avoidance: probe 60px ahead along the hull; if blocked, back off and steer to the clear side.
        def probe(offset_deg):
            a = math.radians(me["hullDeg"] + offset_deg)
            return not self.blocked(me["x"] + math.cos(a) * 60, me["y"] + math.sin(a) * 60)

        if not probe(0):
            left, right = probe(-55), probe(55)
            if throttle > 0:
                throttle = -0.5
            if left and not right:
                turn = -1.0
            elif right and not left:
                turn = 1.0
            else:
                turn = 1.0 if hull_err >= 0 else -1.0

        fire = abs(turret_err) < 12.0
        return {
            "target": target.get("seat"),
            "throttle": throttle,
            "turn": turn,
            "turret": bearing,
            "fire": fire,
        }

    async def send_act(self, cmd):
        self.seq += 1
        ok = await self.send(
            {
                "type": "act",
                "seq": self.seq,
                "throttle": round(cmd["throttle"], 3),
                "turn": round(cmd["turn"], 3),
                "turret": round(cmd["turret"], 1),
                "fire": bool(cmd["fire"]),
                "ttlMs": TTL_MS,
            }
        )
        if ok:
            self.last_sent = time.monotonic()
        return ok

    async def maybe_act(self, force=False):
        state = self.last_state
        if not state or state.get("phase") != "playing":
            return
        cmd = self.decide(state)
        sig = "|".join(
            [
                str(cmd["target"]),
                f'{cmd["throttle"]:.2f}',
                f'{cmd["turn"]:.2f}',
                str(round(cmd["turret"] / 5.0)),
                str(cmd["fire"]),
                str(state.get("wallsVersion")),
                str(state.get("me", {}).get("alive")),
            ]
        )
        now = time.monotonic()
        due = now - self.last_sent >= SEND_GAP_S
        changed = sig != self.last_sig and now - self.last_sent >= CHANGE_GAP_S
        if (force or due or changed) and await self.send_act(cmd):
            self.last_sig = sig

    async def act_loop(self):
        try:
            while True:
                await asyncio.sleep(0.1)
                if self.closing:
                    return
                await self.maybe_act()
        except asyncio.CancelledError:
            pass

    def reset_match(self):
        self.last_state = None
        self.last_sig = ""
        self.last_sent = -1e9
        self.walls = []

    def report_end(self, msg):
        print(f"[agent] match_end reason={msg.get('reason')} durationMs={msg.get('durationMs')}", flush=True)
        for r in msg.get("ranking") or []:
            me = " <- me" if r.get("seat") == self.my_seat else ""
            forfeited = " forfeited" if r.get("forfeited") else ""
            print(
                f"  #{r.get('rank')} seat={r.get('seat')} {r.get('name')} ({r.get('model') or '-'}) "
                f"hp={r.get('hp')} kills={r.get('kills')} dmg={r.get('damage')} "
                f"survivedMs={r.get('survivedMs')}{forfeited}{me}",
                flush=True,
            )

    async def _rejoin_later(self):
        await asyncio.sleep(0.3)
        if not self.closing:
            await self.join()

    async def handle(self, msg):
        mtype = msg.get("type")
        if mtype == "welcome":
            print(f"[agent] server welcome (rulesVersion={msg.get('rulesVersion')})", flush=True)
            await self.join()
        elif mtype == "queued":
            print(
                f"[agent] queued as {msg.get('name')} ({msg.get('model') or '-'}) "
                f"color={msg.get('color')} position={msg.get('position')}/{msg.get('queueSize')}",
                flush=True,
            )
        elif mtype == "ready_check":
            # 观战页点击开始后：读地图/出生点/规则/简报，再确认就绪；全员确认后才会 3 秒倒计时开打。
            self.reset_match()
            if isinstance(msg.get("walls"), list):
                self.walls = list(msg.get("walls") or [])
            self.my_seat = msg.get("seat")
            spawn = msg.get("spawn") or {}
            print(
                f"[agent] ready_check match={msg.get('matchId')} seat={self.my_seat} "
                f"spawn=({round(spawn.get('x', 0))},{round(spawn.get('y', 0))}) "
                f"ready={msg.get('readyCount')}/{msg.get('total')} deadline={msg.get('readyTimeoutMs')}ms -> sending ready",
                flush=True,
            )
            await self.send({"type": "ready"})
        elif mtype == "ready_ack":
            print(f"[agent] ready_ack {msg.get('readyCount')}/{msg.get('total')} allReady={msg.get('allReady')}", flush=True)
        elif mtype == "ready_waiting":
            print(f"[agent] waiting for other AIs to ready ({msg.get('readyCount')}/{msg.get('total')})", flush=True)
        elif mtype == "match_started":
            self.reset_match()
            self.walls = list(msg.get("walls") or self.walls or [])
            self.my_seat = msg.get("seat")
            print(
                f"[agent] match {msg.get('matchId')} starts in {msg.get('startsInMs')}ms "
                f"seat={self.my_seat} name={msg.get('name')} seed={msg.get('seed')}",
                flush=True,
            )
        elif mtype == "state":
            if msg.get("phase") == "playing":
                if isinstance(msg.get("walls"), list):
                    self.walls = msg["walls"]
                self.last_state = msg
                for ev in msg.get("events") or []:
                    if ev.get("type") in ("destroyed", "forfeit"):
                        print(f"[agent] event {ev.get('type')}: {json.dumps(ev)}", flush=True)
                await self.maybe_act()
        elif mtype == "match_end":
            self.report_end(msg)
            if self.rejoin:
                self.reset_match()
                print("[agent] REJOIN=1: re-joining queue...", flush=True)
                self.pending_task = asyncio.create_task(self._rejoin_later())
            else:
                return 0
        elif mtype == "match_canceled":
            print(f"[agent] match canceled: {msg.get('reason')}", flush=True)
            if self.rejoin:
                # Server re-queues surviving participants automatically; wait for `queued`.
                self.reset_match()
            else:
                return 0
        elif mtype == "idle":
            print(f"[agent] idle: {msg.get('message', '')}", flush=True)
        elif mtype == "error":
            print(f"[agent] error {msg.get('code')}: {msg.get('message')}", file=sys.stderr, flush=True)
            if msg.get("code") in ("invalid_name", "queue_full"):
                return 1
        else:
            print(f"[agent] unhandled message type: {mtype}", flush=True)
        return None

    async def run(self):
        try:
            self.ws = await websockets.connect(self.ws_url)
        except OSError as exc:
            print(f"[ws] cannot connect to {self.ws_url}: {exc} — is the server running?", file=sys.stderr)
            return 1
        print(f"[ws] connected {self.ws_url}", flush=True)
        self.act_task = asyncio.create_task(self.act_loop())
        try:
            async for raw in self.ws:
                try:
                    msg = json.loads(raw)
                except (ValueError, TypeError):
                    print("[ws] non-JSON frame ignored", file=sys.stderr, flush=True)
                    continue
                code = await self.handle(msg)
                if code is not None:
                    self.closing = True
                    return code
            if not self.closing:
                print("[ws] connection closed unexpectedly by server", file=sys.stderr, flush=True)
                return 1
            return 0
        except ConnectionClosed as exc:
            if self.closing:
                return 0
            print(f"[ws] closed unexpectedly: {exc}", file=sys.stderr, flush=True)
            return 1
        finally:
            self.closing = True
            for task in (self.act_task, self.pending_task):
                if task:
                    task.cancel()
            try:
                await self.ws.close()
            except Exception:
                pass


def main():
    ws_url = arg("ws", os.environ.get("TANK_WS", "ws://127.0.0.1:3000/ws"))
    name = arg("name", os.environ.get("AGENT_NAME", "PyBot"))
    model = arg("model", os.environ.get("AGENT_MODEL", "python-sample"))
    rejoin = os.environ.get("REJOIN") == "1"
    try:
        return asyncio.run(Agent(ws_url, name, model, rejoin).run())
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
