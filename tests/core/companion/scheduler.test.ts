// companion scheduler 契约（M9 Step A，docs/proactive-care/plan.md）：
// 什么时候可以说。只管时点/配额/安静窗——说什么、说不说归 motives+模型。
//
// 关键数学（a47098a5 硬上限）：stretch（忙时段）与 decay（冷落）只把抽样
// 拉向区间远端，永不越出 [min,max]——修复前 45–150min 白天会被拉成 17h。
// evaluateWake 顺序：disabled → (forced 跳过) deep-quiet → cooled-down →
// daily-cap → quiet-after-user → ok。搬运自 dsh-im companion-scheduler.mjs。
import { describe, expect, it } from 'vitest';
import { COMPANION_DEFAULTS } from '@/core/companion/config';
import { createMood } from '@/core/companion/mood';
import {
  emptyDailyCounters,
  evaluateWake,
  isDeepQuiet,
  isNight,
  localDateKey,
  pickDelay,
  pickQuietDelay,
  recordWake,
  remainingToday,
} from '@/core/companion/scheduler';

const at = (hour: number, minute = 0): Date => new Date(2026, 11, 13, hour, minute);
const MINUTE = 60_000;

describe('isNight', () => {
  it('covers the cross-midnight window 22:30–08:00', () => {
    expect(isNight(at(23))).toBe(true);
    expect(isNight(at(3))).toBe(true);
    expect(isNight(at(7, 59))).toBe(true);
    expect(isNight(at(8))).toBe(false);
    expect(isNight(at(22, 29))).toBe(false);
    expect(isNight(at(22, 30))).toBe(true);
    expect(isNight(at(12))).toBe(false);
  });

  it('honours a customised window', () => {
    const config = { ...COMPANION_DEFAULTS, nightStart: '01:00', nightEnd: '06:00' };
    expect(isNight(at(2), config)).toBe(true);
    expect(isNight(at(23), config)).toBe(false);
    expect(isNight(at(1), config)).toBe(true);
    expect(isNight(at(6), config)).toBe(false);
  });
});

describe('isDeepQuiet', () => {
  it('is off unless explicitly enabled, then covers 02:30–07:00', () => {
    expect(isDeepQuiet(at(3), COMPANION_DEFAULTS)).toBe(false);
    const config = { ...COMPANION_DEFAULTS, deepQuiet: true };
    expect(isDeepQuiet(at(3), config)).toBe(true);
    expect(isDeepQuiet(at(2, 30), config)).toBe(true);
    expect(isDeepQuiet(at(7), config)).toBe(false);
    expect(isDeepQuiet(at(1), config)).toBe(false);
  });
});

describe('pickDelay', () => {
  it('uses the night window at night and the day window by day', () => {
    // 22:45（夜窗内且 night 相位 stretch=1）+ 满格 mood → bias=0，random 直接映射区间端点：
    // 白天 45–150min、夜间 180–420min
    expect(pickDelay(at(13), { random: () => 0 })).toBe(45 * MINUTE);
    expect(pickDelay(at(22, 45), { random: () => 0 })).toBe(180 * MINUTE);
    expect(pickDelay(at(13), { random: () => 1 })).toBe(150 * MINUTE);
    expect(pickDelay(at(22, 45), { random: () => 1 })).toBe(420 * MINUTE);
  });

  it('biases the draw toward max under stretch, but never past it', () => {
    // 上午（work-morning stretch=1.6），warmth 满格（multiplier=1）：
    // 算式：bias = 1 − 1/√1.6 ≈ 0.2094；random=0.5 →
    // biased = 0.5 + 0.5×0.2094 ≈ 0.6047 → delay = 45min + 105min×0.6047
    const expected = Math.round(45 * MINUTE + 105 * MINUTE * (0.5 + 0.5 * (1 - 1.6 ** -0.5)));
    expect(pickDelay(at(10), { random: () => 0.5 })).toBe(expected);
    // 硬上限：random=1 且 stretch×decay 叠满（multiplier 2.5、late stretch 1.2）
    // 修复前 bias 乘法会把 45–150 拉成 17h；现在 bias 只能推到 max=150min
    const cold = createMood({ warmth: 0.2, consecutiveIgnored: 4 });
    expect(pickDelay(at(13, 30), { mood: cold, random: () => 1 })).toBe(150 * MINUTE);
    expect(pickDelay(at(23, 40), { mood: cold, random: () => 1 })).toBe(420 * MINUTE);
  });

  it('stays inside [min,max] for any random draw and mood', () => {
    const cold = createMood({ warmth: 0.2, consecutiveIgnored: 9 });
    for (const draw of [0, 0.25, 0.5, 0.75, 1]) {
      const day = pickDelay(at(13), { mood: cold, random: () => draw });
      expect(day).toBeGreaterThanOrEqual(45 * MINUTE);
      expect(day).toBeLessThanOrEqual(150 * MINUTE);
      const night = pickDelay(at(23), { mood: cold, random: () => draw });
      expect(night).toBeGreaterThanOrEqual(180 * MINUTE);
      expect(night).toBeLessThanOrEqual(420 * MINUTE);
    }
  });
});

describe('pickQuietDelay', () => {
  it('samples inside [quietAfterUserMin, quietAfterUserMax]', () => {
    expect(pickQuietDelay({ random: () => 0 })).toBe(40 * MINUTE);
    expect(pickQuietDelay({ random: () => 1 })).toBe(90 * MINUTE);
    expect(pickQuietDelay({ random: () => 0.5 })).toBe(65 * MINUTE);
  });
});

describe('evaluateWake', () => {
  const noon = at(12);
  const config = { ...COMPANION_DEFAULTS, enabled: true };

  it('refuses when disabled, even forced (the master switch gates everything)', () => {
    expect(evaluateWake({ now: noon, config: COMPANION_DEFAULTS })).toEqual({
      allowed: false,
      reason: 'disabled',
    });
    expect(evaluateWake({ now: noon, config: COMPANION_DEFAULTS, forced: true })).toEqual({
      allowed: false,
      reason: 'disabled',
    });
  });

  it('refuses deep quiet unless forced', () => {
    const night = { ...config, deepQuiet: true };
    expect(evaluateWake({ now: at(3), config: night })).toEqual({
      allowed: false,
      reason: 'deep-quiet',
    });
    expect(evaluateWake({ now: at(3), config: night, forced: true }).allowed).toBe(true);
  });

  it('cooled-down: a long cold streak keeps only a 35% chance floor', () => {
    // consecutiveIgnored=4 → random>0.35 拒；random≤0.35 放行（后续检查继续）
    const cold = createMood({ warmth: 0.2, consecutiveIgnored: 4 });
    expect(evaluateWake({ now: noon, config, mood: cold, random: () => 0.36 })).toEqual({
      allowed: false,
      reason: 'cooled-down',
    });
    expect(evaluateWake({ now: noon, config, mood: cold, random: () => 0.35 }).allowed).toBe(true);
  });

  it('enforces the daily cap per day/night unless forced', () => {
    const counters = { ...emptyDailyCounters(noon), day: 5, night: 2 };
    expect(evaluateWake({ now: noon, config, counters })).toEqual({
      allowed: false,
      reason: 'daily-cap',
    });
    expect(evaluateWake({ now: at(23), config, counters })).toEqual({
      allowed: false,
      reason: 'daily-cap',
    });
    expect(evaluateWake({ now: noon, config, counters, forced: true }).allowed).toBe(true);
    // 跨日重置：同 key 的昨天配额不作数
    const stale = { date: '2026-12-12', day: 5, night: 2 };
    expect(evaluateWake({ now: noon, config, counters: stale }).allowed).toBe(true);
  });

  it('keeps quiet after the user spoke (sampled window), unless forced', () => {
    // 算式：random=0 → quiet=40min；now−lastUserAt=30min < 40min → 拒
    const lastUserAt = at(11, 30).getTime();
    expect(evaluateWake({ now: noon, config, lastUserAt, random: () => 0 })).toEqual({
      allowed: false,
      reason: 'quiet-after-user',
    });
    // random=0 → quiet=40min；now−lastUserAt=120min ≥ 40min → 过
    const earlier = at(10).getTime();
    expect(evaluateWake({ now: noon, config, lastUserAt: earlier, random: () => 0 }).allowed).toBe(
      true,
    );
    // forced：操作者明确要她现在说话，安静窗不拦
    expect(evaluateWake({ now: noon, config, lastUserAt, forced: true }).allowed).toBe(true);
  });

  it('a null/zero lastUserAt skips the quiet check', () => {
    expect(evaluateWake({ now: noon, config, lastUserAt: null, random: () => 0 }).allowed).toBe(
      true,
    );
  });

  it('works with default random (no options injected)', () => {
    // 默认参数路径：不传 random，连续调用不抛异常
    expect(evaluateWake({ now: noon, config }).allowed).toBe(true);
    // 不传 config：走 COMPANION_DEFAULTS（enabled=false → disabled，路径已覆盖）
    expect(evaluateWake({ now: noon })).toEqual({ allowed: false, reason: 'disabled' });
    for (let i = 0; i < 10; i += 1) {
      // pickDelay/pickQuietDelay 的默认 config+Math.random 路径
      const delay = pickDelay(at(13));
      expect(delay).toBeGreaterThanOrEqual(45 * MINUTE);
      expect(delay).toBeLessThanOrEqual(150 * MINUTE);
      const quiet = pickQuietDelay();
      expect(quiet).toBeGreaterThanOrEqual(40 * MINUTE);
      expect(quiet).toBeLessThanOrEqual(90 * MINUTE);
    }
  });

  it('accepts epoch milliseconds as the clock source', () => {
    // asDate 的 epoch 分支：数字时间戳与 Date 等价
    expect(pickDelay(at(13).getTime(), { random: () => 0 })).toBe(45 * MINUTE);
    expect(evaluateWake({ now: at(23).getTime(), config, random: () => 0 })).toEqual({
      allowed: true,
      reason: 'ok',
      night: true,
    });
  });

  it('defends against malformed clock fields and zero-length windows', () => {
    // 归一化上游已把关；直接传坏值给 is/isDeepQuiet 是双保险路径：
    // parseClock fallback（1350/480）等效默认窗口
    const malformed = { ...COMPANION_DEFAULTS, nightStart: '坏值', enabled: true };
    expect(isNight(at(23), malformed)).toBe(true);
    expect(isNight(at(12), malformed)).toBe(false);
    // 时钟缺失（undefined）同样走 fallback
    const missing = { ...COMPANION_DEFAULTS, nightStart: undefined as unknown as string };
    expect(isNight(at(23), missing)).toBe(true);
    // 零长度窗口（start === end）：恒非夜间
    const empty = { ...COMPANION_DEFAULTS, nightStart: '22:00', nightEnd: '22:00' };
    expect(isNight(at(22), empty)).toBe(false);
  });

  it('reports the night flag on success', () => {
    expect(evaluateWake({ now: at(23), config, random: () => 0 })).toEqual({
      allowed: true,
      reason: 'ok',
      night: true,
    });
    expect(evaluateWake({ now: noon, config, random: () => 0 })).toEqual({
      allowed: true,
      reason: 'ok',
      night: false,
    });
  });
});

describe('counters', () => {
  it('localDateKey formats local dates (zero-padded)', () => {
    expect(localDateKey(new Date(2026, 0, 5))).toBe('2026-01-05');
    expect(localDateKey(new Date(2026, 11, 13))).toBe('2026-12-13');
  });

  it('recordWake increments the matching bucket and rolls the day over', () => {
    let counters = emptyDailyCounters(at(12));
    counters = recordWake(counters, at(12), { night: false });
    counters = recordWake(counters, at(13), { night: false });
    expect(counters).toEqual({ date: localDateKey(at(12)), day: 2, night: 0 });
    // 次日 0:30：跨日重置 + 计入夜间桶
    const nextDay = recordWake(counters, new Date(2026, 11, 14, 0, 30), { night: true });
    expect(nextDay).toEqual({ date: '2026-12-14', day: 0, night: 1 });
  });

  it('remainingToday reports cap/used/remaining for the active bucket', () => {
    // 算式：day used=3，cap=5 → remaining=2；夜间桶独立（used 0/2）
    const counters = { date: localDateKey(at(12)), day: 3, night: 0 };
    expect(remainingToday(counters, at(12))).toEqual({
      cap: 5,
      used: 3,
      remaining: 2,
      night: false,
    });
    expect(remainingToday(counters, at(23))).toEqual({
      cap: 2,
      used: 0,
      remaining: 2,
      night: true,
    });
  });
});
