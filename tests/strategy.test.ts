import test from "node:test";
import assert from "node:assert/strict";
import { parseCondition, evalCondition, parseAction, actionSteer, losClear, pointSafe, bulletSelfDanger } from "../src/server/strategy.ts";
import type { TankState, Wall } from "../src/types.ts";
import { RULES } from "../src/rules.ts";

const me = { seat: 0, seatIndex: 0, name: "a", model: "", color: "", x: 100, y: 100, hullDeg: 0, turretDeg: 0, speed: 0, hp: 3, cooldownMs: 0, alive: true, forfeited: false, kills: 0, damage: 0, damageTaken: 0, sinceLastCommandMs: 0 } as unknown as TankState;
const foe = { ...me, seat: 1, x: 300, y: 100 } as TankState;
const far = { ...me, seat: 2, x: 600, y: 100 } as TankState;
const walls: Wall[] = [{ x: 180, y: 60, w: 20, h: 80, type: "steel", hp: Infinity } as unknown as Wall];
const ctx = { me, tanks: [me, foe, far], walls, hitReceivedSinceStep: true, threat: false };

test("strategy: condition parsing & evaluation", () => {
  assert.equal(parseCondition("bad"), null);
  assert.equal(evalCondition(parseCondition("hit_received")!, ctx), true);
  assert.equal(evalCondition(parseCondition("range_lt:1:250")!, ctx), true);
  assert.equal(evalCondition(parseCondition("range_gt:1:250")!, ctx), false);
  assert.equal(evalCondition(parseCondition("no_los:1")!, ctx), true);
  assert.equal(evalCondition(parseCondition("target_dead:99")!, ctx), true);
  assert.equal(evalCondition(parseCondition("hp_lte:3")!, ctx), true);
  assert.equal(evalCondition(parseCondition("hp_lte:2")!, ctx), false);
});
test("strategy: action parsing & steering", () => {
  assert.equal(parseAction({ type: "goto", x: -5, y: 5 }), null);
  assert.equal(parseAction({ type: "orbit", seat: -1 }), null);
  const goto = parseAction({ type: "goto", x: 300, y: 100, arriveRadius: 24 })!;
  const s1 = actionSteer(goto, ctx);
  assert.ok(Number.isFinite(s1.throttle) && Number.isFinite(s1.turn));
  const orbit = parseAction({ type: "orbit", seat: 1, radiusPx: 120, dir: 1 })!;
  const s2 = actionSteer(orbit, ctx);
  assert.ok(Number.isFinite(s2.throttle) && Number.isFinite(s2.turn));
  assert.equal(actionSteer(parseAction({ type: "hold" })!, ctx).done, true);
  assert.equal(losClear(walls, 100, 100, 300, 100), false);
  assert.equal(losClear(walls, 100, 200, 300, 200), true);
  assert.equal(pointSafe(walls, 100, 100, RULES.tank.radius), true);
});

test("strategy: boundary bounce self-danger detected", () => {
  const nearRight = { ...me, x: 930, y: 480, hullDeg: 0, turretDeg: 0 } as TankState;
  assert.equal(bulletSelfDanger(nearRight, 0, []), true);
  const center = { ...me, x: 480, y: 480, hullDeg: 0 } as TankState;
  assert.equal(bulletSelfDanger(center, 180, []), false);
  const wallBounce = bulletSelfDanger({ ...me, x: 60, y: 480 } as TankState, 0, [{ x: 100, y: 440, w: 20, h: 80, type: "steel", hp: Infinity } as unknown as Wall]);
  assert.equal(wallBounce, true);
});

test("rules default HP is 4 unless TANK_HP overrides", () => { assert.equal(RULES.tank.hp, 4); });

test("strategy: swept bulletSelfDanger handles moving self after bounce", () => {
  const nearRight = { ...me, x: 900, y: 480, hullDeg: 0 } as TankState;
  assert.equal(bulletSelfDanger(nearRight, 0, [], 0, 0), true);
  assert.equal(bulletSelfDanger(nearRight, 0, [], 150, 0), true);
  assert.equal(bulletSelfDanger(nearRight, 0, [], 0, 150), false); // perpendicular dodge at 60px from wall
});
