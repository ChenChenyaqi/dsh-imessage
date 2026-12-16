// companion mood 契约（M9 Step A，docs/proactive-care/plan.md）：
// warmth = 她主动开口的热络度。连续被冷落 → 收敛（每次 -0.2，地板 0.2），
// 对方回复 → 恢复（+0.25，封顶 1）；等待间隔随 consecutiveIgnored 拉长
// （乘数 1 + 0.6×次数，封顶 2.5）。事实与公式搬运自 dsh-im companion-mood.mjs。
import { describe, expect, it } from 'vitest';
import {
  MOOD_DEFAULTS,
  createMood,
  intervalMultiplier,
  moodLabel,
  nextMood,
  normalizeMood,
} from '@/core/companion/mood';

describe('normalizeMood', () => {
  it('defaults on non-object input', () => {
    expect(normalizeMood(undefined)).toEqual({ warmth: 1, consecutiveIgnored: 0 });
    expect(normalizeMood(null)).toEqual({ warmth: 1, consecutiveIgnored: 0 });
    expect(normalizeMood('warm')).toEqual({ warmth: 1, consecutiveIgnored: 0 });
    expect(normalizeMood([1, 2])).toEqual({ warmth: 1, consecutiveIgnored: 0 });
  });

  it('keeps usable values', () => {
    expect(normalizeMood({ warmth: 0.5, consecutiveIgnored: 3 })).toEqual({
      warmth: 0.5,
      consecutiveIgnored: 3,
    });
  });

  it('rejects out-of-range warmth and negative/non-integer ignored', () => {
    // warmth 合法域 [0.2, 2]（0.2 地板；上限容忍历史数据 2）
    expect(normalizeMood({ warmth: 0.1 })).toEqual({ warmth: 1, consecutiveIgnored: 0 });
    expect(normalizeMood({ warmth: 2.5 })).toEqual({ warmth: 1, consecutiveIgnored: 0 });
    expect(normalizeMood({ warmth: Number.NaN })).toEqual({ warmth: 1, consecutiveIgnored: 0 });
    expect(normalizeMood({ consecutiveIgnored: -1 })).toEqual({ warmth: 1, consecutiveIgnored: 0 });
    expect(normalizeMood({ consecutiveIgnored: 1.5 })).toEqual({
      warmth: 1,
      consecutiveIgnored: 0,
    });
    expect(normalizeMood({ consecutiveIgnored: 101 })).toEqual({
      warmth: 1,
      consecutiveIgnored: 0,
    });
  });
});

describe('nextMood', () => {
  it('decays warmth by 0.2 per ignored reach-out, floored at 0.2', () => {
    // 1 → 0.8 → 0.6 → 0.4 → 0.2（地板，再冷落也停在 0.2）；浮点逐步减 0.2 用 closeTo
    let mood = createMood();
    for (const warmth of [0.8, 0.6, 0.4, 0.2, 0.2]) {
      mood = nextMood(mood, 'ignored');
      expect(mood.warmth).toBeCloseTo(warmth, 10);
      expect(mood.consecutiveIgnored).toBeGreaterThan(0);
    }
    expect(mood.consecutiveIgnored).toBe(5);
  });

  it('restores on reply: warmth +0.25 capped at 1, ignored reset to 0', () => {
    // 两次冷落 0.6 → 回复 0.6+0.25=0.85 → 封顶路径：1.0 → ignored → 0.8 → 回复 1.0
    const mood = nextMood(nextMood(createMood(), 'ignored'), 'ignored');
    expect(mood.warmth).toBeCloseTo(0.6, 10);
    const replied = nextMood(mood, 'replied');
    // 算式：0.6 + 0.25 = 0.85
    expect(replied.warmth).toBeCloseTo(0.85);
    expect(replied.consecutiveIgnored).toBe(0);
    const capped = nextMood(nextMood(replied, 'replied'), 'replied');
    expect(capped.warmth).toBe(1);
    expect(capped.consecutiveIgnored).toBe(0);
  });

  it('decay=false freezes the streak counter (config off = no decay)', () => {
    const once = nextMood(createMood(), 'ignored', { decay: false });
    expect(once.consecutiveIgnored).toBe(0);
    expect(once.warmth).toBe(0.8); // warmth 本身仍收敛，只有计数停
  });

  it('returns the current mood unchanged for unknown outcomes', () => {
    const mood = createMood({ warmth: 0.5, consecutiveIgnored: 2 });
    expect(nextMood(mood, 'nonsense')).toEqual(mood);
  });
});

describe('intervalMultiplier', () => {
  it('is 1 while the streak is empty or decay is off', () => {
    expect(intervalMultiplier(createMood())).toBe(1);
    expect(intervalMultiplier(createMood({ consecutiveIgnored: 5 }), { decay: false })).toBe(1);
  });

  it('grows 1 + 0.6×streak and caps at 2.5', () => {
    // 算式：streak=1 → 1.6；streak=3 → 2.8 → 封顶 2.5
    expect(intervalMultiplier(createMood({ consecutiveIgnored: 1 }))).toBeCloseTo(1.6);
    expect(intervalMultiplier(createMood({ consecutiveIgnored: 3 }))).toBe(2.5);
  });
});

describe('moodLabel', () => {
  it('maps the streak to a short human label', () => {
    expect(moodLabel(createMood())).toBe('正常');
    expect(moodLabel(createMood({ consecutiveIgnored: 1 }))).toBe('略收敛');
    expect(moodLabel(createMood({ consecutiveIgnored: 3 }))).toBe('安静了些');
    expect(moodLabel(createMood({ consecutiveIgnored: 4 }))).toBe('很少说话');
  });
});

describe('MOOD_DEFAULTS', () => {
  it('is frozen', () => {
    expect(Object.isFrozen(MOOD_DEFAULTS)).toBe(true);
  });
});
