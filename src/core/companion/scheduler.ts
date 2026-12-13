// companion 节奏：什么时候可以说（M9 Step A，docs/proactive-care/plan.md；
// 搬运 dsh-im companion-scheduler.mjs）。
//
// 只决定时点/配额/安静窗；说什么、说不说归 motives 模块与模型。
//
// 关键数学（dsh-im a47098a5「every 区间硬上限」）：stretch（忙时段）与
// decay（冷落）经 bias 只把抽样拉向区间远端，永不越出 [min,max]——
// 修复前 bias 用乘法，45–150min 白天被拉成 17h 深夜等待。
//
// 纯逻辑零 IO：随机性经参数注入（默认 Math.random）。

import type { CompanionConfig } from '@/core/companion/config';
import { COMPANION_DEFAULTS } from '@/core/companion/config';
import type { Mood } from '@/core/companion/mood';
import { intervalMultiplier, normalizeMood } from '@/core/companion/mood';
import { phaseOf } from '@/core/companion/motives';

/** 人们在忙的时段，等待拉长（dsh-im PHASE_STRETCH）。 */
const PHASE_STRETCH: Readonly<Record<string, number>> = Object.freeze({
  'deep-night': 2.5,
  morning: 1,
  'work-morning': 1.6,
  noon: 1,
  'work-afternoon': 1.6,
  evening: 1,
  night: 1,
  late: 1.2,
});

/** 'HH:MM' → 一天内分钟数；非法回 fallback。 */
function parseClock(value: string | undefined, fallback: number): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(String(value ?? '').trim());
  if (!match) return fallback;
  return Number(match[1]) * 60 + Number(match[2]);
}

function minutesOf(date: Date): number {
  return date.getHours() * 60 + date.getMinutes();
}

/** minutes 是否落在含头不含尾的窗口（跨午夜窗口 start > end）。 */
function inWindow(minutes: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

function asDate(now: Date | number): Date {
  return now instanceof Date ? now : new Date(now);
}

/** 此刻在配置的夜间窗口内吗（本地时区）。 */
export function isNight(now: Date | number, config: CompanionConfig = COMPANION_DEFAULTS): boolean {
  return inWindow(
    minutesOf(asDate(now)),
    parseClock(config.nightStart, 1350),
    parseClock(config.nightEnd, 480),
  );
}

/** 此刻在（可选的）深夜硬静音段内吗。 */
export function isDeepQuiet(
  now: Date | number,
  config: CompanionConfig = COMPANION_DEFAULTS,
): boolean {
  if (config.deepQuiet !== true) return false;
  return inWindow(
    minutesOf(asDate(now)),
    parseClock(config.deepQuietStart, 150),
    parseClock(config.deepQuietEnd, 420),
  );
}

/**
 * 抽样下一次主动前的等待。夜间用更宽的独立窗口；忙时段或冷落串把抽样
 * 偏向窗口远端。配置区间是硬边界：stretch 与 decay 再叠加也落不出
 * [intervalMin, intervalMax]（a47098a5）。
 */
export function pickDelay(
  now: Date | number,
  options: {
    config?: CompanionConfig;
    mood?: Mood | unknown;
    random?: () => number;
  } = {},
): number {
  const config = options.config ?? COMPANION_DEFAULTS;
  const random = options.random ?? Math.random;
  const date = asDate(now);
  const night = isNight(date, config);
  const min = night ? config.nightIntervalMinMs : config.dayIntervalMinMs;
  const max = night ? config.nightIntervalMaxMs : config.dayIntervalMaxMs;
  const stretch = PHASE_STRETCH[phaseOf(date).id] ?? 1;
  const multiplier = intervalMultiplier(options.mood, { decay: config.decay });
  // 算式：bias = 1 − (stretch×multiplier)^-0.5 ∈ [0,1)；
  // biased = position + (1−position)×bias，钳到 [0,1] → delay ∈ [min,max]
  const bias = 1 - (stretch * multiplier) ** -0.5;
  const position = random();
  const biased = Math.min(1, Math.max(0, position + (1 - position) * bias));
  return Math.round(min + (max - min) * biased);
}

/** 抽样对方说话后保持的静默时长（每次等待独立抽样）。 */
export function pickQuietDelay(
  options: { config?: CompanionConfig; random?: () => number } = {},
): number {
  const config = options.config ?? COMPANION_DEFAULTS;
  const random = options.random ?? Math.random;
  const min = config.quietAfterUserMinMs;
  const max = config.quietAfterUserMaxMs;
  return Math.round(min + random() * (max - min));
}

/** 日配额计数（date 键 = 本地日期，新的一天归零）。 */
export interface DailyCounters {
  readonly date: string;
  readonly day: number;
  readonly night: number;
}

/** 本地日期键（YYYY-MM-DD，零填充）。 */
export function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** 新计数器。 */
export function emptyDailyCounters(now: Date | number): DailyCounters {
  return { date: localDateKey(asDate(now)), day: 0, night: 0 };
}

function rollCounters(counters: DailyCounters | unknown, now: Date): DailyCounters {
  const key = localDateKey(now);
  if (
    typeof counters === 'object' &&
    counters !== null &&
    (counters as DailyCounters).date === key
  ) {
    return counters as DailyCounters;
  }
  return { date: key, day: 0, night: 0 };
}

/** 唤醒与否的裁决（含原因，供日志/回执精确解释她为何安静）。 */
export interface WakeDecision {
  readonly allowed: boolean;
  readonly reason: string;
  /** 仅 allowed 时有意义：本次是否计入夜间桶。 */
  readonly night?: boolean;
}

/**
 * 此刻允许主动吗。检查顺序（dsh-im 同款）：
 * disabled → deep-quiet（forced 跳过）→ cooled-down → daily-cap
 * （forced 跳过）→ quiet-after-user（forced 时 quiet=0）→ ok。
 * forced（操作者显式要求，如设置页「立即唤醒」）绕过 deep-quiet/cap/
 * 安静窗，但只有总开关能拦它。
 */
export function evaluateWake(input: {
  readonly now: Date | number;
  readonly config?: CompanionConfig;
  readonly mood?: Mood | unknown;
  readonly counters?: DailyCounters | unknown;
  readonly lastUserAt?: number | null;
  readonly random?: () => number;
  readonly forced?: boolean;
}): WakeDecision {
  const config = input.config ?? COMPANION_DEFAULTS;
  const random = input.random ?? Math.random;
  const forced = input.forced === true;
  const date = asDate(input.now);
  if (config.enabled !== true) return { allowed: false, reason: 'disabled' };
  if (!forced && isDeepQuiet(date, config)) return { allowed: false, reason: 'deep-quiet' };
  const mood = normalizeMood(input.mood);
  if (mood.consecutiveIgnored >= 4) {
    // 长冷落保留地板：她还是会（低频地）问候一下
    const floor = 0.35;
    if (random() > floor) return { allowed: false, reason: 'cooled-down' };
  }
  const rolled = rollCounters(input.counters, date);
  const night = isNight(date, config);
  if (!forced) {
    const cap = night ? config.nightCap : config.dayCap;
    const used = night ? rolled.night : rolled.day;
    if (used >= cap) return { allowed: false, reason: 'daily-cap' };
  }
  if (typeof input.lastUserAt === 'number' && input.lastUserAt > 0) {
    // forced = 操作者明确要她现在开口；安静窗防的是不请自来
    const quiet = forced ? 0 : pickQuietDelay({ config, random });
    if (date.getTime() - input.lastUserAt < quiet) {
      return { allowed: false, reason: 'quiet-after-user' };
    }
  }
  return { allowed: true, reason: 'ok', night };
}

/** 记一次已送达的主动（计入昼夜桶，跨日自动重置）。 */
export function recordWake(
  counters: DailyCounters | unknown,
  now: Date | number,
  outcome: { night: boolean },
): DailyCounters {
  const rolled = rollCounters(counters, asDate(now));
  return outcome.night
    ? { ...rolled, night: rolled.night + 1 }
    : { ...rolled, day: rolled.day + 1 };
}

/** 今日剩余配额（/status 第四行用）。 */
export function remainingToday(
  counters: DailyCounters | unknown,
  now: Date | number,
  config: CompanionConfig = COMPANION_DEFAULTS,
): { cap: number; used: number; remaining: number; night: boolean } {
  const date = asDate(now);
  const rolled = rollCounters(counters, date);
  const night = isNight(date, config);
  const cap = night ? config.nightCap : config.dayCap;
  const used = night ? rolled.night : rolled.day;
  return { cap, used, remaining: Math.max(0, cap - used), night };
}
