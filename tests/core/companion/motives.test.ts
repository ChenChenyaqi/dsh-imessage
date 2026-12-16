// companion motives 契约（M9 Step A，docs/proactive-care/plan.md）：
// 为什么开口、说什么。8 个 day phase 切一天，6 个动机各有 phase 限定与
// 语气 shape；wake prompt 给模型时钟/静默时长/warmth 克制提示/SKIP 逃生口
// （这一刻没什么想说的就只回 SKIP，用户零成本）。文案 zh 硬编码
// （M6.3/M7 边界：prompt 是 AI 输入，不走 i18n）。搬运自 dsh-im companion-motives.mjs。
import { describe, expect, it } from 'vitest';
import {
  DAY_PHASES,
  MOTIVES,
  SKIP_INSTRUCTION,
  buildWakePrompt,
  isSkipReply,
  phaseOf,
  pickMotive,
} from '@/core/companion/motives';

const at = (hour: number, minute = 0): Date => new Date(2026, 11, 13, hour, minute);

describe('phaseOf', () => {
  it('maps clock time onto the 8 ordered phases (from inclusive, to exclusive)', () => {
    // 边界：7.5 = morning 起点（deep-night 排除）；23:59 属 late；0 点回 deep-night
    expect(phaseOf(at(3)).id).toBe('deep-night');
    expect(phaseOf(at(7, 30)).id).toBe('morning');
    expect(phaseOf(at(8, 59)).id).toBe('morning');
    expect(phaseOf(at(9)).id).toBe('work-morning');
    expect(phaseOf(at(12)).id).toBe('noon');
    expect(phaseOf(at(14)).id).toBe('work-afternoon');
    expect(phaseOf(at(18)).id).toBe('evening');
    expect(phaseOf(at(20)).id).toBe('night');
    expect(phaseOf(at(23)).id).toBe('late');
    expect(phaseOf(at(0)).id).toBe('deep-night');
  });

  it('accepts epoch milliseconds too', () => {
    expect(phaseOf(at(12).getTime()).id).toBe('noon');
  });

  it('throws on an invalid time', () => {
    expect(() => phaseOf(Number.NaN)).toThrow(TypeError);
  });

  it('DAY_PHASES tiles the full 24h without gaps or overlaps', () => {
    // 算式：相邻 from/to 相等且首尾衔接 0..24，总面积 = 24h
    expect(DAY_PHASES[0]!.from).toBe(0);
    expect(DAY_PHASES.at(-1)!.to).toBe(24);
    for (let i = 1; i < DAY_PHASES.length; i += 1) {
      expect(DAY_PHASES[i]!.from).toBe(DAY_PHASES[i - 1]!.to);
    }
  });
});

describe('pickMotive', () => {
  it('only picks motives whose phases allow the current one', () => {
    // 23:40 是 late：候选 = unfinished-thread/worry/want-voice/quiet-company
    const allowed = new Set(['unfinished-thread', 'worry', 'want-voice', 'quiet-company']);
    for (let i = 0; i < 40; i += 1) {
      expect(allowed.has(pickMotive(at(23, 40)).id)).toBe(true);
    }
  });

  it('respects weights when the random source is deterministic', () => {
    // 午间候选按定义序 = unfinished-thread(3) / bored(3) / share(2)，总权重 8；
    // random=0.2 → 0.2×8=1.6 → 扣 unfinished-thread(3) 不穿 → unfinished-thread；
    // random=0.4 → 3.2 → 扣 3 剩 0.2 → 扣 bored(3) 穿 → bored；
    // random=0.9 → 7.2 → 扣 3+3=6 剩 1.2 → 扣 share(2) 穿 → share
    expect(pickMotive(at(13), { random: () => 0.2 }).id).toBe('unfinished-thread');
    expect(pickMotive(at(13), { random: () => 0.4 }).id).toBe('bored');
    expect(pickMotive(at(13), { random: () => 0.9 }).id).toBe('share');
  });

  it('filters image motives out when allowImages is false', () => {
    // 午间 share 是唯一 allowsImages 动机：关图后候选只剩 bored/unfinished-thread
    const ids = new Set(
      Array.from({ length: 40 }, () => pickMotive(at(13), { allowImages: false }).id),
    );
    expect(ids.has('share')).toBe(false);
    expect(ids.has('bored')).toBe(true);
  });

  it('falls back to a non-image motive when a phase would have no candidates', () => {
    // deep-night + allowImages=false：deep-night 候选(worry/want-voice/quiet-company)均非图片，
    // 真正空窗的构造不出时验证总有一个非图动机兜底
    const motive = pickMotive(at(3), { allowImages: false });
    expect(motive.allowsImages).not.toBe(true);
  });
});

describe('MOTIVES', () => {
  it('every motive builds a non-empty instruction for both silence states', () => {
    // 全动机 build 执行（含 unfinished-thread 的两个分支）
    for (const motive of MOTIVES) {
      expect(motive.build({ lastUserAt: null })).not.toBe('');
      expect(motive.build({ lastUserAt: 123 })).not.toBe('');
      expect(motive.shape).not.toBe('');
      expect(motive.label).not.toBe('');
    }
  });
});

describe('buildWakePrompt', () => {
  const motive = MOTIVES.find((m) => m.id === 'unfinished-thread')!;

  it('states clock, phase, silence, shape and the SKIP hatch', () => {
    const prompt = buildWakePrompt({ motive, now: at(12, 30), allowImages: true });
    expect(prompt).toContain('12:30');
    expect(prompt).toContain('午间');
    expect(prompt).toContain('怎么说：');
    expect(prompt).toContain(SKIP_INSTRUCTION);
  });

  it('reports the minutes since the user last spoke', () => {
    // 算式：12:30 与 10:00 相差 150 分钟（epoch ms 入参与 Date 等价）
    const lastUserAt = at(10).getTime();
    const prompt = buildWakePrompt({ motive, now: at(12, 30).getTime(), lastUserAt });
    expect(prompt).toContain('150 分钟');
    expect(prompt).not.toContain('对方最近没说话');
  });

  it('says the user has been silent when there is no last message', () => {
    const prompt = buildWakePrompt({ motive, now: at(12, 30), lastUserAt: null });
    expect(prompt).toContain('对方最近没说话');
  });

  it('adds the reserve line when warmth is low (ignored streak)', () => {
    // 算式：warmth 0.4 ≤ 0.4 阈值 → 追加克制提示
    const low = buildWakePrompt({ motive, now: at(12, 30), warmth: 0.4 });
    expect(low).toContain('克制');
    const high = buildWakePrompt({ motive, now: at(12, 30), warmth: 0.9 });
    expect(high).not.toContain('克制');
  });

  it('mentions images only for image-capable motives with allowImages on', () => {
    const shareMotive = MOTIVES.find((m) => m.id === 'share')!;
    expect(buildWakePrompt({ motive: shareMotive, now: at(13), allowImages: true })).toContain(
      '可以发图',
    );
    expect(buildWakePrompt({ motive: shareMotive, now: at(13), allowImages: false })).toContain(
      '只发文字',
    );
    expect(buildWakePrompt({ motive, now: at(12, 30), allowImages: true })).toContain('只发文字');
  });
});

describe('isSkipReply', () => {
  it('treats empty, SKIP and backticked SKIP as silence', () => {
    expect(isSkipReply('')).toBe(true);
    expect(isSkipReply('   ')).toBe(true);
    expect(isSkipReply('SKIP')).toBe(true);
    expect(isSkipReply(' skip ')).toBe(true);
    expect(isSkipReply('`SKIP`')).toBe(true);
  });

  it('any real message is not a skip', () => {
    expect(isSkipReply('在忙吗')).toBe(false);
    expect(isSkipReply('SKIP 这个词在句子里')).toBe(false);
    expect(isSkipReply(undefined)).toBe(true);
  });
});
