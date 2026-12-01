# M8 · Step C 实施记录：`/new` `/compact` 真实执行

> 状态：**已实施**（2026-11-28）。对应 `plan.md` 分步交付 Step C：`router.rebind`
> + `port.archiveSession` / `port.compactSession` + 宿主源码事实 + 回执。
> 完成后五条命令全部落地。**Step D 亦已完成**（2026-12-01，真机验收通过；
> 验收记录与两个真机缺陷的修复见 `plan.md` 「验收记录」）。

## 宿主源码事实（本地仓 `deepseek-harness` @ `841f76d3c5`，回答 P1 / P2 / P4）

- **归档** `workspaceRegistry.archiveSession(id, { stopActivity: true })`：先写
  持久归档集，再向 `workspace/session-stop` 提供者请求停工（subagent / job
  杀掉，`agent/pre-step` 门拦住之后的唤醒），resolve 在两者之后。已归档幂等
  （不写不问不停）；既不活也不在持久层抛 `WorkspaceUnknownSessionError`；
  不带 `stopActivity` 时活动中的会话抛 `WorkspaceActiveSessionError`。
- **压缩** `ctx.compaction.compactNow(agent, signal, sourceCommandId?)`：第一步
  即 `agent.runMaintenance(...)`——agent 必须是活上下文（带 runMaintenance），
  冷会话要先 `agents.resume`。返回 `null` = 无可压缩内容；预期失败抛
  `name === 'ManualCompactionError'`，`code ∈ busy | cancelled | changed |
  summary | commit | persistence`。结果字段 `shadowedSeqs` / `shadowedTokenCount`。
  官方 `/compact`（`packages/compaction/command-compact`）就是这一调用。
  服务注册名 `'compaction'`（`CompactionEngine`），本插件经 `ctx.get` 动态取。
- **人设显示名** `agentPresets.resolve(id)` 返回 `AgentPreset`，`name?` 可选
  （还有 `description?` / `order?` / `broken?`）；回执取 `name ?? id`。

## 接缝设计

- **`DshPort` 增两个方法**（`src/core/types/dsh.ts`）：
  `archiveSession(id)`（容忍已归档 / 已删除，其余上抛）与
  `compactSession(id, signal?) → CompactOutcome`。
  `CompactOutcome` 是判别联合 `done {seqs, tokens} | nothing | busy |
  failed {code} | unsupported`——压缩的失败全是「预期类别」，不重试、调用方
  只做文案映射，不该用异常承载；abort 例外（与 ask 同款：立即抛 reason，底层
  压缩拿到同一 signal 后自行收场，`raceAbort` 竞速）。
- **`router.rebind(key)`**：锁内 归档当前会话 → `createAndBind(reason:
  'rebind-command')`。失败边界：归档失败 → 上抛、绑定不动（什么都没变）；
  归档成功但新建失败 → 绑定仍指向已归档会话，下一条消息走懒验证自动换绑
  （`rebind-archived` + 告知），不丢消息。无绑定时等同首次新建。
- **pipeline locked 分支**：`/new` → `router.rebind`；`/compact` →
  `router.route`（无绑定 / 已归档都能工作）→ `port.compactSession(taskSignal)`，
  期间 `phase = 'ask'`，所以 `/stop` 能取消在途压缩（runMaintenance 可中止）。
  非预期失败 → `command.failed` + 失败回执；取消 / 停机与普通消息同款收口。
- **`commandStatus` 改异步**：人设显示名要经预设表 resolve（P4）。
  回退链：显示名 → 预设 id（无预设服务 / 预设不存在 / resolve 抛错）。
- **`compaction` 动态取**（`src/host/index.ts` `compactionService`，同
  attachments / tools / systemPrompt 纪律）：老宿主无 = `/compact` 回
  「当前宿主不支持压缩」，聊天不受影响。

## TDD 记录

| 轮 | 红灯 | 绿 |
|---|---|---|
| C1 契约 + 适配层 | dsh-port 11 条（归档 4 / 压缩 7） | 43 |
| C2 router `rebind` | 4（成功换绑 / 归档失败 / 无绑定 / 新建失败后懒验证） | 29 |
| C3 pipeline 真实执行 | 11（`/new` 3 / `/compact` 5 / `/status` 异步 1 + 2 条旧用例改异步） | 107 |
| C4 channel + index | 4（`/new` 全链路含 M7 发布 / 压缩 / 不支持 / 显示名）+ 1（compaction 接线） | 42 + 16 |
| 收口 | 1（停机落在压缩在途） | — |

全量 814 条；分支覆盖率 96.47% → **96.50%**。`KNOWN_SKIP` 校准：6 条行号
漂移重指（pipeline 171 / 622，channel 321 / 347，dsh-port 274 / 436）；locked
执行路径里删掉一个构造上不可达的权限分支（归档 / 新建 / 压缩是宿主调用，
不会抛 osascript 权限错；回执发送处仍判权限）。

测试基建：fake host 增 `archiveSession`（幂等 + Unknown 语义）、可缺席的
compaction 服务（结果 / 失败 code / 在途挂起）、`setPresetName`；fake port 增
`failNextArchive` / `queueCompact`。

## 真机修正（2026-12-01，Step D 验收期间）

两个缺陷都是本步接口设计与 M5 遗留问题的叠加，验收记录见 `plan.md`：

1. **`compaction` 服务取不到**（`/compact` 一直回「不支持」）。`ctx.get(name)`
   只返回提供者 fiber 已 ACTIVE 的实现，而 `compaction-basic` 依赖
   `llm / tokenMeter / sessions`、激活晚于本插件；更根本的是 `dsh-web-app`
   把 `compaction-basic` 在宿主平面 `disabled: true`，预设用 `cordis:group`
   + `isolate: { compaction: true }` 自己挂——根 ctx 上永远看不到。接缝改为
   两段查找：宿主平面取值函数 → `agentPresets.serviceFor(agent, 'compaction')`
   （宿主官方口子，读 Agent 隔离预设组内的服务）。两处都无 → `unsupported`。
2. **`/new` 的会话在桌面端显示「标准模式」**（M5 遗留）。缺
   `agent-preset/selected` 持久事件 → 详见 `docs/agent-preset/plan.md`。

## 边界

- `/new` 不可被 `/stop` 取消：归档 / 新建是宿主调用、无 signal；通道停机时
  该任务跑完才收尾（at-most-once，回执照发）。可接受——两步都是毫秒级。
- `/compact` 经 `router.route`：首条消息就是 `/compact` 时会先建一个空会话再
  回「没有可压缩的内容」（会话本来也要建，无额外代价）。
- 顺带发现（Step B 已记，未动）：channel 的 `fileFailedNotice` 闭包定格装配时
  的 `t`，locale 热更后文件失败通知仍是旧语言（M6.2 遗留，修法一行）。
- Step D：真机验收 8 条（含 P5「`/stop` 后 turn 确实中止」）、README 命令段、
  AGENTS 排查表。
