// companion controller 契约（M9 Step B，docs/proactive-care/plan.md）：
// per-key timer 生命周期 + wake 执行流 + 状态持久化 + busy 检查（分叉②α）
// + forced 中性（分叉⑦）+ 配置热更 + stop 收口。
//
// 语义搬运自 dsh-im companion-controller.mjs，per-key 化：
// - SKIP 也花日配额（她醒了但选择沉默 = 一次主动尝试）
// - forced（立即唤醒）：花不计数、不记 pending、不改 warmth、绕 deep-quiet
//   /cap/quiet 窗，但 disabled 与 busy 仍拦
// - 送达即 nextMood('ignored')，对方回复恢复（noteUserMessage）
// - 命令消息不重置安静钟（0e8b2969：调用点跳过，controller 内 command=true 短路）
import { describe, expect, it } from 'vitest';
import { createCompanionController, type CompanionDeps } from '@/core/companion/controller';
import type { CompanionState } from '@/core/companion/state';
import { localDateKey } from '@/core/companion/scheduler';

const MINUTE = 60_000;

/** 可控时钟：从 2026-12-13 12:00（午间）起。 */
function makeClock(startMs: number) {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
      return current;
    },
  };
}

interface Harness {
  deps: CompanionDeps;
  state: { value: unknown };
  saved: CompanionState[];
  timers: Map<string, { ms: number; fn: () => void }>;
  fired: { key: string }[];
  asks: { key: string; prompt: string; signal: AbortSignal }[];
  delivers: { key: string; sessionId: string; text: string; signal: AbortSignal }[];
  logs: { level: string; event: string; fields: Record<string, unknown> }[];
  busyKeys: Set<string>;
  targets: { conversationKey: string; sessionId: string }[];
  clock: ReturnType<typeof makeClock>;
}

function makeHarness(
  options: {
    startAt?: number;
    config?: Record<string, unknown>;
    persisted?: unknown;
    random?: () => number;
  } = {},
): Harness {
  const startAt = options.startAt ?? new Date(2026, 11, 13, 12).getTime();
  const clock = makeClock(startAt);
  const state = { value: options.persisted ?? { conversations: {} } };
  const saved: CompanionState[] = [];
  const timers = new Map<string, { ms: number; fn: () => void }>();
  let timerSeq = 0;
  const asks: Harness['asks'] = [];
  const delivers: Harness['delivers'] = [];
  const logs: Harness['logs'] = [];
  const busyKeys = new Set<string>();
  const targets: Harness['targets'] = [
    { conversationKey: '+8613800000000', sessionId: 'session-a' },
  ];
  const deps: CompanionDeps = {
    config: options.config,
    loadState: () => state.value,
    saveState: (next) => {
      saved.push(next);
      state.value = next;
    },
    targets: () => targets,
    ask: async (key, prompt, signal) => {
      asks.push({ key, prompt, signal });
      return '在忙吗？';
    },
    deliver: async (key, sessionId, text, signal) => {
      delivers.push({ key, sessionId, text, signal });
    },
    busy: (key) => busyKeys.has(key),
    log: {
      info: (event, fields) => logs.push({ level: 'info', event, fields: { ...fields } }),
      warn: (event, fields) => logs.push({ level: 'warn', event, fields: { ...fields } }),
      error: (event, fields) => logs.push({ level: 'error', event, fields: { ...fields } }),
    },
    now: clock.now,
    random: options.random ?? (() => 0),
    setTimer: (ms, fn) => {
      const handle = { ms, fn };
      const id = `t${(timerSeq += 1)}`;
      timers.set(id, handle);
      return () => timers.delete(id);
    },
  };
  return { deps, state, saved, timers, fired: [], asks, delivers, logs, busyKeys, targets, clock };
}

/** 触发第一个已排 timer（返回被调度的 ms）。 */
function fireFirstTimer(h: Harness): number {
  const [id, handle] = [...h.timers.entries()][0]!;
  h.timers.delete(id);
  handle.fn();
  return handle.ms;
}

const ARMED_MIN = 45 * MINUTE;
/** 午间基准时钟（多数用例的 startAt；深夜用例自定义）。 */
const noon = new Date(2026, 11, 13, 12).getTime();

describe('start / arm', () => {
  it('arms one timer per bound target when enabled', () => {
    const h = makeHarness({ config: { enabled: true } });
    const controller = createCompanionController(h.deps);
    controller.start();
    expect(h.timers).toHaveLength(1);
    const armed = [...h.timers.values()][0];
    // random=0 + 午间（stretch=1）+ 满格 → delay = 白天 min 45min
    expect(armed?.ms).toBe(ARMED_MIN);
  });

  it('arms nothing when disabled (safety default)', () => {
    const h = makeHarness();
    const controller = createCompanionController(h.deps);
    controller.start();
    expect(h.timers).toHaveLength(0);
  });

  it('persists nextWakeAt per entry when arming', () => {
    const h = makeHarness({ config: { enabled: true } });
    const controller = createCompanionController(h.deps);
    controller.start();
    const entry = (h.state.value as CompanionState).conversations['+8613800000000']!;
    expect(entry.nextWakeAt).toBe(h.clock.now() + ARMED_MIN);
  });

  it('does not arm for unbound keys; attach() arms later', () => {
    const h = makeHarness({ config: { enabled: true } });
    h.targets.length = 0;
    const controller = createCompanionController(h.deps);
    controller.start();
    expect(h.timers).toHaveLength(0);
    h.targets.push({ conversationKey: '+8613800000001', sessionId: 'session-b' });
    controller.attach('+8613800000001');
    expect(h.timers).toHaveLength(1);
  });
});

describe('wake (timer-driven)', () => {
  it('asks, delivers and records the attempt when the model speaks', async () => {
    const h = makeHarness({ config: { enabled: true } });
    const controller = createCompanionController(h.deps);
    controller.start();
    fireFirstTimer(h);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.asks).toHaveLength(1);
    expect(h.asks[0]!.key).toBe('+8613800000000');
    // prompt 是 buildWakePrompt 的产物（含逃生口指令）
    expect(h.asks[0]!.prompt).toContain('你想主动找他');
    expect(h.asks[0]!.prompt).toContain('SKIP');
    expect(h.delivers).toHaveLength(1);
    expect(h.delivers[0]!.text).toBe('在忙吗？');
    const entry = (h.state.value as CompanionState).conversations['+8613800000000']!;
    // 送达：日配额 +1、pending 起算、warmth 衰减（ignored）
    expect(entry.counters.day).toBe(1);
    expect(entry.pendingSince).toBe(h.clock.now());
    expect(entry.mood.warmth).toBeCloseTo(0.8, 10);
    expect(entry.lastDeliveredAt).toBe(h.clock.now());
    // 重新排程（下一个 45min timer）
    expect(h.timers).toHaveLength(1);
    const log = h.logs.find((l) => l.event === 'companion.delivered');
    expect(log?.fields['motive']).toEqual(expect.any(String));
    expect(log?.fields['chars']).toBe(4);
  });

  it('a SKIP reply stays silent but still spends the daily quota', async () => {
    const h = makeHarness({ config: { enabled: true } });
    h.deps = { ...h.deps, ask: async () => 'SKIP' };
    const controller = createCompanionController(h.deps);
    controller.start();
    fireFirstTimer(h);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.delivers).toHaveLength(0);
    const entry = (h.state.value as CompanionState).conversations['+8613800000000']!;
    // SKIP = 她醒了但选择沉默：配额照花（防 SKIP 循环刷），不记 pending/衰减
    expect(entry.counters.day).toBe(1);
    expect(entry.pendingSince).toBeNull();
    expect(entry.mood.warmth).toBe(1);
    expect(entry.lastWakeAt).toBe(h.clock.now());
    expect(h.logs.find((l) => l.event === 'companion.silent')).toBeDefined();
    // 重新排程
    expect(h.timers).toHaveLength(1);
  });

  it('an ask failure keeps the rhythm state untouched and re-arms', async () => {
    const h = makeHarness({ config: { enabled: true } });
    h.deps = {
      ...h.deps,
      ask: async () => {
        throw new Error('harness down');
      },
    };
    const controller = createCompanionController(h.deps);
    controller.start();
    fireFirstTimer(h);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.delivers).toHaveLength(0);
    const entry = (h.state.value as CompanionState).conversations['+8613800000000']!;
    // ask 失败：没产出不算冷落（mood/计数/pending 全不动）
    expect(entry.counters.day).toBe(0);
    expect(entry.mood.warmth).toBe(1);
    expect(entry.pendingSince).toBeNull();
    expect(h.logs.find((l) => l.event === 'companion.ask-failed')).toBeDefined();
    expect(h.timers).toHaveLength(1);
  });

  it('a deliver failure does not count the attempt', async () => {
    const h = makeHarness({ config: { enabled: true } });
    h.deps = {
      ...h.deps,
      deliver: async () => {
        throw new Error('automation denied');
      },
    };
    const controller = createCompanionController(h.deps);
    controller.start();
    fireFirstTimer(h);
    await Promise.resolve();
    await Promise.resolve();
    const entry = (h.state.value as CompanionState).conversations['+8613800000000']!;
    // 没送达：不计数、不 pending、不衰减
    expect(entry.counters.day).toBe(0);
    expect(entry.pendingSince).toBeNull();
    expect(entry.mood.warmth).toBe(1);
    expect(h.logs.find((l) => l.event === 'companion.deliver-failed')).toBeDefined();
    expect(h.timers).toHaveLength(1);
  });

  it('respects the daily cap: the 6th day wake is skipped', async () => {
    const h = makeHarness({
      startAt: noon,
      config: { enabled: true },
      persisted: {
        conversations: {
          '+8613800000000': {
            mood: { warmth: 1, consecutiveIgnored: 0 },
            counters: { date: localDateKey(new Date(noon)), day: 5, night: 0 },
            lastUserAt: null,
            lastWakeAt: null,
            lastDeliveredAt: null,
            pendingSince: null,
            nextWakeAt: null,
          },
        },
      },
    });
    const controller = createCompanionController(h.deps);
    controller.start();
    fireFirstTimer(h);
    await Promise.resolve();
    await Promise.resolve();
    // dayCap=5 已用满 → 拒绝（random=0 不影响 cap 判定）
    expect(h.asks).toHaveLength(0);
    const skipped = h.logs.find((l) => l.event === 'companion.wake-skipped');
    expect(skipped?.fields['reason']).toBe('daily-cap');
    // 拒绝后重排
    expect(h.timers).toHaveLength(1);
  });

  it('keeps quiet right after the user spoke (sampled window)', async () => {
    const h = makeHarness({
      startAt: noon,
      config: { enabled: true },
      persisted: {
        conversations: {
          '+8613800000000': {
            mood: { warmth: 1, consecutiveIgnored: 0 },
            counters: { date: localDateKey(new Date(noon)), day: 0, night: 0 },
            // 30 分钟前说过话；random=0 → quiet=40min → 30 < 40 → 拒
            lastUserAt: noon - 30 * MINUTE,
            lastWakeAt: null,
            lastDeliveredAt: null,
            pendingSince: null,
            nextWakeAt: null,
          },
        },
      },
    });
    const controller = createCompanionController(h.deps);
    controller.start();
    fireFirstTimer(h);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.asks).toHaveLength(0);
    const skipped = h.logs.find((l) => l.event === 'companion.wake-skipped');
    expect(skipped?.fields['reason']).toBe('quiet-after-user');
  });

  it('skips when the pipeline is busy on that key (fork ②α)', async () => {
    const h = makeHarness({ config: { enabled: true } });
    h.busyKeys.add('+8613800000000');
    const controller = createCompanionController(h.deps);
    controller.start();
    fireFirstTimer(h);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.asks).toHaveLength(0);
    const skipped = h.logs.find((l) => l.event === 'companion.wake-skipped');
    expect(skipped?.fields['reason']).toBe('busy');
    // busy 跳过 = 本次放弃，稍后再试（重排）
    expect(h.timers).toHaveLength(1);
  });

  it('serialises wake attempts (one in flight at a time)', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = makeHarness({ config: { enabled: true } });
    h.deps = {
      ...h.deps,
      ask: async (key, prompt, signal) => {
        h.asks.push({ key, prompt, signal });
        await gate;
        return '迟到的话';
      },
    };
    const controller = createCompanionController(h.deps);
    controller.start();
    const first = fireFirstTimer(h);
    void first;
    const busyResult = await controller.triggerNow('+8613800000000');
    expect(busyResult).toEqual({ delivered: false, reason: 'busy' });
    release();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.asks).toHaveLength(1);
  });
});

describe('triggerNow (forced, fork ⑦)', () => {
  const night = new Date(2026, 11, 13, 3).getTime(); // 03:00 深夜

  it('delivers immediately and changes no rhythm state', async () => {
    const h = makeHarness({
      startAt: new Date(2026, 11, 13, 12).getTime(),
      config: { enabled: true, deepQuiet: true },
    });
    const controller = createCompanionController(h.deps);
    controller.start();
    const result = await controller.triggerNow('+8613800000000');
    expect(result.delivered).toBe(true);
    expect(result.motive).toEqual(expect.any(String));
    const entry = (h.state.value as CompanionState).conversations['+8613800000000']!;
    // forced 中性：不计数、不 pending、不衰减、绕 deep-quiet
    expect(entry.counters.day).toBe(0);
    expect(entry.pendingSince).toBeNull();
    expect(entry.mood.warmth).toBe(1);
    // 送达了
    expect(h.delivers).toHaveLength(1);
  });

  it('ignores deep quiet and the daily cap but not the master switch', async () => {
    const h = makeHarness({
      startAt: night,
      config: { enabled: true, deepQuiet: true },
      persisted: {
        conversations: {
          '+8613800000000': {
            mood: { warmth: 1, consecutiveIgnored: 0 },
            counters: { date: localDateKey(new Date(night)), day: 5, night: 2 },
            lastUserAt: night - 10 * MINUTE,
            lastWakeAt: null,
            lastDeliveredAt: null,
            pendingSince: null,
            nextWakeAt: null,
          },
        },
      },
    });
    const controller = createCompanionController(h.deps);
    controller.start();
    // 深夜 + deepQuiet + 配额满 + 刚说话 → forced 全绕过，照常送达
    const result = await controller.triggerNow('+8613800000000');
    expect(result.delivered).toBe(true);

    // 总开关仍拦
    const off = makeHarness({ startAt: night });
    const controllerOff = createCompanionController(off.deps);
    controllerOff.start();
    const offResult = await controllerOff.triggerNow('+8613800000000');
    expect(offResult).toEqual({ delivered: false, reason: 'disabled' });
    expect(controllerOff.statusLine('+8613800000000').enabled).toBe(false);
  });

  it('re-arms another key whose timer fires while a wake is in flight (P0)', async () => {
    // #1：wake 单飞期间另一 key 的 timer 触发——必须重排，否则该 key 永久失联
    const h = makeHarness({ config: { enabled: true } });
    // 两个绑定目标
    h.targets.push({ conversationKey: '+8613900000000', sessionId: 'session-b' });
    // 手工造出两个 timer：模拟双 key armed
    const controller = createCompanionController(h.deps);
    controller.start();
    expect(h.timers.size).toBe(2);

    // 卡住第一个 key 的 wake（ask 永不返回）
    let releaseAsk: (() => void) | undefined;
    const askGate = new Promise<void>((resolve) => {
      releaseAsk = resolve;
    });
    (h.deps as { ask: (typeof h.deps)['ask'] }).ask = async () => {
      await askGate;
      return '嗯';
    };
    // harness timers 键是自增 id，arm 顺序 = targets 顺序（A 先 B 后）
    const [idA, handleA] = [...h.timers.entries()][0]!;
    const [idB, handleB] = [...h.timers.entries()][1]!;
    h.timers.delete(idA);
    void handleA.fn(); // key A 的 wake 进入在途（ask 卡住）

    // key B 的 timer 在 A 在途期间触发
    h.timers.delete(idB);
    handleB.fn();

    // busy 早退但必须重排：B 的 timer 回来了（arm 重排写入同一 fake map）
    expect(h.timers.size).toBe(1);
    expect(h.logs.find((l) => l.event === 'companion.wake-skipped')?.fields['reason']).toBe('busy');

    releaseAsk?.();
  });

  it('reports busy when the pipeline holds that key', async () => {
    const h = makeHarness({ config: { enabled: true } });
    h.busyKeys.add('+8613800000000');
    const controller = createCompanionController(h.deps);
    controller.start();
    const result = await controller.triggerNow('+8613800000000');
    expect(result).toEqual({ delivered: false, reason: 'busy' });
  });

  it('reports no-target for an unbound key', async () => {
    const h = makeHarness({ config: { enabled: true } });
    const controller = createCompanionController(h.deps);
    controller.start();
    const result = await controller.triggerNow('+8613999999999');
    expect(result).toEqual({ delivered: false, reason: 'no-target' });
  });

  it('sweeps stale timers for keys that lost their binding on re-arm', () => {
    const h = makeHarness({ config: { enabled: true } });
    const controller = createCompanionController(h.deps);
    controller.start();
    expect(h.timers.size).toBe(1); // key armed

    // 绑定消失（宿主侧解绑/归档）：真变化的热更触发 armAll 清残留 timer
    // （#5 防重掷：同值 patch 不再触发——enabled 已是 true，需带真变化字段）
    h.targets.splice(0, h.targets.length);
    controller.updateConfig({ dayCap: 3 });
    expect(h.timers.size).toBe(0);
    // 同值重发（幂等：无变化不 armAll，也不复活残留）
    controller.updateConfig({ dayCap: 3 });
    expect(h.timers.size).toBe(0);
  });

  it('re-arms (not polls) when a timer fires after the binding is gone', async () => {
    const h = makeHarness({ config: { enabled: true } });
    const controller = createCompanionController(h.deps);
    controller.start();

    h.targets.splice(0, h.targets.length);
    fireFirstTimer(h); // timer 已在握：绑定已消失的迟到触发

    expect(h.asks).toHaveLength(0);
    expect(h.delivers).toHaveLength(0);
    // 220：no-target 且非 forced → 重新 arm（排下一轮，而非放弃）
    expect(h.timers.size).toBe(1);
    expect(h.logs.find((l) => l.event === 'companion.wake-skipped')?.fields['reason']).toBe(
      'no-target',
    );
  });

  it('a forced wake passes the cooled-down floor via the deterministic sample', async () => {
    // consecutiveIgnored >= 4 → cooled-down 35% 地板；forced 用必过抽样（() => 0）
    const h = makeHarness({
      startAt: noon,
      config: { enabled: true },
      persisted: {
        conversations: {
          '+8613800000000': {
            mood: { warmth: 0.2, consecutiveIgnored: 5 },
            counters: { date: localDateKey(new Date(noon)), day: 0, night: 0 },
            lastUserAt: null,
            lastWakeAt: null,
            lastDeliveredAt: null,
            pendingSince: null,
            nextWakeAt: null,
          },
        },
        nextWakeAt: null,
      },
    });
    const controller = createCompanionController(h.deps);
    controller.start();

    const result = await controller.triggerNow('+8613800000000');

    // forced 绕过 35% 地板（必过抽样）送达
    expect(result.delivered).toBe(true);
    expect(h.delivers).toHaveLength(1);
    // forced 中性：ignored 计数不重置（下次非 forced 唤醒仍走地板）
    const entry = (h.state.value as CompanionState).conversations['+8613800000000']!;
    expect(entry.mood.consecutiveIgnored).toBe(5);
  });

  it('a forced wake reports ask-failed without re-arming (non-Error rejection)', async () => {
    const h = makeHarness({ startAt: noon, config: { enabled: true } });
    const controller = createCompanionController(h.deps);
    controller.start();
    expect(h.timers.size).toBe(1); // armed（真 ask 路径尚未触发）

    // 非 Error 拒绝值：String() 序列化路径（deps 面是 readonly，测试用可变视图）
    const mutableDeps = h.deps as { ask: (typeof h.deps)['ask'] };
    mutableDeps.ask = async () => {
      throw 'boom-string';
    };
    const result = await controller.triggerNow('+8613800000000');

    expect(result).toEqual({ delivered: false, reason: 'ask-failed' });
    // 274：forced 失败不重排（timer 数不变 = 原有的还在，未新增）
    expect(h.timers.size).toBe(1);
    expect(h.logs.find((l) => l.event === 'companion.ask-failed')?.fields['error']).toBe(
      'boom-string',
    );
  });

  it('logs warmth-restored when a reply resets a cooled warmth', () => {
    const h = makeHarness({
      startAt: noon,
      config: { enabled: true },
      persisted: {
        conversations: {
          '+8613800000000': {
            mood: { warmth: 0.2, consecutiveIgnored: 3 },
            counters: { date: localDateKey(new Date(noon)), day: 0, night: 0 },
            lastUserAt: noon - 60 * MINUTE,
            lastWakeAt: null,
            lastDeliveredAt: null,
            // 她主动发过且在等回复：用户回话 = warmth-restored 打点条件
            pendingSince: noon - 30 * MINUTE,
            nextWakeAt: null,
          },
        },
        nextWakeAt: null,
      },
    });
    const controller = createCompanionController(h.deps);
    controller.start();

    controller.noteUserMessage('+8613800000000', { command: false });

    expect(h.logs.find((l) => l.event === 'companion.warmth-restored')).toBeDefined();
    const entry = (h.state.value as CompanionState).conversations['+8613800000000']!;
    // 算式：0.2 + 0.25（回复回升）= 0.45
    expect(entry.mood.warmth).toBeCloseTo(0.45, 10);
    // pending 清空（不再等待）
    expect(entry.pendingSince).toBeNull();
  });

  it('a forced SKIP stays silent and does not re-arm', async () => {
    const h = makeHarness({ startAt: noon, config: { enabled: true } });
    (h.deps as { ask: (typeof h.deps)['ask'] }).ask = async () => 'SKIP';
    const controller = createCompanionController(h.deps);
    controller.start();
    expect(h.timers.size).toBe(1);

    const result = await controller.triggerNow('+8613800000000');

    // 288：forced + SKIP → 静默不重排
    expect(result).toMatchObject({ delivered: false, reason: 'skipped' });
    expect(h.timers.size).toBe(1);
    expect(h.delivers).toHaveLength(0);
    expect(h.logs.find((l) => l.event === 'companion.silent')).toBeDefined();
  });

  it('a forced deliver failure (non-Error) does not re-arm', async () => {
    const h = makeHarness({ startAt: noon, config: { enabled: true } });
    (h.deps as { deliver: (typeof h.deps)['deliver'] }).deliver = async () => {
      throw 'deliver-boom';
    };
    const controller = createCompanionController(h.deps);
    controller.start();
    expect(h.timers.size).toBe(1);

    const result = await controller.triggerNow('+8613800000000');

    // 297/299：forced + deliver 失败（String 序列化）→ 不重排
    expect(result).toEqual({ delivered: false, reason: 'deliver-failed' });
    expect(h.timers.size).toBe(1);
    expect(h.logs.find((l) => l.event === 'companion.deliver-failed')?.fields['error']).toBe(
      'deliver-boom',
    );
  });

  it('ignores a non-object config patch (defensive normalize)', () => {
    const h = makeHarness({ config: { enabled: true } });
    const controller = createCompanionController(h.deps);
    controller.start();

    // 358：非对象 patch → 空源归一化 = 维持现状（enabled 不翻转）
    controller.updateConfig('not-an-object' as never);
    expect(h.timers.size).toBe(1);
    controller.updateConfig(null as never);
    expect(h.timers.size).toBe(1);
  });

  it('reports disabled when the controller has been stopped', async () => {
    const h = makeHarness({ startAt: night, config: { enabled: true } });
    const controller = createCompanionController(h.deps);
    controller.start();
    controller.stop();

    const result = await controller.triggerNow('+8613800000000');

    expect(result).toEqual({ delivered: false, reason: 'disabled' });
    expect(h.asks).toHaveLength(0);
  });

  it('reports disabled without asking when the master switch is off', async () => {
    const h = makeHarness({ startAt: night, config: { enabled: false } });
    const controller = createCompanionController(h.deps);
    controller.start();

    const result = await controller.triggerNow('+8613800000000');

    expect(result).toEqual({ delivered: false, reason: 'disabled' });
    expect(h.asks).toHaveLength(0);
    expect(h.delivers).toHaveLength(0);
  });

  it('a forced wake does not re-arm the timer', async () => {
    const h = makeHarness({ config: { enabled: true } });
    const controller = createCompanionController(h.deps);
    controller.start();
    expect(h.timers).toHaveLength(1);
    await controller.triggerNow('+8613800000000');
    // forced 不动调度（原 timer 不受影响）
    expect(h.timers).toHaveLength(1);
  });
});

describe('noteUserMessage', () => {
  it('records the message and clears pending (warmth restored)', () => {
    const h = makeHarness({
      startAt: noon,
      persisted: {
        conversations: {
          '+8613800000000': {
            mood: { warmth: 0.4, consecutiveIgnored: 3 },
            counters: { date: localDateKey(new Date(noon)), day: 2, night: 0 },
            lastUserAt: noon - 5 * 60 * MINUTE,
            lastWakeAt: noon - 5 * 60 * MINUTE,
            lastDeliveredAt: noon - 5 * 60 * MINUTE,
            pendingSince: noon - 5 * 60 * MINUTE,
            nextWakeAt: null,
          },
        },
      },
    });
    const controller = createCompanionController(h.deps);
    controller.noteUserMessage('+8613800000000');
    const entry = (h.state.value as CompanionState).conversations['+8613800000000']!;
    expect(entry.lastUserAt).toBe(noon);
    expect(entry.pendingSince).toBeNull();
    // 回复恢复：ignored 清零，warmth +0.25（0.4 → 0.65）
    expect(entry.mood.consecutiveIgnored).toBe(0);
    expect(entry.mood.warmth).toBeCloseTo(0.65, 10);
    expect(h.logs.find((l) => l.event === 'companion.warmth-restored')).toBeDefined();
  });

  it('command messages do not reset anything (0e8b2969)', () => {
    const h = makeHarness({
      startAt: noon,
      persisted: {
        conversations: {
          '+8613800000000': {
            mood: { warmth: 0.4, consecutiveIgnored: 3 },
            counters: { date: localDateKey(new Date(noon)), day: 2, night: 0 },
            lastUserAt: noon - 5 * 60 * MINUTE,
            lastWakeAt: null,
            lastDeliveredAt: null,
            pendingSince: null,
            nextWakeAt: null,
          },
        },
      },
    });
    const controller = createCompanionController(h.deps);
    controller.noteUserMessage('+8613800000000', { command: true });
    // 命令：一切不动（安静钟不重置、mood 不恢复）
    const entry = (h.state.value as CompanionState).conversations['+8613800000000']!;
    expect(entry.lastUserAt).toBe(noon - 5 * 60 * MINUTE);
    expect(entry.mood.consecutiveIgnored).toBe(3);
  });

  it('a message with no pending outreach only refreshes lastUserAt', () => {
    const h = makeHarness({ startAt: noon });
    const controller = createCompanionController(h.deps);
    controller.noteUserMessage('+8613800000000');
    const entry = (h.state.value as CompanionState).conversations['+8613800000000']!;
    expect(entry.lastUserAt).toBe(noon);
    expect(h.logs.find((l) => l.event === 'companion.warmth-restored')).toBeUndefined();
  });
});

describe('updateConfig', () => {
  it('turning on arms; turning off disarms everything', () => {
    const h = makeHarness();
    const controller = createCompanionController(h.deps);
    controller.start();
    expect(h.timers).toHaveLength(0);
    controller.updateConfig({ enabled: true });
    expect(h.timers).toHaveLength(1);
    expect(h.logs.find((l) => l.event === 'companion.config-updated')).toBeDefined();
    controller.updateConfig({ enabled: false });
    expect(h.timers).toHaveLength(0);
  });

  it('rhythm changes re-arm with the new cadence', () => {
    const h = makeHarness({ config: { enabled: true } });
    const controller = createCompanionController(h.deps);
    controller.start();
    controller.updateConfig({ dayIntervalMinMs: 100 * MINUTE, dayIntervalMaxMs: 200 * MINUTE });
    // random=0 → 新 min = 100min
    const armed = [...h.timers.values()][0];
    expect(armed?.ms).toBe(100 * MINUTE);
  });
});

describe('stop', () => {
  it('logs wake-skipped(aborted), not ask-failed, when stop cuts an in-flight ask', async () => {
    // #12 回归：停机掐掉的轮次是生命周期事件，不按故障打 warn
    const h = makeHarness({ config: { enabled: true } });
    (h.deps as { ask: (typeof h.deps)['ask'] }).ask = async (_key, _prompt, signal) => {
      // 真 port.ask 的流响应 abort：挂起直到 signal 掐断再抛
      await new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      return '被停机掐掉的回复';
    };
    const controller = createCompanionController(h.deps);
    controller.start();
    fireFirstTimer(h);
    await Promise.resolve();
    controller.stop();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.logs.find((l) => l.event === 'companion.ask-failed')).toBeUndefined();
    const skipped = h.logs.find(
      (l) => l.event === 'companion.wake-skipped' && l.fields['reason'] === 'aborted',
    );
    expect(skipped).toBeDefined();
  });

  it('logs wake-skipped(aborted) when stop cuts an in-flight deliver', async () => {
    const h = makeHarness({ config: { enabled: true } });
    (h.deps as { deliver: (typeof h.deps)['deliver'] }).deliver = async (
      _key,
      _sessionId,
      _text,
      signal,
    ) => {
      // 真发送经 osascript 子进程响应 abort：挂起直到掐断
      await new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    };
    const controller = createCompanionController(h.deps);
    controller.start();
    fireFirstTimer(h);
    await Promise.resolve();
    controller.stop();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.logs.find((l) => l.event === 'companion.deliver-failed')).toBeUndefined();
    expect(
      h.logs.find((l) => l.event === 'companion.wake-skipped' && l.fields['reason'] === 'aborted'),
    ).toBeDefined();
  });

  it('disarms all timers and aborts an in-flight ask', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let observedSignal: AbortSignal | undefined;
    const h = makeHarness({ config: { enabled: true } });
    h.deps = {
      ...h.deps,
      ask: async (key, prompt, signal) => {
        observedSignal = signal;
        await gate;
        // 真实 port.ask 的流会因 signal abort 抛错——同款语义
        if (signal.aborted) throw new Error('aborted');
        return '被停机掐掉的回复';
      },
    };
    const controller = createCompanionController(h.deps);
    controller.start();
    fireFirstTimer(h);
    await Promise.resolve();
    controller.stop();
    expect(h.timers).toHaveLength(0);
    expect(observedSignal?.aborted).toBe(true);
    release();
    await Promise.resolve();
    await Promise.resolve();
    // 被 abort 的 ask 抛错 → ask-failed 收口，不再 deliver
    expect(h.delivers).toHaveLength(0);
  });
});

describe('multi-target independence (per-key model)', () => {
  it('each key keeps its own timer, mood and counters', async () => {
    const h = makeHarness({
      startAt: noon,
      config: { enabled: true },
      persisted: {
        conversations: {
          // A 在冷落串里；B 满格
          '+8613800000000': {
            mood: { warmth: 0.4, consecutiveIgnored: 2 },
            counters: { date: localDateKey(new Date(noon)), day: 4, night: 0 },
            lastUserAt: null,
            lastWakeAt: null,
            lastDeliveredAt: null,
            pendingSince: null,
            nextWakeAt: null,
          },
        },
      },
    });
    h.targets.push({ conversationKey: '+8613900000000', sessionId: 'session-b' });
    const controller = createCompanionController(h.deps);
    controller.start();
    // 两个 timer（A 的 decay 乘数 1+0.6×2=2.2、B 满格）
    expect(h.timers).toHaveLength(2);
    const delays = [...h.timers.values()].map((t) => t.ms);
    // 算式：A bias = 1 − (1×2.2)^-0.5 ≈ 0.326 → delay = 45+105×0.326 ≈ 79.2min
    // B（第二个 arm）满格 bias=0 → 45min；Map 顺序 = arm 顺序（A 先 targets 先）
    expect(delays[0]).toBeGreaterThan(delays[1]!);
    // B 的 wake：独立 entry（新建，满格 mood、0 计数）
    const [idB, handleB] = [...h.timers.entries()].find(([, t]) => t.ms === ARMED_MIN)!;
    h.timers.delete(idB);
    handleB.fn();
    await Promise.resolve();
    await Promise.resolve();
    const state = h.state.value as CompanionState;
    const b = state.conversations['+8613900000000']!;
    expect(b.counters.day).toBe(1);
    const a = state.conversations['+8613800000000']!;
    // A 的配额不动（4 不变）
    expect(a.counters.day).toBe(4);
  });
});

describe('statusLine', () => {
  it('reports enabled, next wake and remaining quota for one key', () => {
    const h = makeHarness({
      startAt: noon,
      config: { enabled: true },
      persisted: {
        conversations: {
          '+8613800000000': {
            mood: { warmth: 1, consecutiveIgnored: 0 },
            counters: { date: localDateKey(new Date(noon)), day: 2, night: 0 },
            lastUserAt: null,
            lastWakeAt: null,
            lastDeliveredAt: null,
            pendingSince: null,
            nextWakeAt: null,
          },
        },
      },
    });
    const controller = createCompanionController(h.deps);
    controller.start();
    const line = controller.statusLine('+8613800000000');
    // 重启重抽语义：nextWakeAt = now + 45min（random=0；mood 延续只影响抽样区间档位）
    expect(line.enabled).toBe(true);
    expect(line.nextWakeAt).toBe(noon + ARMED_MIN);
    expect(line.remaining).toEqual({ cap: 5, used: 2, remaining: 3, night: false });
    // 未知 key：默认空 entry（无唤醒安排）
    const unknown = controller.statusLine('+8613999999999');
    expect(unknown.enabled).toBe(true);
    expect(unknown.nextWakeAt).toBeNull();
  });

  it('reflects a disabled config', () => {
    const h = makeHarness();
    const controller = createCompanionController(h.deps);
    expect(controller.statusLine('+8613800000000').enabled).toBe(false);
  });
});
