# dsh-imessage · 实施计划

> 只写 plan：宏观里程碑路线图、范围与验收边界。
> 已确认决策（D1–D9）与风险对策见 `ARCHITECTURE.md`；各里程碑具体设计见
> 对应需求目录的 `plan.md`（索引 `docs/README.md`）。

## 里程碑（MVP = M1 → M4）

每个里程碑收口 = 测试绿 + 验收项过 + 无 TODO 悬挂；每步收口 =
源文件 + 镜像测试 + `pnpm check` 全绿。

### M1 · 底座 → **完成 [x]**
数据根与路径（`~/.dsh-imessage/`，`DSH_IMESSAGE_HOME` 可覆盖）、纯类型契约、
iMessage 回复文案 i18n（zh/en）、JSONL 结构化日志、原子写 state store。
具体设计见 `docs/foundation/plan.md`。

### M2 · iMessage 收发内核 → **完成 [x]**
权限探测、chatdb 只读 JOIN、typedstream 解码、normalize 防循环、
sender/humanize 双路径发送（AI 拟人化 vs system 路径）。
具体设计见 `docs/imessage-kernel/plan.md`。

### M3 · 内核接线 → **完成 [x] 2026-11**（224 测试全绿）
session-router 预绑定事务、绑定模型与懒验证三态、gate 白名单+幂等、
pipeline 单向流与 ask 重试预算、崩溃语义 at-most-once。
具体设计见 `docs/session-pipeline/plan.md`。

### M4 · 插件宿主 → **MVP 完成 [x] 2026-11-13**
cordis 生命周期、DshPort apiProxy 适配、通道装配与热更、管理 RPC、
设置页客户端 UI、全链路日志、真机 e2e。验收 = 一问一答稳定 +
24h 连续运行 + 重启不丢不重 [x]。切换流程：上线前先停 dsh-im 的
iMessage bot（避免双端抢消息），白名单手动迁移。
具体设计见 `docs/host-integration/plan.md`（含 settings-ui / host-api 子目录）。

### M5 · 人设（agent preset）→ **完成 [x] 2026-11-13**
preset 子包（脱敏版 dafeiyu）、会话贯通（composition 创建时定格，
热更只影响新会话）、设置页下拉（remote roster）、逐会话优雅降级。
具体设计见 `docs/agent-preset/plan.md`。

### M6 · 媒体收发 → **完成 [x] 2026-11-22**（670 测试全绿，分支覆盖 95.66%）
收图（HEIC→JPEG 转 sips，以内容块进 ask）、发图/发文件（osascript 附件 +
tmpdir 暂存纪律 + imessage_send_file 交付工具）、引用回复携带媒体（引用块
+ 引用图进 ask）。验收（真机）：收发各一条、转码、附件不残留、引用四场景
（us/them 文字、纯图引用、caption+图）——记录见各设计文档验收段。
具体设计见 `docs/media-exchange/plan.md`。

### M7 · 身份与上下文 → **已完成**（2026-11-26 真机验收通过）
- 把"正在跟谁说话"（白名单号码 → 称呼）注入会话上下文：
  `systemPrompt.context` 官方管道（per-session 查表，非 iMessage 会话
  天然不可见）；称呼存 profile config 的 `contacts` 字段（与 allowlist
  同链路热更；原自有 store + 自建 RPC 方案在实施中被真机 e2e 推翻
  回退，定案与三 bug 教训见 `docs/identity-context/plan.md` 分叉①）
- 设置页称呼区（白名单行内编辑，draft wins）；发布时机 = 启动全量 /
  contacts 热更 / 新会话首绑
- 贴纸集等轻量上下文（c90abcda）：**不纳入本期**，管道预留
  （贴纸是"主动表达"素材，主场景在 M9 主动关怀）
- 验收（真机 2026-11-26）：注入段在 system prompt 实证出现 + AI 行为
  自证 + 热更闭环；未填/非 iMessage/老宿主降级由单测覆盖——记录见
  `docs/identity-context/plan.md` 验收段

### M8 · 命令 → **已完成，真机验收通过**（2026-12-01）
- 手机上不碰桌面也能「重开、叫停、看状态」：命令集五条
  `/new` `/stop` `/help` `/compact` `/status`；不区分管理员、不放任何
  改全局配置的命令；命令消息不进 AI，回执不延时不分段
- 已落地（`feat/commands`）：命令契约层 parse / catalog / dispatch + 16 条
  `command.*` 词条；管线并发化（claim 即推进 cursor、per-key 后台任务、
  停机排空）；`/stop`（三态，只中断 ask 阶段）`/help` `/status` 内联回执，
  未知名回执；`/new`（归档旧会话 + 换绑 + M7 称呼段发布到新会话）
  `/compact`（活上下文 `compactNow`，五态回执，`/stop` 可取消）
- Step D 完成：README「手机上的命令」段、AGENTS 排查表 5 行、真机验收 8 条
  （6/8 直接通过，2 条单机不可构造走单测）；验收期间修掉两个真机缺陷
  （`/compact` 的 compaction 服务在预设隔离域、`/new` 会话缺
  `agent-preset/selected` 记账）
- 分叉①定案 α：管线并发化——claim 即推进 cursor，per-key 锁后台处理，
  `/stop` `/help` `/status` 循环内联（原串行管线下一律消息全程阻塞轮询，
  `/stop` 不可达）；状态机变简，顺带消除多号码 head-of-line blocking
- 分叉③定案 ε：系统消息 `[dsh]` 前缀全部去除（推翻 M3 定案；回环第一道
  防线是 `from-me`，`bot-prefix` 过滤保留为第二层）
- α 终态状态机、五条命令语义与回执文案、探针清单、验收见
  `docs/commands/plan.md`

### M9 · 主动关怀（完成 2026-12-16：Steps A–D + 真机验收通过）
- spontaneous outreach：情绪/动机/安静时段（ac986877）；
  every 区间硬上限（a47098a5）、强制唤醒绕过安静窗且节奏中性
  （df8a26c3/0979ebeb）、slash 不重置安静钟（0e8b2969）
- 主动外发可携带文件（ef0d2af6）；后台轮次（日程提醒）中继到绑定会话
  （0facfec5/d2132d01）
- 复杂度高、与 DSH 后台任务机制耦合深：设计定案与实施记录见
  `docs/proactive-care/plan.md`（分叉①–⑦已定案 2026-12-13；Step A 纯
  逻辑 + Step B companion 上线 + Step C relay 上线已完成合入
  `feat/proactive-care`，Step D 贴纸集与文档已交付；真机验收
  2026-12-16 通过——核心链路全实证、4 条参数边界留白（详见
  plan.md「验收记录」）

### 已覆盖、无需规划（对照 dsh-im v5.10.0 后提交）
分段发送 + 拟人延迟（我们且已可配置）；显式白名单（bb96f094）；
策略拒绝留痕（4b264fc4，我们的 message-skipped 日志）；单文件链路日志
（269fa94e）；设置页保存免重启（b6f29b20）；workspace 重复建会话
（08aae795，我们的 session-router 预绑定事务设计已规避）
- P1：收图（HEIC→JPEG via sips）、引用回复注入 prompt、发文件（macOS 26 `send POSIX file`）、`/help` `/new` `/sessions` `/bind` 命令（`/sessions` 只列发起者 bindHistory 内的会话、`/bind` 只能切到台账内目标；切换手机号绑定的 DSH 会话，记忆跟会话走、工作区不变）、联系人备注上下文、会话标题
- P2：companion（scheduler / motives / mood / controller，状态持久化）、表情包上下文、设置页 UI（权限引导 / 白名单 / 参数表单热更新 / **会话绑定可视化切换**）、模型选择
