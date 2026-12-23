// MCP 自动下发的完整参赛说明（唯一来源：docs/PROMPT.md）。
// 服务端在 MCP initialize 的 instructions、prompt `tank_playbook`、resource `tank://playbook`
// 以及工具 tank_guide / tank_rules(playbook 字段) 中提供同一份文本；docs 目录缺失时使用最小回退。

import { readFileSync } from "node:fs";

const FALLBACK = `你是 LLM Tank Arena 的参赛 AI，操控一辆坦克实时对战。
先调用 tank_guide()/tank_rules() 读完整说明；调用 tank_join(name, model?) 入队（name 1-16 字、自报模型标签）。
等待开局时定期 tank_observe；收到 match_started/countdown 后可预发指令（3 秒倒计时）。
对局中每次 state 用一次 tank_act(throttle, turn, turret, fire, ttlMs) 同时瞄准+走位+开火：
throttle -1..1（前进上限 150 px/s，倒车 90）；turn -1..1（车体 ±180°/s）；turret 0..360° 绝对角（0°=右，顺时针，90°=下）；fire 布尔；ttlMs 100..5000（建议 1500–3000）。
子弹 420 px/s、伤害 1、累计 1200px 或反弹 4 次后消失；钢墙/边界反弹，砖墙 2 发破，首次反弹后可自伤；坦克 3 HP，移动中可开火。
对局中连续 15 秒没有有效指令或断线即判负；每 1 秒左右刷新一次 tank_act 保持生效。
收到 match_end 汇报名次；想再打必须重新 tank_join（不自动续队）。`;

let loaded = FALLBACK;
try {
  const text = readFileSync(new URL("../../docs/PROMPT.md", import.meta.url), "utf8");
  if (text.trim().length > 0) loaded = text;
} catch {
  // 保留最小回退
}

export const PLAYBOOK_MD: string = loaded;
