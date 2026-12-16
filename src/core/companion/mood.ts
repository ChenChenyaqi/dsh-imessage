// companion 情绪（warmth）：她主动开口的热络度（M9 Step A，
// docs/proactive-care/plan.md；事实搬运自 dsh-im companion-mood.mjs）。
//
// 一个真人连续得不到回应会越来越安静而不是重复自己；对方一回复就
// 恢复热络。全部状态是纯数据，controller 负责跨重启持久化。
//
// 纯逻辑零 IO：随机性不在本模块（衰减/恢复是确定性的）。

/** 情绪衰减参数（dsh-im 同款常量，测试断言依赖这些数值）。 */
export const MOOD_DEFAULTS = Object.freeze({
  /** warmth 合法下限（地板：再冷落也不会归零）。 */
  warmth: 1,
  consecutiveIgnored: 0,
  /** 间隔乘数每次冷落 +0.6，封顶 2.5。 */
  decayStep: 0.6,
  maxDecayMultiplier: 2.5,
  /** 一条回复恢复 +0.25，封顶 1。 */
  replyRestore: 0.25,
  minWarmth: 0.2,
});

/** 一段会话的 companion 情绪（持久化在 companion.json）。 */
export interface Mood {
  /** 主动开口的热络度 ∈ [minWarmth, 1]（历史数据容忍到 2）。 */
  readonly warmth: number;
  /** 连续未被回应的主动次数（间隔拉长的驱动量）。 */
  readonly consecutiveIgnored: number;
}

/** 新会话的初始情绪。 */
export function createMood(overrides: Partial<Mood> = {}): Mood {
  return {
    warmth: MOOD_DEFAULTS.warmth,
    consecutiveIgnored: MOOD_DEFAULTS.consecutiveIgnored,
    ...overrides,
  };
}

/** 防御式归一化读回：坏值回默认（companion.json 手编/损坏场景）。 */
export function normalizeMood(value: unknown): Mood {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return createMood();
  const raw = value as Record<string, unknown>;
  const warmth = Number(raw['warmth']);
  const ignored = Number(raw['consecutiveIgnored']);
  return {
    warmth:
      Number.isFinite(warmth) && warmth >= MOOD_DEFAULTS.minWarmth && warmth <= 2
        ? warmth
        : MOOD_DEFAULTS.warmth,
    consecutiveIgnored:
      Number.isSafeInteger(ignored) && ignored >= 0 && ignored <= 100 ? ignored : 0,
  };
}

/** 应用一次结果：`ignored` = 主动了但对方沉默；`replied` = 对方回复了。 */
export function nextMood(
  mood: Mood | unknown,
  outcome: 'ignored' | 'replied' | string,
  options: { decay?: boolean } = {},
): Mood {
  const current = normalizeMood(mood);
  if (outcome === 'replied') {
    // 算式：warmth + replyRestore，封顶 1
    return {
      warmth: Math.min(1, current.warmth + MOOD_DEFAULTS.replyRestore),
      consecutiveIgnored: 0,
    };
  }
  if (outcome !== 'ignored') return current;
  const decay = options.decay !== false;
  return {
    // 算式：warmth - 0.2，地板 minWarmth
    warmth: Math.max(MOOD_DEFAULTS.minWarmth, current.warmth - 0.2),
    consecutiveIgnored: decay ? current.consecutiveIgnored + 1 : 0,
  };
}

/** 下次主动前等待多久的时间乘数（冷落越多等越久）。 */
export function intervalMultiplier(
  mood: Mood | unknown,
  options: { decay?: boolean } = {},
): number {
  const current = normalizeMood(mood);
  if (options.decay === false || current.consecutiveIgnored === 0) return 1;
  // 算式：1 + decayStep × streak，封顶 maxDecayMultiplier
  return Math.min(
    MOOD_DEFAULTS.maxDecayMultiplier,
    1 + MOOD_DEFAULTS.decayStep * current.consecutiveIgnored,
  );
}

/** /status 第四行的短标签（dsh-im 同款四档）。 */
export function moodLabel(mood: Mood | unknown): string {
  const current = normalizeMood(mood);
  if (current.consecutiveIgnored === 0) return '正常';
  if (current.consecutiveIgnored <= 1) return '略收敛';
  if (current.consecutiveIgnored <= 3) return '安静了些';
  return '很少说话';
}
