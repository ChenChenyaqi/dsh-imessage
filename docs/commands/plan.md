# M8 · 命令（commands）

> 状态：**已实施完成，真机验收通过（2026-12-01）**。命令集、回执纪律、
> 分叉①α（管线并发化）、分叉③ε（去 `[dsh]` 前缀）均已由维护者定案。
> 目标：让手机上的人不碰桌面也能「重开、叫停、看状态」。

## 定案（维护者，2026-11-26）

- 命令集五条：`/new` `/stop` `/help` `/compact` `/status`
- 不区分管理员与非管理员；**不放任何改全局配置的命令**（`/preset` `/model`
  一类明确不做——白名单里任一号码都能改所有人的设置）
- 命令消息不进 AI；回执**不延时、不分段**（单条气泡即时发出）
- `/status` 只报三样：通道是否正常、当前模型、当前人设

## 场景

主人本人在手机上通过 iMessage 私聊桌面 DSH 上的 AI。桌面上能做的事
（归档会话、压缩上下文、看状态）在手机上做不了或很麻烦。

| 命令 | 场景 | 本仓现状 |
| --- | --- | --- |
| `/new` | 聊歪了 / 上下文太长变笨，想重开。现在只能去桌面归档会话触发自动换绑 | router 有 `rebind-archived` 路径但无主动入口 |
| `/stop` | 问了个大问题，AI 在跑工具/长思考，改主意了 | `port.ask` 已带 `signal`，但管线结构上不可达（见源码事实） |
| `/help` | 不知道能发什么 | 纯文案 |
| `/compact` | 会话还想要，但太长 | 宿主有 `compaction` seam，本仓未接 |
| `/status` | 「怎么不回我？」看通道/模型/人设 | `channel.status()` / `currentSelection()` / `live.agentPreset` 现成 |

## 源码事实（2026-11-26 本地仓探针）

### 本仓现状

- **零命令**。`src/` 无任何 slash 解析；i18n 里 M3 预埋的
  `common.unknownCommand` 从未被引用。现在发 `/help` 原样进 AI，模型猜着答。
- **管线严格串行**（`pipeline.ts` 主循环 `fetch → for rows → await
  processAccepted → sleep`）：一条消息的 ask + 分段发送全程阻塞轮询。
  后到的 `/stop` 要等在途消息整个走完才会被拉到——**结构上不可能打断**。
  真机实证：ask-done 到 reply-sent 间隔 5.5s（三段打字延迟）期间轮询静止。
- ask 抛错一律视为「零副作用的 pre-ask 失败」→ `unmarkSeen` + cursor 不动
  + 下轮重拉重试（`MAX_ASK_RETRIES=3`）。被叫停的消息若只是 abort，
  **会被重问一遍**。
- `sendSystem`：无延迟单条，自动加 `[dsh] ` 前缀。normalize 的
  `bot-prefix` 过滤是回环防御第二层；第一层是 `from-me`（本机发出
  → `isFromMe=1` 必滤）。
- `session-router.route()`：健康复用 / 懒验证 → `rebind-archived` /
  `rebind-missing` 自动换绑并落盘；`onSessionCreated` 钩子在每次新绑定时
  触发（M7 称呼段随之发布）。无「主动换绑」入口。
- dsh-port 的 abort 路径已实现：`agent.cancel({kind:'user'})`，宿主
  `turn/end` 永远追加（超时路径同款，源码事实）。

### DSH 宿主（deepseek-harness，本地仓）

- **压缩**：`ctx.compaction.compactNow(agent, signal, sourceCommandId?)`
  → `Promise<CompactionResult | null>`；可抛 `ManualCompactionError`，
  `code ∈ busy | cancelled | changed | summary | commit | persistence`。
  `null` = 无可压缩内容；结果含 `shadowedSeqs` / `shadowedTokenCount` /
  `startSeq..endSeq`。默认组合常驻（`bundle/base`、`bundle/web-app` 均依赖
  compaction 与 command-compact）；官方 `/compact` 命令就是
  `packages/compaction/command-compact` 调用这一 seam。
- **归档**：`workspaceRegistry.archiveSession(sessionId, { stopActivity? })`。
  活动中的会话默认拒绝归档；`stopActivity: true` 先写归档再请求停工。
  `WorkspaceUnknownSessionError` = 会话确定不存在（可容忍）。
- 取消：`agent.cancel({kind:'user'})`（同上）。

### dsh-im 先例（command-catalog.mjs，24 条）

多 workspace bot 形态的产物——`/workspace*` `/session*` `/models` `/companion`
等不搬。可借鉴三条：回执单次发出（47def401）；命令不计入 companion
静默钟（0e8b2969，M9 时再对齐）；命令回执不进 AI。其 `/new` 只清绑定
不归档旧会话（侧栏累积），其 `/compact` 走旧 seam `session.executeCommand`。

## 分叉（已定案）

### 分叉① `/stop` 与管线并发化 → **定案：α 管线并发化（2026-11-26）**

串行管线下 `/stop` 不可达，要支持就必须改结构。定案 α：`/stop` 是五条
命令里唯一「晚到就没意义」的，延后等于放弃；状态机变简与 M9 的非阻塞
需求是顺带收益。原方案对比存档：

| 方案 | 做法 | 取舍 |
| --- | --- | --- |
| **α 管线并发化（推荐）** | 轮询循环不再 await 处理：gate → claim（markSeen + **cursor 即推进**）→ 经 per-key 锁（`makeKeyedLock` 已有）交给后台任务，循环继续拉。`/stop` `/help` `/status` 在循环内联即时处理；`/new` `/compact` 走 per-key 锁（与该会话在途工作串行）。ask 重试移入任务内（进程内 ≤3 次，间隔 intervalMs） | ✅ `/stop` 可达；✅ 状态机反而变简——claim 即 cursor 终态，重拉窗口、`already-seen` 补推进路径、`persist(cursor, unmark)` 全部消失；✅ 顺带消除多号码 head-of-line blocking（A 的长回答不再卡住 B）；✅ M9 主动关怀同样需要非阻塞循环。❌ 崩溃于重试间隙由「重拉」变「吞」（与 M3「防重复 > 防丢」一致，窗口略扩）；❌ `pipeline.test` 的串行时序假设要重写——**M8 最大成本项** |
| γ `/stop` 延后 | M8 先在串行管线上落 `/new` `/help` `/compact` `/status`（均可在消息间内联执行），并发化另立专项 | ✅ 改动面小、先交付；❌ `/stop` 无限期延后；❌ `/compact` 的 LLM 摘要会阻塞轮询 10–30s（单用户可忍，多号码不佳） |
| β 仅打断分段发送 | 串行不动，`/stop` 只在打字延迟窗口生效 | 价值过低，不取 |

**α 终态状态机**（Step B 按此实现与评审）：

```
loop（轮询，永不 await 消息处理）:
  rows = fetch(cursor)                    cursor = 已 claim 的最大 rowId
  for row in normalize(rows):
    skipped              → cursor 搭车推进
    gate already-seen    → cursor 推进   从「崩溃恢复主路径」降为防御深度
    gate not-allowlisted → cursor 推进，不 mark
    命令？（parse 命中且无附件）
      inline（/stop /help /status）→ 即时执行 + 回执，cursor 推进
      locked（/new /compact）      → 同普通消息进任务（见下）
    claim = persist(rowId, markSeen)      ← 一次落盘，cursor 与 seenIds 同步
    enqueue(key, () => task(msg))         per-key 锁 FIFO，异 key 并行
  空批：inflight 空且无排队 → onIdle?()（测试停机缝）→ sleep(intervalMs)

task(msg):
  inflight.set(key, { controller, phase: 'ask' })
  for attempt in 1..MAX_ASK_RETRIES:
    try   ask(AbortSignal.any([channel, controller.signal])) → break
    catch 权限错误（send/notice 抛 -1743）→ log permission-stopped，
                                              internal.abort()；return
          controller 被用户 abort → log message-cancelled；return  不重试不告知
          channel abort              → 静默收尾；return
          attempt < max → sleep(intervalMs, taskSignal) 后重试
          否则            → log retry-exhausted + sendSystem(replyUnavailable)；return
  inflight.phase = 'send'；sendHumanized(…, channelSignal)（失败 = 吞）
  交付附件（不变）；log message-done
  finally inflight.delete(key)
  任务顶层兜底 catch：未预期异常 → log message-failed，吞，绝不冒泡到循环

channel stop:
  controller.abort() → 循环退出 → await 全部在途任务 settle → 返回 RunResult
  （stop() 的「abort → 等收尾 → 关库」顺序依赖这一步）
```

相对现状消失的东西：重拉窗口（claim 时 cursor 不动）、`persist(cursor,
unmarkSeen)` 路径、`already-seen` 的「终态恢复」语义、跨轮 `retryCounts`
map、重试时「中断本批」的 `break`。不变量不变：claim 先于任何副作用；
send 失败不重试不重发；权限被收回即停机。

### 分叉② 命令识别 → 定案（Step A 已实施）

- `^/([a-z]+)$`：trim 后**大小写不敏感**（iOS 键盘会自动把首字母大写，用户
  实际发出的是 `/New`），开头全角斜杠归一；**严格无参**——命令名后跟任何
  内容都不算命令，照常进 AI（本期五条命令都不吃参数，最小误判面；
  Step A 细化）。
- 仅纯文本：带附件的消息即使文本命中也不拦截，照常进 AI（dsh-im 同款）。
- 未命中命令表的 `/xyz` → 回执 `common.unknownCommand`，同样不进 AI
  （M3 预埋键终于启用）。`/path/to` 这类多斜杠不匹配，照常进 AI。
- gate 先于命令：非白名单发 `/new` 无反应；命令同样走 claim（at-most-once）。
- 回执发送失败（automation 权限被收回）→ 同 `permission-stopped` 纪律。

### 分叉③ 系统消息 `[dsh] ` 前缀 → **定案：ε 全部去除（2026-11-26）**

| 方案 | 取舍 |
| --- | --- |
| δ 仅命令回执去前缀 | 改动最小；但命令回执与现有三条系统通知（归档换绑/重试耗尽/文件失败）两套风格并存 |
| **ε 全部去前缀（推荐）** | 手机上 `[dsh] 已停止` 像调试输出；dsh-im 已移除（642ad21b）。回环防护第一层是 `from-me`，`bot-prefix` 过滤保留为第二层不受影响。代价 = 推翻 M3 定案，三条现有通知行为变化（改对应测试 + M3 plan 一句话） |

## 架构落点（终态）

```
src/core/commands/
  parse.ts      parseSlashCommand(text) → { name } | null   纯函数
  catalog.ts    COMMAND_CATALOG：name / mode inline|locked；/help 说明键由 name 推导
  dispatch.ts   planCommand({ text, hasAttachments }) → CommandPlan
src/core/router/pipeline.ts       并发化 + 命令分发 + inflight 登记
src/core/router/session-router.ts rebind(key)：归档旧 → createSession → 落盘 → onSessionCreated
src/core/types/dsh.ts             DshPort 可选扩展：archiveSession? / compact?
src/core/imessage/sender.ts       sendSystem 去 [dsh] 前缀（系统通知与命令回执共用；方法名不改）
src/core/i18n/index.ts            command.* 键（zh/en 对齐）
src/host/dsh-port.ts              compact（compaction 服务可选探测）、archiveSession
src/host/channel.ts               装配：/status 快照（运行时长 / 处理数 / 模型 / 人设）
```

逐命令语义：

- `/help`（inline）：按 catalog 渲染，一行一条。
- `/status`（inline）：恰三行——通道（启动时刻 `HH:mm` + 已处理条数，作为
  「正常」的证据；回执能到本身即通道活着）、模型
  （`agentDefaultModel.currentSelection()`，探针 P3 定字段）、人设（显示名
  优先，拿不到回退 id，探针 P4）。
- `/stop`（inline）：查该会话在途队列的**队首**（已入队未启动也算），三态
  回执——`phase` 为 `queued` / `ask` → 先 abort 再回「已停止」；`phase:'send'`
  →「回复已经在发了」（不动）；无在途 →「没有在跑的任务」。**只中断 ask
  阶段**：回复一旦开始分段发送就发完，不产生半截回复。实现：ask 与重试间隙
  的 sleep 收 `AbortSignal.any([channelSignal, controller.signal])`，
  `sendHumanized` 只收 channelSignal（通道级 stop 覆盖全程不变）。被中断的
  任务以 `controller.signal.aborted` 识别 → 终态 `cancelled`：保持 claim、
  不重试、不发「稍后再问」，计入 processed（用户自己叫停）。
  队首之后排队的消息照常回答。
- `/new`（locked）：归档旧会话（`stopActivity: true`，`WorkspaceUnknownSessionError`
  容忍）→ 新建 → 落盘 → 回执。`onSessionCreated` 自然触发 M7 称呼段发布到
  新会话。走锁 = 等在途回答发完再换绑；用户若想立刻换，先 `/stop` 再 `/new`。
- `/compact`（locked）：`acquireAgent`（冷会话 `agents.get` 为空则 `resume`）
  → `compactNow`。结果映射：`null` → 「没有可压缩的内容」；`busy` →
  「正忙，稍后」；其余 code → 「压缩失败」。成功回执带压缩条数与 token 数。
  宿主无 `compaction` 服务 → 「当前宿主不支持压缩」（M6/M7 可选服务降级纪律）。

回执文案（zh；i18n 键 `command.*`，未知名复用 `common.unknownCommand`）：

```
/new      开一个新会话
/stop     停止当前回答
/compact  压缩当前会话的上下文
/status   查看通道、模型和人设
/help     显示这份帮助
```

- `/status`：`通道：正常（{since} 启动，已处理 {n} 条）` / `模型：{model}` /
  `人设：{preset}`——`since` 取本地时钟 `HH:mm`，不做时长换算
- `/stop`：已停止 / 回复已经在发了 / 没有在跑的任务
- `/new`：已开启新会话（旧会话已归档）/ 开新会话失败，稍后再试
- `/compact`：已压缩 {seqs} 条较早消息（约 {tokens} tokens）/ 没有可压缩的
  内容 / 正忙，稍后再试 / 压缩失败，稍后再试 / 当前宿主不支持压缩

日志（成功路径也打点，正文永不入日志）：

- `command.received {name, key}`（不记消息原文；未知名记 `name:'unknown'`——
  未知名是用户正文）、`command.done {name, ms}`；旁支
  `command.receipt-failed {name, key, error}`（非权限的回执失败）、
  `command.status-unavailable {error}`（模型/人设快照抛错，降级 `'-'`）
- `pipeline.message-cancelled {guid, key, phase:'ask'}`；`pipeline.ask-start` 与
  `pipeline.message-failed` 增 `attempt`（1 起）
- `router.session-archived {conversationKey, sessionId}`；既有
  `router.session-created` 增 `reason: 'rebind-command'`
- `command.compact-done {key, seqs, tokens}` / `command.compact-failed {key, code}`
  （`busy` 也记，排查「为什么没压」）；两条 locked 命令的非预期失败
  `command.failed {name, key, error}`

## 分步交付

- **Step A 纯逻辑**（零宿主）：parse / catalog / dispatch + i18n + `sendSystem`
  去前缀（含 docs/ 内 `[dsh]` 定案句反向更新）+ 单测；`pnpm check` 绿即可停。
  实施清单见 [step-a.md](./step-a.md)。
- **Step B 管线并发化**（已实施 2026-11-28）：按 α 终态状态机重构 + at-most-once
  不变量测试迁移 + `/stop` `/help` `/status` 内联 + channel 装配。实施清单与
  实施记录见 [step-b.md](./step-b.md)。
- **Step C `/new` `/compact`**（已实施 2026-11-28）：`router.rebind` +
  `port.archiveSession` / `port.compactSession` + 宿主源码事实（P1–P4）+ 回执。
  实施记录见 [step-c.md](./step-c.md)。
- **Step D 文档**：README 命令段（用户可见）、AGENTS 事件表与排查表、
  PLAN / README 索引；真机验收。

## 探针清单（实施前/中，真机）

- P1 `ctx.compaction` 在用户实际 DSH 构建中可达；冷会话上 `compactNow` 是否
  必须先 `acquireAgent`；`ManualCompactAgentContext` 的 options 形状。
  ——**源码事实已答**（Step C）：`compactNow` 第一步即
  `agent.runMaintenance(...)`，必须是活上下文 → 先 `acquireAgent`；服务经
  `ctx.get('compaction')` 动态取（`CompactionEngine` 注册名）；「用户构建中
  可达」留真机验收（Step D，`/compact` 回执不是「不支持」即证）。
- P2 `archiveSession(id, {stopActivity:true})` 对刚 ask 完的会话是否即成功。
  ——**源码事实已答**：`stopActivity` 先写归档、再请求停工、resolve 在两者
  之后；`/new` 走 per-key 锁，ask 已结束，不会撞 `WorkspaceActiveSessionError`。
- P3 `currentSelection()` 字段名（provider / model / reasoning）用于 `/status`。
  ——**已答**（Step B）：`provider` / `model`，回执 `provider/model`。
- P4 preset 显示名：`agentPresets.resolve(id)` 是否带 label。
  ——**源码事实已答**：`AgentPreset.name?`（可选），回执 `name ?? id`。
- P5 `/stop` 后 DSH 侧 turn 确实中止、不再烧 token（超时路径已证 cancel 生效，
  复用验证即可）。

## 验收标准（真机）

1. `/Help`（大写 H）→ 单条即时回执列出五条命令；无打字延迟、不分段
2. `/status` → 恰三行：通道（运行时长 / 处理数）、模型、人设
3. 发长问题后立刻发 `/stop` → 收到「已停止」；日志 `message-cancelled`，
   **无后续 `ask-start`**（不被重问）；DSH 侧 turn 中止
4. `/new` → 旧会话进 DSH 归档区；`router.session-created reason:'rebind-command'`
   + `peer.published` 到新会话
5. `/compact`：长会话 → 回执含条数与 token；新会话 → 「没有可压缩的内容」；
   在途回答时发 → 「正忙」
6. `/xyz` → 「不认识的命令」；DSH 会话日志无该条 user 消息
7. 非白名单号码发 `/new` → 无反应
8. 多号码：A 的长回答期间 B 的消息与 `/status` 不被阻塞（分叉①α 附带收益）

### 验收记录（2026-12-01 真机，macOS 15.7.3，DSH 0.2.2-rc.5）

| # | 标准 | 结果 |
| --- | --- | --- |
| 1 | `/Help` 即时单条 | 通过。`command.received help` → `command.done` 137ms，无 `ask-start`（回执不进 AI） |
| 2 | `/status` 恰三行 | 通过。100–129ms 即回；模型行 `provider/model`，人设行 = 生效预设 |
| 3 | `/stop` 中止在途回答 | 通过。`pipeline.message-cancelled {phase:'ask'}`，该 guid 无后续 `ask-start`；**P5 实证**：DSH 会话日志 turn 27 以 `turn/end {reason:{kind:'aborted',reason:{kind:'user'}}}` 收口，`assistant/message` 不带 usage，之后无任何 turn/llm 事件（真的中止、不烧 token） |
| 4 | `/new` 归档 + 换绑 + 称呼发布 | 通过。`router.session-archived` → `router.session-created {reason:'rebind-command'}` → `peer.published` 到新会话；`workspace.json` 归档集 10 → 13，旧会话在内、新会话不在 |
| 5 | `/compact` 三态 | 通过。有历史 → `command.compact-done {seqs:4, tokens:603}`，会话日志实证 `compaction/start → summary → end`；新会话 → 「没有可压缩的内容」；「正忙」未构造（需桌面端同时在跑） |
| 6 | `/xyz` | 未发（单测覆盖：回执回显且未知名不入日志） |
| 7 | 非白名单无反应 | 单机单号无法构造，单测覆盖（`pipeline.message-skipped {reason:'not-allowlisted'}`） |
| 8 | 多号码不互相阻塞 | 单号，以「长回答期间 `/status` 129ms 即回」代证（同一时点 ask 在途，分叉①α 的核心收益） |

真机暴露并修复的两个问题（均先红后绿）：

1. **`/compact` 一直回「当前宿主不支持压缩」**。两层原因：先是 `ctx.get('compaction')`
   只返回提供者 fiber 已 ACTIVE 的实现、而 `compaction-basic` 激活晚于本插件（改为按调用
   现取）；再是根因——`dsh-web-app` 组合把 `compaction-basic` 在宿主平面
   `disabled: true`（"Presets own the human command"），预设用 `cordis:group` +
   `isolate: { compaction: true }` 自己挂，根 ctx 上永远看不到。最终走宿主官方口子
   `agentPresets.serviceFor(agent, 'compaction')`（读 Agent 隔离预设组内的服务）。
   宿主平面与预设组都无 → 「不支持」（老宿主降级不变）。
2. **`/new` 建的会话在桌面端显示为「标准模式」**。M5 起的遗留缺口：官方 session
   controller 建会话时会在 setup 里追加持久事件 `agent-preset/selected`，UI 的
   `presetForSession()` 读的是它（不是头部 meta）。我们只写了 meta + mount，UI 便视作
   「未选预设的空白会话」，在首轮前打开时被 composer 默认值切成 `standard`。
   按官方路径在 setup 里补记账后，新会话 seq 0 即 `agent-preset/selected {agentPreset:
   'dafeiyu'}`。**M5 之前建的会话缺这条历史**，只能靠 `/new` 换代。

`/status` 的「人设」取的是**配置值**（`live.agentPreset`），不是会话实际预设——配置
真相，与桌面端会话标签可能短暂不一致（会话被外部切走时）；按设计不改。

## 明确不做

- `/preset` `/model(s)` `/reasoning`：改全局配置（定案）
- `/workspace*` `/session*` `/conv`：多 workspace bot 形态产物
- `/companion`：归 M9 主动关怀
- `/clear`：与 `/new` 重叠；`/batch` `/steer` `/history` `/version`：低频，
  有真实需求再议
- 多实例互斥（pid 锁）：环境问题，见下

## 顺带发现（环境，非 M8 范围）

探针期间在真机日志看到 ask 在途时出现第二次 `pipeline.fetch`（同 row 被
`already-seen` 跳过）。插件自身启停跨天配平（3 started / 3 stopped），管线
代码又是严格串行——这次 fetch 只能来自**另一个读同一 `chat.db` 的进程**：
机器上存在 11-12、11-16 启动的两个 DSH 实例（PID 59674、26053）至今存活。
at-most-once 是进程内语义，多实例共享 `chat.db` 理论上可双回。建议确认后
清理；是否加 pid 锁文件作启动护栏，另议。
