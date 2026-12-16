// companion controller：per-key timer 生命周期 + wake 执行流 + 持久化
// （M9 Step B，docs/proactive-care/plan.md）。语义搬运 dsh-im
// companion-controller.mjs 并 per-key 化（多目标模型：B 的冷落不影响 A）。
//
// 关键定案：
// - 分叉②α busy 检查：decision 通过后查 pipeline 在途，忙则本次放弃重排；
// - forced（分叉⑦ triggerNow）：花不计数、不记 pending、不改 warmth，
//   绕 deep-quiet/cap/quiet 窗，但 disabled 与 busy 仍拦；
// - SKIP 也花日配额（她醒了但选择沉默 = 一次尝试，防 SKIP 循环刷）；
// - 命令消息不重置安静钟（0e8b2969，command=true 短路）；
// - 全局单飞（一次一个 wake 在途）：per-key timer 独立、执行互斥，
//   triggerNow 撞上在途 → busy。
//
// 纯逻辑零真 IO：timer/时钟/随机/ask/deliver/busy/持久化全注入。

import type { CompanionConfig } from '@/core/companion/config';
import { companionConfigDiff, normalizeCompanionConfig } from '@/core/companion/config';
import type { Mood } from '@/core/companion/mood';
import { nextMood } from '@/core/companion/mood';
import { buildWakePrompt, isSkipReply, pickMotive, phaseOf } from '@/core/companion/motives';
import {
  evaluateWake,
  isNight,
  pickDelay,
  remainingToday,
  recordWake,
} from '@/core/companion/scheduler';
import type { DailyCounters } from '@/core/companion/scheduler';
import type { ConversationState, CompanionState } from '@/core/companion/state';
import { createConversationState, normalizeCompanionState } from '@/core/companion/state';

/** 有会话绑定的调度目标（装配层来自绑定表；必有 sessionId）。 */
export interface CompanionTarget {
  readonly conversationKey: string;
  readonly sessionId: string;
}

/** triggerNow / 一次 wake 的结果（设置页回执与日志 reason 的单一来源）。 */
export interface TriggerResult {
  readonly delivered: boolean;
  readonly reason: string;
  readonly motive?: string;
}

/** /status 第四行的结构化数据（文案拼装归 i18n/装配层）。 */
export interface CompanionStatusLine {
  readonly enabled: boolean;
  /** 该 key 的下次唤醒（epoch ms；null = 未安排/关闭）。 */
  readonly nextWakeAt: number | null;
  readonly remaining: {
    readonly cap: number;
    readonly used: number;
    readonly remaining: number;
    readonly night: boolean;
  };
}

export interface CompanionDeps {
  /** 初始配置（宽松输入；updateConfig 在其上合并）。 */
  readonly config?: unknown;
  /** 持久化读（companion.json 原始内容；防御式归一化在读侧）。 */
  readonly loadState: () => unknown;
  /** 持久化写（原子写归装配层 store）。 */
  readonly saveState: (state: CompanionState) => void;
  /** 有会话绑定的目标（快照；新绑定经 attach 进入调度）。 */
  readonly targets: () => readonly CompanionTarget[];
  /** 一次唤醒的 ask 段（route 校验/collector.open/流收口归装配层闭包）；
   *  返回模型回复文本；抛错 = ask 失败（不算冷落）。 */
  readonly ask: (key: string, prompt: string, signal: AbortSignal) => Promise<string>;
  /** 一次唤醒的送达段（拟人分段 + 附件交付，sessionId 用于 collector take）；
   *  抛错 = deliver 失败。 */
  readonly deliver: (
    key: string,
    sessionId: string,
    text: string,
    signal: AbortSignal,
  ) => Promise<void>;
  /** 该 key 是否有管线任务在途（分叉②α）。 */
  readonly busy: (key: string) => boolean;
  readonly log?: Pick<Logger, 'info' | 'warn' | 'error'>;
  readonly now?: () => number;
  readonly random?: () => number;
  /** 排程原语（默认 node setTimeout unref；测试注入 fake）。 */
  readonly setTimer?: (ms: number, fn: () => void) => () => void;
}

/** Logger 最小面（避免 core 依赖 host 日志实现）。 */
interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

function defaultSetTimer(): (ms: number, fn: () => void) => () => void {
  return (ms, fn) => {
    const handle = setTimeout(fn, ms);
    (handle as { unref?(): void }).unref?.();
    return () => clearTimeout(handle);
  };
}

/**
 * 一次 wake 完成后的 entry 纯函数（dsh-im entryAfterWake 同款语义）：
 * - 自然 wake 花日配额、记 lastWakeAt；
 * - skipped（SKIP）不记 pending/衰减；
 * - delivered（非 forced）另记 pendingSince + mood('ignored')；
 * - forced 全中性：配额/情绪/待复状态一律不动。
 */
export function entryAfterWake(
  entry: ConversationState,
  outcome: {
    readonly at: number;
    readonly forced: boolean;
    readonly skipped: boolean;
    readonly night: boolean;
    readonly decay: boolean;
  },
): ConversationState {
  const counters: DailyCounters = outcome.forced
    ? entry.counters
    : recordWake(entry.counters, new Date(outcome.at), { night: outcome.night });
  const base: ConversationState = { ...entry, counters, lastWakeAt: outcome.at };
  if (outcome.skipped) return base;
  return {
    ...base,
    lastDeliveredAt: outcome.at,
    ...(outcome.forced
      ? {}
      : {
          pendingSince: outcome.at,
          mood: nextMood(entry.mood, 'ignored', { decay: outcome.decay }),
        }),
  };
}

export function createCompanionController(deps: CompanionDeps): {
  start(): void;
  stop(): void;
  /** 新绑定进入调度（onSessionCreated 链路）。 */
  attach(key: string): void;
  noteUserMessage(key: string, options?: { command?: boolean }): void;
  updateConfig(patch: unknown): void;
  triggerNow(key: string): Promise<TriggerResult>;
  statusLine(key: string): CompanionStatusLine;
  /** 当前开关（started 日志零磁盘读；M9）。 */
  isEnabled(): boolean;
} {
  let config: CompanionConfig = normalizeCompanionConfig(deps.config);
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const setTimer = deps.setTimer ?? defaultSetTimer();
  const log = deps.log;
  let running = false;
  let waking = false;
  const timers = new Map<string, () => void>();
  // 顶层中止：stop() 掐在途 ask/deliver
  const lifecycle = new AbortController();

  const persist = (): CompanionState => normalizeCompanionState(deps.loadState());
  const commit = (state: CompanionState): void => {
    deps.saveState(state);
  };

  const entryOf = (state: CompanionState, key: string): ConversationState =>
    state.conversations[key] ?? createConversationState(now());

  const writeEntry = (
    key: string,
    update: (entry: ConversationState) => ConversationState,
  ): void => {
    const state = persist();
    commit({ conversations: { ...state.conversations, [key]: update(entryOf(state, key)) } });
  };

  /** 排一个 key 的下次唤醒（覆盖旧 timer）。 */
  const arm = (key: string): void => {
    timers.get(key)?.();
    timers.delete(key);
    if (!running || !config.enabled) return;
    const at = now();
    const entry = entryOf(persist(), key);
    const delay = pickDelay(at, { config, mood: entry.mood, random });
    const nextWakeAt = at + delay;
    writeEntry(key, (current) => ({ ...current, nextWakeAt }));
    const cancel = setTimer(delay, () => {
      timers.delete(key);
      void wake(key, { forced: false });
    });
    timers.set(key, cancel);
    log?.info('companion.armed', { key, delayMs: delay, night: isNight(at, config) });
  };

  const armAll = (): void => {
    const keys = new Set(deps.targets().map((target) => target.conversationKey));
    for (const key of keys) arm(key);
    // 清掉已无绑定的残留 timer（/new 归档不换 key；防御深度）。
    // 无绑定时不排轮询：attach（onSessionCreated）是进入调度的事件源。
    for (const key of [...timers.keys()]) {
      if (!keys.has(key)) {
        timers.get(key)?.();
        timers.delete(key);
      }
    }
  };

  const disarmAll = (): void => {
    for (const cancel of timers.values()) cancel();
    timers.clear();
  };

  const wake = async (
    key: string,
    options: { readonly forced: boolean },
  ): Promise<TriggerResult> => {
    if (!running) return { delivered: false, reason: 'disabled' };
    if (waking) {
      // 单飞撞车（另一 key 的 wake 在途）：非 forced 必须重排——timer 回调已把自己删了，
      // 此处不 arm 会永久丢掉该 key 的调度（多 key 产品形态下必现）
      log?.info('companion.wake-skipped', { key, reason: 'busy', forced: options.forced });
      if (!options.forced) arm(key);
      return { delivered: false, reason: 'busy' };
    }
    waking = true;
    const forced = options.forced;
    try {
      const target = deps.targets().find((candidate) => candidate.conversationKey === key);
      if (target === undefined) {
        // 绑定已消失（解绑/归档后 timer 迟到触发）：重排，不入 ask
        log?.info('companion.wake-skipped', { key, reason: 'no-target', forced });
        if (!forced) arm(key);
        return { delivered: false, reason: 'no-target' };
      }
      const at = now();
      const state = persist();
      const entry = entryOf(state, key);
      const decision = evaluateWake({
        now: at,
        config,
        mood: entry.mood,
        counters: entry.counters,
        lastUserAt: entry.lastUserAt,
        // forced 是操作者的明确请求：cooled-down 地板也用必过抽样绕开
        random: forced ? () => 0 : random,
        forced,
      });
      if (!decision.allowed) {
        log?.info('companion.wake-skipped', { key, reason: decision.reason, forced });
        if (!forced) arm(key);
        return { delivered: false, reason: decision.reason };
      }
      // 分叉②α：管线在该 key 上有在途任务（含用户消息刚 claim）→ 让路
      if (deps.busy(key)) {
        log?.info('companion.wake-skipped', { key, reason: 'busy', forced });
        if (!forced) arm(key);
        return { delivered: false, reason: 'busy' };
      }
      const motive = pickMotive(at, { random, allowImages: config.allowImages });
      const prompt = buildWakePrompt({
        motive,
        now: at,
        lastUserAt: entry.lastUserAt,
        warmth: entry.mood.warmth,
        allowImages: config.allowImages,
      });
      log?.info('companion.wake', {
        key,
        sessionId: target.sessionId,
        motive: motive.id,
        phase: phaseOf(at).id,
        warmth: entry.mood.warmth,
        forced,
      });
      let reply: string;
      try {
        reply = await deps.ask(key, prompt, lifecycle.signal);
      } catch (err) {
        // 帜降：stop 掐的在途轮次是生命周期事件，不是故障
        if (lifecycle.signal.aborted) {
          log?.info('companion.wake-skipped', { key, reason: 'aborted', forced });
          return { delivered: false, reason: 'aborted' };
        }
        log?.warn('companion.ask-failed', {
          key,
          forced,
          error: err instanceof Error ? err.message : String(err),
        });
        if (!forced) arm(key);
        return { delivered: false, reason: 'ask-failed' };
      }
      if (isSkipReply(reply)) {
        log?.info('companion.silent', { key, motive: motive.id, forced });
        writeEntry(key, (current) =>
          entryAfterWake(current, {
            at,
            forced,
            skipped: true,
            night: decision.night === true,
            decay: config.decay,
          }),
        );
        if (!forced) arm(key);
        return { delivered: false, reason: 'skipped', motive: motive.id };
      }
      try {
        await deps.deliver(key, target.sessionId, reply, lifecycle.signal);
      } catch (err) {
        // 帜降：同 ask——stop 掐掉的发送不算故障
        if (lifecycle.signal.aborted) {
          log?.info('companion.wake-skipped', { key, reason: 'aborted', forced });
          return { delivered: false, reason: 'aborted' };
        }
        log?.warn('companion.deliver-failed', {
          key,
          forced,
          error: err instanceof Error ? err.message : String(err),
        });
        if (!forced) arm(key);
        return { delivered: false, reason: 'deliver-failed' };
      }
      writeEntry(key, (current) =>
        entryAfterWake(current, {
          at,
          forced,
          skipped: false,
          night: decision.night === true,
          decay: config.decay,
        }),
      );
      log?.info('companion.delivered', { key, motive: motive.id, forced, chars: reply.length });
      if (!forced) arm(key);
      return { delivered: true, reason: 'ok', motive: motive.id };
    } finally {
      waking = false;
    }
  };

  return {
    start() {
      running = true;
      if (config.enabled) armAll();
      log?.info('companion.started', { enabled: config.enabled });
    },
    stop() {
      running = false;
      disarmAll();
      lifecycle.abort();
      log?.info('companion.stopped');
    },
    attach(key) {
      if (!running || !config.enabled) return;
      if (timers.has(key)) return;
      arm(key);
    },
    noteUserMessage(key, options) {
      // 命令消息不重置安静钟（0e8b2969）
      if (options?.command === true) return;
      let restored = false;
      let mood: Mood | undefined;
      writeEntry(key, (entry) => {
        const wasWaiting = entry.pendingSince !== null;
        mood = wasWaiting ? nextMood(entry.mood, 'replied', { decay: config.decay }) : entry.mood;
        restored = wasWaiting;
        return {
          ...entry,
          lastUserAt: now(),
          pendingSince: null,
          mood,
        };
      });
      if (restored) {
        log?.info('companion.warmth-restored', { key, warmth: mood?.warmth ?? 1 });
      }
    },
    updateConfig(patch) {
      const source =
        typeof patch === 'object' && patch !== null && !Array.isArray(patch)
          ? (patch as Record<string, unknown>)
          : {};
      const merged = normalizeCompanionConfig({ ...config, ...source });
      const wasEnabled = config.enabled;
      const changed = companionConfigDiff(config, merged);
      config = merged;
      log?.info('companion.config-updated', {
        enabled: merged.enabled,
        changed,
      });
      // 防重掷：配置无实质变化且开关未翻转 → 不重排（volatile-update 恒带
      // companion 块，任何设置页保存都会到这里；重抽 45–150min 会无限推迟
      // 主动消息——节奏控制权是产品核心）
      const enableFlipped = merged.enabled !== wasEnabled;
      if (running) {
        if (merged.enabled && (enableFlipped || changed.length > 0)) armAll();
        else if (wasEnabled && !merged.enabled) disarmAll();
      }
    },
    triggerNow(key) {
      return wake(key, { forced: true });
    },
    statusLine(key) {
      // 分叉③a：关闭时零磁盘读——纯内存判定退化为静态形状
      if (!config.enabled) {
        return {
          enabled: false,
          nextWakeAt: null,
          remaining: { cap: 0, used: 0, remaining: 0, night: false },
        };
      }
      const entry = entryOf(persist(), key);
      return {
        enabled: true,
        nextWakeAt: entry.nextWakeAt,
        remaining: remainingToday(entry.counters, new Date(now()), config),
      };
    },
    isEnabled() {
      return config.enabled;
    },
  };
}
