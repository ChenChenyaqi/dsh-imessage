import { describe, expect, it } from 'vitest';

import { asSessionId } from '@/core/types/dsh';

import type { ChatDbRow } from '@/core/imessage/chatdb';
import { SendError } from '@/core/imessage/sender';
import { runPipeline, type PipelineOptions } from '@/core/router/pipeline';
import { makeSessionRouter } from '@/core/router/session-router';
import { makePolicy } from '@/core/types/policy';
import type { AccessPolicy } from '@/core/types/policy';
import { makeChannelState, type ChannelState } from '@/core/types/state';
import { makeFakeDshPort } from '../../helpers/fake-dsh-port';
import { makeFakeSender } from '../../helpers/fake-sender';
import { makeFakeOutbound } from '../../helpers/fake-outbound';
import { makeArtifactCollector } from '@/core/router/artifacts';
import { OUTBOUND_PREFIX } from '@/core/imessage/outbound';
import { makeRow } from '../../helpers/chatdb-rows';
import type { Logger } from '@/core/log/jsonl';
import { makeT, type TFunction } from '@/core/i18n';
import { renderHelp } from '@/core/commands/catalog';

// ---------------------------------------------------------------------------
// 测试组装：真 router/gate + fake IO 边界。run() 到 fetch 队列耗尽即
// idle-abort（一轮 run = 一次「进程生命周期」，两轮 run = 重启恢复）。
// ---------------------------------------------------------------------------

const SWITCHED_TEXT = '上一个对话已被归档，我开启了新对话继续聊';
const UNAVAILABLE_TEXT = '这条我暂时回不了，稍后再问一次吧';

interface Harness {
  /** 外发交付队列（未注入 = undefined；M6.2 用例注入）。 */
  readonly collector: import('@/core/router/pipeline').PipelineDeps['collector'];
  /** 跑到 idle（fetch 队列耗尽）返回 RunResult。可覆盖 options（测试边角分支用）。 */
  run(overrides?: Partial<PipelineOptions>): ReturnType<typeof runPipeline>;
  /** 预填一批行（按序消费）；beforeFetch 在该批被拉取前执行（制造确定性的
   *  「批间热更」时机——并发后不能靠「上一条 ask 完成时」）。 */
  feed(rows: ChatDbRow[], beforeFetch?: () => void): void;
  /** 预置 fetch 抛错（按序消费）。 */
  feedFetchError(err: Error): void;
  /** 直接改内存 state（预置崩溃现场等）。 */
  mutate(replace: (current: ChannelState) => ChannelState): void;
  readonly port: ReturnType<typeof makeFakeDshPort>;
  readonly sender: ReturnType<typeof makeFakeSender>;
  readonly state: () => import('@/core/types/state').ChannelState;
  readonly sleeps: number[];
  readonly fetchCursors: number[];
  readonly logLines: Array<{ level: string; event: string; fields?: Record<string, unknown> }>;
  setMaxRowId(n: number): void;
  /** 一次性注入下一次落盘失败（claim persist 同步抛错 → fatal 分支）。 */
  failNextSave(): void;
  /** 运行中热更换白名单（模拟 UI 改配置，不重启 run）。 */
  swapPolicy(allowlist: readonly string[]): void;
  /** 运行中热更换"暂不回复"文案（模拟 UI 改语言）。 */
  swapUnavailableText(text: string): void;
  /** 运行中热换回复风格（模拟 UI 改分段开关）。 */
  swapReplyStyle(style: import('@/core/imessage/humanize').ReplyStyle): void;
  /** 运行中热换语言（模拟 UI 改 locale：命令回执整体换语言）。 */
  swapLocale(locale: 'zh' | 'en'): void;
}

type ChannelStateDraft = import('@/core/types/state').ChannelState;

function makeHarness(
  initialMaxRowId = 4,
  over: {
    media?: import('@/core/router/pipeline').PipelineDeps['media'];
    collector?: import('@/core/router/pipeline').PipelineDeps['collector'];
    outbound?: import('@/core/router/pipeline').PipelineDeps['outbound'];
    commandStatus?: import('@/core/router/pipeline').PipelineDeps['commandStatus'];
    onUserMessage?: import('@/core/router/pipeline').PipelineDeps['onUserMessage'];
    onBusyChange?: import('@/core/router/pipeline').PipelineDeps['onBusyChange'];
    companionLine?: import('@/core/router/pipeline').PipelineDeps['companionLine'];
  } = {},
): Harness {
  let state: ChannelStateDraft = makeChannelState();
  const port = makeFakeDshPort();
  const sender = makeFakeSender();
  // 落盘统一走这里：failNextSave 注入的一次性失败对 router/pipeline 都生效
  let failSave = false;
  const saveState = (s: ChannelStateDraft) => {
    if (failSave) {
      failSave = false;
      throw new Error('disk full');
    }
    state = s;
  };
  const router = makeSessionRouter({
    port,
    loadState: () => state,
    saveState,
  });
  // 拉取脚本：喂入顺序 = 消费顺序（错误/数据交替可精确编排）
  const fetchPlan: Array<
    { kind: 'rows'; rows: ChatDbRow[]; beforeFetch?: () => void } | { kind: 'error'; err: Error }
  > = [];
  const sleeps: number[] = [];
  const fetchCursors: number[] = [];
  const logLines: Harness['logLines'] = [];
  let maxRowId = initialMaxRowId;

  // 记录字段：链路日志的断言依赖 guid/key/chars/耗时等
  const log: Logger = {
    debug: () => {},
    info: (event, fields) =>
      logLines.push({ level: 'info', event, ...(fields === undefined ? {} : { fields }) }),
    warn: (event, fields) =>
      logLines.push({ level: 'warn', event, ...(fields === undefined ? {} : { fields }) }),
    error: (event, fields) =>
      logLines.push({ level: 'error', event, ...(fields === undefined ? {} : { fields }) }),
  };

  // deps 是跨 run 共享的可变对象：policy / 文案字段可被热更换，
  // pipeline 必须"用时读"（见 hot config swap 测试组）
  const deps = {
    fetchRows: (cursor: number, _limit: number) => {
      fetchCursors.push(cursor);
      // 脚本耗尽 = 真正 idle → 返回空批；停机由 run() 的 onIdle 发起
      const step = fetchPlan.shift();
      if (step?.kind === 'error') throw step.err;
      if (step?.kind === 'rows') step.beforeFetch?.();
      return step?.kind === 'rows' ? step.rows : [];
    },
    currentMaxRowId: () => maxRowId,
    sender,
    port,
    router,
    policy: makePolicy(['+8613800000000']),
    sessionSwitchedText: SWITCHED_TEXT,
    replyUnavailableText: UNAVAILABLE_TEXT,
    fileFailedNotice: (name: string) => `[file-failed] ${name}`,
    t: makeT('zh'),
    loadState: () => state,
    saveState,
    log,
    ...(over.media === undefined ? {} : { media: over.media }),
    ...(over.collector === undefined ? {} : { collector: over.collector }),
    ...(over.outbound === undefined ? {} : { outbound: over.outbound }),
    ...(over.commandStatus === undefined ? {} : { commandStatus: over.commandStatus }),
    ...(over.onUserMessage === undefined ? {} : { onUserMessage: over.onUserMessage }),
    ...(over.onBusyChange === undefined ? {} : { onBusyChange: over.onBusyChange }),
    ...(over.companionLine === undefined ? {} : { companionLine: over.companionLine }),
  } as Parameters<typeof runPipeline>[0];

  return {
    port,
    sender,
    collector: over.collector,
    state: () => state,
    sleeps,
    fetchCursors,
    logLines,
    setMaxRowId: (n) => {
      maxRowId = n;
    },
    failNextSave: () => {
      failSave = true;
    },
    swapPolicy: (allowlist) => {
      (deps as { policy: AccessPolicy }).policy = makePolicy(allowlist);
    },
    swapUnavailableText: (text) => {
      (deps as { replyUnavailableText: string }).replyUnavailableText = text;
    },
    swapReplyStyle: (style) => {
      (deps as { replyStyle: () => import('@/core/imessage/humanize').ReplyStyle }).replyStyle =
        () => style;
    },
    swapLocale: (locale) => {
      (deps as { t: TFunction }).t = makeT(locale);
    },
    feed(rows, beforeFetch) {
      fetchPlan.push({ kind: 'rows', rows, beforeFetch });
    },
    feedFetchError(err) {
      fetchPlan.push({ kind: 'error', err });
    },
    mutate(fn) {
      state = fn(state);
    },
    run: (overrides: Partial<PipelineOptions> = {}) => {
      // 一次 run = 一次进程生命周期：独立的 abort 信号（idle 停机不污染下一次）。
      // 停机时机 = pipeline 报告空闲（空批且无在途任务），不在 fetch 里掐
      const controller = new AbortController();
      return runPipeline(deps, {
        signal: controller.signal,
        intervalMs: 10,
        sleep: async (ms, sig) => {
          sleeps.push(ms);
          if (sig?.aborted) throw sig.reason ?? new Error('aborted');
          // 让出一个宏任务：后台任务靠事件循环推进；纯微任务空转会饿死真 timer
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (sig?.aborted) throw sig.reason ?? new Error('aborted');
        },
        onIdle: () => controller.abort(new Error('idle-stop')),
        ...overrides, // 传 sleep: undefined 可显式切回 runPipeline 内联的默认实现
      });
    },
  };
}

const R5 = (over: Partial<ChatDbRow> = {}) => makeRow({ rowid: 5, guid: 'm5', ...over });

// ---------------------------------------------------------------------------
// 全链路
// ---------------------------------------------------------------------------

describe('pipeline · happy path', () => {
  it('answers one message end to end and persists the cursor', async () => {
    const h = makeHarness();
    h.feed([R5({ text: '在吗' })]);
    h.port.queueAsk({ chunks: ['你', '好', '呀'] });

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 1 });
    expect(h.sender.sent).toEqual([{ kind: 'text', address: '+8613800000000', text: '你好呀' }]);
    expect(h.port.askCalls[0]?.prompt).toBe('在吗');
    expect(h.state().cursor).toBe(5);
    expect(h.state().seenIds).toEqual(['m5']);
  });

  it('initializes the cursor to the current max row id on first start (no history replay)', async () => {
    const h = makeHarness(42);
    h.setMaxRowId(42);
    await h.run();
    expect(h.state().cursor).toBe(42);
    expect(Math.min(...h.fetchCursors)).toBe(42); // 从未用更小的 cursor 拉过
  });
});

// ---------------------------------------------------------------------------
// 全链路可观测性（可定位"卡在哪一步"）
// ---------------------------------------------------------------------------

/** 取出某个事件的字段（断言用）。 */
function fieldsOf(h: Harness, event: string): Record<string, unknown> | undefined {
  return h.logLines.find((l) => l.event === event)?.fields;
}

describe('pipeline · trace logs', () => {
  it('records fetch → claim → ask → reply-sent → done for one message', async () => {
    const h = makeHarness();
    h.feed([R5({ text: '在吗' })]);
    h.port.queueAsk({ chunks: ['你好'] });

    await h.run();

    const events = h.logLines.map((l) => l.event);
    // 顺序即链路：一眼能看出停在哪一步
    expect(events).toEqual([
      'pipeline.cursor-initialized',
      'pipeline.fetch',
      'pipeline.message-claimed',
      'pipeline.ask-start',
      'pipeline.ask-done',
      'pipeline.reply-sent',
      'pipeline.message-done',
    ]);

    expect(fieldsOf(h, 'pipeline.fetch')).toMatchObject({ fetched: 1 });
    expect(fieldsOf(h, 'pipeline.message-claimed')).toMatchObject({
      guid: 'm5',
      rowId: 5,
      key: '+8613800000000',
      chars: 2,
    });
    // 耗时字段存在且为数字（首字延迟 + 总耗时）
    const asked = fieldsOf(h, 'pipeline.ask-done');
    expect(typeof asked?.['firstDeltaMs']).toBe('number');
    expect(typeof asked?.['totalMs']).toBe('number');
    expect(fieldsOf(h, 'pipeline.reply-sent')).toMatchObject({ parts: 1, chars: 2 });
    expect(fieldsOf(h, 'pipeline.message-done')).toMatchObject({ guid: 'm5', rowId: 5 });
  });

  it('records a skipped message with the reason (answers "why no reply")', async () => {
    const h = makeHarness();
    h.feed([
      makeRow({
        rowid: 6,
        guid: 'm6',
        text: '陌生人',
        handleText: '+8613900000000',
        chatGuid: 'iMessage;-;+8613900000000',
      }),
    ]);

    await h.run();

    expect(fieldsOf(h, 'pipeline.message-skipped')).toMatchObject({
      guid: 'm6',
      rowId: 6,
      reason: 'not-allowlisted',
    });
    // 白名单拒绝不进入 ask 链路
    expect(h.logLines.some((l) => l.event === 'pipeline.ask-start')).toBe(false);
  });

  it('records already-seen skips separately from allowlist rejections', async () => {
    const h = makeHarness();
    h.mutate((s) => ({ ...s, cursor: 4, seenIds: ['m5'] }));
    h.feed([R5()]);

    await h.run();

    expect(fieldsOf(h, 'pipeline.message-skipped')).toMatchObject({ reason: 'already-seen' });
  });

  it('returns the processed count when shutdown lands between batches', async () => {
    // 真机场景：第一条处理完、正在发送时用户退出 → 下一轮循环顶部才发现中止。
    // 这必须作为"正常停机"返回（带 processed），不是 reject。
    const h = makeHarness();
    const controller = new AbortController();
    h.feed([R5()]);
    h.port.queueAsk({ chunks: ['好'], onEnd: () => controller.abort(new Error('shutdown')) });

    const result = await h.run({ signal: controller.signal });

    expect(result).toEqual({ reason: 'aborted', processed: 1 });
  });

  it('reports firstDeltaMs as null when the reply stream yields nothing', async () => {
    const h = makeHarness();
    h.feed([R5()]);
    h.port.queueAsk({ chunks: [] }); // 空回复：没有首字

    await h.run();

    expect(fieldsOf(h, 'pipeline.ask-done')).toMatchObject({ firstDeltaMs: null, chars: 0 });
  });

  it('does not log fetch for an empty batch (no 2s heartbeat noise)', async () => {
    const h = makeHarness();
    await h.run();

    expect(h.logLines.some((l) => l.event === 'pipeline.fetch')).toBe(false);
  });

  it('never writes message text into the log (privacy)', async () => {
    const h = makeHarness();
    h.feed([R5({ text: '我的银行卡密码是123456' })]);
    h.port.queueAsk({ chunks: ['收到'] });

    await h.run();

    const dump = JSON.stringify(h.logLines);
    expect(dump).not.toContain('银行卡');
    expect(dump).not.toContain('收到');
  });
});

// ---------------------------------------------------------------------------
// 热更换配置（UI 改配置 → 通道不重启，立即生效）
// ---------------------------------------------------------------------------

describe('pipeline · hot config swap', () => {
  const STRANGER = {
    handleText: '+8613900000000',
    chatGuid: 'iMessage;-;+8613900000000',
  };

  it('enforces a swapped allowlist mid-run without restart', async () => {
    const h = makeHarness();
    // 第一批：老白名单内的号 → 放行；第二批拉取前热换白名单（只剩陌生号）——
    // 并发后不能靠「上一条 ask 完成时」制造时机（门卫在拉取当拍就评估）
    h.feed([R5({ text: 'first' })]);
    // 第二批：陌生号（已换入）→ 放行；老号（被换出）→ 拒绝
    h.feed(
      [
        makeRow({ rowid: 6, guid: 'm6', text: 'stranger', ...STRANGER }),
        makeRow({ rowid: 7, guid: 'm7', text: 'old number' }),
      ],
      () => h.swapPolicy(['+8613900000000']),
    );
    h.port.queueAsk({ chunks: ['a1'] });
    h.port.queueAsk({ chunks: ['a2'] }); // m6 的回复

    await h.run();

    // 同一个 run 内：m5、m6 都回了，m7 被新白名单拒之门外
    expect(h.sender.sent.filter((x) => x.kind === 'text')).toHaveLength(2);
    expect(fieldsOf(h, 'pipeline.message-skipped')).toMatchObject({
      guid: 'm7',
      reason: 'not-allowlisted',
    });
  });

  it('uses the swapped reply-unavailable text when retries exhaust', async () => {
    const h = makeHarness();
    const NEW_TEXT = 'swapped unavailable text';
    // 同一条消息任务内重试三次（预算 3）：第一次失败时就热换文案
    h.feed([R5()]);
    for (let i = 0; i < 3; i += 1) {
      h.port.queueAsk({
        chunks: [],
        failWith: new Error('stream broke'),
        onEnd: i === 0 ? () => h.swapUnavailableText(NEW_TEXT) : undefined,
      });
    }

    await h.run();

    // 重试耗尽的系统告知必须用热换后的文案（证明"用时读"而非启动定格）
    expect(h.sender.sent).toContainEqual({
      kind: 'system',
      address: '+8613800000000',
      text: NEW_TEXT,
    });
  });
});

describe('pipeline · reply style', () => {
  it('unchunked style sends a multi-line reply as one message with no typing waits', async () => {
    const h = makeHarness();
    h.swapReplyStyle({ chunked: false, maxChunks: 8, delayFactor: 1 });
    h.feed([R5({ text: '在吗' })]);
    h.port.queueAsk({ chunks: ['一\n二\n三'] });

    await h.run();

    // 整段一条发出；等待里只剩轮询/退避量级（≤10ms），没有打字延迟
    expect(h.sender.sent.filter((x) => x.kind === 'text')).toEqual([
      { kind: 'text', address: '+8613800000000', text: '一\n二\n三' },
    ]);
    expect(h.sleeps.every((ms) => ms <= 10)).toBe(true);
  });

  it('chunked style with zero delay sends parts without typing waits', async () => {
    const h = makeHarness();
    h.swapReplyStyle({ chunked: true, maxChunks: 8, delayFactor: 0 });
    h.feed([R5({ text: '在吗' })]);
    h.port.queueAsk({ chunks: ['一\n二\n三'] });

    await h.run();

    // 分段仍发生（三条气泡），但零等待
    expect(h.sender.sent.filter((x) => x.kind === 'text')).toHaveLength(3);
    expect(h.sleeps.every((ms) => ms <= 10)).toBe(true);
  });

  it('caps the part count from the hot-swapped style', async () => {
    const h = makeHarness();
    h.swapReplyStyle({ chunked: true, maxChunks: 2, delayFactor: 0 });
    h.feed([R5({ text: '在吗' })]);
    h.port.queueAsk({ chunks: ['一\n二\n三\n四'] });

    await h.run();

    const texts = h.sender.sent.filter((x) => x.kind === 'text');
    expect(texts).toHaveLength(2);
    expect(texts[1]?.text).toBe('二\n三\n四');
  });

  it('defaults to the legacy chunked behavior when no style is provided', async () => {
    const h = makeHarness();
    h.feed([R5({ text: '在吗' })]);
    h.port.queueAsk({ chunks: ['一\n二'] });

    await h.run();

    // 未注入风格 = 旧行为（分段 + 打字延迟），已有行为不回退
    expect(h.sender.sent.filter((x) => x.kind === 'text')).toHaveLength(2);
    expect(h.sleeps.some((ms) => ms > 10)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 崩溃 / 重启恢复（两次 run = 重启）
// ---------------------------------------------------------------------------

describe('pipeline · ask failure retries inside the task (M8 step B)', () => {
  it('retries without re-fetching, then succeeds: the claim is final after the first try', async () => {
    const h = makeHarness();
    h.feed([R5()]);
    h.port.queueAsk({ chunks: [], failWith: new Error('dsh timeout') });
    h.port.queueAsk({ chunks: [], failWith: new Error('dsh timeout') });
    h.port.queueAsk({ chunks: ['好了'] });

    const result = await h.run();

    // 一次认领、三次 ask、一次回复；cursor 与账本在首次 claim 即终态
    expect(result).toEqual({ reason: 'aborted', processed: 1 });
    expect(h.port.askCalls).toHaveLength(3);
    expect(h.sender.sent).toEqual([{ kind: 'text', address: '+8613800000000', text: '好了' }]);
    expect(h.state().cursor).toBe(5);
    expect(h.state().seenIds).toEqual(['m5']);
    // 重试在任务内进行：首次拉取之后 row 5 再未出现（cursor 已推进）
    expect(h.fetchCursors.slice(1).every((c) => c >= 5)).toBe(true);
    // 两次失败各留痕，带 attempt 序号
    const failed = h.logLines.filter((l) => l.event === 'pipeline.message-failed');
    expect(failed.map((l) => l.fields?.['attempt'])).toEqual([1, 2]);
  });
});

describe('pipeline · send failure swallows (no retry, no duplicate)', () => {
  it('keeps the claim and advances the cursor — the message is done', async () => {
    const h = makeHarness();
    h.feed([R5()]);
    h.sender.failTextAt(0, new Error('osascript died'));

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 1 });
    expect(h.state().cursor).toBe(5);
    expect(h.state().seenIds).toEqual(['m5']); // claim 保留
    expect(h.logLines).toContainEqual(
      expect.objectContaining({ level: 'warn', event: 'pipeline.send-failed' }),
    );
  });
});

describe('pipeline · permission loss stops the loop', () => {
  it('stops without asking when the archived-rebind notice hits a permission error', async () => {
    const h = makeHarness();
    h.feed([R5()]);
    await h.run(); // 第一次：建立绑定
    const bound = h.state().sessions['+8613800000000']!;
    h.port.statuses.set(bound.sessionId, 'archived'); // 会话被归档
    h.sender.sent.length = 0;
    h.sender.failNextSystem(permissionErr());
    h.feed([makeRow({ rowid: 6, guid: 'm6', text: '还在吗' })]);

    const result = await h.run();

    // 告知撞权限 = ask 阶段的权限错误：停机、不重试、不走到 ask
    expect(result).toEqual({ reason: 'permission-stopped', processed: 1 });
    expect(h.port.askCalls).toHaveLength(1); // 只有 m5 那一次
    expect(h.state()).toMatchObject({ cursor: 6, seenIds: ['m6', 'm5'] });
  });
  it('persists state cleanly and reports permission-stopped', async () => {
    const h = makeHarness();
    h.feed([R5()]);
    h.sender.failTextAt(0, permissionErr());

    const result = await h.run();

    expect(result).toEqual({ reason: 'permission-stopped', processed: 1 });
    expect(h.state().cursor).toBe(5);
    expect(h.state().seenIds).toEqual(['m5']);
    expect(h.logLines).toContainEqual(
      expect.objectContaining({ level: 'error', event: 'pipeline.permission-stopped' }),
    );
  });
});

// ---------------------------------------------------------------------------
// gate 交互
// ---------------------------------------------------------------------------

describe('pipeline · gate rejections', () => {
  it('ignores non-allowlisted senders without marking', async () => {
    const h = makeHarness();
    h.feed([R5({ handleText: '+8613900000000' })]);

    const result = await h.run();

    expect(result.processed).toBe(0);
    expect(h.port.askCalls).toHaveLength(0);
    expect(h.state().cursor).toBe(5);
    expect(h.state().seenIds).toEqual([]);
  });

  it('treats already-seen as defense in depth: cursor catch-up, nothing else', async () => {
    const h = makeHarness();
    // 防御现场：claim 已随 cursor 落盘（M8 起 claim 即推进），正常不会重拉到；
    // 人为把 cursor 拨回去模拟「已认领行再次出现」
    h.mutate((current) => ({ ...current, seenIds: ['m5'] }));
    h.feed([R5()]);

    const result = await h.run();

    expect(result.processed).toBe(0); // 跳过不是处理
    expect(h.port.askCalls).toHaveLength(0); // 不再回答
    expect(h.state().cursor).toBe(5); // cursor 补推进，不重复 mark
    expect(h.state().seenIds).toEqual(['m5']);
  });
});

// ---------------------------------------------------------------------------
// 归档换绑告知
// ---------------------------------------------------------------------------

describe('pipeline · archived rebind notification', () => {
  it('notifies via the system path before answering', async () => {
    const h = makeHarness();
    h.feed([R5()]);
    await h.run(); // 第一次：建立绑定

    const bound = h.state().sessions['+8613800000000']!;
    h.sender.sent.length = 0;
    h.port.statuses.set(bound.sessionId, 'archived'); // 会话被归档

    h.feed([makeRow({ rowid: 6, guid: 'm6', text: '还在吗' })]);
    h.port.queueAsk({ chunks: ['在的'] });
    await h.run();

    expect(h.sender.sent.map((s) => s.kind)).toEqual(['system', 'text']);
    expect(h.sender.sent[0]).toEqual({
      kind: 'system',
      address: '+8613800000000',
      text: SWITCHED_TEXT,
    });
    expect(h.sender.sent[1]?.text).toBe('在的');
  });
});

// ---------------------------------------------------------------------------
// skipped 搭车 / 退避
// ---------------------------------------------------------------------------

describe('pipeline · bookkeeping', () => {
  it('carries skipped rows along with the next persist', async () => {
    const h = makeHarness();
    h.feed([
      makeRow({ rowid: 4, guid: 'm4', isFromMe: 1 }), // skipped: from-me
      R5(),
    ]);
    h.port.queueAsk({ chunks: ['ok'] });
    await h.run();
    expect(h.state().cursor).toBe(5);
    expect(h.state().seenIds).toEqual(['m5']);
  });

  it('backs off exponentially on fetch errors and resets after success', async () => {
    const h = makeHarness();
    h.feedFetchError(new Error('db locked'));
    h.feedFetchError(new Error('db locked'));
    h.feed([R5()]);
    h.port.queueAsk({ chunks: ['ok'] });

    await h.run();

    // 两次退避翻倍（10 → 20）；处理消息期间有人打字延迟（随机值，不断言）；
    // 成功后重置——最后的 idle 间隔回到 10
    expect(h.sleeps.slice(0, 2)).toEqual([10, 20]);
    expect(h.sleeps[h.sleeps.length - 1]).toBe(10);
    expect(h.logLines.filter((l) => l.event === 'pipeline.fetch-failed')).toHaveLength(2);
  });

  it('terminates with fetch-exhausted after consecutive failures reach the cap', async () => {
    const h = makeHarness();
    for (let i = 0; i < 10; i++) h.feedFetchError(new Error('db gone'));

    const result = await h.run();

    expect(result).toEqual({ reason: 'fetch-exhausted', processed: 0 });
    expect(h.logLines).toContainEqual(
      expect.objectContaining({ level: 'error', event: 'pipeline.fetch-exhausted' }),
    );
    expect(h.sleeps).toHaveLength(9); // 第 10 次失败直接终止，不再等待
    // 退避节奏：10 → 20 → 40 → …，第 5 次起夹逼在 60s
    expect(h.sleeps.slice(0, 5)).toEqual([10, 20, 40, 80, 160]);
  });

  it('resets the failure streak after a successful fetch', async () => {
    const h = makeHarness();
    // 9 连败 → 一批真消息（拉取成功，通道复活清零）→ 再 9 连败：未达上限
    for (let i = 0; i < 9; i++) h.feedFetchError(new Error('db flaky'));
    h.feed([R5()]);
    h.port.queueAsk({ chunks: ['ok'] });
    for (let i = 0; i < 9; i++) h.feedFetchError(new Error('db flaky'));

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 1 }); // 消息也正常答了
    expect(h.logLines.filter((l) => l.event === 'pipeline.fetch-exhausted')).toHaveLength(0);
    // 两段各 9 次 fetch-failed，中间成功一次（共 19 次拉取）
    expect(h.logLines.filter((l) => l.event === 'pipeline.fetch-failed')).toHaveLength(18);
  });
});

// ---------------------------------------------------------------------------
// ask 重试上限（定案 B+：3 连败吞 + 系统告知，不堵塞通道）
// ---------------------------------------------------------------------------

describe('pipeline · ask retry budget', () => {
  it('retries twice, then swallows with a notification on the third failure', async () => {
    const h = makeHarness();
    // 一个 run 内任务内三连败：前两次重试（间隔 = 轮询间隔），第三次吞 + 告知
    h.feed([R5()]);
    for (let i = 0; i < 3; i++) {
      h.port.queueAsk({ chunks: [], failWith: new Error('dsh down') });
    }
    const result = await h.run();
    expect(result).toEqual({ reason: 'aborted', processed: 1 });
    expect(h.port.askCalls).toHaveLength(3);
    expect(h.state().cursor).toBe(5); // 通道解堵
    expect(h.state().seenIds).toEqual(['m5']);
    expect(h.sender.sent).toEqual([
      { kind: 'system', address: '+8613800000000', text: UNAVAILABLE_TEXT },
    ]);
    expect(h.logLines).toContainEqual(
      expect.objectContaining({ level: 'warn', event: 'pipeline.retry-exhausted' }),
    );

    // 后续新消息正常处理（不因历史耗尽受影响）
    h.feed([makeRow({ rowid: 6, guid: 'm6', text: '新消息' })]);
    h.port.queueAsk({ chunks: ['新回复'] });
    const fourth = await h.run();
    expect(fourth).toEqual({ reason: 'aborted', processed: 1 });
    expect(h.sender.sent[1]).toEqual({ kind: 'text', address: '+8613800000000', text: '新回复' });
  });

  it('keeps the swallowed state when the notification itself fails', async () => {
    const h = makeHarness();
    h.feed([R5()]);
    for (let i = 0; i < 3; i++) {
      h.port.queueAsk({ chunks: [], failWith: new Error('dsh down') });
    }
    h.sender.failNextSystem(new Error('notify boom'));
    await h.run();
    // 终态已落盘，告知失败仅留痕
    expect(h.state().cursor).toBe(5);
    expect(h.state().seenIds).toEqual(['m5']);
    expect(h.logLines).toContainEqual(
      expect.objectContaining({ level: 'warn', event: 'pipeline.notify-failed' }),
    );
  });

  it('stops with permission-stopped if the notification hits a permission error', async () => {
    const h = makeHarness();
    h.feed([R5()]);
    for (let i = 0; i < 3; i++) {
      h.port.queueAsk({ chunks: [], failWith: new Error('dsh down') });
    }
    h.sender.failNextSystem(permissionErr());
    const result = await h.run();
    expect(result).toEqual({ reason: 'permission-stopped', processed: 1 });
    expect(h.state().cursor).toBe(5);
    expect(h.state().seenIds).toEqual(['m5']);
  });

  it('gives each message a fresh retry budget (no counter leaks across messages)', async () => {
    const h = makeHarness();
    // 同一 run：m5 先败后成；m6 连续三败（预算不继承 m5 的那 1 败）
    h.feed([R5(), makeRow({ rowid: 6, guid: 'm6' })]);
    h.port.queueAsk({ chunks: [], failWith: new Error('flaky') }); // m5 第 1 败
    h.port.queueAsk({ chunks: ['好了'] }); // m5 成
    for (let i = 0; i < 3; i++) {
      h.port.queueAsk({ chunks: [], failWith: new Error('dsh down') }); // m6 三败
    }
    const result = await h.run();
    expect(result.processed).toBe(2); // m5 答 + m6 吞
    expect(h.port.askCalls).toHaveLength(5);
    expect(h.sender.sent.map((s) => s.text)).toEqual(['好了', UNAVAILABLE_TEXT]);
    expect(h.state().cursor).toBe(6);
    expect(h.state().seenIds).toEqual(['m6', 'm5']);
  });
});

// ---------------------------------------------------------------------------
// 崩溃 / 重启恢复专测（M3 验收：不丢、不重——定案后语义为 at-most-once：
// 不重是硬保证；崩溃窗口内可能吞一条，用户重发即愈）
// ---------------------------------------------------------------------------

describe('pipeline · crash recovery matrix', () => {
  it('crash after reply sent: restart never answers twice', async () => {
    const h = makeHarness();
    // 生命周期 1：完整回答（reply 已发出，但崩溃发生在 cursor 落盘前）
    h.feed([R5()]);
    h.port.queueAsk({ chunks: ['答完了'] });
    await h.run();
    expect(h.sender.sent).toHaveLength(1);

    // 人为回退 cursor 模拟「落盘前崩溃」（seen 保留、cursor 停在原地）
    h.mutate((s) => ({ ...s, cursor: 4 }));
    h.sender.sent.length = 0;
    h.port.askCalls.length = 0;

    // 生命周期 2（重启）：重拉 m5 → already-seen → 只补推 cursor（跳过不计处理数）
    h.feed([R5()]);
    const second = await h.run();
    expect(second.processed).toBe(0);
    expect(h.sender.sent).toHaveLength(0); // 不再回复
    expect(h.port.askCalls).toHaveLength(0); // 不再问
    expect(h.state().cursor).toBe(5);
  });

  it('crash mid-reply (partial segments sent): restart does not resume sending', async () => {
    const h = makeHarness();
    // 生命周期 1：多段回复只发出第一段后崩溃（humanize 内部异常）
    h.feed([R5()]);
    h.port.queueAsk({ chunks: ['第一段\n第二段'] });
    h.sender.failTextAt(1, new Error('crash mid-segments'));
    await h.run();
    // 只有第一段到了手机；第二段发送失败 → 终态吞（at-most-once 的代价：
    // 部分回复，不补发不重发）
    expect(h.sender.sent.map((s) => s.text)).toEqual(['第一段']);

    // 重启重拉：already-seen 挡住，不补发不重发
    h.mutate((s) => ({ ...s, cursor: 4 }));
    h.sender.sent.length = 0;
    h.feed([R5()]);
    await h.run();
    expect(h.sender.sent).toHaveLength(0);
  });

  it('crash before batch-tail persist: skipped rows are re-filtered idempotently', async () => {
    const h = makeHarness();
    // 生命周期 1：批内只有 skipped 行（搭车推进未落盘即崩溃）
    h.feed([makeRow({ rowid: 4, guid: 'm4', isFromMe: 1 })]);
    const first = await h.run();
    expect(first.processed).toBe(0);
    // idle 停机前的 batch 尾落盘会带出 cursor=4 —— 用 mutate 模拟崩溃回退
    h.mutate((s) => ({ ...s, cursor: 3 }));

    // 生命周期 2：重拉 m4（fromMe）再被 normalize 拒，无副作用
    h.feed([makeRow({ rowid: 4, guid: 'm4', isFromMe: 1 }), R5({ text: '新消息' })]);
    h.port.queueAsk({ chunks: ['回复'] });
    const second = await h.run();
    expect(second.processed).toBe(1);
    expect(h.state().cursor).toBe(5);
    expect(h.state().seenIds).toEqual(['m5']);
  });

  it('crash between claim and ask: the row is never fetched again (at-most-once window)', async () => {
    const h = makeHarness();
    // 崩溃现场 = claim 的落盘终态（M8 起 claim 即推进 cursor 与账本）：ask 尚未发生
    h.mutate((s) => ({ ...s, cursor: 5, seenIds: ['m5'] }));

    // 生命周期 2：从 5 之后拉取 → row 5 不再出现 → 不问不答（吞一次，不重）
    h.feed([makeRow({ rowid: 6, guid: 'm6', text: '后来的消息' })]);
    h.port.queueAsk({ chunks: ['只回新的'] });
    const result = await h.run();
    expect(result.processed).toBe(1);
    expect(h.fetchCursors.every((c) => c >= 5)).toBe(true);
    expect(h.port.askCalls.map((a) => a.prompt)).toEqual(['后来的消息']);
    expect(h.sender.sent.map((s) => s.text)).toEqual(['只回新的']);
    expect(h.state()).toMatchObject({ cursor: 6, seenIds: ['m6', 'm5'] });
  });
});

// ---------------------------------------------------------------------------
// 边角分支补覆盖：fatal / 纯 skipped 批尾落盘 / 内联默认 sleep
// ---------------------------------------------------------------------------

describe('pipeline · edge coverage', () => {
  it('returns fatal when saveState throws during claim persist', async () => {
    const h = makeHarness();
    // 预置 cursor：跳过首启初始化落盘（那一步的 saveState 在循环 try/catch
    // 之外，抛错会直接 reject 而非走 fatal 分支）
    h.mutate((s) => ({ ...s, cursor: 4 }));
    h.feed([R5()]); // 端口不排脚本：默认回复
    h.failNextSave(); // claim persist 同步抛错，先于下一轮 fetch 的 idle abort

    const result = await h.run();

    expect(result).toEqual({ reason: 'fatal', processed: 0 });
    expect(h.state().seenIds).toEqual([]); // 账本未被污染
    expect(h.logLines).toContainEqual(
      expect.objectContaining({ level: 'error', event: 'pipeline.fatal' }),
    );
  });

  it('persists the piggybacked cursor at batch tail for an all-skipped batch', async () => {
    const h = makeHarness(3); // 首启水位 3 < 批内最大 rowid：搭车 cursor 才有推进量
    h.feed([makeRow({ rowid: 4, guid: 'm4', isFromMe: 1 })]); // from-me：被 normalize 滤掉

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 0 });
    expect(h.state().cursor).toBe(4); // 批尾落盘把搭车 cursor 带出
    expect(h.state().seenIds).toEqual([]);
  });

  it('waits empty batches with the built-in default sleep (no injected sleep)', async () => {
    const h = makeHarness();
    h.feed([]); // 空批：本轮无产出 → 内联默认 sleep 真 timer 等待 intervalMs
    const controller = new AbortController();
    // 在等待窗口内 abort（5ms < 50ms，定时器到期序确定）：命中默认 sleep 的
    // abort 监听路径（清 timer + reject）→ catch 转成 aborted 停机。
    // 注：不能用 harness 的 idle-stop（onIdle 在空批当拍就 abort，此时 sleep
    // 尚未挂监听，事后监听不会补发 → 等满 intervalMs 才在循环顶停机，
    // 打不到默认 sleep 的 abort 监听路径）
    setTimeout(() => controller.abort(new Error('idle-stop')), 5);

    const result = await h.run({
      signal: controller.signal,
      intervalMs: 50,
      sleep: undefined,
      onIdle: undefined,
    });

    expect(result).toEqual({ reason: 'aborted', processed: 0 });
    expect(h.sleeps).toHaveLength(0); // 假 sleep 完全未介入
  });

  it('returns aborted when the backoff wait itself is interrupted', async () => {
    const h = makeHarness();
    // 两次拉取失败；第二次的退避等待被外部中断 → catch 转 aborted
    h.feedFetchError(new Error('db locked'));
    h.feedFetchError(new Error('db locked'));
    let calls = 0;
    const result = await h.run({
      sleep: async () => {
        calls += 1;
        if (calls === 2) throw new Error('interrupted mid-backoff');
      },
    });

    expect(result).toEqual({ reason: 'aborted', processed: 0 });
    expect(h.logLines.filter((l) => l.event === 'pipeline.fetch-failed')).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 媒体内容块（M6.1）
// ---------------------------------------------------------------------------

describe('runPipeline · media blocks', () => {
  const IMAGE_BYTES = new Uint8Array([1, 2, 3]);

  /** 可编程 fake media：返回固定结果或抛错。 */
  function fakeMedia(result: import('@/core/imessage/media').LoadImagesResult | Error) {
    return {
      load: async () => {
        if (result instanceof Error) throw result;
        return result;
      },
    };
  }

  const loadedImage = {
    bytes: IMAGE_BYTES,
    mediaType: 'image/jpeg' as const,
    name: 'IMG.jpg',
  };

  it('sends text + image blocks when media loads', async () => {
    const h = makeHarness(4, { media: fakeMedia({ loaded: [loadedImage], skipped: [] }) });
    h.feed([
      makeRow({
        rowid: 5,
        guid: 'G-IMG',
        text: '看这张图',
        attachmentPath: '~/a.heic',
        attachmentMime: 'image/heic',
        attachmentName: 'a.heic',
        attachmentBytes: 100,
      }),
    ]);
    await h.run();
    expect(h.port.askCalls[0]!.prompt).toEqual([
      { type: 'text', text: '看这张图' },
      { type: 'image', bytes: IMAGE_BYTES, mediaType: 'image/jpeg', name: 'IMG.jpg' },
    ]);
  });

  it('omits the text block for image-only messages (分叉④)', async () => {
    const h = makeHarness(4, { media: fakeMedia({ loaded: [loadedImage], skipped: [] }) });
    h.feed([
      makeRow({
        rowid: 5,
        guid: 'G-PURE',
        text: null,
        attributedBody: null,
        attachmentPath: '~/b.png',
        attachmentMime: 'image/png',
      }),
    ]);
    await h.run();
    expect(h.port.askCalls[0]!.prompt).toEqual([
      { type: 'image', bytes: IMAGE_BYTES, mediaType: 'image/jpeg', name: 'IMG.jpg' },
    ]);
  });

  it('falls back to plain text when every image fails but text exists', async () => {
    const h = makeHarness(
      4,
      // 全部附件被 media 层跳过（read-failed）
      { media: fakeMedia({ loaded: [], skipped: [{ path: '~/a.heic', reason: 'read-failed' }] }) },
    );
    h.feed([
      makeRow({
        rowid: 5,
        guid: 'G-FAIL',
        text: '图挂了但我说正事',
        attachmentPath: '~/a.heic',
        attachmentMime: 'image/heic',
      }),
    ]);
    await h.run();
    expect(h.port.askCalls[0]!.prompt).toBe('图挂了但我说正事');
  });

  it('falls back to the image placeholder for failed image-only messages', async () => {
    const h = makeHarness(4, {
      media: fakeMedia({ loaded: [], skipped: [{ path: '~/b.png', reason: 'read-failed' }] }),
    });
    h.feed([
      makeRow({
        rowid: 5,
        guid: 'G-PURE-FAIL',
        text: null,
        attributedBody: null,
        attachmentPath: '~/b.png',
        attachmentMime: 'image/png',
      }),
    ]);
    await h.run();
    expect(h.port.askCalls[0]!.prompt).toBe('[image]');
  });

  it('degrades to text when media is not wired (legacy env)', async () => {
    const h = makeHarness(); // 不注入 media
    h.feed([
      makeRow({
        rowid: 5,
        guid: 'G-NO-MEDIA',
        text: '老环境纯文本',
        attachmentPath: '~/a.heic',
        attachmentMime: 'image/heic',
      }),
    ]);
    await h.run();
    expect(h.port.askCalls[0]!.prompt).toBe('老环境纯文本');
    // 未装配 media 的纯图消息也兑底占位，不空发
    const h2 = makeHarness();
    h2.feed([
      makeRow({
        rowid: 5,
        guid: 'G-PURE-NO-MEDIA',
        text: null,
        attributedBody: null,
        attachmentPath: '~/c.png',
        attachmentMime: 'image/png',
      }),
    ]);
    await h2.run();
    expect(h2.port.askCalls[0]!.prompt).toBe('[image]');
  });

  it('logs media-loaded with counts, reason distribution and byte sum', async () => {
    const h = makeHarness(4, {
      media: fakeMedia({
        loaded: [loadedImage, { bytes: new Uint8Array([9]), mediaType: 'image/png', name: null }],
        skipped: [
          { path: '~/x.mov', reason: 'not-image' },
          { path: '~/y.mov', reason: 'not-image' },
          { path: '~/z.tiff', reason: 'unsupported-media-type' },
        ],
      }),
    });
    h.feed([
      makeRow({
        rowid: 5,
        guid: 'G-LOG',
        text: '多附件',
        attachmentPath: '~/a.heic',
        attachmentMime: 'image/heic',
      }),
    ]);
    await h.run();
    const line = h.logLines.find((l) => l.event === 'pipeline.media-loaded');
    expect(line).toBeDefined();
    expect(line!.fields).toMatchObject({
      guid: 'G-LOG',
      loaded: 2,
      skipped: 3,
      reasons: { 'not-image': 2, 'unsupported-media-type': 1 },
      bytes: IMAGE_BYTES.length + 1,
    });
  });

  it('does not log media events for plain text messages', async () => {
    const h = makeHarness();
    h.feed([makeRow({ rowid: 5, guid: 'G-PLAIN', text: '纯文本' })]);
    await h.run();
    expect(h.logLines.some((l) => l.event.startsWith('pipeline.media'))).toBe(false);
  });

  it('warns media-failed and degrades when load rejects (contract breach)', async () => {
    const h = makeHarness(4, { media: fakeMedia(new Error('fake media exploded')) });
    h.feed([
      makeRow({
        rowid: 5,
        guid: 'G-THROW',
        text: '文本照发',
        attachmentPath: '~/a.heic',
        attachmentMime: 'image/heic',
      }),
    ]);
    await h.run();
    expect(h.port.askCalls[0]!.prompt).toBe('文本照发');
    const warn = h.logLines.find((l) => l.event === 'pipeline.media-failed');
    expect(warn).toBeDefined();
    expect(warn!.fields).toMatchObject({ guid: 'G-THROW', attachments: 1 });
  });
});

// ---------------------------------------------------------------------------
// 外发附件交付（M6.2 Step B）：文本先行已送 → collector 保序逐个补发
// ---------------------------------------------------------------------------

describe('pipeline · outbound delivery (M6.2)', () => {
  /** 模拟 ask 流内工具声明交付：ask 流结束时（仍早于 pipeline take）入队。 */
  function queueAskWithArtifacts(
    h: ReturnType<typeof makeHarness>,
    artifacts: Array<{ bytes: number[]; name: string }>,
  ) {
    h.port.queueAsk({
      chunks: ['图来咯'],
      onEnd: () => {
        const sessionId = h.port.askCalls.at(-1)!.sessionId;
        for (const a of artifacts) {
          h.collector!.push(sessionId, { bytes: new Uint8Array(a.bytes), fileName: a.name });
        }
      },
    });
  }

  it('delivers artifacts in order after the text reply, with staged paths and logs', async () => {
    const outbound = makeFakeOutbound();
    const h = makeHarness(4, { collector: makeArtifactCollector(), outbound: outbound.deps });
    queueAskWithArtifacts(h, [
      { bytes: [1], name: 'a.png' },
      { bytes: [2, 2], name: 'b.pdf' },
    ]);
    h.feed([R5()]);
    await h.run();

    // 顺序：文本先行 → 文件保序
    expect(h.sender.sent.map((c) => c.kind)).toEqual(['text', 'file', 'file']);
    const fileCalls = h.sender.sent.filter((c) => c.kind === 'file');
    expect(fileCalls[0]!.path!.endsWith('-a.png')).toBe(true); // 保序：先 a 后 b
    expect(fileCalls[1]!.path!.endsWith('-b.pdf')).toBe(true);
    // 暂存路径：tmpdir + 自有前缀 + mode 0600
    for (const call of fileCalls) {
      expect(call.path!.startsWith(`/var/folders/t/${OUTBOUND_PREFIX}`)).toBe(true);
      expect(outbound.files.get(call.path!)!.mode).toBe(0o600);
    }
    // 日志链：staged → file-sent（每文件）
    const events = h.logLines.map((l) => l.event);
    expect(events).toContain('outbound.staged');
    expect(events.filter((e) => e === 'file-sent')).toHaveLength(2);
    const sent = h.logLines.find((l) => l.event === 'file-sent')!;
    expect(sent.fields).toMatchObject({ name: 'a.png', bytes: 1 });
  });

  it('sweeps stale staged files once before delivery (only when artifacts exist)', async () => {
    const outbound = makeFakeOutbound(10 * 60 * 60_000);
    outbound.put(`/var/folders/t/${OUTBOUND_PREFIX}old.png`, 0); // 已过期
    const h = makeHarness(4, { collector: makeArtifactCollector(), outbound: outbound.deps });
    queueAskWithArtifacts(h, [{ bytes: [1], name: 'fresh.png' }]);
    h.feed([R5()]);
    await h.run();

    expect(outbound.files.has(`/var/folders/t/${OUTBOUND_PREFIX}old.png`)).toBe(false);
    expect(h.logLines.find((l) => l.event === 'outbound.swept')!.fields).toEqual({ deleted: 1 });
  });

  it('does not sweep when nothing is queued (no delivery = no sweep)', async () => {
    const outbound = makeFakeOutbound(10 * 60 * 60_000);
    outbound.put(`/var/folders/t/${OUTBOUND_PREFIX}old.png`, 0);
    const h = makeHarness(4, { outbound: outbound.deps }); // 无 collector：纯文本轮
    h.feed([R5()]);
    await h.run();

    expect(outbound.files.has(`/var/folders/t/${OUTBOUND_PREFIX}old.png`)).toBe(true);
    expect(h.logLines.some((l) => l.event === 'outbound.swept')).toBe(false);
  });

  it('keeps delivering after one file fails (at-most-once, no retry)', async () => {
    const outbound = makeFakeOutbound();
    const h = makeHarness(4, { collector: makeArtifactCollector(), outbound: outbound.deps });
    h.sender.failFileAt(0, new SendError('send-failed', '+8613800000000'));
    queueAskWithArtifacts(h, [
      { bytes: [1], name: 'doomed.png' },
      { bytes: [2], name: 'survivor.png' },
    ]);
    h.feed([R5()]);
    const result = await h.run();

    expect(result.processed).toBe(1); // 消息仍 done：附件失败不改文本终态
    // 失败的 sendFile 不进 sent（fake 失败即 throw）；成功的只有第二个
    const names = h.sender.sent
      .filter((c) => c.kind === 'file')
      .map((c) => c.path!.split('/').pop()!);
    expect(names).toHaveLength(1); // 第一个失败后第二个照发
    expect(names[0]!.endsWith('-survivor.png')).toBe(true);
    const fail = h.logLines.find((l) => l.event === 'file-send-failed')!;
    expect(fail.fields).toMatchObject({ name: 'doomed.png', code: 'send-failed' });
    expect(h.logLines.filter((l) => l.event === 'file-sent')).toHaveLength(1);
  });

  it('isolates stage failures per file and skips to the next', async () => {
    const outbound = makeFakeOutbound();
    const h = makeHarness(4, { collector: makeArtifactCollector(), outbound: outbound.deps });
    queueAskWithArtifacts(h, [
      { bytes: [1], name: 'first.png' },
      { bytes: [2], name: 'second.png' },
    ]);
    h.feed([R5()]);
    outbound.failWriteAt = 1; // 第一个暂存写入失败（按序注入）
    await h.run();

    const names = h.sender.sent
      .filter((c) => c.kind === 'file')
      .map((c) => c.path!.split('/').pop()!);
    expect(names).toHaveLength(1); // 第一个 stage 失败跳过，第二个照发
    expect(names[0]!.endsWith('-second.png')).toBe(true);
    expect(h.logLines.find((l) => l.event === 'outbound.stage-failed')!.fields).toMatchObject({
      name: 'first.png',
      error: 'disk full',
    });
  });

  it('stringifies non-Error stage failures in the log fields', async () => {
    const outbound = makeFakeOutbound();
    const h = makeHarness(4, { collector: makeArtifactCollector(), outbound: outbound.deps });
    queueAskWithArtifacts(h, [{ bytes: [1], name: 'raw.png' }]);
    h.feed([R5()]);
    outbound.failWriteAt = 1;
    outbound.failWriteWith = 'raw disk error'; // 非 Error 抛出物
    await h.run();

    expect(h.logLines.find((l) => l.event === 'outbound.stage-failed')!.fields).toMatchObject({
      error: 'raw disk error',
    });
  });

  it('codes non-SendError send failures as unknown', async () => {
    const outbound = makeFakeOutbound();
    const h = makeHarness(4, { collector: makeArtifactCollector(), outbound: outbound.deps });
    h.sender.failFileAt(0, new Error('plain failure')); // 非 SendError
    queueAskWithArtifacts(h, [{ bytes: [1], name: 'x.png' }]);
    h.feed([R5()]);
    await h.run();

    expect(h.logLines.find((l) => l.event === 'file-send-failed')!.fields).toMatchObject({
      name: 'x.png',
      code: 'unknown',
    });
  });

  it('notifies the contact with the file name after a send failure (system path)', async () => {
    const outbound = makeFakeOutbound();
    const h = makeHarness(4, { collector: makeArtifactCollector(), outbound: outbound.deps });
    h.sender.failFileAt(0, new SendError('send-failed', '+8613800000000'));
    queueAskWithArtifacts(h, [{ bytes: [1], name: 'doc.pdf' }]);
    h.feed([R5()]);
    await h.run();

    const notice = h.sender.sent.find((c) => c.kind === 'system');
    expect(notice!.text).toBe('[file-failed] doc.pdf');
  });

  it('swallows non-permission notice failures (at-most-once, message still done)', async () => {
    const outbound = makeFakeOutbound();
    const h = makeHarness(4, { collector: makeArtifactCollector(), outbound: outbound.deps });
    h.sender.failFileAt(0, new SendError('send-failed', '+8613800000000'));
    h.sender.failNextSystem(new Error('notify down'));
    queueAskWithArtifacts(h, [{ bytes: [1], name: 'y.png' }]);
    h.feed([R5()]);
    const result = await h.run();

    expect(result.processed).toBe(1);
    expect(h.logLines.find((l) => l.event === 'pipeline.notify-failed')!.fields).toMatchObject({
      name: 'y.png',
      error: 'notify down',
    });
  });

  it('propagates permission errors from the notice so the channel stops', async () => {
    const outbound = makeFakeOutbound();
    const h = makeHarness(4, { collector: makeArtifactCollector(), outbound: outbound.deps });
    h.sender.failFileAt(0, new SendError('send-failed', '+8613800000000'));
    h.sender.failNextSystem(permissionErr());
    queueAskWithArtifacts(h, [{ bytes: [1], name: 'z.png' }]);
    h.feed([R5()]);
    const result = await h.run();

    expect(result.reason).toBe('permission-stopped');
  });

  it('opens each turn: stale artifacts from an interrupted turn never leak', async () => {
    const outbound = makeFakeOutbound();
    const collector = makeArtifactCollector();
    const h = makeHarness(4, { collector, outbound: outbound.deps });
    // 第一轮：工具声明了交付，但 ask 流中途抛错 → 消息进 retry，残留未取走
    h.port.queueAsk({ chunks: ['partial'], failWith: new Error('ask blew up') });
    h.feed([R5({ guid: 'm5-throw' })]);
    await h.run();
    const staleSessionId = h.port.askCalls[0]!.sessionId;
    collector.push(staleSessionId, { bytes: new Uint8Array([9]), fileName: 'stale.png' });

    // 第二轮：同一会话正常回复，无新声明 → 只有文本，无残留文件
    h.feed([R5({ rowid: 6, guid: 'm6' })]);
    await h.run();

    expect(h.sender.sent.filter((c) => c.kind === 'file')).toHaveLength(0);
    expect(collector.take(staleSessionId)).toEqual([]); // 残留已被 open 清走
  });

  it('stays inert without collector/outbound deps (old assembly regression)', async () => {
    // 默认 harness 无 collector/outbound：即使工具层 somehow push 了（不该发生），
    // 交付段也不启动——现有全部用例即回归证明，这里补一条显式零行为断言
    const h = makeHarness(4);
    h.feed([R5()]);
    await h.run();
    expect(h.sender.sent.map((c) => c.kind)).toEqual(['text']);
    expect(h.logLines.some((l) => l.event.startsWith('outbound.') || l.event === 'file-sent')).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// 非 Error 抛出物兑底（防御分支：三方库/字符串 throw 真实存在，日志不得崩）
// ---------------------------------------------------------------------------

describe('pipeline · non-Error throwables stringify safely', () => {
  it('send stage: string throwable in send-failed fields', async () => {
    const h = makeHarness();
    h.sender.failTextAt(0, 'raw send error' as unknown as Error);
    h.feed([R5()]);
    await h.run();
    expect(h.logLines.find((l) => l.event === 'pipeline.send-failed')!.fields).toMatchObject({
      error: 'raw send error',
    });
  });

  it('pre-ask stage: string throwable in message-failed fields', async () => {
    const h = makeHarness();
    h.port.failNextCreate('raw create error' as unknown as Error);
    h.feed([R5()]);
    await h.run();
    expect(h.logLines.find((l) => l.event === 'pipeline.message-failed')!.fields).toMatchObject({
      error: 'raw create error',
    });
  });

  it('fetch stage: string throwable in fetch-failed fields', async () => {
    const h = makeHarness();
    h.feedFetchError('raw fetch error' as unknown as Error);
    await h.run();
    expect(h.logLines.find((l) => l.event === 'pipeline.fetch-failed')!.fields).toMatchObject({
      error: 'raw fetch error',
    });
  });

  it('notify stage: string throwable in notify-failed fields', async () => {
    const h = makeHarness();
    for (let i = 0; i < 3; i++) h.feed([R5()]);
    for (let i = 0; i < 3; i++) h.port.queueAsk({ chunks: [], failWith: new Error('dsh down') });
    h.sender.failNextSystem('raw notify error' as unknown as Error);
    await h.run(); // 三连败耗尽 → 告知发送抛非 Error
    expect(h.logLines.find((l) => l.event === 'pipeline.notify-failed')!.fields).toMatchObject({
      error: 'raw notify error',
    });
  });
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function permissionErr(): Error {
  return new SendError('automation-permission', '+8613800000000', new Error('-1743'));
}

// ---------------------------------------------------------------------------
// M6.3 引用回复：引用块进 prompt + 引用图进图片块（分叉 1α/2α/4α）
// ---------------------------------------------------------------------------

describe('runPipeline · quoted replies', () => {
  /** 按 path 映射结果的 fake media：保序返回，断言块序的关键。 */
  function mapMedia(
    byPath: Record<
      string,
      | { loaded: import('@/core/imessage/media').LoadedImage }
      | { skipped: import('@/core/imessage/media').SkippedImage }
    >,
  ) {
    return {
      load: async (atts: readonly { path: string }[]) => {
        const loaded: import('@/core/imessage/media').LoadedImage[] = [];
        const skipped: import('@/core/imessage/media').SkippedImage[] = [];
        for (const a of atts) {
          const r = byPath[a.path];
          if (r === undefined) continue;
          if ('loaded' in r) loaded.push(r.loaded);
          else if ('skipped' in r) skipped.push(r.skipped);
        }
        return { loaded, skipped };
      },
    };
  }

  function quoteRow(over: Partial<ChatDbRow> = {}): ChatDbRow {
    return makeRow({
      rowid: 5,
      guid: 'G-QUOTE',
      text: '这条原话什么意思',
      threadOriginatorGuid: 'GUID-Q',
      quotedRowId: 9,
      quotedFromMe: 0,
      quotedText: '被引用的原话',
      ...over,
    });
  }

  it('prefixes the prompt with the quote block (them author)', async () => {
    const h = makeHarness();
    h.feed([quoteRow()]);
    await h.run();
    expect(h.port.askCalls[0]!.prompt).toBe(
      '> 引用了对方之前发的消息：被引用的原话\n这条原话什么意思',
    );
  });

  it('labels our own earlier reply as the author', async () => {
    const h = makeHarness();
    h.feed([quoteRow({ quotedFromMe: 1 })]);
    await h.run();
    expect(h.port.askCalls[0]!.prompt).toBe(
      '> 引用了你之前发的消息：被引用的原话\n这条原话什么意思',
    );
  });

  it('degrades to the unavailable line when the quoted row was pruned', async () => {
    const h = makeHarness();
    h.feed([quoteRow({ quotedRowId: null, quotedText: null })]);
    await h.run();
    expect(h.port.askCalls[0]!.prompt).toBe('> 引用了一条已不可用的消息\n这条原话什么意思');
  });

  it('uses the quote block alone as the body for pure quote replies', async () => {
    const h = makeHarness();
    h.feed([quoteRow({ text: null, attributedBody: null })]);
    await h.run();
    expect(h.port.askCalls[0]!.prompt).toBe('> 引用了对方之前发的消息：被引用的原话');
  });

  it('feeds the quoted image first, then own images (fork 4α)', async () => {
    const qImg = { bytes: new Uint8Array([9]), mediaType: 'image/jpeg' as const, name: 'q.jpg' };
    const aImg = { bytes: new Uint8Array([7]), mediaType: 'image/png' as const, name: 'a.png' };
    const h = makeHarness(4, {
      media: mapMedia({
        '~/q.heic': { loaded: qImg },
        '~/a.png': { loaded: aImg },
      }),
    });
    h.feed([
      quoteRow({
        quotedText: null,
        quotedAttachmentPath: '~/q.heic',
        quotedAttachmentMime: 'image/heic',
        attachmentPath: '~/a.png',
        attachmentMime: 'image/png',
      }),
    ]);
    await h.run();
    // 块序：text（引用块+正文）→ 引用图 → 正文图（先因后果）
    expect(h.port.askCalls[0]!.prompt).toEqual([
      { type: 'text', text: '> 引用了对方之前发的消息：（一张图片）\n这条原话什么意思' },
      { type: 'image', bytes: new Uint8Array([9]), mediaType: 'image/jpeg', name: 'q.jpg' },
      { type: 'image', bytes: new Uint8Array([7]), mediaType: 'image/png', name: 'a.png' },
    ]);
  });

  it('keeps the quote block when the quoted image fails to load', async () => {
    const h = makeHarness(4, {
      media: mapMedia({ '~/q.heic': { skipped: { path: '~/q.heic', reason: 'read-failed' } } }),
    });
    h.feed([
      quoteRow({
        quotedText: null,
        quotedAttachmentPath: '~/q.heic',
        quotedAttachmentMime: 'image/heic',
      }),
    ]);
    await h.run();
    // 引用块 normalize 占位（一张图片）本身就是完整语义；图加载失败退回纯文本
    expect(h.port.askCalls[0]!.prompt).toBe(
      '> 引用了对方之前发的消息：（一张图片）\n这条原话什么意思',
    );
  });

  it('degrades to the quote text when media is not wired', async () => {
    const h = makeHarness(); // 不注入 media
    h.feed([quoteRow({ quotedAttachmentPath: '~/q.heic', quotedAttachmentMime: 'image/heic' })]);
    await h.run();
    expect(h.port.askCalls[0]!.prompt).toBe(
      '> 引用了对方之前发的消息：被引用的原话\n这条原话什么意思',
    );
  });
});

// ---------------------------------------------------------------------------
// 并发（M8 Step B：轮询永不等待处理；per-key 串行、异 key 并行；停机先排空）
// ---------------------------------------------------------------------------

function deferred(): { readonly promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** 让出 n 个宏任务：推进后台任务与轮询循环（不引入真 timer）。 */
async function flush(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>((r) => setImmediate(r));
}

const STRANGER_KEY = '+8613900000000';
const strangerRow = (text: string) =>
  makeRow({
    rowid: 6,
    guid: 'm6',
    text,
    ...{ handleText: STRANGER_KEY, chatGuid: `iMessage;-;${STRANGER_KEY}` },
  });
const BOTH = ['+8613800000000', STRANGER_KEY];

describe('pipeline · concurrency (M8 step B)', () => {
  it("does not let one conversation's long answer block another", async () => {
    const h = makeHarness();
    h.swapPolicy(BOTH);
    const gate = deferred();
    h.feed([R5({ text: '长问题' }), strangerRow('短问题')]);
    h.port.queueAsk({ chunks: ['长答'], gate: gate.promise });
    h.port.queueAsk({ chunks: ['短答'] });

    const run = h.run();
    await flush();
    // A 的 ask 还在等模型首字；B 已经完整回复；两条都已认领
    expect(h.sender.sent.map((s) => s.text)).toEqual(['短答']);
    expect(h.state().cursor).toBe(6);

    gate.resolve();
    expect(await run).toEqual({ reason: 'aborted', processed: 2 });
    expect(h.sender.sent.map((s) => s.text)).toEqual(['短答', '长答']);
  });

  it('processes messages from the same conversation strictly in order', async () => {
    const h = makeHarness();
    const gate = deferred();
    h.feed([R5({ text: '先问' }), makeRow({ rowid: 6, guid: 'm6', text: '后问' })]);
    h.port.queueAsk({ chunks: ['先答'], gate: gate.promise });
    h.port.queueAsk({ chunks: ['后答'] });

    const run = h.run();
    await flush();
    // 第一条还卡在模型：第二条已认领（cursor 推进）但 ask 尚未发出
    expect(h.state().cursor).toBe(6);
    expect(h.port.askCalls.map((a) => a.prompt)).toEqual(['先问']);

    gate.resolve();
    await run;
    expect(h.port.askCalls.map((a) => a.prompt)).toEqual(['先问', '后问']);
    expect(h.sender.sent.map((s) => s.text)).toEqual(['先答', '后答']);
  });

  it('keeps polling while a task is in flight (the loop never awaits processing)', async () => {
    const h = makeHarness();
    const gate = deferred();
    h.feed([R5()]);
    h.port.queueAsk({ chunks: ['答'], gate: gate.promise });

    const run = h.run();
    await flush();
    // 认领即推进；任务在途期间循环照常拉取（每次空批等一个轮询间隔）
    expect(h.state().cursor).toBe(5);
    expect(h.fetchCursors.length).toBeGreaterThan(3);
    expect(h.sleeps.filter((ms) => ms === 10).length).toBeGreaterThan(2);

    gate.resolve();
    expect(await run).toEqual({ reason: 'aborted', processed: 1 });
  });

  it('drains in-flight tasks before resolving on shutdown', async () => {
    // 媒体加载不可中断：用它制造「停机时仍在途」的任务（ask 会被 abort 掐断，
    // media.load 不会）——run 必须等它落地才 resolve
    const gate = deferred();
    const h = makeHarness(4, {
      media: {
        load: async () => {
          await gate.promise;
          return { loaded: [], skipped: [] };
        },
      },
    });
    h.feed([
      makeRow({
        rowid: 5,
        guid: 'G-IMG',
        text: '看这张图',
        attachmentPath: '~/a.heic',
        attachmentMime: 'image/heic',
        attachmentName: 'a.heic',
        attachmentBytes: 100,
      }),
    ]);
    const controller = new AbortController();
    const run = h.run({ signal: controller.signal, onIdle: undefined });
    await flush();
    controller.abort(new Error('shutdown'));
    await flush();
    let settled = false;
    void run.then(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false); // 仍在途：不许提前 resolve

    gate.resolve();
    // 放行后 ask 带着已 abort 的信号立即失败 → 半途而废不计处理数
    expect(await run).toEqual({ reason: 'aborted', processed: 0 });
  });

  it('stops the whole channel when a background task hits a permission error', async () => {
    const h = makeHarness();
    h.swapPolicy(BOTH);
    const gate = deferred();
    h.feed([R5({ text: 'A' }), strangerRow('B')]);
    h.port.queueAsk({ chunks: ['答A'], gate: gate.promise });
    h.port.queueAsk({ chunks: ['答B'] });
    h.sender.failTextAt(0, permissionErr());

    const result = await h.run();

    // B 的发送撞权限 → 停机：A 的在途 ask 被一并收掉，不计处理数
    expect(result).toEqual({ reason: 'permission-stopped', processed: 1 });
    expect(h.logLines).toContainEqual(
      expect.objectContaining({ level: 'error', event: 'pipeline.permission-stopped' }),
    );
    gate.resolve();
  });

  it('counts tasks finished before shutdown and ignores the ones still in flight', async () => {
    const h = makeHarness();
    h.swapPolicy(BOTH);
    const gate = deferred();
    const controller = new AbortController();
    h.feed([R5({ text: 'A' }), strangerRow('B')]);
    h.port.queueAsk({ chunks: ['答A'], gate: gate.promise });
    h.port.queueAsk({ chunks: ['答B'] });

    const run = h.run({ signal: controller.signal });
    await flush();
    expect(h.sender.sent.map((s) => s.text)).toEqual(['答B']);
    controller.abort(new Error('shutdown'));

    // B 完整走完计 1；A 半途而废不计
    expect(await run).toEqual({ reason: 'aborted', processed: 1 });
    gate.resolve();
  });

  it('runs without an external signal (internal only) and still stops on fetch-exhausted', async () => {
    const h = makeHarness();
    for (let i = 0; i < 10; i++) h.feedFetchError(new Error('db gone'));

    const result = await h.run({ signal: undefined, onIdle: undefined });

    expect(result).toEqual({ reason: 'fetch-exhausted', processed: 0 });
  });
});

// ---------------------------------------------------------------------------
// 命令（M8 Step B：/stop /help /status 内联即时；未知名回执；locked 过渡）
// gate 先于命令；命令同样走 claim；命令消息永不进 AI
// ---------------------------------------------------------------------------

const ME = '+8613800000000';
const STOPPED = '已停止';
const cmd = (rowid: number, text: string) => makeRow({ rowid, guid: `m${rowid}`, text });

describe('pipeline · inline commands (M8 step B)', () => {
  it('answers /Help inline with the catalog text and never asks the AI', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/Help')]); // 大写 H：iOS 自动大写

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 1 });
    expect(h.sender.sent).toEqual([{ kind: 'system', address: ME, text: renderHelp(makeT('zh')) }]);
    expect(h.port.askCalls).toHaveLength(0);
    expect(h.state()).toMatchObject({ cursor: 5, seenIds: ['m5'] }); // 命令同样走 claim
    expect(fieldsOf(h, 'command.received')).toMatchObject({ name: 'help', key: ME });
    expect(typeof fieldsOf(h, 'command.done')?.['ms']).toBe('number');
  });

  it('renders inline receipts in the hot-swapped locale', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/help')], () => h.swapLocale('en'));

    await h.run();

    expect(h.sender.sent).toEqual([{ kind: 'system', address: ME, text: renderHelp(makeT('en')) }]);
  });

  it('answers /status inline with exactly three lines', async () => {
    const h = makeHarness(4, {
      commandStatus: async () => ({ model: 'deepseek-chat', preset: 'dafeiyu' }),
    });
    h.swapReplyStyle({ chunked: false, maxChunks: 8, delayFactor: 1 });
    h.feed([cmd(5, '你好')]);
    h.port.queueAsk({ chunks: ['嗨'] });
    // 一次拉取失败 = 退避让出一拍：m5 的任务（纯微任务）在此期间跑完
    h.feedFetchError(new Error('yield one tick'));
    h.feed([cmd(6, '/status')]);

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 2 });
    const status = h.sender.sent.find((s) => s.kind === 'system')!;
    const lines = status.text.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^通道：正常（\d{2}:\d{2} 启动，已处理 1 条）$/);
    expect(lines[1]).toBe('模型：deepseek-chat');
    expect(lines[2]).toBe('人设：dafeiyu');
  });

  it("renders '-' for model and preset when the host exposes no status source", async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/status')]);

    await h.run();

    expect(h.sender.sent[0]?.text.split('\n').slice(1)).toEqual(['模型：-', '人设：-']);
  });

  it('survives a throwing status source and still answers /status', async () => {
    const h = makeHarness(4, {
      commandStatus: async () => {
        throw new Error('host service gone');
      },
    });
    h.feed([cmd(5, '/status'), cmd(6, '在吗')]);
    h.port.queueAsk({ chunks: ['在'] });

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 2 });
    expect(h.sender.sent[0]?.text.split('\n').slice(1)).toEqual(['模型：-', '人设：-']);
    expect(h.logLines).toContainEqual(
      expect.objectContaining({ level: 'warn', event: 'command.status-unavailable' }),
    );
  });

  it('answers an unknown slash command with the unknown-command receipt, not the AI', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/xyz')]);

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 1 });
    expect(h.sender.sent).toEqual([{ kind: 'system', address: ME, text: '不认识的命令：/xyz' }]);
    expect(h.port.askCalls).toHaveLength(0);
  });

  it('never writes an unknown command name into the log (privacy)', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/mysecrettoken')]);

    await h.run();

    expect(h.sender.sent[0]?.text).toBe('不认识的命令：/mysecrettoken'); // 回执给本人
    expect(JSON.stringify(h.logLines)).not.toContain('mysecrettoken'); // 日志只记 unknown
    expect(fieldsOf(h, 'command.received')).toMatchObject({ name: 'unknown', key: ME });
  });

  it('ignores commands from non-allowlisted senders (gate runs before dispatch)', async () => {
    const h = makeHarness();
    h.feed([
      makeRow({
        rowid: 5,
        guid: 'm5',
        text: '/help',
        ...{ handleText: STRANGER_KEY, chatGuid: `iMessage;-;${STRANGER_KEY}` },
      }),
    ]);

    const result = await h.run();

    expect(result.processed).toBe(0);
    expect(h.sender.sent).toHaveLength(0);
    expect(h.port.askCalls).toHaveLength(0);
    expect(fieldsOf(h, 'pipeline.message-skipped')).toMatchObject({ reason: 'not-allowlisted' });
    expect(h.logLines.some((l) => l.event === 'command.received')).toBe(false);
  });

  it('sends command-looking text with attachments to the AI (attachments are never intercepted)', async () => {
    const h = makeHarness();
    h.feed([
      makeRow({
        rowid: 5,
        guid: 'm5',
        text: '/new',
        attachmentPath: '~/a.heic',
        attachmentMime: 'image/heic',
        attachmentName: 'a.heic',
        attachmentBytes: 100,
      }),
      makeRow({
        rowid: 6,
        guid: 'm6',
        text: '/status',
        threadOriginatorGuid: 'GUID-Q',
        quotedRowId: 9,
        quotedFromMe: 0,
        quotedText: '被引用的原话',
        quotedAttachmentPath: '~/q.heic',
        quotedAttachmentMime: 'image/heic',
      }),
    ]);
    h.port.queueAsk({ chunks: ['看到了图'] });
    h.port.queueAsk({ chunks: ['看到了引用'] });

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 2 });
    // 未装 media：文本回退 = 原文；两条都进了 AI，没有任何命令回执
    expect(h.port.askCalls.map((a) => a.prompt)).toEqual([
      '/new',
      '> 引用了对方之前发的消息：被引用的原话\n/status',
    ]);
    expect(h.sender.sent.filter((s) => s.kind === 'system')).toHaveLength(0);
  });

  it('swallows a failed inline receipt and keeps polling', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/help'), cmd(6, '在吗')]);
    h.port.queueAsk({ chunks: ['在'] });
    h.sender.failNextSystem(new Error('osascript died'));

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 2 });
    expect(h.logLines).toContainEqual(
      expect.objectContaining({ level: 'warn', event: 'command.receipt-failed' }),
    );
    expect(h.sender.sent).toEqual([{ kind: 'text', address: ME, text: '在' }]);
  });

  it('stops the channel when an inline receipt hits a permission error', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/help')]);
    h.sender.failNextSystem(permissionErr());

    const result = await h.run();

    expect(result).toEqual({ reason: 'permission-stopped', processed: 1 });
    expect(h.state()).toMatchObject({ cursor: 5, seenIds: ['m5'] });
  });
});

describe('pipeline · /stop (M8 step B)', () => {
  it('aborts an in-flight ask and acknowledges with "stopped" (never re-asked)', async () => {
    const h = makeHarness();
    const gate = deferred();
    h.feed([cmd(5, '长问题')]);
    h.port.queueAsk({ chunks: ['长答'], gate: gate.promise });
    const run = h.run();
    await flush();
    expect(h.port.askCalls).toHaveLength(1);

    h.feed([cmd(6, '/Stop')]);
    await flush();
    expect(h.sender.sent).toEqual([{ kind: 'system', address: ME, text: STOPPED }]);
    expect(fieldsOf(h, 'pipeline.message-cancelled')).toMatchObject({
      guid: 'm5',
      key: ME,
      phase: 'ask',
    });

    gate.resolve();
    // 被叫停的那条算处理完（用户自己叫停）；不重问、不通知
    expect(await run).toEqual({ reason: 'aborted', processed: 2 });
    expect(h.port.askCalls).toHaveLength(1);
    expect(h.logLines.filter((l) => l.event === 'pipeline.ask-start')).toHaveLength(1);
    expect(h.logLines.some((l) => l.event === 'pipeline.retry-exhausted')).toBe(false);
    expect(h.sender.sent.filter((s) => s.kind === 'text')).toHaveLength(0);
  });

  it('lets a reply that is already going out finish ("already going out")', async () => {
    const h = makeHarness();
    const gate = deferred();
    h.feed([cmd(5, '问')]);
    h.port.queueAsk({ chunks: ['答'] });
    h.sender.holdTextAt(0, gate.promise); // sendText 在途：osascript 还没返回
    const run = h.run();
    await flush();
    expect(h.sender.sent).toHaveLength(0);

    h.feed([cmd(6, '/stop')]);
    await flush();
    expect(h.sender.sent).toEqual([{ kind: 'system', address: ME, text: '回复已经在发了' }]);

    gate.resolve();
    expect(await run).toEqual({ reason: 'aborted', processed: 2 });
    expect(h.sender.sent.filter((s) => s.kind === 'text')).toEqual([
      { kind: 'text', address: ME, text: '答' },
    ]);
    expect(h.logLines.some((l) => l.event === 'pipeline.message-cancelled')).toBe(false);
  });

  it('answers "nothing is running" when the conversation has no task', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/stop')]);

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 1 });
    expect(h.sender.sent).toEqual([{ kind: 'system', address: ME, text: '没有在跑的任务' }]);
    expect(h.port.askCalls).toHaveLength(0);
  });

  it('targets the head of the queue: the running answer is cancelled, the queued one proceeds', async () => {
    const h = makeHarness();
    const gate = deferred();
    h.feed([cmd(5, '先问'), cmd(6, '后问')]);
    h.port.queueAsk({ chunks: ['先答'], gate: gate.promise });
    h.port.queueAsk({ chunks: ['后答'] });
    const run = h.run();
    await flush();
    expect(h.port.askCalls.map((a) => a.prompt)).toEqual(['先问']); // 后问在排队

    h.feed([cmd(7, '/stop')]);
    await flush();
    expect(h.sender.sent.filter((s) => s.kind === 'system')).toEqual([
      { kind: 'system', address: ME, text: STOPPED },
    ]);

    // 队首被取消后锁即释放：排队的「后问」不用等 gate 就接着回答
    gate.resolve();
    await run;
    expect(h.port.askCalls.map((a) => a.prompt)).toEqual(['先问', '后问']);
    expect(h.sender.sent.filter((s) => s.kind === 'text').map((s) => s.text)).toEqual(['后答']);
    expect(fieldsOf(h, 'pipeline.message-cancelled')).toMatchObject({ guid: 'm5' });
  });

  it('cancels the head task even before it starts (same batch as /stop)', async () => {
    const h = makeHarness();
    // 同一批：两条问题入队后 /stop 才被处理——此时队首任务尚未启动（phase queued）
    h.feed([cmd(5, '先问'), cmd(6, '后问'), cmd(7, '/stop')]);

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 3 });
    expect(h.port.askCalls.map((a) => a.prompt)).toEqual(['后问']); // 先问没问就停了
    expect(h.sender.sent.map((s) => s.text)).toEqual([STOPPED, '(fake)']);
    expect(fieldsOf(h, 'pipeline.message-cancelled')).toMatchObject({ guid: 'm5' });
  });

  it('cancels a task waiting between retries: no re-ask, no notification', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '问')]);
    h.port.queueAsk({ chunks: [], failWith: new Error('dsh flaky') });
    // 确定性交错：任务进入重试间隙（打出 message-failed 后的第一次 sleep）时
    // 才放出 /stop，并把这次间隙挂起到 /stop 处理完为止
    const hold = deferred();
    let injected = false;
    const run = h.run({
      sleep: async (ms, sig) => {
        h.sleeps.push(ms);
        if (!injected && h.logLines.some((l) => l.event === 'pipeline.message-failed')) {
          injected = true;
          h.feed([cmd(6, '/stop')]);
          await hold.promise;
        }
        if (sig?.aborted) throw sig.reason ?? new Error('aborted');
        await new Promise<void>((r) => setImmediate(r));
        if (sig?.aborted) throw sig.reason ?? new Error('aborted');
      },
    });
    await flush();
    expect(injected).toBe(true);
    expect(h.sender.sent).toEqual([{ kind: 'system', address: ME, text: STOPPED }]);

    hold.resolve();
    expect(await run).toEqual({ reason: 'aborted', processed: 2 });
    expect(h.port.askCalls).toHaveLength(1); // 第一次失败后不再重问
    expect(h.logLines.some((l) => l.event === 'pipeline.retry-exhausted')).toBe(false);
    expect(h.sender.sent).toHaveLength(1); // 没有「稍后再问」通知
    expect(fieldsOf(h, 'pipeline.message-cancelled')).toMatchObject({ guid: 'm5' });
  });
});

describe('pipeline · command receipts under failure and shutdown (M8 step B)', () => {
  it('swallows a failed not-ready receipt for a locked command', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/new')]);
    h.sender.failNextSystem(new Error('osascript died'));

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 1 });
    expect(h.logLines).toContainEqual(
      expect.objectContaining({ level: 'warn', event: 'command.receipt-failed' }),
    );
    expect(h.port.askCalls).toHaveLength(0);
  });

  it('stops the channel when a locked command receipt hits a permission error', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/compact')]);
    h.sender.failNextSystem(permissionErr());

    const result = await h.run();

    expect(result).toEqual({ reason: 'permission-stopped', processed: 1 });
  });

  it('stops claiming the rest of the batch when shutdown lands during an inline receipt', async () => {
    const h = makeHarness();
    const gate = deferred();
    const controller = new AbortController();
    h.feed([cmd(5, '/help'), cmd(6, '在吗')]); // 在吗 排在回执之后，尚未认领
    h.sender.holdSystemAt(0, gate.promise);
    const run = h.run({ signal: controller.signal });
    await flush();
    controller.abort(new Error('shutdown'));
    gate.resolve();

    // 回执之后才发现停机：本批余下行不认领（重启后照常处理），不计处理数
    expect(await run).toEqual({ reason: 'aborted', processed: 1 });
    expect(h.state()).toMatchObject({ cursor: 5, seenIds: ['m5'] });
    expect(h.port.askCalls).toHaveLength(0);
  });

  it('reports permission-stopped when a background task loses permission while an inline receipt is in flight', async () => {
    const h = makeHarness();
    const gate = deferred();
    h.feed([cmd(5, '问'), cmd(6, '/help')]);
    h.sender.failTextAt(0, permissionErr()); // 问 的回复发不出去 → 后台任务停机
    h.sender.holdSystemAt(0, gate.promise); // /help 回执在途
    const run = h.run();
    await flush();
    gate.resolve();

    // 回执放行后循环看到内部停机：以 permission-stopped 收尾，两条都算处理完
    expect(await run).toEqual({ reason: 'permission-stopped', processed: 2 });
    expect(h.sender.sent).toEqual([{ kind: 'system', address: ME, text: renderHelp(makeT('zh')) }]);
  });
});

// ---------------------------------------------------------------------------
// M8 Step C · /new /compact 真实执行（locked：等在途回答发完再动手）
// ---------------------------------------------------------------------------

const NEW_DONE = '已开启新会话（旧会话已归档）';
const NEW_FAILED = '开新会话失败，稍后再试';
const systemTexts = (h: Harness) =>
  h.sender.sent.flatMap((s) => (s.kind === 'system' ? [s.text] : []));

describe('pipeline · /new (M8 step C)', () => {
  it('archives the current session, binds a fresh one and acknowledges; later messages use it', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '你好'), cmd(6, '/new'), cmd(7, '再见')]);
    h.port.queueAsk({ chunks: ['你也好'] });
    h.port.queueAsk({ chunks: ['再见'] });

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 3 });
    expect(h.port.archiveCalls).toEqual([asSessionId('dsh-1')]);
    expect(h.port.askCalls.map((a) => a.sessionId)).toEqual(['dsh-1', 'dsh-2']);
    expect(systemTexts(h)).toEqual([NEW_DONE]);
    expect(fieldsOf(h, 'command.done')).toMatchObject({ name: 'new' });
  });

  it('reports failure and keeps the binding when archiving fails', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '你好'), cmd(6, '/new'), cmd(7, '还在吗')]);
    h.port.queueAsk({ chunks: ['在'] });
    h.port.queueAsk({ chunks: ['在的'] });
    h.port.failNextArchive(new Error('disk full'));

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 3 });
    expect(systemTexts(h)).toEqual([NEW_FAILED]);
    expect(fieldsOf(h, 'command.failed')).toMatchObject({ name: 'new', error: 'disk full' });
    // 归档没成功：绑定未动，后续消息仍进原会话
    expect(h.port.askCalls.map((a) => a.sessionId)).toEqual(['dsh-1', 'dsh-1']);
  });

  it('reports failure when the new session cannot be created; the archived binding rebinds lazily', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '你好'), cmd(6, '/new'), cmd(7, '还在吗')]);
    // 上膛时机 = 首条消息回答完（dsh-1 已建、/new 尚未开始；非空批后循环
    // 立刻拉下一批，所以不能用 beforeFetch 钩子）
    h.port.queueAsk({
      chunks: ['在'],
      onEnd: () => h.port.failNextCreate(new Error('host down')),
    });
    h.port.queueAsk({ chunks: ['在的'] });

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 3 });
    expect(systemTexts(h)).toEqual([NEW_FAILED, SWITCHED_TEXT]);
    expect(h.port.askCalls.map((a) => a.sessionId)).toEqual(['dsh-1', 'dsh-2']);
  });
});

describe('pipeline · /compact (M8 step C)', () => {
  it('compacts the bound session and acknowledges with the count and token estimate', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '你好'), cmd(6, '/compact')]);
    h.port.queueAsk({ chunks: ['你好'] });
    h.port.queueCompact({ outcome: { kind: 'done', seqs: 3, tokens: 1234 } });

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 2 });
    expect(h.port.compactCalls).toEqual([asSessionId('dsh-1')]);
    expect(systemTexts(h)).toEqual(['已压缩 3 条较早消息（约 1234 tokens）']);
    expect(fieldsOf(h, 'command.compact-done')).toMatchObject({ seqs: 3, tokens: 1234 });
  });

  it('answers nothing to compact when the conversation has no history', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/compact')]);

    await h.run();

    expect(systemTexts(h)).toEqual(['没有可压缩的内容']);
    expect(h.port.compactCalls).toEqual([asSessionId('dsh-1')]);
  });

  it('maps busy, failed and unsupported outcomes to their receipts', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/compact'), cmd(6, '/compact'), cmd(7, '/compact')]);
    h.port.queueCompact({ outcome: { kind: 'busy' } });
    h.port.queueCompact({ outcome: { kind: 'failed', code: 'summary' } });
    h.port.queueCompact({ outcome: { kind: 'unsupported' } });

    await h.run();

    expect(systemTexts(h)).toEqual(['正忙，稍后再试', '压缩失败，稍后再试', '当前宿主不支持压缩']);
    // busy 与失败 code 都留痕（busy 不算失败回执，但排查「为什么没压」要看它）
    expect(h.logLines.filter((l) => l.event === 'command.compact-failed')).toEqual([
      { level: 'warn', event: 'command.compact-failed', fields: { key: ME, code: 'busy' } },
      { level: 'warn', event: 'command.compact-failed', fields: { key: ME, code: 'summary' } },
    ]);
  });

  it('reports an unexpected failure and keeps polling', async () => {
    const h = makeHarness();
    h.feed([cmd(5, '/compact'), cmd(6, '在吗')]);
    h.port.queueCompact({ failWith: new Error('boom') });
    h.port.queueAsk({ chunks: ['在'] });

    const result = await h.run();

    expect(result).toEqual({ reason: 'aborted', processed: 2 });
    expect(systemTexts(h)).toEqual(['压缩失败，稍后再试']);
    expect(fieldsOf(h, 'command.failed')).toMatchObject({ name: 'compact', error: 'boom' });
  });

  it('drains without a receipt when shutdown lands during an in-flight compaction', async () => {
    const h = makeHarness();
    const gate = deferred();
    const controller = new AbortController();
    h.feed([cmd(5, '/compact')]);
    h.port.queueCompact({ gate: gate.promise });
    const run = h.run({ signal: controller.signal });
    await flush();
    expect(h.port.compactCalls).toHaveLength(1);

    controller.abort(new Error('shutdown'));
    gate.resolve();

    // ask 阶段在途被停机打断：不计处理数、不发回执；重启后 /compact 照常处理
    expect(await run).toEqual({ reason: 'aborted', processed: 0 });
    expect(systemTexts(h)).toEqual([]);
    expect(h.logLines.some((l) => l.event === 'command.failed')).toBe(false);
  });

  it('lets /stop cancel an in-flight compaction', async () => {
    const h = makeHarness();
    const gate = deferred();
    h.feed([cmd(5, '/compact'), cmd(6, '/stop')]);
    h.port.queueCompact({ gate: gate.promise });
    const run = h.run();
    await flush();

    gate.resolve();
    expect(await run).toEqual({ reason: 'aborted', processed: 2 });

    expect(systemTexts(h)).toEqual(['已停止']);
    expect(fieldsOf(h, 'pipeline.message-cancelled')).toMatchObject({ phase: 'ask' });
    expect(h.logLines.some((l) => l.event === 'command.compact-done')).toBe(false);
  });
});

describe('pipeline · /status preset display name (M8 step C)', () => {
  it('awaits the async snapshot (preset name comes from an async resolve)', async () => {
    const h = makeHarness(4, {
      commandStatus: async () => ({ model: 'deepseek/chat', preset: '达菲鱼' }),
    });
    h.feed([cmd(5, '/status')]);

    await h.run();

    const [clock, ...rest] = systemTexts(h)[0]?.split('\n') ?? [];
    expect(clock).toMatch(/^通道：正常（\d{2}:\d{2} 启动，已处理 0 条）$/);
    expect(rest).toEqual(['模型：deepseek/chat', '人设：达菲鱼']);
  });
});

describe('pipeline · companion hooks (M9 step B)', () => {
  it('notifies onUserMessage per claimed message: commands flagged, plain messages not', async () => {
    const seen: Array<{ key: string; command: boolean }> = [];
    const h = makeHarness(6, {
      onUserMessage: (key, options) => seen.push({ key, command: options.command }),
    });
    h.feed([R5({ text: '在吗' }), makeRow({ rowid: 6, guid: 'm6', text: '/status' })]);

    await h.run();

    // 命令消息（含 /status 回执路径）command=true：companion 不重置安静钟
    expect(seen).toEqual([
      { key: '+8613800000000', command: false },
      { key: '+8613800000000', command: true },
    ]);
  });

  it('does not call onUserMessage for skipped (non-allowlisted) rows', async () => {
    const seen: Array<{ key: string; command: boolean }> = [];
    const h = makeHarness(5, {
      onUserMessage: (key, options) => seen.push({ key, command: options.command }),
    });
    h.feed([
      R5({
        text: '陌生人',
        handleText: '+8613900000000',
        chatGuid: 'iMessage;-;+8613900000000',
      }),
    ]);

    await h.run();

    expect(seen).toEqual([]);
  });

  it('signals busy transitions around the per-key task lifetime', async () => {
    const busyLog: Array<{ key: string; busy: boolean }> = [];
    const h = makeHarness(6, {
      onBusyChange: (key, busy) => busyLog.push({ key, busy }),
    });
    // 同 key 两条：入队两次（0→1 只通知一次 true），串行完成后一次 false
    h.feed([R5({ text: '在吗' }), makeRow({ rowid: 6, guid: 'm6', text: '还在吗' })]);
    h.port.queueAsk({ chunks: ['你好'] });
    h.port.queueAsk({ chunks: ['在'] });

    await h.run();

    // 算式：两次入队（0→1、1→2）只有首次通知 true；两次终态只有末次（1→0）通知 false
    expect(busyLog).toEqual([
      { key: '+8613800000000', busy: true },
      { key: '+8613800000000', busy: false },
    ]);
  });

  it('inline command receipts do not mark the key busy', async () => {
    const busyLog: Array<{ key: string; busy: boolean }> = [];
    const h = makeHarness(5, {
      onBusyChange: (key, busy) => busyLog.push({ key, busy }),
    });
    h.feed([R5({ text: '/status' })]);

    await h.run();

    // /status 是内联回执：不入 per-key 队列，busy 信号全程不触发
    expect(busyLog).toEqual([]);
  });
});

describe('pipeline · /status companion line (M9 step B)', () => {
  it('appends the companion line for the asking key when provided', async () => {
    const h = makeHarness(5, {
      companionLine: (key) => `主动：开（${key}）`,
    });
    h.feed([cmd(5, '/status')]);

    await h.run();

    const lines = systemTexts(h)[0]?.split('\n') ?? [];
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe('主动：开（+8613800000000）');
  });

  it('keeps the three-line receipt when companionLine is not injected', async () => {
    const h = makeHarness(5);
    h.feed([cmd(5, '/status')]);

    await h.run();

    const lines = systemTexts(h)[0]?.split('\n') ?? [];
    expect(lines).toHaveLength(3);
  });
});
