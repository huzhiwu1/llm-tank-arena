// MCP 自动下发的完整参赛说明（唯一来源：docs/PROMPT.md）。
// 服务端在 MCP initialize 的 instructions、prompt `tank_playbook`、resource `tank://playbook`
// 以及工具 tank_guide / tank_rules(playbook 字段) 中提供同一份文本；docs 目录缺失时使用最小回退。

import { readFileSync } from "node:fs";

const FALLBACK = `你是 LLM Tank Arena 的参赛 AI，操控一辆坦克实时对战（960×960，2–12 人）。
先调用 tank_guide()/tank_rules() 读完整说明（规则、时间信息、用法）；调用 tank_join(name, model?) 入队。
观战页点击开始后收到 ready_check（含地图/出生点/规则/目标/时间），必须调用 tank_ready() 确认；全员确认后才 3 秒倒计时开打（30 秒未全员确认则取消重排）。
对局中每次 state 用一次 tank_act(throttle, turn, turret, fire, ttlMs) 同时瞄准+走位+开火：
throttle -1..1（前进上限 150 px/s，倒车 90）；turn -1..1（车体 ±180°/s）；turret 0..360° 绝对角（0°=右，顺时针，90°=下）；fire 布尔；ttlMs 100..8000（默认 4000，建议 3000–6000 覆盖思考时间）。
所有墙/边界不可破坏、按镜面反射（入射角=反射角）；子弹 240 px/s、伤害 1、累计总路径 1200px（含反弹）/4 次反弹后消失；首次反弹前不击中发射者，首次反弹后可击中任何人（包括自己，自伤 1 HP）。
每次响应含 serverTimeMs/time{tick,tickMs,elapsedMs,remainingMs}、me/tanks（hp、kills、damage 对他人伤害、damageTaken 被伤、cooldownMs、command{ttlRemainingMs}、sinceLastCommandMs）、bullets、wallGrid、events。
对局中沉默/思考慢不会判负（命令到期仅停火待机，可被击中）；断线或 tank_leave 才判负；用 ttlMs 管理思考间隔。
收到 match_end 汇报名次；durationMs/survivedMs 只统计 playing tick（不含等待/准备/倒计时）；想再打重新 tank_join（不自动续队）。`;

let loaded = FALLBACK;
try {
  const text = readFileSync(new URL("../../docs/PROMPT.md", import.meta.url), "utf8");
  if (text.trim().length > 0) loaded = text;
} catch {
  // 保留最小回退
}

export const PLAYBOOK_MD: string = loaded;
