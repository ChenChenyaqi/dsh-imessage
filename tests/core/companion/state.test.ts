// companion state 契约（M9 Step A，docs/proactive-care/plan.md）：
// per-conversation 调度状态的持久化形状（companion.json，分叉③α）。
// 多目标模型 = 每 key 一个独立单元（B 的冷落不影响 A 的节奏）；
// MAX_TRACKED 20 上限防无界增长；防御式归一化（坏值回默认）。
import { describe, expect, it } from 'vitest';
import { createMood } from '@/core/companion/mood';
import { localDateKey } from '@/core/companion/scheduler';
import {
  MAX_TRACKED_CONVERSATIONS,
  createCompanionState,
  createConversationState,
  normalizeCompanionState,
  updateConversation,
} from '@/core/companion/state';

const now = new Date(2026, 11, 13, 12).getTime();

describe('createConversationState', () => {
  it('starts warm with fresh counters and no activity markers', () => {
    expect(createConversationState(now)).toEqual({
      mood: createMood(),
      counters: { date: localDateKey(new Date(now)), day: 0, night: 0 },
      lastUserAt: null,
      lastWakeAt: null,
      lastDeliveredAt: null,
      pendingSince: null,
      nextWakeAt: null,
    });
  });
});

describe('normalizeCompanionState', () => {
  it('defaults on non-object input', () => {
    expect(normalizeCompanionState(undefined)).toEqual(createCompanionState());
    expect(normalizeCompanionState('{"mood":1}')).toEqual(createCompanionState());
    expect(normalizeCompanionState([])).toEqual(createCompanionState());
  });

  it('keeps usable conversation entries and drops non-object ones', () => {
    // 字段级防御：object entry 内的坏字段回默认，不整条丢（状态可再生，宽容恢复）；
    // 非 object entry（字符串/数组）才整条丢
    const raw = {
      conversations: {
        '+8613800000000': {
          mood: { warmth: 0.6, consecutiveIgnored: 2 },
          counters: { date: localDateKey(new Date(now)), day: 1, night: 0 },
          lastUserAt: 1000,
          lastWakeAt: 2000,
          lastDeliveredAt: 3000,
          pendingSince: 3000,
          nextWakeAt: 5000,
        },
        garbage: 'not-an-object',
        alsoBad: [1, 2],
      },
    };
    const state = normalizeCompanionState(raw);
    expect(Object.keys(state.conversations)).toEqual(['+8613800000000']);
    const entry = state.conversations['+8613800000000']!;
    expect(entry.mood.consecutiveIgnored).toBe(2);
    expect(entry.counters.day).toBe(1);
    expect(entry.lastUserAt).toBe(1000);
    expect(entry.nextWakeAt).toBe(5000);
  });

  it('sanitises each field individually (a bad field does not kill the entry)', () => {
    const state = normalizeCompanionState({
      conversations: {
        k: {
          mood: { warmth: 0.6, consecutiveIgnored: 2 },
          counters: { date: 'not-a-date', day: 1, night: 0 },
          lastUserAt: -5,
          lastWakeAt: 'soon',
          lastDeliveredAt: null,
          pendingSince: null,
        },
      },
    });
    const entry = state.conversations['k']!;
    // mood 好的保留；counters 非法日期 → 空计数；负数/字符串时间戳 → null
    expect(entry.mood.warmth).toBe(0.6);
    expect(entry.counters.day).toBe(0);
    expect(entry.lastUserAt).toBeNull();
    expect(entry.lastWakeAt).toBeNull();
  });

  it('clamps non-integer or negative counter values to zero', () => {
    // 字段级防御：day=1.5 / night=-2 → 0/0；合法 date 保留
    const state = normalizeCompanionState({
      conversations: {
        k: { counters: { date: '2026-12-13', day: 1.5, night: -2 } },
      },
    });
    expect(state.conversations['k']!.counters).toEqual({ date: '2026-12-13', day: 0, night: 0 });
  });

  it('caps tracked conversations at MAX_TRACKED_CONVERSATIONS', () => {
    const conversations: Record<string, unknown> = {};
    for (let i = 0; i < MAX_TRACKED_CONVERSATIONS + 10; i += 1) {
      conversations[`k${i}`] = {};
    }
    const state = normalizeCompanionState({ conversations });
    expect(Object.keys(state.conversations)).toHaveLength(MAX_TRACKED_CONVERSATIONS);
  });

  it('rejects a non-numeric nextWakeAt per entry', () => {
    const state = normalizeCompanionState({
      conversations: { k: { nextWakeAt: 'soon' } },
    });
    expect(state.conversations['k']!.nextWakeAt).toBeNull();
    expect(createConversationState().nextWakeAt).toBeNull();
  });
});

describe('updateConversation', () => {
  it('upserts one entry immutably and returns the updated entry', () => {
    const state = createCompanionState();
    const next = updateConversation(state, 'k', (entry) => ({
      ...entry,
      lastUserAt: now,
    }));
    expect(next).not.toBe(state);
    expect(next.conversations['k']!.lastUserAt).toBe(now);
    // 旧 state 不变（不可变更新）
    expect(state.conversations['k']).toBeUndefined();
    // 返回值同步给调用方（免二次查表）
    expect(next.conversations['k']).toBeDefined();
  });
});
