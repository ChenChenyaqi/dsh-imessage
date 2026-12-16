# M9 · 主动关怀（proactive care）

> 状态：**分叉已定案（2026-12-13：①C、⑤α，其余按推荐），按 Step 实施。**
> 目标：AI 不再只被动应答——按自己的节奏、在合适的时机主动说一句话
> （什么时候说、说什么、被冷落了怎么办）；到点的日程提醒也能出现在
> 手机上，而不是只留在桌面会话里。

## 范围（对应 PLAN.md M9 段落 + M7 贴纸预留）

| 块 | 内容 | 来源 |
| --- | --- | --- |
| A · spontaneous outreach | companion 四件套（scheduler 节奏 / motives 动机 / mood 情绪 / controller 装配）：安静时段、昼夜上限、warmth 衰减、SKIP 静默、强制唤醒、主动带文件 | dsh-im ac986877 等 12 提交 |
| B · 后台轮次中继（relay） | 宿主 schedule 到期投递开的后台 turn，把 assistant 回复中继到绑定的 iMessage 会话（"五分钟后提醒我"闭环） | dsh-im 0facfec5 / d2132d01 |
| C · 贴纸集（可选） | 贴纸目录 → per-session guidance（M7 管道同型）→ `imessage_send_file` 发送 | dsh-im c90abcda；M7 定案"主场景在 M9" |

不做：心情/动机的多机器人隔离（D4 单 bot）；`/companion` 式改配置命令
（M8 定案"不放任何改全局配置的命令"）；companion 自建 RPC 管理面。

## 场景

- 主人白天忙，AI 午间想起没聊完的话题，主动接一句（短、不装正式）
- 连续几次主动没人理 → 间隔自动拉长（warmth 衰减），回了就恢复
- 夜里 22:30 后降频、deep-quiet 时段（如 02:30–07:00）零打扰
- 用户刚说话后 40–90 分钟静默窗内不插嘴；`/status` 这类命令**不重置**安静钟
- "五分钟后提醒我 X" → 五分钟后手机收到提醒文本（AI 决定没话说则静默）
- 主动消息 / 提醒消息可带图与文件（复用 M6.2 outbound 全链路）

## 源码事实（本地仓探针，2026-12）

### dsh-im 先例（companion ~761 行 + relay 76 行 + 命令 161 行）

四模块职责切分（重写搬运清单，D7：事实搬运、代码自研）：

| 模块 | 行数 | 职责 | 吸收要点 |
| --- | --- | --- | --- |
| companion-scheduler | 219 | 何时可以说：昼夜窗口 / every 区间 / cap / 静默 / deepQuiet | **every 区间硬上限**（a47098a5）：stretch 与 decay 只把抽取拉向 max，永不越过 `[min,max]`——修复前 45–150min 白天被拉成 17h；`pickDelay` 公式直接吸收 |
| companion-motives | 146 | 说什么：8 个 day phase × 6 动机加权抽取；wake prompt（含时钟/静默时长/warmth 克制提示/SKIP 逃生口） | prompt zh 硬编码（我们 M6.3/M7 同款边界：prompt 是 AI 输入，不走 i18n） |
| companion-mood | 77 | 被冷落怎么办：warmth 1→0.2 衰减、间隔乘数 ≤2.5、回复恢复 | 纯数据，可全量单测 |
| companion-controller | 319 | timer 生命周期 / 状态持久化 / `/companion` 状态快照 | **forced 中性**（df8a26c3/0979ebeb）：强制唤醒不花 cap、不算 pending、不改 warmth；`entryAfterWake` 纯函数化（免 timer 可测）——两个形态都吸收 |

proactive-relay（0facfec5/d2132d01）：
- 监听 `session/event`，`turn/start` 建 tracked entry → `user/message`
  判后台轮次 → `assistant/message` 累积文本 → `turn/end` 中继
- dsh-im 判别口径 `source.kind === 'schedule' && !source.rpcId`（它的
  bridge 带 rpcId）；**我们的口径可以更干净**——见分叉⑤
- 三防：channel 自己发起的 turn 不重发；空文本/SKIP 静默；中继失败只记
  日志不动会话
- 0e8b2969：slash 命令不重置 companion 安静钟（noteUserMessage 跳过命令）

### DSH 宿主（deepseek-harness 本地仓）

- **schedule 服务**：web-app bundle 挂载（`cordis.patch.yml:147`），服务名
  `'schedule'`（`super(ctx, 'schedule')`）。到期投递 = `agent.followup(
  createUserMessage({ source: { kind: 'schedule' } }))`（`schedule/src/
  runtime.ts:386`）→ 与我们的 `DshPort.ask`（`source.kind: 'user'`）同款
  followup 机制，**会开 turn** → 事件序列 turn/start → user/message →
  assistant/message* → turn/end（dsh-im 真机已验证）
- **变更通知不误触**：任务 create/edit 的通知走 `agent.inject`
  （"a notice never opens a turn of its own"，`index.ts:766`）——不开
  turn；即使混进我们 ask 的 turn，判别口径（turn 首条 user/message）也不受影响
- **`MessageSourceMap` merge-extensible**：运行时 `source.kind === 'schedule'`
  类型外但合法（`createUserMessage` 泛型透传）
- **工具面已就绪**：dafeiyu preset 已挂 `@deepseek-ai/dsh-tool-schedule`
  （`preset/cordis.patch.yml`），agent 有 `schedule_create/list/view/edit`，
  且 target 可 `this_session`——relay 的上游链路完整可用
- `session/event` 二参 `(Session 对象, event)`，payload 里
  `event.data.message.source` 可靠（M4 事故后已固化）

### 本仓接缝

- M8 并发管线已备：claim 即 cursor 终态、per-key 后台任务、inflight 表
  ——M9 需要的"非阻塞轮询循环"（分叉①α 时的顺带收益）已到位
- `DshPort.ask`：`source.kind:'user'`、180s 兜底超时、signal abort——
  companion 的 ask 零改动复用
- **collector 三生产者风险**：`imessage_send_file` 的队列
  （open/push/take per sessionId）目前只有 pipeline 一个生产者；companion
  wake 与 relay turn 会成为第二、三个——`open` 会清上轮残留，本地并发
  交错会丢文件（见分叉②）
- `sendHumanized`（replyStyle 用时读 = 热更同源）、`outbound` 暂存/清扫、
  `conversationKeyOf`（relay 反查绑定）全部现成
- M7 `systemPrompt.context` 管道 + `PeerRegistry`：贴纸 guidance 同型
  （per-session text 回调，空 = 不可见）
- volatile 热更链路（schema `.volatile()` → `loader/volatile-update` →
  `channel.updateConfig`）：companion 配置块同链路（dsh-im b6f29820 同款）

## 分叉（待定案）

### 分叉① 总形态 → **已定案 C（混合，= dsh-im 终态）**（2026-12-13）

| 方案 | 做法 | 取舍 |
| --- | --- | --- |
| A 纯自研 | companion 四件套全自建 timer + relay 不做 | ✅ 节奏完全可控；❌ "提醒我"闭环缺失（用户明确要的事到点必达，不该被 warmth 衰减吞掉） |
| B 宿主 schedule 驱动 | 不做自研调度，让 AI 自己 `schedule_create` "定时找我说话"，宿主投递 + relay 送手机 | ✅ 插件侧近零调度代码；❌ 节奏失控——安静窗/cap/decay 全无，AI 给自己建了每 5 分钟的任务就是灾难；❌ 人设驱动 = 每次投递烧 token 无上限 |
| **C 混合（推荐）** | companion 自研（主动关怀，产品价值核心 = 节奏控制权在我们）+ relay 复用宿主 schedule（用户明确要的提醒，到点必达、不衰减） | 两者共享"非用户发起轮次 → 拟人发送 → 附件交付"底层；复杂度 = PLAN.md 已注明的"复杂度高、耦合深" |

### 分叉② companion wake 与在途任务的互斥 → **已定案 α busy 检查跳过**（2026-12-13，随①连带确认）

问题：同一 conversationKey 上 pipeline 任务正在 ask 时 companion 也发起
ask——宿主侧同 session turn 串行（followup 排队），不会坏，但本地
collector 会交错（两个 `open` 互清对方队列 → 丢 AI 声明的文件）。

| 方案 | 做法 | 取舍 |
| --- | --- | --- |
| **α busy 检查（推荐）** | pipeline 暴露 `busy(key)`（查 inflight 表）；wake 前查，忙 → `companion.wake-skipped {reason:'busy'}` 重排 nextWake（强制唤醒回执「正忙」） | ✅ 零锁改造、行为可解释；❌ 极端下 wake 被连续推迟（有 quiet 窗在先，罕见） |
| β per-key 锁排队 | 把 `makeKeyedLock` 提升到 channel 装配层，companion wake 进同锁 FIFO | ✅ 不丢时机；❌ 管线锁外提改动面大（M8 刚定稿的状态机又动）；companion 排在长回答后面同样"延迟"，只是从跳过变等待 |

注：relay 轮次天然安全——它是**宿主发起**的，本地侧只是观察者，我们发起
ask 前的 `open` 与 relay 的 `take` 不会并发（turn 串行保证）。

### 分叉③ 状态持久化 → **已定案 α 独立 companion.json**（2026-12-13，随①连带确认）

| 方案 | 取舍 |
| --- | --- |
| **α 独立文件（推荐）**：`~/.dsh-imessage/companion.json`（`paths.ts` 加 `companionStateFile`；原子写复用 state-store 纪律） | ✅ `ChannelState` 三职责（cursor/seenIds/sessions）不膨胀；companion 关闭时零读写；shape 独立演进 |
| β 并入 state.json | ✅ 单文件；❌ 每条用户消息的 noteUserMessage 写放大到整状态；`isChannelState` 守卫加第四块 |

状态形状（dsh-im normalizeCompanionState 收敛）：
`{ conversations: { [key]: { mood, counters, lastUserAt, lastWakeAt,
lastDeliveredAt, pendingSince } }, nextWakeAt? }`；MAX_TRACKED 20 上限沿用。

### 分叉④ 手机上的可见性 → **已定案 β /status 加一行**（2026-12-13，随①连带确认）

M8 已定案「不放改全局配置的命令」→ dsh-im 的 `/companion on/off/now/
every` 整体不搬。

| 方案 | 取舍 |
| --- | --- |
| α 零命令 | 改动最小；❌ 「她怎么不主动找我」无法在手机上归因 |
| **β /status 扩展（推荐）**：`/status` 第四行「主动：开（下次 ~45 分钟后）/ 关」 | ✅ 只读、不违 M8 定案；「主动联系：已关闭」本身就是最常见的排查答案 |
| γ `/companion` 全套 | 推翻 M8 定案，不做 |

### 分叉⑤ relay 判别口径 → **已定案 α turn 首条 user/message 的 source.kind**（2026-12-13）

| 方案 | 做法 | 取舍 |
| --- | --- | --- |
| **α（推荐）** | `turn/start` 后**第一条** `user/message`：kind `'schedule'` → 后台轮次（中继）；`'user'` → 我们发起（DshPort.ask 恒为 user，正常链路不走 relay）；其他 → 保守不中继 | ✅ 无需给 ask 加 rpcId 标记（改 DshPort 接缝）；宿主 inject 的变更通知排在我们 followup 之后，不影响首条判别 |
| β dsh-im 口径 | ask 消息带 rpcId，判 `schedule && !rpcId` | ❌ 要动 DshPort.ask 的 source 形状；同 turn 混入两条 user 消息时口径含糊 |

### 分叉⑥ 贴纸集 → **已定案 α 纳入（独立 Step D，可裁剪）**（2026-12-13，随①连带确认）

- **α 纳入（推荐）**：`~/.dsh-imessage/stickers/`（`readdirSync` ≤40 张，
  gif/png/jpg/webp）→ guidance 文本（dsh-im buildStickerGuidance 成熟文案
  照搬）→ M7 管道 `systemPrompt.context` 同型注册（order 在 peer note 之后）
  → 发送复用 `imessage_send_file`。motive `share`（"想给你看点什么"）
  是主动关怀的表达素材，M7 预留即为此
- β 不纳入：AI 用工作区工具自己找图（fs/web）——现实中她找不到合适的
  图，share 动机空转

### 分叉⑦ 强制唤醒入口 → **已定案 α 设置页按钮**（2026-12-13，随①连带确认）

dsh-im 的 `/companion now` 语义（forced：绕过 deep-quiet/cap/quiet 窗，
但节奏中性——不花 cap、不改 warmth、不记 pending）保留为内部能力；
入口放设置页 companion 卡片「立即唤醒一次」按钮（走既有 RPC 面），
不做命令（同分叉④理由）。

### 既定约束（不设分叉，沿用既有定案）

- wake prompt / 贴纸 guidance **zh 硬编码**（M6.3/M7 边界：prompt 是 AI
  输入；i18n 只覆盖出站用户文本）
- companion 默认 **enabled: false**（安全默认；设置页显式开启）
- 发送路径：主动消息走 `sendHumanized`（replyStyle 热更同源，含分段/
  延迟）——装人是这个功能的本意；relay 同款
- Error / 日志英文；`companion.*` / `relay.*` 事件正文永不入日志（只记
  motive id / chars / reason）

## 架构落点（终态，按分叉倾向绘制）

```
src/core/companion/
  config.ts       CompanionConfig 归一化形状 + 默认值 + normalizeCompanionConfig
                  （自包含；PluginConfig.companion 引用输入形状）
  scheduler.ts    纯逻辑：isNight / isDeepQuiet / pickDelay
                  （吸收 a47098a5 硬上限公式）/ evaluateWake / recordWake
  motives.ts      纯逻辑：DAY_PHASES / pickMotive / buildWakePrompt / isSkipReply
  mood.ts         纯逻辑：normalizeMood / nextMood / intervalMultiplier
  controller.ts   装配：per-key timer 生命周期（arm/wake/disarm）、
                  noteUserMessage（跳过命令）、status 快照、
                  状态持久化（读写注入）、forced 唤醒
  state.ts        CompanionState 形状 + 归一化（dsh-im 同款防御式读回）
src/core/relay/
  detect.ts       纯状态机：session 事件流 → { turn, background, text }
                  （首条 user/message kind 判别；SKIP/空文本静默）
src/host/relay.ts     装配：ctx.on('session/event') 订阅、conversationKeyOf
                      反查、sendHumanized + collector.take 附件交付
src/host/channel.ts   companion 装配（busy 检查 / 热更 / stop 排空）+
                      relay 安装/卸载 + noteUserMessage 挂点（pipeline claim 后）
src/host/dsh-port.ts  零改动（ask 的 source.kind='user' 已天然区分）
src/host/index.ts     Config schema 加 companion 块（volatile 热更）
src/core/types/config.ts  PluginConfig 加 companion?: CompanionConfigInput
src/client/settings/companion/  设置页卡片（开关/窗口/上限/立即唤醒）
preset/（若做贴纸，无改动——贴纸目录在数据根，非 preset 内容）
```

### 多目标模型（随分叉②α 一起定：per-key 独立调度）

dsh-im 的 controller 是全局单 timer 盯 `targets[0]`（单对话假设）。我们
白名单多号码：**每个 conversationKey 一个独立调度单元**（自己的
timer/mood/counters/安静钟）——B 的冷落不该影响 A 的节奏；绑定数
≤ 白名单数（几个），timer `unref` 不占进程。状态里 `conversations` map
天然支持。

### 与 M8 管线的交互

- `noteUserMessage(key)` 挂在 pipeline claim 之后：`planCommand` 命中命令
  → 跳过（0e8b2969 对齐：命令不重置安静钟）；普通消息 → 更新 lastUserAt、
  清 pendingSince、wasWaiting 时恢复 warmth（`companion.warmth-restored`）
- `/stop` 语义不变：只打断 pipeline inflight 表里的任务。companion 的
  ask 不进 inflight 表（`/stop` 期间撞上 → companion busy 检查已挡）；
  relay turn 是宿主发起的旁路，本就不在表内——手机上 `/stop` 回
  「没有在跑的任务」属预期（写进排查表）
- 通道 stop：`controller.stop()`（disarm，状态已持久化，重启后节奏不重置）
  + relay 卸载监听

### 日志事件（新；正文/称呼/贴纸路径永不入日志）

- 生命周期：`companion.started {enabled}` / `companion.stopped` /
  `companion.config-updated {changed}`（changed = 与旧值真差异键列表，
  防重掷：无变化且开关未翻转不触发重排）
- 调度：`companion.armed {key, delayMs, night}` / `companion.wake-skipped
  {key, reason, forced}`（busy / disabled / aborted / deep-quiet / daily-cap /
  quiet-after-user / cooled-down / no-target）/ `companion.warmth-restored
  {key, warmth}`（disabled 时全链零读写——分叉③a 定案）
- 唤醒链路：`companion.wake {key, motive, phase, warmth, forced}` →
  `companion.silent {motive}`（SKIP）或 `companion.delivered {motive, chars}`；
  ask/deliver 失败分别为 `companion.ask-failed` / `companion.deliver-failed`
  （stop 掐断的轮次打 `wake-skipped {reason:'aborted'}` 不算故障）；
  附件交付走既有 `outbound.*` / `file-sent`
- relay：`relay.started` / `relay.background-turn {sessionId}` /
  `relay.silent {sessionId}` / `relay.delivered {key, chars}` /
  `relay.failed {sessionId, stage, error}`
- 贴纸（若做）：`sticker.published {sessionId, count}`（同 peer.published 形态）

## 分步交付（一步一交付，check 绿即停）

- **Step A 纯逻辑 ✅（2026-12-13，TDD）**：`core/companion/` 五件套
  （config/scheduler/motives/mood/state）+ `core/relay/detect.ts` 状态机 +
  单测 80 个（数学断言旁写算式；硬上限/forced 中性/decay 已验）。
  check 绿；分支覆盖 96.87%（基线 93%）；5 个数学不可达防御分支登记
  KNOWN_SKIP。
- **Step B companion 上线 ✅（2026-12-14，TDD）**：
  - `core/companion/controller.ts`（timer arm/wake/disarm、noteUserMessage
    跳过命令、forced 中性含必过抽样、SKIP 花日配额、单飞 waking、busy
    检查在 decision 后、no-target 静默重排不打轮询）
  - `core/stores/companion-store.ts`（`~/.dsh-imessage/companion.json`
    原子写 + 损坏留档重置）+ `core/paths.ts` companionStateFile
  - `core/router/pipeline.ts` 三个可选钩子：onUserMessage（认领即调，
    命令标记）、onBusyChange（0→1/1→0 边沿通知）、companionLine
    （/status 第四行，未注入/关闭不追加——M8 三行回执形态不变）
  - `host/channel.ts` 装配：ask 闭包（route → collector.open → port.ask
    流收口）、deliver 闭包（sendHumanized + collector take + outbound
    附件交付同 pipeline 段）、onSessionCreated 挂 attach、stop 先于
    abort 收口、热更 patch.companion 透传、started 日志带
    companionEnabled；ChannelEnv.setTimer 注入面
  - `host/index.ts` Config schema companion 块（子字段校验 + default +
    volatile）+ RPC `/api/dsh-imessage/companion/trigger`（分叉⑦）
  - 设置页 companion 卡片（开关 + 立即唤醒按钮 fetch 走宿主
    connection 层；`core/endpoints.ts` 端点单一事实源——host/client
    共用、零 node 依赖避免污染浏览器 bundle）；保存全量覆盖整块
    （手编高级字段不丢）
  - i18n zh/en 词条 + `duration.minutes/hours` 相对时长格式化
  - check 绿（75 文件 / 967 测试）；分支覆盖 95.94%（基线 93%）；
    KNOWN_SKIP 增 3 条（默认 node setTimeout / 防御可选链）
- **Step C relay 上线 ✅（2026-12-16，TDD）**：
  - `host/relay.ts` installRelay：宿主 session/event 订阅 → 事件形状
    翻译（user/message 的 data 即消息本体；assistant/message 的
    data.message——`dsh-api.ts` 补 user/message 精确分支；窄化失败沿
    dsh-port 流收口同款显式宽转）→ core detect 判别 → 交付
  - 交付与 companion 共底座：channel 抽 `deliverProactiveText`
    （拟人分段 + route + collector take + outbound 附件，rebind 安全）；
    companion 传 controller 的 AbortSignal，relay 不传（stop 只卸监听，
    在途交付发完为止——提醒被「正在关插件」掐断没有产品价值）
  - 恒装无开关（分叉①C：用户显式要的提醒到点必达，不受 companion
    enabled 影响）；foreground 轮次（DshPort.ask，kind='user'）绝不
    中继（防双发，channel 级集成用例含完整宿主事件序列）
  - 装配层实测暴露并修复 core detect 缺口：**迟到 turn/end（turn 号
    不匹配）不再误结算在途轮次**（缺号事件维持宽松匹配旧语义）
  - 失败收敛：无绑定 `relay.failed{stage:'unbound'}`（迟到投递无处
    可去）、交付失败 `relay.failed{stage:'deliver',error}`（at-most-once
    不重试，文本留在宿主 session）；SKIP/空文本 `relay.silent`
  - check 绿（76 文件 / 1003 测试；relay 单测 12 + channel 集成 6 +
    detect 补 1）；分支覆盖 95.92%
- **Step D 贴纸 + 文档 ✅（2026-12-16，TDD）**：
  - `core/imessage/stickers.ts` 纯逻辑：filterStickerFiles（扩展名
    gif/png/jpg/webp、非隐藏、排序、上限 40）+ buildStickerGuidance
    （zh 硬编码；空集 = 空串 = 功能不存在）；发送复用既有
    imessage_send_file（无新工具）
  - `host/sticker-context.ts`：M7 管道同型注册（name
    'dsh-imessage:stickers'，order 126 在身份段之后，interpolate false）；
    registry 复用 PeerRegistry（publish 空 note = 清除）
  - channel 装配：`paths.stickersDir`（数据根下 stickers/）、
    ChannelEnv.stickers 注入面（默认 readdirSync）、启动全量 +
    新会话首绑发布、stop 卸载；**启动读一次重启生效**（目录内容是
    文件系统不是 Config，无热更——README 已写明）
  - 事件 `sticker.published {sessionId, count}`（空集不打点）
  - 文档：README「主动关怀」段 + 路线图 M9 ✅ + 推荐设置表、
    PLAN/docs README 索引同步、AGENTS 事件清单与排查表
  - check 绿（78 文件 / 1018 测试）；分支覆盖 95.90%
  - 真机验收 2026-12-16 通过（见下节验收记录）

## 探针清单（实施前/中，真机）

- P1 relay 事件序列实证：真宿主上 schedule 到期投递的
  `turn/start → user/message(kind:'schedule') → assistant/message →
  turn/end` 完整出现（分叉⑤α 的口径依赖此事实）
- P2 「五分钟后提醒我」端到端：dafeiyu 调 `schedule_create`（target:
  this_session）→ 到期 → 手机收到文本（relay 交付）
- P3 companion ask 与用户消息的宿主排队语义：同一 session 上
  followup 排队实证（确认 busy 检查的必要边界）
- P4 `/status` 第四行数据可达（nextWakeAt 持久化读回 + 相对时长格式化）
- P5 贴纸（若做）：guidance 段在 system prompt 实证出现（M7 同款验收法）

## 验收记录（2026-12-16，真机）

核心链路全部实证、零故障日志；4 条参数边界未撞上（单测已覆盖，
维护者接受不补测）：

- ✅ #1 主动消息贴时段：4 次 wake（bored/share × work-afternoon/
  evening/night）→ delivered
- ✅ #2 衰减与恢复：未回夜后三连 `cooled-down` 拒绝；回复五连
  `warmth-restored` 0.2→0.45→0.5→0.55→0.6
- ✅ #7 提醒端到端（P1+P2）：`relay.background-turn →
  relay.delivered`（宿主 schedule 投递真序列实证，分叉⑤α 口径成立）
- ✅ #10 贴纸：`sticker.published count:16` + AI 行为自证
  （`imessage_send_file` 发出冒泡1.gif，2.2MB）——P5 达成
- ✅ #11 重启延续：三次重启 armed ~1.8h 一致（warmth 读回乘数生效）
- ✅ 顺带 M6 收图：回发 gif `media-loaded`（含 chars:0 纯图消息）
- ✅ 部署结论再证：跨天旧宿主进程无 relay.started，重启后出现
- 留白（未撞上、单测已覆盖）：#3 deep-quiet 窗口、#4 daily-cap
  耗尽、#5/6 `/status` 安静钟与第四行、#8 relay 轮次带附件
- SKIP 静默（relay.silent）未触发：AI 没选择沉默，属运气链

## 验收标准（真机）

1. 开启 companion → 到点收到一条主动消息，语气贴时段（深夜短/克制，
   午间自然）；日志 `companion.wake → delivered` 全链
2. 连续不回（≥2 次）→ 下次 `companion.armed` 的 delayMs 明显拉长
   （decay 乘数，日志可证）；回一条 → `companion.warmth-restored`
3. 夜间窗口内 wake-skipped `reason:'deep-quiet'` / 降频（nightInterval 生效）
4. 白天 cap 用尽 → `reason:'daily-cap'`，当日不再主动
5. 发 `/status` 后安静钟不重置（之后 companion 不提前说话）
6. `/status` 第四行：开启时含下次预计时长；关闭时「主动联系：已关闭」
7. 「五分钟后提醒我」→ 手机收到提醒；AI 决定 SKIP → 静默
   （`relay.silent`）
8. relay 轮次里 AI 调 `imessage_send_file` → 手机收到文件（P1–P2 链路上
   验证 collector take）
9. 设置页改 companion 参数（夜间窗口/cap）→ `companion.config-updated`
   热更立即生效，无需重启
10. 主动消息携带图片（motive share）→ 手机收到图（贴纸或生成文件）
11. 通道重启 → 节奏不重置（companion.json 读回，warmth/counters 延续）

## 风险与对策

| 风险 | 对策 |
| --- | --- |
| 打扰用户（产品声誉风险） | 默认 off；四层衰减（安静窗→decay→cap→deep-quiet）；SKIP 逃生口（prompt 明示「没什么想说的就回 SKIP」）；设置页一键关 + 热更即 disarm |
| collector 三生产者交错丢文件 | 分叉②α busy 检查（companion）；relay 天然串行（宿主 turn 单驱动） |
| companion ask 排在长回答后，用户消息被延迟 | 同 key 宿主串行的固有语义（与 dsh-im 同）；quiet 窗 + busy 检查把多数场景挡在前面；单 key 内可接受，写进排查表 |
| relay 把我们 ask 的回复重发（双发） | 分叉⑤α 首条判别（我们恒为 `'user'`）+ 单测覆盖混入场景 |
| AI 滥用 schedule 自建高频任务（经 relay 打到手机） | relay 只中继不创建；companion 与 schedule 互不记账；真机观察，必要时后续加 rate 观察 |
| companion.json 损坏/手改 | 防御式归一化读回（dsh-im normalize 同款：字段逐个校验，坏则默认值） |
| 每条用户消息写状态（写放大） | 小 JSON 原子写（state-store 同纪律），量级 = 现有 state.json 写频，无碍 |
