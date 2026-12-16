// companion config 契约（M9 Step A，docs/proactive-care/plan.md）：
// host 传入的宽松形状 → 归一化后的 CompanionConfig。默认值搬运 dsh-im
// COMPANION_DEFAULTS：默认关闭（安全默认）、夜间 22:30–08:00、白天
// 45–150min、夜间 180–420min、日上限 5/2、说话后静默 40–90min。
// 防御式归一化：坏值回默认、反区间回退默认对（pickDelay 的硬前提）。
import { describe, expect, it } from 'vitest';
import { COMPANION_DEFAULTS, normalizeCompanionConfig } from '@/core/companion/config';

const MINUTE = 60_000;

describe('normalizeCompanionConfig', () => {
  it('defaults on non-object input (old host / missing block)', () => {
    expect(normalizeCompanionConfig(undefined)).toEqual(COMPANION_DEFAULTS);
    expect(normalizeCompanionConfig(null)).toEqual(COMPANION_DEFAULTS);
    expect(normalizeCompanionConfig('on')).toEqual(COMPANION_DEFAULTS);
    expect(normalizeCompanionConfig([1])).toEqual(COMPANION_DEFAULTS);
  });

  it('enabled defaults to false (safety default: explicit opt-in)', () => {
    expect(COMPANION_DEFAULTS.enabled).toBe(false);
    expect(normalizeCompanionConfig({ enabled: 'yes' }).enabled).toBe(false);
    expect(normalizeCompanionConfig({ enabled: 1 }).enabled).toBe(false);
    expect(normalizeCompanionConfig({ enabled: true }).enabled).toBe(true);
  });

  it('accepts valid clocks and rejects malformed ones', () => {
    const config = normalizeCompanionConfig({ nightStart: '23:00', nightEnd: '07:30' });
    expect(config.nightStart).toBe('23:00');
    expect(config.nightEnd).toBe('07:30');
    // 非法时钟回默认（22:30 / 08:00）
    expect(normalizeCompanionConfig({ nightStart: '25:00' }).nightStart).toBe('22:30');
    expect(normalizeCompanionConfig({ nightEnd: '8:00' }).nightEnd).toBe('08:00');
    expect(normalizeCompanionConfig({ deepQuietStart: 'oops' }).deepQuietStart).toBe('02:30');
  });

  it('booleans use forgiving defaults (only explicit false disables)', () => {
    expect(normalizeCompanionConfig({ deepQuiet: true }).deepQuiet).toBe(true);
    expect(normalizeCompanionConfig({}).deepQuiet).toBe(false);
    expect(normalizeCompanionConfig({}).decay).toBe(true);
    expect(normalizeCompanionConfig({ decay: false }).decay).toBe(false);
    expect(normalizeCompanionConfig({}).allowImages).toBe(true);
    expect(normalizeCompanionConfig({ allowImages: false }).allowImages).toBe(false);
  });

  it('clamps numbers to sane ranges', () => {
    // cap ∈ [0, 24]；间隔 ∈ [1min, 24h]；静默 ∈ [0, 12h]
    expect(normalizeCompanionConfig({ dayCap: -1 }).dayCap).toBe(5);
    expect(normalizeCompanionConfig({ nightCap: 99 }).nightCap).toBe(2);
    expect(normalizeCompanionConfig({ dayCap: 0 }).dayCap).toBe(0);
    expect(normalizeCompanionConfig({ dayIntervalMinMs: 1000 }).dayIntervalMinMs).toBe(45 * MINUTE);
    expect(normalizeCompanionConfig({ dayIntervalMaxMs: Number.NaN }).dayIntervalMaxMs).toBe(
      150 * MINUTE,
    );
    expect(normalizeCompanionConfig({ quietAfterUserMinMs: 30 * MINUTE }).quietAfterUserMinMs).toBe(
      30 * MINUTE,
    );
  });

  it('falls back to the default pair when a range is reversed', () => {
    // 反区间会让 pickDelay 无意义：min/max 整对回默认
    const reversed = normalizeCompanionConfig({ dayIntervalMinMs: 200 * MINUTE });
    expect(reversed.dayIntervalMinMs).toBe(45 * MINUTE);
    expect(reversed.dayIntervalMaxMs).toBe(150 * MINUTE);
    const nightReversed = normalizeCompanionConfig({
      nightIntervalMinMs: 500 * MINUTE,
      nightIntervalMaxMs: 200 * MINUTE,
    });
    expect(nightReversed.nightIntervalMinMs).toBe(180 * MINUTE);
    expect(nightReversed.nightIntervalMaxMs).toBe(420 * MINUTE);
    const quietReversed = normalizeCompanionConfig({
      quietAfterUserMinMs: 90 * MINUTE,
      quietAfterUserMaxMs: 40 * MINUTE,
    });
    expect(quietReversed.quietAfterUserMinMs).toBe(40 * MINUTE);
    expect(quietReversed.quietAfterUserMaxMs).toBe(90 * MINUTE);
  });

  it('merges partial overrides over defaults', () => {
    const config = normalizeCompanionConfig({ dayCap: 3, decay: false });
    expect(config.dayCap).toBe(3);
    expect(config.decay).toBe(false);
    expect(config.nightStart).toBe('22:30');
    expect(config.dayIntervalMinMs).toBe(45 * MINUTE);
  });

  it('returns a frozen object', () => {
    expect(Object.isFrozen(normalizeCompanionConfig({}))).toBe(true);
  });
});

describe('COMPANION_DEFAULTS', () => {
  it('carries the dsh-im rhythm constants', () => {
    expect(COMPANION_DEFAULTS.nightStart).toBe('22:30');
    expect(COMPANION_DEFAULTS.nightEnd).toBe('08:00');
    expect(COMPANION_DEFAULTS.deepQuietStart).toBe('02:30');
    expect(COMPANION_DEFAULTS.deepQuietEnd).toBe('07:00');
    expect(COMPANION_DEFAULTS.dayIntervalMinMs).toBe(45 * MINUTE);
    expect(COMPANION_DEFAULTS.dayIntervalMaxMs).toBe(150 * MINUTE);
    expect(COMPANION_DEFAULTS.nightIntervalMinMs).toBe(180 * MINUTE);
    expect(COMPANION_DEFAULTS.nightIntervalMaxMs).toBe(420 * MINUTE);
    expect(COMPANION_DEFAULTS.dayCap).toBe(5);
    expect(COMPANION_DEFAULTS.nightCap).toBe(2);
    expect(COMPANION_DEFAULTS.quietAfterUserMinMs).toBe(40 * MINUTE);
    expect(COMPANION_DEFAULTS.quietAfterUserMaxMs).toBe(90 * MINUTE);
  });

  it('is frozen', () => {
    expect(Object.isFrozen(COMPANION_DEFAULTS)).toBe(true);
  });
});
