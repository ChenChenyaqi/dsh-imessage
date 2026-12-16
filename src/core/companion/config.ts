// companion 配置：宽松输入 → 归一化形状（M9 Step A，
// docs/proactive-care/plan.md；搬运 dsh-im COMPANION_DEFAULTS/normalize）。
//
// host 层 schema 已在边界把关，但归一化仍保留（薄防御）：老宿主无
// companion 块、测试注入、手编 profile 都可能给出坏值。
//
// 纯逻辑零 IO。默认 enabled=false——安全默认，显式开启。

const MINUTE = 60_000;

/** 节奏默认值（dsh-im 同款常量；测试断言依赖这些数值）。 */
export const COMPANION_DEFAULTS: CompanionConfig = Object.freeze({
  enabled: false,
  /** 该窗口内主动频率骤降但不为零。 */
  nightStart: '22:30',
  nightEnd: '08:00',
  /** 夜间内的硬静音段（绝不被打扰；evaluator 的 deep-quiet 判据）。 */
  deepQuiet: false,
  deepQuietStart: '02:30',
  deepQuietEnd: '07:00',
  dayIntervalMinMs: 45 * MINUTE,
  dayIntervalMaxMs: 150 * MINUTE,
  nightIntervalMinMs: 180 * MINUTE,
  nightIntervalMaxMs: 420 * MINUTE,
  dayCap: 5,
  nightCap: 2,
  /** 对方说话后的静默窗，每次等待独立抽样。 */
  quietAfterUserMinMs: 40 * MINUTE,
  quietAfterUserMaxMs: 90 * MINUTE,
  decay: true,
  allowImages: true,
});

/** 归一化后的 companion 配置（core 内部唯一消费形状）。 */
export interface CompanionConfig {
  readonly enabled: boolean;
  readonly nightStart: string;
  readonly nightEnd: string;
  readonly deepQuiet: boolean;
  readonly deepQuietStart: string;
  readonly deepQuietEnd: string;
  readonly dayIntervalMinMs: number;
  readonly dayIntervalMaxMs: number;
  readonly nightIntervalMinMs: number;
  readonly nightIntervalMaxMs: number;
  readonly dayCap: number;
  readonly nightCap: number;
  readonly quietAfterUserMinMs: number;
  readonly quietAfterUserMaxMs: number;
  readonly decay: boolean;
  readonly allowImages: boolean;
}

/** host/schema 传入的宽松形状（PluginConfig.companion 的元素类型）。 */
export type CompanionConfigInput = Readonly<Record<string, unknown>>;

const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/u;

/** 'HH:MM' 合法则保留原串，否则 null（归一化里回默认）。 */
function isClock(value: unknown): value is string {
  return typeof value === 'string' && CLOCK_RE.test(value.trim());
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? number : fallback;
}

/** 合并用户配置于默认之上，拒绝不可用值；反区间整对回默认。 */
export function normalizeCompanionConfig(input: unknown): CompanionConfig {
  const source: CompanionConfigInput =
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? (input as CompanionConfigInput)
      : {};
  const config: { -readonly [K in keyof CompanionConfig]: CompanionConfig[K] } = {
    ...COMPANION_DEFAULTS,
  };
  for (const key of ['nightStart', 'nightEnd', 'deepQuietStart', 'deepQuietEnd'] as const) {
    if (isClock(source[key])) config[key] = source[key].trim();
  }
  config.enabled = source.enabled === true;
  config.deepQuiet = source.deepQuiet === true;
  config.decay = source.decay !== false;
  config.allowImages = source.allowImages !== false;
  config.dayCap = boundedNumber(source.dayCap, COMPANION_DEFAULTS.dayCap, 0, 24);
  config.nightCap = boundedNumber(source.nightCap, COMPANION_DEFAULTS.nightCap, 0, 24);
  for (const key of [
    'dayIntervalMinMs',
    'dayIntervalMaxMs',
    'nightIntervalMinMs',
    'nightIntervalMaxMs',
  ] as const) {
    config[key] = boundedNumber(source[key], COMPANION_DEFAULTS[key], MINUTE, 24 * 60 * MINUTE);
  }
  config.quietAfterUserMinMs = boundedNumber(
    source.quietAfterUserMinMs,
    COMPANION_DEFAULTS.quietAfterUserMinMs,
    0,
    12 * 60 * MINUTE,
  );
  config.quietAfterUserMaxMs = boundedNumber(
    source.quietAfterUserMaxMs,
    COMPANION_DEFAULTS.quietAfterUserMaxMs,
    0,
    12 * 60 * MINUTE,
  );
  // 反区间会让 pickDelay 无意义：整对回默认（dsh-im 同款）。
  if (config.dayIntervalMinMs > config.dayIntervalMaxMs) {
    config.dayIntervalMinMs = COMPANION_DEFAULTS.dayIntervalMinMs;
    config.dayIntervalMaxMs = COMPANION_DEFAULTS.dayIntervalMaxMs;
  }
  if (config.nightIntervalMinMs > config.nightIntervalMaxMs) {
    config.nightIntervalMinMs = COMPANION_DEFAULTS.nightIntervalMinMs;
    config.nightIntervalMaxMs = COMPANION_DEFAULTS.nightIntervalMaxMs;
  }
  if (config.quietAfterUserMinMs > config.quietAfterUserMaxMs) {
    config.quietAfterUserMinMs = COMPANION_DEFAULTS.quietAfterUserMinMs;
    config.quietAfterUserMaxMs = COMPANION_DEFAULTS.quietAfterUserMaxMs;
  }
  return Object.freeze(config);
}

/** 配置间真差异键列表（updateConfig 的 changed 字段与防重掷判定共用；
 * 全字段标量，键序稳定）。 */
export function companionConfigDiff(before: CompanionConfig, after: CompanionConfig): string[] {
  const keys = Object.keys(COMPANION_DEFAULTS) as (keyof CompanionConfig)[];
  return keys.filter((key) => before[key] !== after[key]);
}
