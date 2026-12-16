// companion 状态形状：per-conversation 调度状态的持久化载体（M9 Step A，
// docs/proactive-care/plan.md；分叉③α 独立 companion.json、多目标模型
// per-key 独立调度——B 的冷落不影响 A 的节奏）。
//
// 全部纯数据 + 防御式归一化（companion.json 手编/损坏场景逐字段校验，
// 坏字段回默认，一条坏 entry 整条丢弃）。IO 归 Step B 的 controller。

import type { Mood } from '@/core/companion/mood';
import { createMood, normalizeMood } from '@/core/companion/mood';
import type { DailyCounters } from '@/core/companion/scheduler';
import { emptyDailyCounters } from '@/core/companion/scheduler';

/** 跟踪的会话上限（防无界增长；白名单场景远小于此）。 */
export const MAX_TRACKED_CONVERSATIONS = 20;

/** 一个 conversationKey 的调度状态。 */
export interface ConversationState {
  readonly mood: Mood;
  readonly counters: DailyCounters;
  /** 对方上一条消息（epoch ms；null = 从未说话）。 */
  readonly lastUserAt: number | null;
  /** 上次唤醒时刻（无论是否开口）。 */
  readonly lastWakeAt: number | null;
  /** 上次成功送达的主动消息时刻。 */
  readonly lastDeliveredAt: number | null;
  /** 有主动消息在等回复（epoch ms；对方回复时清零）。 */
  readonly pendingSince: number | null;
  /** 该 key 的下次唤醒（epoch ms；null = 未安排）。 */
  readonly nextWakeAt: number | null;
}

/** 整个 companion 的持久化状态（per-key 调度：无全局 nextWakeAt）。 */
export interface CompanionState {
  readonly conversations: Readonly<Record<string, ConversationState>>;
}

/** 新会话的初始 entry（now 用于计数器的日期键）。 */
export function createConversationState(now: Date | number = Date.now()): ConversationState {
  return {
    mood: createMood(),
    counters: emptyDailyCounters(now),
    lastUserAt: null,
    lastWakeAt: null,
    lastDeliveredAt: null,
    pendingSince: null,
    nextWakeAt: null,
  };
}

/** 空状态。 */
export function createCompanionState(): CompanionState {
  return { conversations: {} };
}

function normalizeTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function normalizeCounters(value: unknown, fallback: DailyCounters): DailyCounters {
  if (typeof value !== 'object' || value === null) return fallback;
  const raw = value as Record<string, unknown>;
  if (typeof raw['date'] !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(raw['date'])) {
    return fallback;
  }
  const day = Number(raw['day']);
  const night = Number(raw['night']);
  return {
    date: raw['date'],
    day: Number.isSafeInteger(day) && day >= 0 && day <= 24 ? day : 0,
    night: Number.isSafeInteger(night) && night >= 0 && night <= 24 ? night : 0,
  };
}

function normalizeConversation(value: unknown, now: Date): ConversationState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  return {
    mood: normalizeMood(raw['mood']),
    counters: normalizeCounters(raw['counters'], emptyDailyCounters(now)),
    lastUserAt: normalizeTimestamp(raw['lastUserAt']),
    lastWakeAt: normalizeTimestamp(raw['lastWakeAt']),
    lastDeliveredAt: normalizeTimestamp(raw['lastDeliveredAt']),
    pendingSince: normalizeTimestamp(raw['pendingSince']),
    nextWakeAt: normalizeTimestamp(raw['nextWakeAt']),
  };
}

/** 防御式归一化读回：坏 entry 丢弃、坏字段回默认、超限截断。 */
export function normalizeCompanionState(value: unknown): CompanionState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return createCompanionState();
  }
  const raw = value as Record<string, unknown>;
  const now = new Date();
  const conversations: Record<string, ConversationState> = {};
  if (typeof raw['conversations'] === 'object' && raw['conversations'] !== null) {
    for (const [key, entry] of Object.entries(raw['conversations'] as Record<string, unknown>)) {
      if (Object.keys(conversations).length >= MAX_TRACKED_CONVERSATIONS) break;
      const normalized = normalizeConversation(entry, now);
      if (normalized !== null) conversations[key] = normalized;
    }
  }
  return { conversations };
}
/**
 * 不可变更新一个 conversation 的 entry（不存在则新建再改）。
 * 返回整个新 state；controller 持引用替换。
 */
export function updateConversation(
  state: CompanionState,
  key: string,
  update: (entry: ConversationState) => ConversationState,
): CompanionState {
  const current = state.conversations[key] ?? createConversationState();
  return {
    ...state,
    conversations: { ...state.conversations, [key]: update(current) },
  };
}
