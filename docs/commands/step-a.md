# M8 Step A · 命令契约层 + 去 `[dsh]` 前缀

> 状态：实施清单（2026-11-26）。对应 `plan.md` 分步交付 Step A：纯逻辑、
> 零宿主。本步完成后命令**尚未接线**（`/new` 等仍原样进 AI，Step B 接），
> 运行期唯一可观察变化 = 三条系统通知不再带 `[dsh] ` 前缀。

## 目标与边界

把「什么算一条命令、有哪些命令、各自回执什么文案」定成纯函数契约；Step B
（管线并发化 + `/stop` `/help` `/status` 内联）与 Step C（`/new` `/compact`）
只消费、不再定义。

在本步范围内：

- 新模块 `src/core/commands/`（parse / catalog / dispatch）+ 镜像测试
- i18n `command.*` 词条：五条命令的全部回执文案，zh/en 成对
- `sendSystem` 去 `[dsh] ` 前缀（分叉③定案 ε）+ 受影响测试与文档反向更新

不在本步范围：pipeline 接线（B）；`router.rebind` / `port.compact` /
`archiveSession`（C）；`/status` 四个占位符的取值（B，channel）；设置页与
README 命令段（D）。

## 改动清单

### A1 `src/core/commands/parse.ts`（新）

```ts
export interface SlashCommand {
  /** 归一化后的命令名：ASCII 小写。 */
  readonly name: string;
}
/** 整条消息是一个斜杠命令则返回之，否则 null（= 不是命令，照常进 AI）。 */
export function parseSlashCommand(text: string): SlashCommand | null;
```

识别规则（分叉②定案的细化）：

- 先 `trim()`，再把开头的全角斜杠 `／`（U+FF0F）归一为 `/`（中文键盘可能
  输出全角）；随后匹配 `^/([a-z]+)$`，大小写不敏感——iOS 会把 `/new` 自动
  大写成 `/New`。命中后 `name` 取小写。
- **严格无参**：命令名后跟任何内容都不算命令（`/new now`、`/help me write a
  poem` 照常进 AI）。本期五条命令都不吃参数，「斜杠 + 名字、后面什么都不跟」
  是最小误判面：以 `/help` 开头的长句多半是在跟 AI 说话。
- 多斜杠（`/path/to`）、双斜杠、裸 `/`、斜杠后空格（`/ new`）、不在开头
  （`hi /new`）、含数字（`/2fa`）、空串 → 全部 null。
- 不做长度截断：正则已限定 `[a-z]+`，超长名 = 未知名，由 dispatch 截断回显。

### A2 `src/core/commands/catalog.ts`（新）

```ts
export type CommandName = 'new' | 'stop' | 'help' | 'compact' | 'status';
/** inline = 轮询循环内即时处理（/stop /help /status）；
 *  locked = 经 per-key 锁与会话在途工作串行（/new /compact）。
 *  见 plan.md「α 终态状态机」。 */
export type CommandMode = 'inline' | 'locked';
export interface CommandDef {
  readonly name: CommandName;
  readonly mode: CommandMode;
}
/** 顺序即 /help 的行序：new, stop, compact, status, help。 */
export const COMMAND_CATALOG: readonly CommandDef[];
export function findCommand(name: string): CommandDef | undefined;
/** /help 回执：每行 `/<name>` + 对齐空格 + 说明；说明取 i18n
 *  `command.help.<name>`；单一事实来源 = catalog。 */
export function renderHelp(t: TFunction): string;
```

- 命名用 `COMMAND_CATALOG` 而非 `COMMANDS`：`core/index.ts` 是 `export *`，
  避免泛名将来撞车。
- 不存 `helpKey` 字段，由 `name` 推导（`command.help.${name}`）：少一个永远
  同模式的字段；漏译由 catalog ↔ i18n 交叉测试拦（见测试清单）。
- `renderHelp` 对齐 = 最长命令名（`compact`，7）+ 1 空格，中英同算。iMessage
  是比例字体，对齐只是大致整齐，不追求像素级。
- 不写表头/页脚文案（dsh-im 的 `/help` 也是纯行）。

### A3 `src/core/commands/dispatch.ts`（新）

```ts
export type CommandPlan =
  | { readonly kind: 'not-command' }
  | { readonly kind: 'unknown'; readonly name: string }
  | { readonly kind: 'command'; readonly def: CommandDef };
export interface CommandInput {
  readonly text: string;
  readonly hasAttachments: boolean;
}
export function planCommand(input: CommandInput): CommandPlan;
```

- `hasAttachments` 为真 → `not-command`（即使文本命中）：分叉②定案「带附件
  不拦截」。Step B 计算：`attachments` 非空或 `quotedImage` 存在。
- 未知名回显截断到 32 字符（`name.slice(0, 32)`）：回执是发回用户自己的
  文本，不让一条畸形长消息撑爆气泡；与 `MAX_PEER_NAME_LENGTH` 同精神。
- 入参用最小结构 `{ text, hasAttachments }` 而非整个 `NormalizedMessage`：
  测试不必造完整消息，Step B 一行适配。

### A4 `src/core/i18n/index.ts`：新增 16 键

| key | zh | en |
| --- | --- | --- |
| `command.help.new` | 开一个新会话 | Start a new conversation |
| `command.help.stop` | 停止当前回答 | Stop the current answer |
| `command.help.compact` | 压缩当前会话的上下文 | Compress the earlier context of this conversation |
| `command.help.status` | 查看通道、模型和人设 | Show channel, model and preset |
| `command.help.help` | 显示这份帮助 | Show this help |
| `command.stop.done` | 已停止 | Stopped |
| `command.stop.sending` | 回复已经在发了 | The reply is already going out |
| `command.stop.idle` | 没有在跑的任务 | Nothing is running |
| `command.new.done` | 已开启新会话（旧会话已归档） | Started a new conversation (the old one is archived) |
| `command.new.failed` | 开新会话失败，稍后再试 | Could not start a new conversation; try again later |
| `command.compact.done` | 已压缩 {seqs} 条较早消息（约 {tokens} tokens） | Compacted {seqs} earlier messages (about {tokens} tokens) |
| `command.compact.nothing` | 没有可压缩的内容 | Nothing to compact yet |
| `command.compact.busy` | 正忙，稍后再试 | Busy right now, try again shortly |
| `command.compact.failed` | 压缩失败，稍后再试 | Compaction failed, try again later |
| `command.compact.unsupported` | 当前宿主不支持压缩 | This host does not support compaction |

`command.status`（三行模板，zh）：

```
通道：正常（{since} 启动，已处理 {processed} 条）
模型：{model}
人设：{preset}
```

en：

```
Channel: OK (started {since}, {processed} messages handled)
Model: {model}
Preset: {preset}
```

- 四个占位符由 Step B 的 channel 填；本步只定模板。
- 未知名回执复用 M3 预埋的 `common.unknownCommand`（`{command}` 传 `/xyz`），
  不新增键。
- 词条先于使用方落地（B/C 消费）：仓库无「未使用词条」lint，成对性由既有
  `dictionary integrity` 测试守护。

### A5 `sendSystem` 去 `[dsh] ` 前缀

| 文件 | 改动 |
| --- | --- |
| `src/core/imessage/sender.ts` | 删 `import { DSH_PREFIX }`；`sendSystem` 改为 `dispatch(address, text)`；头注释「双路径」段与 `ImessageSender.sendSystem` 注释改为「系统路径：无延迟一次发出，不加前缀（M8 分叉③定案 ε）」 |
| `src/core/imessage/normalize.ts` | `DSH_PREFIX` 与 `bot-prefix` 过滤**保留**（防御深度）；注释改为「回环主防线是 from-me；自发消息自 M8 起无前缀，此过滤只拦历史/外来带前缀消息」 |
| `src/core/router/pipeline.ts` | 仅一处注释「系统路径（[dsh] 前缀 instant）」→「系统路径（instant，无前缀）」；三处 `sendSystem` 调用不动 |
| `src/core/index.ts` | 追加 `export * from './commands/parse'` / `catalog` / `dispatch`（惯例：core 模块全量导出） |

方法名 `sendSystem` 不改：命令回执与系统通知同语义（无延迟、单条、无前缀），
rename 只多一轮 diff。

### A6 文档反向更新（以代码为事实标准）

| 文件 | 现句 | 改为 |
| --- | --- | --- |
| `docs/imessage-kernel/plan.md`（system 路径条目） | 「`sendSystem`：无延迟、一次发出、自动加 `[dsh] ` 前缀。前缀常量 `DSH_PREFIX` 与 normalize 的回环过滤共用（单一事实来源）」 | 「不加前缀（M8 分叉③定案 ε，2026-11-26 推翻 M3 前缀定案；回环主防线是 `from-me`，normalize 的 `bot-prefix` 过滤保留为防御深度）」 |
| `docs/imessage-kernel/plan.md`（跳过原因枚举） | 「`bot-prefix`（`[dsh]` 回环）」 | 「`bot-prefix`（带 `[dsh]` 前缀的消息，防御深度）」 |
| `docs/media-exchange/outbound-files.md`（i18n 行） | 「`[dsh] ` 前缀 system 路径（错误告知本就 system 语义）」 | 「system 路径（M6.2 时带 `[dsh] ` 前缀，M8 起去除；错误告知本就 system 语义）」 |
| `docs/commands/plan.md` 分步交付 Step A | 加链接 `step-a.md` | — |

## 测试清单（`tests/core/commands/`，title 英文）

### `parse.test.ts`

- 命中：小写、首字母大写（`/New`）、全大写（`/STATUS`）、前后空白与换行、
  全角斜杠（`／new`）→ `{ name }` 且 name 为小写
- 不命中：带尾部内容（`/new now`）、多斜杠（`/path/to`）、双斜杠、裸 `/`、
  斜杠后空格（`/ new`）、不在开头（`hi /new`）、含数字（`/2fa`）、空串 → null

### `catalog.test.ts`

- 恰好五条；名字与 mode 符合定案（inline：stop / help / status；locked：
  new / compact）——守护「加命令忘了定 mode」
- `findCommand` 命中 / 未命中
- `renderHelp(makeT('zh'))`：五行、行序 = catalog、每行以 `/<name>` 开头、
  说明来自对应词条、不含 `[dsh]`
- `renderHelp(makeT('en'))`：结构同上
- 对齐：最长名后的列起点一致

### `dispatch.test.ts`

- 已知 inline 命令 → `command` + mode inline；已知 locked → `command` + locked
- 未知 `/xyz` → `unknown` + name；超长未知名截断到 32
- 带附件 + `/new` 文本 → `not-command`
- 普通文本 → `not-command`

### 既有测试

- `tests/core/imessage/sender.test.ts`（前缀用例）：改为断言脚本含
  `send "会话已归档"` 且不含 `[dsh]`；title 改
  `sends system messages as-is without a prefix`
- `tests/core/imessage/normalize.test.ts`（bot-prefix 用例）：行为不变，title
  改 `skips [dsh]-prefixed bot messages (defense in depth)`
- `tests/core/i18n/index.test.ts` 新增四条：M8 `command.*` 词条两语言齐备；
  `command.status` 两语言都是三行、四占位符全插值；`command.compact.done`
  计数插值；catalog ↔ i18n 交叉检查（`COMMAND_CATALOG` 每个名字的
  `command.help.<name>` 两语言都在）

预计新增约 25 个用例。

## 实施顺序

1. A5 去前缀——独立、最小的行为变化，先落地先验证
2. A1 parse → A4 i18n → A2 catalog（`renderHelp` 依赖词条）→ A3 dispatch
3. `core/index.ts` 导出 + 镜像测试
4. A6 文档反向更新
5. `pnpm check` 全绿即停，等审视

## 验证与停止条件

- `pnpm check` 全绿；分支覆盖率不低于当前 95.9（三个新模块是纯函数，应 100%）
- `pnpm test:report` 无新增 `KNOWN_SKIP`
- 本步**不需要真机**：命令未接线；去前缀由 sender 单测覆盖

## 提交建议（等维护者点头）

- 分支 `feat/commands`（自 main）
- 一个 commit 携带：三个新模块 + 测试 + i18n + 去前缀 + `docs/commands/`
  （`plan.md`、`step-a.md`）+ `docs/PLAN.md` / `docs/README.md` 索引
- message：`feat(commands): add command contract layer and drop the [dsh] system prefix (M8 step A)`

## 风险与待确认

1. **严格无参**是对定案②的细化：`/help me ...` 不拦截、进 AI。想更激进
   （忽略尾部参数一律拦截）只需改正则一处，说一声即可。
2. **全角斜杠归一**是防御：未实测 iOS 中文键盘是否输出 `／`，归一无副作用。
3. 去前缀后 `bot-prefix` 过滤成了「只拦历史/外来消息」的防御层，**保留不删**：
   零成本，且挡住用户手敲 `[dsh]` 或其他 bot 的消息。
4. `command.*` 词条在 B/C 落地前是「已定义未使用」：无 lint 风险，review 时
   别误删。
