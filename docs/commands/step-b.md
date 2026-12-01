# M8 Step B · 管线并发化 + 内联命令

> 状态：**已实施**（2026-11-28），实施记录见文末。对应 `plan.md` 分步交付
> Step B 与「α 终态状态机」。本步完成后：轮询永不等待消息处理；`/stop`
> `/help` `/status` 内联即时回执；未知名命令回执；`/new` `/compact` 已进任务
> 但暂回 `common.notReady`（Step C 在同一分支接真实执行）。

## 目标与边界

把「一条消息全程阻塞轮询」的串行管线改成 α 状态机：claim 即推进 cursor，
处理放进 per-key 后台任务，循环只负责拉取、门卫、认领、分发。`/stop` 是五条
命令里唯一「晚到就没意义」的，串行下结构上不可达——这是本步的存在理由；
顺带消除多号码 head-of-line blocking。

在本步范围内：

- pipeline 重构（循环 / 任务 / 取消 / 排空）+ 任务内重试
- 内联命令 `/stop`（三态）`/help` `/status`；未知名回执；locked 命令过渡
- 测试 harness 改造、串行时序用例迁移、并发与命令用例新增
- channel 装配：`t`、`commandStatus`、locale 热更

不在本步范围：`/new` `/compact` 真实执行与 `router.rebind` / `port` 扩展
（C）；README 命令段与 AGENTS 事件表（D）；多实例 pid 锁（环境问题）。

## 现状事实（2026-11-28 本地仓，行号以 `e70b5b4` 为准）

- **严格串行**：`for (const result of normalizeRows(rows))` 内
  `await processAccepted(msg)`（pipeline.ts:387–489），处理期间不拉取
- claim 时 cursor 不动（:424 `persist(cursor, markSeen(…))`），靠「重拉窗口」
  实现重试；`already-seen` 是崩溃恢复主路径（:396–406）
- `retryCounts` 跨轮 map（:131）；重试命中时 `break` 中断本批（:451）
- 终态推进 `persist(msg.rowId, …)`（:479）；send 失败吞（:343–352）
- ask 只收通道 signal（:259）；`sendHumanized` 同（:273）
- 权限错误：`processAccepted` 返回 `permission-stopped` → 循环立即
  `return`（:433–439）
- `makeKeyedLock` 已导出（session-router.ts:56）：同 key 排队、异 key 并行、
  前序失败不卡锁、空锁即清理
- `port.ask` 的 abort 语义：dsh-port 先 `agent.cancel({kind:'user'})` 再抛
  `signal.reason`（dsh-port.ts:306–351）→ 可靠、可按来源 signal 区分取消方
- harness 停机 = fetch 脚本耗尽即 `abort`（pipeline.test.ts:92–95）——串行下
  等价于「全部处理完」，并发后会在任务在途时掐断 ask
- fake ask 只在 chunk 边界查 abort（fake-dsh-port.ts:98–108），没有「模型
  首字前在途等待」的能力
- `AbortSignal.any` 尚无使用；engines `node >=22`、lib 含 DOM，类型与运行时
  都可用

## 终态设计

### 循环（永不 await 消息处理）

```
loop:
  rows = fetch(cursor)                  失败退避 / 上限不变
  for row in normalize(rows):
    skipped               → cursor 搭车推进（不变）
    gate already-seen     → cursor 推进不 mark   降为防御深度
    gate not-allowlisted  → cursor 推进不 mark    不变；gate 先于命令
    plan = planCommand({ text, hasAttachments })
    persist(rowId, markSeen)            ← 唯一落盘点，cursor 终态
    log message-claimed
    plan = inline 命令    → 即时执行 + 回执；processed += 1；log command.done
    plan = unknown        → 回执 common.unknownCommand；同上
    其余（not-command / locked 命令）→ enqueue(key, msg, plan, claimAt)
  batch 尾：skipped 搭车落盘（不变）
  空批：inflight 空且无排队 → onIdle?.()（一段空闲只调一次）→ sleep(intervalMs)

stop: 外部或内部 signal abort → 退出循环 → await 全部在途任务 settle → RunResult
```

`hasAttachments = attachments 非空 || quotedImage 存在`。

### 任务（per-key 锁内，一 key 同时最多一个任务）

```
task(msg, plan, claimAt):
  entry = { controller: new AbortController(), phase: 'ask' }
  inflight.set(key, entry)
  plan 是 locked 命令 → B 过渡：log command.received → sendSystem(notReady) → done
                            （Step C 在此分支换成真实执行）
  for attempt in 1..MAX_ASK_RETRIES:
    try
      routed = router.route(key)                 归档换绑告知不变
      log ask-start { attempt }
      collector.open(sessionId)
      prompt = buildPrompt(msg)
      ask({ sessionId, prompt, signal: taskSignal }) → reply
      log ask-done；break
    catch err
      权限错误            → log permission-stopped；internal.abort()；return
      entry.controller 已 abort → log message-cancelled { phase:'ask' }；return cancelled
      channelSignal 已 abort    → 静默；return
      attempt < max       → log message-failed { attempt }；sleep(intervalMs, taskSignal)；
                            （sleep 被 abort → 回到上面两条判定）；continue
      否则                → log retry-exhausted；sendSystem(replyUnavailable)
                            （通知权限错 → 同停机；其余失败 notify-failed）；return done
  entry.phase = 'send'
  sendHumanized(sender, key, reply, { signal: channelSignal })   ← /stop 管不到
  log reply-sent；附件交付链路原样；return done
  catch（send/交付段）
    权限错误 → 停机；其余 → log send-failed；return done
  finally inflight.delete(key)（仅当仍是本 entry）
  最外层兜底 catch：log message-failed { stage:'task' }；return done   ← 任务 promise 永不 reject
```

### 信号与取消

- `channelSignal = AbortSignal.any([options.signal, internal.signal])`
  （`options.signal` 缺省时即 `internal.signal`）
- `taskSignal = AbortSignal.any([channelSignal, entry.controller.signal])`
- **ask 与重试间隙的 sleep 都收 `taskSignal`**：重试间隙仍属「ask 阶段」
  （用户视角还没收到回复），`/stop` 要能掐
- `sendHumanized` 只收 `channelSignal`：回复一旦开始分段发送就发完，不产生
  半截话
- 判定取消方：`entry.controller.signal.aborted` → `cancelled`（用户 `/stop`）；
  否则 `channelSignal.aborted` → 通道停机，静默收尾
- 权限被收回：任务内 `internal.abort()` + 记 `stopReason`，循环看到
  `channelSignal` 已 abort 即退出——**不新增 `deps.requestStop`**（偏离
  plan 伪代码的唯一一处，plan 已同步）

### 内联命令（循环内，claim 之后）

| plan | 行为 | 回执 | 日志 |
| --- | --- | --- | --- |
| `/help` | `renderHelp(deps.t)` | 五行对齐文本 | `command.received` / `command.done` |
| `/status` | `deps.t('command.status', { since, processed, model, preset })` | 恰三行 | 同上 |
| `/stop` | 查 `inflight.get(key)`：`phase:'ask'` → 先 `abort` 再回执 | 已停止 / 回复已经在发了 / 没有在跑的任务 | 同上；命中 ask 另有 `message-cancelled` |
| 未知名 | `deps.t('common.unknownCommand', { command: '/' + name })` | 不认识的命令 | 同上（`name` 记归一后的未知名） |

- `since` = 本次 `runPipeline` 启动时刻（`options.now()`）的本地 `HH:mm`；
  `processed` = 循环可见的已处理计数
- `model` / `preset` 来自 `deps.commandStatus?.()`，缺省或抛错 → `'-'`
  （调用点 try/catch，`/status` 永不打断循环；老宿主降级纪律同 M6/M7）
- 回执 `sendSystem` 失败：权限错误 → 停机；其余 → `command.receipt-failed`，
  吞（at-most-once）
- `/stop` 的 abort 必须在 `await` 回执之前发出

### RunResult / processed

- `processed`：任务到达终态（done / cancelled / 耗尽吞 / permission-stopped）
  各计 1；内联命令与未知回执各计 1
- 通道 abort 打断的在途任务**不计**（半途而废，不是「处理完」）——停机时
  `channel.stopped` 的 `processed` 可能比认领数少，属正常
- `reason` 四态不变；`fetch-exhausted` / `fatal` 路径不变，退出前同样排空

### 新增接缝

| 位置 | 名字 | 说明 |
| --- | --- | --- |
| `PipelineDeps` | `t: TFunction` | 命令文案；channel 在 locale 热更时整体替换（M3 三条旧文案仍是预渲染字符串，不在本步迁移） |
| `PipelineDeps` | `commandStatus?: () => { model: string; preset: string }` | 可选；`/status` 的模型与人设 |
| `PipelineOptions` | `onIdle?: () => void` | 空批且无在途、无排队时调用；测试停机缝，生产不传 |

删除：`MessageOutcome` 的 `'retry'`、跨轮 `retryCounts`、pipeline 对
`unmarkSeen` 的使用（gate 的导出保留）、`processAccepted` 的循环内 await。

## 日志事件（增 / 改；正文永不入日志）

| 事件 | 变化 |
| --- | --- |
| `command.received { name, key }` | 新增；不记消息原文 |
| `command.done { name, ms }` | 新增；内联命令与未知回执 |
| `command.receipt-failed { name, key, error }` | 新增；非权限的回执失败 |
| `pipeline.message-cancelled { guid, key, phase: 'ask' }` | 新增；`/stop` 命中 |
| `pipeline.ask-start` / `pipeline.message-failed` | 增 `attempt`（1 起） |
| `pipeline.message-skipped reason:'already-seen'` | 保留，语义降为防御深度 |

AGENTS 事件表与排查表的更新归 Step D。

## 测试迁移清单

### harness（`tests/core/router/pipeline.test.ts` + `tests/helpers/fake-dsh-port.ts`）

1. **停机**：`fetchRows` 脚本耗尽只返回 `[]`，不再 abort；`h.run()` 改传
   `onIdle: () => controller.abort(...)`
2. **假 sleep 让出一个宏任务**（`await setImmediate` 再 resolve）：否则空批
   轮询是纯微任务循环，任务里只要有一个真 timer（如 `setCreateDelay`）就
   死锁。仍记录 `sleeps`，现有断言不变
3. deps 增 `t: makeT('zh')`；新增 `swapLocale(locale)` 热换
4. `AskScript.gate?: Promise<void>`：首 chunk 前 `await`（「模型首字前的在途
   等待」）；gate 之后先查 abort 再产出——真实语义是在途 abort → 抛
   `signal.reason`

### 重写（语义变化，8 条）

| 现用例 | 新语义 |
| --- | --- |
| leaves the cursor in place and unmarks, then succeeds on the next run | 任务内重试不重拉：同一 run 三次 ask（败、败、成），`fetchCursors` 无 row 5 重拉，回复一次，cursor 一次到位 |
| resumes a crashed claim via already-seen (cursor catch-up) | already-seen 是防御深度：把 cursor 手动拨回去重拉已认领行 → 跳过、无第二次回复、不 mark |
| retries twice, then swallows with a notification on the third failure | 一次 feed、三个失败脚本；`askCalls` 恰 3；`sleeps` 含两次重试间隔；通知一条 |
| keeps the swallowed state when the notification itself fails | 同上改单 feed |
| stops with permission-stopped if the notification hits a permission error | 同上改单 feed |
| resets the budget per message (success clears the counter) | 每条消息独立预算：A 败两次后成功，B 连败三次耗尽（同 key 串行） |
| crash between claim and ask: the message is swallowed exactly once | 更简单：claim 已推进 cursor，重启后该行**不再被拉到** |
| returns the processed count when shutdown lands between batches | 按新规则：停机时在途任务不计入 `processed` |

### 保持不变（约 50 条）

媒体、引用、交付、隐私、退避、cursor 初始化、热更换白名单/风格、崩溃后
不重答等用例**一行不改**——这批原样通过是重构正确性的主证据。

### 新增

- 并发：A 的 ask 挂在 gate 上时 B 完整回复；release 后 A 才回复；A 期间
  `fetchCursors` 持续推进（证明循环没被阻塞）
- 同 key FIFO：两条消息的 ask 严格先后，回复保序
- stop 排空：abort 后 run 在在途任务 settle 之后才 resolve
- 权限：A 在途中权限错 → `permission-stopped`，B 的在途 ask 也被收
- `/help`：`sendSystem` 文本 = `renderHelp(makeT('zh'))`；`askCalls` 为空；
  cursor 已推进；`command.received` + `command.done`
- `/status`：三行；`processed` 与 `since`（`/^\d{2}:\d{2}$/`）正确；
  `commandStatus` 缺省 → `'-'`；抛错 → `'-'` 且循环存活
- `/stop` 三态：gate 在途 → abort、`message-cancelled`、「已停止」、无后续
  `ask-start`；send 阶段（`sendText` 挂起）→「回复已经在发了」且发完；
  空闲 →「没有在跑的任务」
- `/stop` 落在重试间隙：任务取消、不重试、不通知
- `/xyz`：`common.unknownCommand` 回执；`askCalls` 为空
- 非白名单发 `/new`：无回执、无 ask、不 mark
- 带附件的 `/new`：照常进 AI
- `/new`（locked 过渡）：`common.notReady` 回执；不进 AI
- locale 热换：`swapLocale('en')` 后 `/help` 为英文
- 任务内未预期异常（`buildPrompt` 之后抛非 Error）：`message-failed`，吞，
  循环存活
- 未传 `options.signal`（internal only）可正常停机

## channel 装配（`src/host/channel.ts`）

- `deps.t = makeT(live.locale)`；`applyHotConfig` 在 locale 变化时
  `mutableDeps.current.t = makeT(locale)`（与三条旧文案同点替换）
- `deps.commandStatus = () => ({ model, preset })`：**先跑探针 P3 / P4**
  （`agentDefaultModel.currentSelection()` 字段名、preset 显示名），探针结论
  回填 `plan.md`；服务缺失或抛错 → `'-'`
- `tests/host/channel.test.ts` 新增：`/help` 端到端（内存 chat.db 插行 →
  fake sender 收到 system 文本）；`/status` 三行（fake host 服务）；
  locale 热更后英文回执

## 分步实施（TDD，每步 `pnpm check` 绿再进下一步）

1. **B1 接缝**：`onIdle` + harness 停机改造 + 假 sleep 让宏任务 + fake
   `gate`——对**旧串行管线**零语义变化，68 条原样通过
2. **B2 并发骨架**：先写「并发 / FIFO / 排空 / 迁移 8 条」红灯 → 重构循环与
   任务 → 绿；其余 50 条必须原样通过
3. **评审停点**：B2 是本步最大风险面，提交后停下等维护者审视
4. **B3 内联**：`/help` `/status` `/xyz` / 非白名单 / 带附件 / notReady
5. **B4 `/stop`**：三态 + 重试间隙
6. **B5 channel**：`t` / `commandStatus` / 热更 + channel 测试
7. **B6 文档**：`plan.md` 伪代码与本清单对齐（已先改）、本文件勾选、
   `pnpm check` + 覆盖率

## 验证与停止条件

- `pnpm check` 全绿；分支覆盖率不低于 95.92（新模块纯逻辑 + 迁移用例，只升）
- `pnpm test:report` 无新增 `KNOWN_SKIP`
- 日志抽查（单测断言）：`/stop` 链路 = `message-claimed → ask-start →
  command.received(/stop) → message-cancelled → command.done`，其后无
  `ask-start`
- 本步不要求真机；真机验收 8 条里 1、2、3、6、7、8 在 Step D 一并做

## 提交建议（等维护者点头）

- 分支沿用 `feat/commands`
- 两个 commit：B1+B2 `refactor(pipeline): make polling non-blocking with per-key
  background tasks (M8 step B)`；B3–B6 `feat(commands): handle /stop /help
  /status inline with receipts (M8 step B)`
- message subject 均以小写英文开头（commitlint `subject-case`）

## 风险与待确认

1. **`processed` 语义变化**：停机时在途任务不再计入。`channel.stopped` 日志
   的数字会偶发小于认领数——排查表要写明（Step D）
2. **崩溃窗口略扩**：重试间隙崩溃由「重拉」变「吞」，与 M3「防重复 > 防丢」
   一致，但用户体感是「问了没回」——已有 `retry-exhausted` 通知兜底不变
3. **异 key 并行 = DSH 并发 turn**：白名单小，可接受；dsh-im 同形态
4. **测试假 sleep 必须让宏任务**，否则死锁——harness 改造第一条就要落
5. `onIdle` 是为测试加的生产接缝，只有一个消费者；M9 主动关怀若需空闲
   钩子可复用，不另造
6. `/stop` 对 locked 命令任务（C 的 `/compact` 在途）如何处置，Step C 定

## 实施记录（2026-11-28）

TDD：B1 接缝（旧串行管线 + 新 harness，68 条原样通过）→ B2 并发骨架（13 条
红灯 → 绿）→ B3/B4 命令（17 条红灯 → 绿）→ B5 channel（3 条红灯 → 绿）→
补 4 条失败/停机边角 → 文档。维护者选择不停点、一口气做完。

数字：`pipeline.test` 68 → 98 条，`channel.test` 35 → 38 条，全量 785 条；
分支覆盖率 95.92% → **96.47%**。`KNOWN_SKIP` 校准：pipeline 旧 5 条（行号
漂移）→ 2 条（默认 sleep 的 reason 兜底 + 新登记的任务顶层兜底），三条
「thrown values are Errors」随 `errorText` 收口而失效删除；channel 条目行号
重指，两条理由错配修正，一条失效删除。

相对本清单的细化（均已回写 `plan.md`）：

- **在途登记改为 per-key FIFO 队列，入队即登记**（`phase: 'queued'`），任务
  启动才转 `ask`：同一拍里到达的 `/stop` 也能命中尚未启动的队首；`/stop`
  永远作用于队首，队首之后排队的消息照常回答
- **未知名命令的日志记 `name: 'unknown'`**：未知名是用户正文（如
  `/mypassword`），回执照常回显给本人，但不入日志（隐私红线）
- **批循环 catch 里的 abort 判断删除**：循环体现在没有 await，走到 catch
  必是未中止状态下的真异常；任务收尾直接 `shift` 队首（锁保证），不做回查
- **模型展示 `provider/model`**（`agentDefaultModel.currentSelection()` 两个
  字段）；人设 = 生效预设 id（显示名等探针 P4）
- **`processed` 口径**：send 阶段被通道停机打断的仍按 `send-failed` 吞并计入
  （与 M3 一致）；只有 ask 阶段在途的不计

harness 实况：假 sleep 让出一个宏任务；`feed(rows, beforeFetch)` 钩子制造
确定性的批间热更时机；fake port 的 `gate` 与 abort 竞速（在途取消立即抛
reason）；fake sender 的 `holdTextAt` / `holdSystemAt`（发送在途）。

顺带发现（不在本步范围）：channel 的 `fileFailedNotice` 闭包定格了装配时的
`t`，locale 热更后文件失败通知仍是旧语言（M6.2 遗留；修法 = 改读
`mutableDeps.current.t`，一行）。
