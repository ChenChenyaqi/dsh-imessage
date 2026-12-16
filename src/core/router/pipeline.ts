// pipeline：M3 总装——耳朵（fetch/normalize）→ 门卫（gate）→ 管理员
// （router）→ DSH（ask 流）→ 嘴巴（humanize/sender）。
//
// 结构（M8 Step B，docs/commands/plan.md「α 终态状态机」）：轮询循环永不
// await 消息处理——拉一批 → 门卫 → 认领（唯一落盘点：cursor 与 seenIds
// 同步推进）→ 交给 per-key 后台任务；循环继续拉。同 key 任务串行（FIFO），
// 异 key 并行（A 的长回答不卡 B）。
//
// 崩溃语义 = at-most-once，防重复 > 防丢：claim 落盘即终态——崩溃窗口内
// 这条被吞（用户重发成本低，重复回复伤信任）；已认领行不再被拉到，
// already-seen 过滤降为防御深度。
//
// 任务内失败分层：
//   - ask 阶段（route/告知/ask 流）：任务内重试 ≤ MAX_ASK_RETRIES，间隔
//     intervalMs；耗尽 → 吞 + 系统告知（不堵塞通道）；
//   - send 阶段失败：终态吞（不重试、不重复回复），日志留痕；
//   - SendError(automation-permission)：权限被收回，重试只会刷屏 -1743
//     → 内部 abort 停整个通道，RunResult.permission-stopped。
//
// 取消（/stop）：ask 收 taskSignal = 通道 signal 与任务 controller 的合取；
// send 只收通道 signal——回复一旦开始发就发完，不产生半截话。
//
// 命令（M8）：认领后先过 planCommand——/stop /help /status 与未知名在循环内
// 联即时回执（不进 AI）；/new /compact 经 per-key 锁串行；带附件不拦截。
//
// 停机：任一 signal abort → 循环退出 → 等全部在途任务 settle → RunResult
// （stop() 的「abort → 等收尾 → 关库」顺序依赖这一步）。
//
// cursor 推进时机（与 M2 定案一致：覆盖所有拉出行，含被滤的）：
// normalize skipped 行只推进内存 cursor（搭车下一条/batch 尾落盘），
// 崩溃重拉后 normalize 幂等再拒，无副作用。
//
// 轮询与退避：intervalMs 起步，拉取抛错逐次翻倍至 maxBackoffMs，
// 成功一轮重置；任务失败在任务内消化，不计入拉取退避。

import type { ChatDbRow } from '../imessage/chatdb';
import { normalizeRows } from '../imessage/normalize';
import type { LoadImagesResult } from '../imessage/media';
import { type ImessageSender, SendError } from '../imessage/sender';
import { stageOutboundFile, sweepStaleOutbound, type OutboundDeps } from '../imessage/outbound';
import type { ArtifactCollector } from './artifacts';
import { sendHumanized, LEGACY_STYLE, type ReplyStyle } from '../imessage/humanize';
import type { Logger } from '../log/jsonl';
import type { AccessPolicy } from '../types/policy';
import type { AskPart, DshPort, SessionId } from '../types/dsh';
import { IMAGE_PLACEHOLDER } from '../types/dsh';
import type { MessageAttachment, NormalizedMessage } from '../types/messages';
import type { ChannelState } from '../types/state';
import { evaluateGate, markSeen } from './gate';
import { makeKeyedLock, type SessionRouter } from './session-router';
import { renderHelp, type InlineCommandDef, type LockedCommandDef } from '../commands/catalog';
import { planCommand } from '../commands/dispatch';
import type { TFunction } from '../i18n';

/** 单条消息 ask 失败的最大尝试次数（首答 + 重试），超过即吞 + 告知（定案 B+）。 */
export const MAX_ASK_RETRIES = 3;

/** 拉取连续失败上限：达到即终止（退避节奏下约 6 分钟全故障 = 读通道真死）。 */
export const MAX_FETCH_FAILURES = 10;

// ---------------------------------------------------------------------------
// 依赖与选项
// ---------------------------------------------------------------------------

export interface PipelineDeps {
  /** 拉一批增量行（组装层闭包 db；pipeline 不碰数据库对象）。 */
  readonly fetchRows: (cursor: number, limit: number) => ChatDbRow[];
  /** 当前库最大 ROWID（cursor=null 首次初始化用，不回放历史）。 */
  readonly currentMaxRowId: () => number;
  readonly sender: ImessageSender;
  readonly port: DshPort;
  readonly router: SessionRouter;
  readonly policy: AccessPolicy;
  /** 归档换绑告知文案（i18n 已渲染）。 */
  readonly sessionSwitchedText: string;
  /** 重试耗尽告知文案（i18n 已渲染）。 */
  readonly replyUnavailableText: string;
  /** 附件发送失败告知（M6.2）：入参文件名，返回完整通知文本。 */
  readonly fileFailedNotice: (fileName: string) => string;
  /** 翻译函数（M8 命令回执；host 在 locale 热更时整体替换）。 */
  readonly t: TFunction;
  /** /status 的模型与人设（M8）：异步——人设显示名要经预设表 resolve；
   *  缺省或抛错 → '-'。 */
  readonly commandStatus?: () => Promise<{ readonly model: string; readonly preset: string }>;
  /** 回复风格（分段开关/上限/延时系数）。用时读 → UI 热改立即生效。 */
  readonly replyStyle?: () => ReplyStyle;
  /** 媒体加载（M6.1 收图；已绑定 IO deps 的高阶面，host 组装层注入）。
   *  缺省时图片路径降级：纯文本照发、纯图退占位（老环境/测试）。 */
  readonly media?: { load(attachments: readonly MessageAttachment[]): Promise<LoadImagesResult> };
  /** 外发交付（M6.2）：缺省 = 无发文件能力，队列残留由下一轮 open 清走。 */
  readonly collector?: ArtifactCollector;
  /** 外发暂存 IO（stage/sweep；注入同 media 纪律）。 */
  readonly outbound?: OutboundDeps;
  /** M9 companion：认领消息后通知（更新安静钟/warmth）；命令消息
   *  command=true（0e8b2969：命令不重置安静钟）。认领即调（含 locked 命令）。 */
  readonly onUserMessage?: (key: string, options: { command: boolean }) => void;
  /** M9 companion：key 在途态变化通知（0→1 入队 / 1→0 清空；busy 检查用）。
   *  内联回执不入队不触发。 */
  readonly onBusyChange?: (key: string, busy: boolean) => void;
  /** M9 companion：/status 第四行（发起者 key 的调度状态；缺省或返回
   *  undefined = 不追加该行，老组装/测试三行回执不变）。 */
  readonly companionLine?: (key: string) => string | undefined;
  readonly loadState: () => ChannelState;
  readonly saveState: (state: ChannelState) => void;
  readonly log?: Pick<Logger, 'info' | 'warn' | 'error'>;
}

export interface PipelineOptions {
  readonly signal?: AbortSignal;
  /** 轮询间隔（默认 2s）。 */
  readonly intervalMs?: number;
  /** 退避上限（默认 60s）。 */
  readonly maxBackoffMs?: number;
  /** 单批拉取上限（默认 50）。 */
  readonly batchLimit?: number;
  /** 等待实现（测试假钟）。 */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 时间源（测试假钟；默认 Date.now）。 */
  readonly now?: () => number;
  /** 空闲观察点：空批且无在途、无排队任务时调用（一段空闲只调一次）。
   *  测试停机缝（M8 Step B）；生产不传。 */
  readonly onIdle?: () => void;
}

export interface RunResult {
  /** 停止原因。fetch-exhausted = 拉取连续失败到上限（读通道死亡，宿主层处理）。 */
  readonly reason: 'aborted' | 'permission-stopped' | 'fetch-exhausted' | 'fatal';
  /** 完整走完（含吞掉）的消息数；停机时仍在途的 ask 不计。 */
  readonly processed: number;
}

// ---------------------------------------------------------------------------
// 内部：后台任务
// ---------------------------------------------------------------------------

const isPermissionError = (err: unknown): boolean =>
  err instanceof Error && (err as SendError).kind === 'automation-permission';

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** 本地时刻 HH:mm（/status 的 since；不做时长换算，避免本地化长文本）。 */
const formatClock = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** 任务终态。aborted = 被通道停机打断（半途而废，不计处理数）。 */
type TaskOutcome = 'done' | 'cancelled' | 'aborted' | 'permission-stopped';

/** 在途登记（per key FIFO；/stop 只看队首 = 当前在办的那条）。
 *  phase：queued（已入队未启动）→ ask（可被用户取消）→ send（不可取消）。 */
interface InflightEntry {
  readonly controller: AbortController;
  phase: 'queued' | 'ask' | 'send';
}

// ---------------------------------------------------------------------------
// 总装
// ---------------------------------------------------------------------------

export async function runPipeline(
  deps: PipelineDeps,
  options: PipelineOptions = {},
): Promise<RunResult> {
  const { fetchRows, sender, port, router, loadState, saveState, log } = deps;
  // policy / 文案不解构定格：每次使用时读 deps（通道热更换白名单/语言
  // 即改 deps 字段，运行中的循环立即生效——见 hot config swap 测试）
  const intervalMs = options.intervalMs ?? 2_000;
  const maxBackoffMs = options.maxBackoffMs ?? 60_000;
  const batchLimit = options.batchLimit ?? 50;
  const sleep =
    options.sleep ??
    (async (ms, sig) => {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        sig?.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            reject(sig.reason ?? new Error('aborted'));
          },
          { once: true },
        );
      });
    });

  /** 时间源（测试注入假钟；core 层不直接读真时钟）。 */
  const now = options.now ?? Date.now;

  // 通道级信号 = 外部 stop 与内部停机（权限被收回）的合取；任务再与
  // 各自的用户级 controller 合取（见 runTask）
  const internal = new AbortController();
  const channelSignal =
    options.signal !== undefined
      ? AbortSignal.any([options.signal, internal.signal])
      : internal.signal;
  let stopReason: RunResult['reason'] | null = null;

  let processed = 0;
  /** 拉取连续失败计数（成功一次即清零）。 */
  let fetchFailStreak = 0;
  /** 空闲回调是否已发（有产出即复位，避免每轮空调用）。 */
  let idleNotified = false;

  // per-key 串行锁：同 key 任务排队、异 key 并行；在途表按 key 记 FIFO 队列
  const withLock = makeKeyedLock();
  const inflight = new Map<string, InflightEntry[]>();
  /** 全部已入队（含排队中）任务，停机时等它们 settle。 */
  const pending = new Set<Promise<TaskOutcome>>();

  // cursor=null = 首次启动：定位当前水位，不回放历史（M2 定案）
  const initialCursor = loadState().cursor;
  let cursor: number;
  if (initialCursor === null) {
    cursor = deps.currentMaxRowId();
    saveState({ ...loadState(), cursor });
    log?.info('pipeline.cursor-initialized', { cursor });
  } else {
    cursor = initialCursor;
  }

  /** 引用块渲染（M6.3 分叉②：单行 Markdown 引用）。prompt 是给 AI 的
   *  输入而非用户可见回复，文案硬编码（i18n 层只覆盖出站用户文本，
   *  架构边界不变；占位同 dsh-im 中文同款）。 */
  const renderQuoteBlock = (replyTo: NonNullable<NormalizedMessage['replyTo']>): string => {
    if (replyTo.unavailable === true) return '> 引用了一条已不可用的消息';
    const label = replyTo.author === 'us' ? '你之前发的消息' : '对方之前发的消息';
    return `> 引用了${label}：${replyTo.text}`;
  };

  /** 组装 ask prompt（M6.1）：文本 + 图片内容块。
   *  图片级失败只剔该图（media 层已结构化）；全失败且无文本 → 占位
   *  兜底（分叉②：空 prompt 会吞消息语义）；media 未装配同款降级。
   *  M6.3：引用块作为文本前缀（纯引用时引用块即全部正文）；引用图
   *  排在所有图块最前（分叉④：先因后果），加载链路与正文图同款——
   *  图加载失败时引用块的 normalize 占位（「一张图片」）仍是完整语义。 */
  const buildPrompt = async (msg: NormalizedMessage): Promise<string | readonly AskPart[]> => {
    const quote = msg.replyTo !== undefined ? renderQuoteBlock(msg.replyTo) : null;
    const bodyText = (): string => {
      if (quote === null) return msg.text;
      return msg.text === '' ? quote : `${quote}\n${msg.text}`;
    };
    const textFallback = () =>
      quote !== null ? bodyText() : msg.text === '' ? IMAGE_PLACEHOLDER : msg.text;
    const attachments: readonly MessageAttachment[] = [
      ...(msg.quotedImage !== undefined ? [msg.quotedImage] : []),
      ...(msg.attachments ?? []),
    ];
    if (attachments.length === 0) return bodyText();
    if (!deps.media) return textFallback();
    let media: LoadImagesResult;
    try {
      media = await deps.media.load(attachments);
    } catch (err) {
      // 防御：loadImages 契约永不抛，但 fake/未来实现可能破坏契约
      log?.warn('pipeline.media-failed', {
        guid: msg.guid,
        attachments: attachments.length,
        error: errorText(err),
      });
      return textFallback();
    }
    // 仅有附件的消息打点（空批不打点原则不变）；内容永不入日志
    const reasons: Record<string, number> = {};
    for (const s of media.skipped) reasons[s.reason] = (reasons[s.reason] ?? 0) + 1;
    log?.info('pipeline.media-loaded', {
      guid: msg.guid,
      loaded: media.loaded.length,
      skipped: media.skipped.length,
      ...(Object.keys(reasons).length > 0 ? { reasons } : {}),
      bytes: media.loaded.reduce((sum, im) => sum + im.bytes.length, 0),
    });
    if (media.loaded.length === 0) return textFallback();
    const parts: AskPart[] = [];
    const text = bodyText();
    if (text !== '') parts.push({ type: 'text', text }); // 分叉④：纯图不加 text 块；纯引用的引用块是内容，加
    for (const im of media.loaded) {
      parts.push({
        type: 'image',
        bytes: im.bytes,
        mediaType: im.mediaType,
        ...(im.name !== null ? { name: im.name } : {}),
      });
    }
    return parts;
  };

  /** 本次通道启动的本地时刻（/status 的 since；不做时长换算）。 */
  const since = formatClock(now());
  const STATUS_FALLBACK = { model: '-', preset: '-' } as const;
  /** 模型/人设快照：宿主服务缺失或抛错都降级为 '-'（/status 永不打断循环）。 */
  const statusInfo = async (): Promise<{ readonly model: string; readonly preset: string }> => {
    try {
      return (await deps.commandStatus?.()) ?? STATUS_FALLBACK;
    } catch (err) {
      log?.warn('command.status-unavailable', { error: errorText(err) });
      return STATUS_FALLBACK;
    }
  };

  /** 内联命令的回执文案（有副作用的只有 /stop：先 abort 队首任务再回执）。 */
  const inlineText = async (def: InlineCommandDef, msg: NormalizedMessage): Promise<string> => {
    const key = msg.conversationKey;
    switch (def.name) {
      case 'help':
        return renderHelp(deps.t);
      case 'status': {
        const info = await statusInfo();
        const base = deps.t('command.status', {
          since,
          processed,
          model: info.model,
          preset: info.preset,
        });
        // M9：companion 行是可选追加（未注入 = 三行回执，老组装不变）
        const companion = deps.companionLine?.(key);
        return companion === undefined ? base : `${base}\n${companion}`;
      }
      case 'stop': {
        const head = inflight.get(key)?.[0];
        if (head === undefined) return deps.t('command.stop.idle');
        if (head.phase === 'send') return deps.t('command.stop.sending');
        head.controller.abort(new Error('stopped by user'));
        return deps.t('command.stop.done');
      }
    }
  };

  /** ask 阶段（route → 告知 → ask 流，含任务内重试）。成功返回回复与会话，
   *  否则返回任务终态；取消/停机判定统一在循环顶部（含重试间隙被掐）。 */
  const attemptAsk = async (
    msg: NormalizedMessage,
    entry: InflightEntry,
    taskSignal: AbortSignal,
  ): Promise<{ readonly reply: string; readonly sessionId: SessionId } | TaskOutcome> => {
    const { conversationKey: key, guid, text } = msg;
    for (let attempt = 1; ; attempt += 1) {
      // 取消/停机判定统一在循环顶部（含重试间隙被掐的情况）
      if (entry.controller.signal.aborted) {
        log?.info('pipeline.message-cancelled', { guid, key, phase: 'ask' });
        return 'cancelled';
      }
      if (channelSignal.aborted) return 'aborted';
      const askStart = now();
      try {
        const routed = await router.route(key);
        if (routed.reason === 'rebind-archived') {
          // 归档换绑告知走系统路径；失败按 ask 失败处理（重试不再告知）
          await sender.sendSystem(key, deps.sessionSwitchedText);
        }
        log?.info('pipeline.ask-start', {
          guid,
          key,
          sessionId: routed.sessionId,
          chars: text.length,
          attempt,
        });
        // 外发交付队列开轮：清上轮残留（异常中断未取走的旧文件永不混入本轮）
        deps.collector?.open(routed.sessionId);
        const prompt = await buildPrompt(msg);
        const chunks: string[] = [];
        let firstDeltaMs: number | undefined;
        for await (const chunk of port.ask({
          sessionId: routed.sessionId,
          prompt,
          signal: taskSignal,
        })) {
          firstDeltaMs ??= now() - askStart; // 首字延迟：卡顿归因的关键指标
          chunks.push(chunk);
        }
        const reply = chunks.join('');
        log?.info('pipeline.ask-done', {
          guid,
          firstDeltaMs: firstDeltaMs ?? null,
          totalMs: now() - askStart,
          chars: reply.length,
        });
        return { reply, sessionId: routed.sessionId };
      } catch (err) {
        if (isPermissionError(err)) {
          log?.error('pipeline.permission-stopped', { guid });
          return 'permission-stopped';
        }
        // 用户取消 / 通道停机：回到顶部统一判定，不算失败
        if (entry.controller.signal.aborted || channelSignal.aborted) continue;
        // pre-ask 失败：零副作用，任务内重试
        log?.warn('pipeline.message-failed', { guid, key, attempt, error: errorText(err) });
        if (attempt >= MAX_ASK_RETRIES) {
          // 重试耗尽（定案 B+）：吞 — claim 已终态；best-effort 系统告知后即经
          log?.warn('pipeline.retry-exhausted', { guid, key, attempts: attempt });
          try {
            await sender.sendSystem(key, deps.replyUnavailableText);
          } catch (notifyErr) {
            if (isPermissionError(notifyErr)) {
              log?.error('pipeline.permission-stopped', { guid });
              return 'permission-stopped';
            }
            // 告知失败不翻案：终态已落盘，仅留痕
            log?.warn('pipeline.notify-failed', { guid, error: errorText(notifyErr) });
          }
          return 'done';
        }
        try {
          await sleep(intervalMs, taskSignal);
        } catch {
          // 重试间隙被掐：顶部判定
        }
      }
    }
  };

  /** locked 命令的真实执行（M8 Step C；per-key 锁内，会话已空闲）：
   *  /new → 归档 + 换绑；/compact → 压缩绑定会话。返回回执文案；非预期
   *  失败上抛给调用方归类（取消/停机/权限/失败回执）。 */
  const runLockedCommand = async (
    def: LockedCommandDef,
    msg: NormalizedMessage,
    entry: InflightEntry,
    taskSignal: AbortSignal,
  ): Promise<string> => {
    const { conversationKey: key } = msg;
    switch (def.name) {
      case 'new':
        await router.rebind(key);
        return deps.t('command.new.done');
      case 'compact': {
        // /stop 可取消：runMaintenance 可中止（与 ask 同款 taskSignal）
        entry.phase = 'ask';
        const { sessionId } = await router.route(key);
        const outcome = await port.compactSession(sessionId, taskSignal);
        switch (outcome.kind) {
          case 'done':
            log?.info('command.compact-done', {
              key,
              seqs: outcome.seqs,
              tokens: outcome.tokens,
            });
            return deps.t('command.compact.done', {
              seqs: outcome.seqs,
              tokens: outcome.tokens,
            });
          case 'nothing':
            return deps.t('command.compact.nothing');
          case 'busy':
            log?.warn('command.compact-failed', { key, code: 'busy' });
            return deps.t('command.compact.busy');
          case 'failed':
            log?.warn('command.compact-failed', { key, code: outcome.code });
            return deps.t('command.compact.failed');
          case 'unsupported':
            return deps.t('command.compact.unsupported');
        }
      }
    }
  };

  /** 单条消息的后台任务（per-key 锁内）：ask（任务内重试）→ send → 交付。
   *  claim 已在入队前落盘；本函数不再碰状态文件。 */
  const runTask = async (
    msg: NormalizedMessage,
    locked: LockedCommandDef | undefined,
    entry: InflightEntry,
    queue: InflightEntry[],
    claimAt: number,
  ): Promise<TaskOutcome> => {
    const { conversationKey: key, guid } = msg;
    // 用户级取消只作用于 ask 阶段（send 用通道级 signal）
    const taskSignal = AbortSignal.any([channelSignal, entry.controller.signal]);
    try {
      if (locked !== undefined) {
        const { name } = locked;
        log?.info('command.received', { name, key });
        let text: string;
        try {
          text = await runLockedCommand(locked, msg, entry, taskSignal);
        } catch (err) {
          // 取消/停机与普通消息同款收口（不计失败、不发回执）
          if (entry.controller.signal.aborted) {
            log?.info('pipeline.message-cancelled', { guid, key, phase: 'ask' });
            return 'cancelled';
          }
          // 权限错只可能来自发送（回执在下面发），执行本身（归档/新建/压缩）
          // 是宿主调用，不会抛 osascript 权限错——这里不设权限分支
          if (channelSignal.aborted) return 'aborted';
          log?.warn('command.failed', { name, key, error: errorText(err) });
          text = deps.t(`command.${name}.failed`);
        }
        try {
          await sender.sendSystem(key, text);
        } catch (err) {
          if (isPermissionError(err)) {
            log?.error('pipeline.permission-stopped', { guid });
            return 'permission-stopped';
          }
          log?.warn('command.receipt-failed', { name, key, error: errorText(err) });
        }
        log?.info('command.done', { name, ms: now() - claimAt });
        return 'done';
      }
      entry.phase = 'ask';
      const asked = await attemptAsk(msg, entry, taskSignal);
      if (typeof asked === 'string') return asked;
      const { reply, sessionId } = asked;

      // send 阶段：不可被用户级取消；打字延迟等待复用注入的 sleep
      // （测试假钟；生产同款 abort 语义）。风格与时序同源热更：不注入时
      // 保留历史行为（分段、不封顶、原速）
      entry.phase = 'send';
      const sendStart = now();
      try {
        const parts = await sendHumanized(sender, key, reply, {
          signal: channelSignal,
          deps: { sleep },
          style: deps.replyStyle?.() ?? LEGACY_STYLE,
        });
        log?.info('pipeline.reply-sent', {
          guid,
          parts,
          totalMs: now() - sendStart,
          chars: reply.length,
        });
        // 外发附件交付（M6.2）：文本先行已送；工具声明的文件保序逐个补发。
        // collector/outbound 缺一（测试/老组装）= 无交付能力：不 take，
        // 队列留在原地由下一轮 open 清走（不丢不重）。
        const deliver = deps.collector !== undefined && deps.outbound !== undefined;
        const artifacts = deliver ? deps.collector!.take(sessionId) : [];
        if (deliver && artifacts.length > 0) {
          // 暂存清扫只在确有交付时做一次（纪律：下次发送时顺带，非定时）
          const swept = await sweepStaleOutbound(deps.outbound!, { now });
          if (swept.deleted > 0) log?.info('outbound.swept', { deleted: swept.deleted });
        }
        for (const artifact of artifacts) {
          let staged: Awaited<ReturnType<typeof stageOutboundFile>>;
          try {
            staged = await stageOutboundFile(artifact.bytes, artifact.fileName, deps.outbound!, {
              now,
            });
          } catch (err) {
            // at-most-once：暂存失败不重试，继续后续文件（定案同 send）
            log?.warn('outbound.stage-failed', {
              guid,
              key,
              name: artifact.fileName,
              error: errorText(err),
            });
            continue;
          }
          log?.info('outbound.staged', {
            guid,
            name: artifact.fileName,
            bytes: artifact.bytes.length,
          });
          try {
            await sender.sendFile(key, staged.path);
          } catch (err) {
            // at-most-once：发送失败不重试、不断后续；通知文本是 Step C
            log?.warn('file-send-failed', {
              guid,
              key,
              name: artifact.fileName,
              code: err instanceof SendError ? err.kind : 'unknown',
            });
            // 分叉 4 定案：告知对方才能补救；系统路径（instant，无前缀，M8 ε）。
            // 通知自身失败不翻案（at-most-once）；权限错误上抛停通道。
            try {
              await sender.sendSystem(key, deps.fileFailedNotice(artifact.fileName));
            } catch (notifyErr) {
              if (isPermissionError(notifyErr)) throw notifyErr;
              log?.warn('pipeline.notify-failed', {
                guid,
                name: artifact.fileName,
                error: errorText(notifyErr),
              });
            }
            continue;
          }
          log?.info('file-sent', {
            guid,
            key,
            name: artifact.fileName,
            bytes: artifact.bytes.length,
          });
        }
      } catch (err) {
        if (isPermissionError(err)) {
          log?.error('pipeline.permission-stopped', { guid });
          return 'permission-stopped';
        }
        // send 阶段失败：终态吞（定案：不重试不重复回复）
        log?.warn('pipeline.send-failed', { guid, key, error: errorText(err) });
        return 'done';
      }
      log?.info('pipeline.message-done', {
        guid,
        rowId: msg.rowId,
        totalMs: now() - claimAt,
      });
      return 'done';
    } finally {
      // 出队：per-key 锁保证任务按入队序串行结束，收尾的一定是队首
      queue.shift();
      if (queue.length === 0) {
        inflight.delete(key);
        // M9 companion：1→0 跳变通知（key 空闲，companion 可唤醒）
        deps.onBusyChange?.(key, false);
      }
    }
  };

  /** 入队：per-key 锁内执行；任务终态在这里汇总（计数 / 停机）。
   *  任务 promise 永不冒泡——runTask 各段均有 catch，rejection 只可能来自
   *  未来改动的疏漏，兜底吞掉并留痕，绝不让循环失去对任务的控制。 */
  const enqueue = (
    msg: NormalizedMessage,
    locked: LockedCommandDef | undefined,
    claimAt: number,
  ): void => {
    // 在途登记在入队时（而非任务启动时）：同一拍里的 /stop 也能命中尚未启动的队首
    const entry: InflightEntry = { controller: new AbortController(), phase: 'queued' };
    let queue = inflight.get(msg.conversationKey);
    const wasIdle = queue === undefined || queue.length === 0;
    if (queue === undefined) {
      queue = [];
      inflight.set(msg.conversationKey, queue);
    }
    queue.push(entry);
    // M9 companion：0→1 跳变才通知（同 key 排队仍是 busy）
    if (wasIdle) deps.onBusyChange?.(msg.conversationKey, true);
    const task = withLock(msg.conversationKey, () => runTask(msg, locked, entry, queue, claimAt));
    pending.add(task);
    task.then(
      (outcome) => {
        pending.delete(task);
        if (outcome === 'aborted') return; // 停机打断：半途而废，不计处理数
        processed += 1;
        if (outcome === 'permission-stopped') {
          stopReason = 'permission-stopped';
          internal.abort(new Error('permission-stopped'));
        }
      },
      (err: unknown) => {
        pending.delete(task);
        processed += 1;
        log?.warn('pipeline.message-failed', {
          guid: msg.guid,
          key: msg.conversationKey,
          stage: 'task',
          error: errorText(err),
        });
      },
    );
  };

  /** 退出前等全部在途任务落地（停机后不再有新任务入队，快照即全集）。 */
  const drain = async (reason: RunResult['reason']): Promise<RunResult> => {
    if (pending.size > 0) await Promise.allSettled([...pending]);
    return { reason, processed };
  };

  let backoffMs = intervalMs;

  while (true) {
    if (channelSignal.aborted) return drain(stopReason ?? 'aborted');

    const batchStart = cursor;
    let persisted = true; // 内存 cursor 是否已落盘（skipped 搭车后置 false）

    let rows: ChatDbRow[];
    try {
      rows = fetchRows(cursor, batchLimit);
      fetchFailStreak = 0; // 拉到（哪怕空批）= 通道活着，清零
      // 空批不打点：2 秒一条心跳会把日志刷爆
      if (rows.length > 0)
        log?.info('pipeline.fetch', { fetched: rows.length, cursor: batchStart });
    } catch (err) {
      fetchFailStreak += 1;
      log?.error('pipeline.fetch-failed', {
        error: errorText(err),
        streak: fetchFailStreak,
        retryInMs: backoffMs,
      });
      if (fetchFailStreak >= MAX_FETCH_FAILURES) {
        // 连续失败到上限：读通道真死（文件被删/权限被收等），不无限耗着
        log?.error('pipeline.fetch-exhausted', { failures: fetchFailStreak });
        return drain('fetch-exhausted');
      }
      try {
        await sleep(backoffMs, channelSignal);
      } catch {
        return drain(stopReason ?? 'aborted');
      }
      backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
      continue;
    }

    /** 落盘：seenIds 换新 + cursor 推到给定值（当前内存位置或终态行）。 */
    const persist = (nextCursor: number, nextSeen: readonly string[]) => {
      saveState({ ...loadState(), cursor: nextCursor, seenIds: nextSeen });
      if (nextCursor >= cursor) cursor = nextCursor;
      persisted = true;
    };

    try {
      for (const result of normalizeRows(rows)) {
        if (result.status === 'skipped') {
          cursor = Math.max(cursor, result.rowId); // 搭车推进，随下次落盘带出
          persisted = false;
          continue;
        }
        const msg = result.message;
        const seenNow = () => loadState().seenIds;

        // gate 先于一切（也先于命令，Step B3）：查重 → 白名单
        const verdict = evaluateGate(deps.policy, seenNow(), msg);
        if (!verdict.pass) {
          // 白名单拒绝：直接回答"为什么没回"；already-seen 是防御深度
          // （claim 已推进 cursor，正常不会重拉到）——两者都 cursor 过、不 mark
          log?.info('pipeline.message-skipped', {
            guid: msg.guid,
            rowId: msg.rowId,
            key: msg.conversationKey,
            reason: verdict.reason,
          });
          persist(msg.rowId, seenNow());
          continue;
        }

        // claim：唯一落盘点（at-most-once）——cursor 与账本同步推进，
        // 之后这条不再被拉到；失败重试在任务内进行
        const claimAt = now();
        persist(msg.rowId, markSeen(seenNow(), msg.guid));
        log?.info('pipeline.message-claimed', {
          guid: msg.guid,
          rowId: msg.rowId,
          key: msg.conversationKey,
          chars: msg.text.length,
        });

        // 命令分派：内联命令即时回执；普通消息与 locked 命令进任务
        const plan = planCommand({
          text: msg.text,
          hasAttachments: (msg.attachments?.length ?? 0) > 0 || msg.quotedImage !== undefined,
        });
        // M9 companion：认领即通知（命令标记由 plan 定；命令不重置安静钟）
        deps.onUserMessage?.(msg.conversationKey, { command: plan.kind !== 'not-command' });
        if (plan.kind === 'not-command') {
          enqueue(msg, undefined, claimAt);
          continue;
        }
        const receivedAt = now();
        let name: string;
        let receipt: string;
        if (plan.kind === 'unknown') {
          name = 'unknown'; // 未知名是用户正文，不入日志（回执照常回显）
          log?.info('command.received', { name, key: msg.conversationKey });
          receipt = deps.t('common.unknownCommand', { command: `/${plan.name}` });
        } else if (plan.def.mode === 'locked') {
          enqueue(msg, plan.def, claimAt);
          continue;
        } else {
          name = plan.def.name;
          // received 先于快照：/status 的模型/人设是异步取的，卡住也要留痕
          log?.info('command.received', { name, key: msg.conversationKey });
          receipt = await inlineText(plan.def, msg);
        }
        try {
          await sender.sendSystem(msg.conversationKey, receipt);
        } catch (err) {
          if (isPermissionError(err)) {
            log?.error('pipeline.permission-stopped', { guid: msg.guid });
            processed += 1;
            stopReason = 'permission-stopped';
            internal.abort(new Error('permission-stopped'));
            return drain('permission-stopped');
          }
          log?.warn('command.receipt-failed', {
            name,
            key: msg.conversationKey,
            error: errorText(err),
          });
        }
        log?.info('command.done', { name, ms: now() - receivedAt });
        processed += 1;
        // 回执期间若停机：本批余下行不再认领（未认领 = 重启后照常处理）
        if (channelSignal.aborted) return drain(stopReason ?? 'aborted');
      }
    } catch (err) {
      // 批循环体现在没有 await：停机只会在此处的同步段之外被观察到（循环顶 /
      // 内联回执之后），走到这里必是未中止状态下的真异常
      log?.error('pipeline.fatal', { error: errorText(err) });
      return drain('fatal');
    }

    if (!persisted && cursor !== batchStart) {
      saveState({ ...loadState(), cursor, seenIds: loadState().seenIds });
    }

    if (rows.length === 0) {
      // 空闲 = 空批且无在途、无排队；一段空闲只报一次
      if (!idleNotified && inflight.size === 0 && pending.size === 0) {
        idleNotified = true;
        options.onIdle?.();
      }
      try {
        await sleep(intervalMs, channelSignal);
      } catch {
        return drain(stopReason ?? 'aborted');
      }
    } else {
      backoffMs = intervalMs; // 有产出即重置退避
      idleNotified = false;
    }
  }
}
