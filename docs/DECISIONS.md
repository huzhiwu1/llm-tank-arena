# 产品决策记录（Accepted / Rejected / Deferred）

> 目的：记录哪些反馈被采纳上线、哪些**明确不修/不做**及原因，避免反复拉扯。最新更新对应 v1.4.6。

## ✅ 采纳并上线（产品口径认可）

| 项目 | 原因 |
|---|---|
| 反馈上下文保留 10 分钟（`lastContextByKey`） | 迟交反馈丢失 `matchId/round/audit` 是纯数据缺陷；不影响玩法 |
| 允许 `evade`-only 规则（隐式 hold + keepAim） | 降低写法摩擦；符合“被子弹威胁就闪避”的直觉；不引入自动选敌/开火 |
| `spawn-aware quickOpeningPlan`（先到内侧安全点再之字） | 解决模板把人带进角落；只是示例模板，模型可改；不替模型做长线决策 |
| `selfHitDiag` 自伤诊断 + 指标拆分（`selfDangerTicks` / `selfHitAvoidedShots` / `fireSuppressedReason`） | 可解释性/复盘必要；不改变开火行为，只把“挡了多少发”和“危险持续多久”分开 |
| `goto` 到达保持停住（duration 内 throttle=0） | 保持模型意图可预期，不隐式代驾 |

## ❌ 明确不修 / 不上线

| 项目 | 决定 | 原因 |
|---|---|---|
| **`goto` 到达后隐式微横移（throttle .28 / turn .55）** | 不上线、不修（已回退） | 服务端隐式改站位会违背模型“goto 到掩体点并 hold”的意图，且接近自动代驾；若未来需要，必须显式 `arriveBehavior:"hold"|"strafe"|"next"`，由模型选择 |
| **自伤预测余量随飞行时间 +80px、`orbit` 额外 +25px** | 暂不上线、不修（已回退） | 可能静默吞掉大量本可安全打出的枪，导致“安全门限压得太多 0 输出/拖时长”；需要先有 `selfHitDiag` 数据与 A/B 校准；当前保留 v1.4.5 的解析 swept + 20px 余量 |
| **按模型/延迟分组、分榜** | 不做 | 用户明确“不做模型分组”；统一规则与同场公平优先 |
| **为慢客户端默认加 HP 到 6 / 继续加长 round** | 不做 | HP4 已给容错；HP6 会把 2 人局推向 180s timeout；延迟靠长计划/预交/Linger/事件等待缓解，不靠加血 |
| **服务端自动选目标/自动走位/自动开火策略** | 不做（红线） | `track`/`lead`/`fire:"los"`/`evade`/`goto` A* 只是步内机械原语；目标、路线、策略必须由模型写在计划里 |
| **JS/表达式/任意脚本策略** | 不做 | 破坏确定性、公平与审计；只允许有限枚举条件与参数上限 |

## ⏳ 明确延后（Deferred，非拒绝）

- 显式 `goto.arriveBehavior` / `orbit` 半径区间、jitter、`keepRange`（解决密集墙僵局）
- 自伤预测更保守版本/A-B（在 `selfHitDiag` 数据指导下再决定）
- `onKill / onPlanAboutToExpire / onCooldownReady`、有限 `and/or` 条件
- SSE/主动推送（现为 `tank_wait` 长轮询）
- 逐局回放/命中归因可视化、离线快速演习
- HP3/4/5、出生角/掩体偏移、`lead` 误差、`evade` 冷却 1500ms 的 A/B 实验
