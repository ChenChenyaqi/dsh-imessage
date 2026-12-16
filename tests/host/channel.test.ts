// host/channel.ts 装配层的规格测试（M4 Step 3 · 测试先行）。
//
// startImessageChannel 把 core 全组件（probe → chatdb → gate/router/
// pipeline → sender/humanize → state/log/i18n）与宿主适配层（dsh-port）
// 组装成完整通道。apply(ctx) 只是它的薄壳（ctx → env 映射 + effect 注册
// stop），映射逻辑一行级别，不单独单测。
//
// 规格要点（M4 规划定案）：
// - 权限探测失败 = 不启动轮询，只记状态（避免半瘫状态吞消息：
//   轮询能跑但发送必失败，消息会被 claim 掉却回不出去）
// - openDb/schema 失败 = start-failed（probe 过了但库打不开，单独归因）
// - stop = abort → 等收尾 → 关库；幂等
// - 端到端 happy path：白名单消息 → fake 宿主 ask → 发送 →
//   state 落盘（cursor/seenIds/binding）——组装正确性的集成证据
// - Config schema（schemastery）：默认值与非法值拒绝（D9）

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import type { ImessageSender } from '@/core/imessage/sender';
import type { ProbeDeps } from '@/core/imessage/env';
import type { LogSink } from '@/core/log/jsonl';
import type { Paths } from '@/core/paths';
import { loadState, saveState } from '@/core/stores/state-store';
import { loadCompanionState } from '@/core/stores/companion-store';
import { makeChannelState, recordBinding } from '@/core/types/state';
import { asSessionId } from '@/core/types/dsh';
import { Config, inject, name } from '@/host';
import { startImessageChannel } from '@/host/channel';
import { insertIncomingMessage, SCHEMA_SQL } from '../helpers/chatdb-schema';
import { makeFakeDshHost } from '../helpers/fake-dsh-api';
import { makeFakeSender } from '../helpers/fake-sender';
import { makeT } from '@/core/i18n';
import { renderHelp } from '@/core/commands/catalog';
import { DEFAULT_PRESET_ID } from '@/core/types/config';

// ---------------------------------------------------------------------------
// 测试环境
// ---------------------------------------------------------------------------

const tempRoots: string[] = [];
afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

/** probe 全绿的依赖。 */
const greenProbe: ProbeDeps = {
  statFile: () => true,
  readFileHead: () => undefined,
  runAppleScript: () => undefined,
};

interface EnvOptions {
  probe?: ProbeDeps;
  /** 覆盖通道配置（默认白名单 + zh + 1ms，测试要跑得快）。 */
  config?: {
    locale?: 'zh' | 'en';
    allowlist?: readonly string[];
    intervalMs?: number;
    maxBackoffMs?: number;
    chunkedReplies?: boolean;
    maxChunks?: number;
    delayFactor?: number;
    agentPreset?: string;
    /** M7 称呼表（键 = 归一化号码）。 */
    contacts?: Record<string, string>;
  };
  /** 覆盖 openDb（模拟 db 打不开的 start-failed 路径；可抛非 Error）。 */
  openDbThrows?: unknown;
  /** M9 companion 配置块（宽松形状）。 */
  companion?: Record<string, unknown>;
  /** M9 companion 排程 fake（不注入 = 真定时器，测试只验 armed 态）。 */
  setTimer?: (ms: number, fn: () => void) => () => void;
  /** M9 贴纸目录列举 fake（不注入 = 真读 paths.stickersDir）。 */
  stickers?: { list(): string[] };
}

function makeEnv(options: EnvOptions = {}) {
  const host = makeFakeDshHost();
  const sender = makeFakeSender();
  const root = mkdtempSync(join(tmpdir(), 'channel-test-'));
  tempRoots.push(root);
  const paths: Paths = {
    root,
    stateFile: join(root, 'state.json'),
    companionStateFile: join(root, 'companion.json'),
    logDir: join(root, 'logs'),
    conversationsDir: join(root, 'conversations'),
    stickersDir: join(root, 'stickers'),
  };
  const logLines: Array<Record<string, unknown>> = [];
  const sink: LogSink = (line) => logLines.push(JSON.parse(line) as Record<string, unknown>);
  const openDbCalls = { count: 0 };
  let db: DatabaseSync | undefined;
  let nextRowId = 1;
  // M9 companion fake 排程：key = 递增 id；fire 由测试驱动
  const timers = new Map<string, { ms: number; fn: () => void }>();
  let timerSeq = 0;

  /** 设置/覆盖初始 contacts（start 前调用；热更测试直接走 updateConfig）。 */
  const setContacts = (contacts: Record<string, string>): void => {
    options.config = {
      allowlist: ['+8613800000000'],
      locale: 'zh',
      intervalMs: 1,
      ...(options.config ?? {}),
      contacts,
    };
  };

  const start = () =>
    startImessageChannel(
      {
        ...(options.companion === undefined ? {} : { companion: options.companion }),
        ...(options.config ?? { allowlist: ['+8613800000000'], locale: 'zh', intervalMs: 1 }),
      },
      {
        services: host.services,
        events: host,
        paths,
        probe: options.probe ?? greenProbe,
        sender: sender as ImessageSender,
        openDb: () => {
          if (options.openDbThrows) throw options.openDbThrows;
          openDbCalls.count += 1;
          db = new DatabaseSync(':memory:');
          db.exec(SCHEMA_SQL);
          return db;
        },
        logSink: sink,
        ...(options.setTimer === undefined
          ? {}
          : {
              setTimer: (ms: number, fn: () => void) => {
                const id = `t${(timerSeq += 1)}`;
                timers.set(id, { ms, fn });
                return () => timers.delete(id);
              },
            }),
        ...(options.stickers === undefined ? {} : { stickers: options.stickers }),
        // 真 sleep（1ms 宏任务）：no-op sleep 会让空转轮询饿死事件循环，
        // stop() 永远排不上队；1ms 间隔已足够快
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      },
    );

  return {
    host,
    sender,
    paths,
    logLines,
    openDbCalls,
    start,
    setContacts,
    /** companion fake 排程表（注入 setTimer 才有内容）。 */
    timers,
    /** 启动后插一条新消息（首启水位不回放历史——M3 定案）；rowid 自增。 */
    insertAfterStart(text: string, guid: string, handleId = '+8613800000000') {
      if (!db) throw new Error('db not open');
      insertIncomingMessage(db, { rowid: nextRowId++, guid, handleId, text });
    },
  };
}

// ---------------------------------------------------------------------------
// probe 门卫与启动失败
// ---------------------------------------------------------------------------

describe('channel · probe gate', () => {
  it('does not open the db or start polling when disk probe fails', async () => {
    const env = makeEnv({ probe: { ...greenProbe, statFile: () => false } });

    const channel = env.start();

    expect(channel.status().phase).toBe('probe-failed');
    expect(env.openDbCalls.count).toBe(0); // 半瘫防线：不碰库不轮询
    expect(env.logLines).toContainEqual(expect.objectContaining({ event: 'channel.probe-failed' }));
    await channel.stop(); // 无害
  });

  it('does not publish peer notes when the probe gate fails', async () => {
    const env = makeEnv({ probe: { ...greenProbe, statFile: () => false } });
    saveState(
      env.paths.stateFile,
      recordBinding(makeChannelState(), '+8613800000000', asSessionId('imessage-prebound')),
    );
    env.setContacts({ '+8613800000000': '小陈' });

    const channel = env.start();
    expect(channel.status().phase).toBe('probe-failed');
    // 半瘫通道上的配置热更：不注册也不发布（peerActive 门），聊天不受影响
    channel.updateConfig({ locale: 'en' });
    expect(env.logLines.some((l) => l.event === 'peer.published')).toBe(false);
    await channel.stop();
  });

  it('does not start when automation probe fails', async () => {
    const env = makeEnv({
      probe: {
        ...greenProbe,
        runAppleScript: () => {
          throw new Error('-1743');
        },
      },
    });

    const channel = env.start();

    expect(channel.status().phase).toBe('probe-failed');
    await channel.stop();
  });
});

describe('channel · start failure', () => {
  it('reports start-failed when the db cannot be opened after a green probe', async () => {
    const env = makeEnv();
    // probe 过了但库打不开（竞态：探测后库被换走/锁住）
    const channel = startImessageChannel(
      { allowlist: [], locale: 'zh' },
      {
        services: env.host.services,
        events: env.host,
        paths: env.paths,
        probe: greenProbe,
        openDb: () => {
          throw new Error('unable to open database file');
        },
        logSink: () => undefined,
      },
    );

    expect(channel.status().phase).toBe('start-failed');
    expect(channel.status()).toMatchObject({ phase: 'start-failed' });
    await channel.stop();
  });
});

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

describe('channel · lifecycle', () => {
  it('runs on an empty db and stops cleanly', async () => {
    const env = makeEnv();

    const channel = env.start();

    expect(channel.status().phase).toBe('running');
    await channel.stop();

    expect(channel.status()).toMatchObject({ phase: 'stopped', reason: 'aborted' });
  });

  it('stop is idempotent', async () => {
    const env = makeEnv();
    const channel = env.start();

    await channel.stop();
    await expect(channel.stop()).resolves.toBeUndefined();
  });

  it('reflects fetch-exhausted as an unexpected stop with a warning', async () => {
    const env = makeEnv();
    // 首启水位查询正常、批量拉取永远失败的库 → 10 连败 fetch-exhausted
    const real = new DatabaseSync(':memory:');
    real.exec(SCHEMA_SQL);
    const throwingDb = {
      prepare(sql: string) {
        if (/MAX\(ROWID\)/u.test(sql)) return real.prepare(sql);
        throw new Error('database is locked');
      },
      close() {
        real.close();
      },
    } as unknown as DatabaseSync;

    const channel = startImessageChannel(
      { allowlist: [], locale: 'zh' },
      {
        services: env.host.services,
        events: env.host,
        paths: env.paths,
        probe: greenProbe,
        openDb: () => throwingDb,
        logSink: (line) => env.logLines.push(JSON.parse(line) as Record<string, unknown>),
        sleep: async () => undefined, // 退避瞬间过：10 连败在微任务内完成
      },
    );

    await waitFor(() => channel.status().phase === 'stopped', 2000);

    expect(channel.status()).toMatchObject({ phase: 'stopped', reason: 'fetch-exhausted' });
    expect(env.logLines).toContainEqual(
      expect.objectContaining({ event: 'channel.stopped-unexpectedly' }),
    );
  });

  it('converges a pipeline rejection into stopped/fatal with an error log', async () => {
    const env = makeEnv();
    // 首启 cursor-init 的 saveState 在循环 try 外：stateFile 父目录缺失
    // → runPipeline 顶层 reject → channel 归为 fatal（非 abort 场景）
    const brokenPaths: Paths = { ...env.paths, stateFile: '/nonexistent-dir/state.json' };
    const channel = startImessageChannel(
      { allowlist: [], locale: 'zh' },
      {
        services: env.host.services,
        events: env.host,
        paths: brokenPaths,
        probe: greenProbe,
        openDb: () => {
          const db = new DatabaseSync(':memory:');
          db.exec(SCHEMA_SQL);
          return db;
        },
        logSink: (line) => env.logLines.push(JSON.parse(line) as Record<string, unknown>),
      },
    );

    await waitFor(() => channel.status().phase === 'stopped', 2000);

    expect(channel.status()).toMatchObject({ phase: 'stopped', reason: 'fatal' });
    expect(env.logLines).toContainEqual(expect.objectContaining({ event: 'channel.fatal' }));
  });
});

// ---------------------------------------------------------------------------
// 生命周期可观测性（加载/启动/停止各一行，定位"卡在哪一步"）
// ---------------------------------------------------------------------------

describe('channel · lifecycle logs', () => {
  it('records probe-ok then started with the effective config', async () => {
    const env = makeEnv();

    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);
    await channel.stop();

    expect(env.logLines).toContainEqual(
      expect.objectContaining({ level: 'info', event: 'channel.probe-ok' }),
    );
    const started = env.logLines.find((l) => l.event === 'channel.started');
    // 启动行必须能一眼看出生效配置（白名单事故的教训）
    expect(started).toMatchObject({
      level: 'info',
      allowlistCount: 1,
      intervalMs: expect.any(Number),
    });
    expect(started).toHaveProperty('cursor');
  });

  it('records stop-requested and stopped with the stop reason', async () => {
    const env = makeEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);

    await channel.stop();

    expect(env.logLines).toContainEqual(
      expect.objectContaining({ level: 'info', event: 'channel.stop-requested' }),
    );
    expect(env.logLines).toContainEqual(
      expect.objectContaining({
        level: 'info',
        event: 'channel.stopped',
        reason: 'aborted',
        processed: 0, // 无消息往来时的收尾统计（停机日志必须有计数）
      }),
    );
  });

  it('never writes message text into the log (privacy)', async () => {
    const env = makeEnv();
    env.host.scriptReply({ text: '收到啦' });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'pipeline.cursor-initialized'), 1000);
    env.insertAfterStart('私密内容', 'PRIV-1');
    await waitFor(() => env.sender.sent.length > 0, 12_000);
    await channel.stop();

    const dump = JSON.stringify(env.logLines);
    expect(dump).not.toContain('私密内容');
    expect(dump).not.toContain('收到啦');
  }, 15_000);
});

// ---------------------------------------------------------------------------
// 热更新配置（UI 改 volatile 字段 → loader/volatile-update → updateConfig）
// ---------------------------------------------------------------------------

describe('channel · hot config update', () => {
  it('swaps the allowlist at runtime and logs the change', async () => {
    const env = makeEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);

    // UI 把白名单换成陌生号（原生号被换出）
    channel.updateConfig({ allowlist: ['+8613900000000'] });

    const updated = env.logLines.find((l) => l.event === 'channel.config-updated');
    expect(updated).toMatchObject({
      level: 'info',
      locale: 'zh', // 未改的字段原值透传
      allowlistCount: 1,
      changed: ['allowlist'],
    });

    // RPC 活读源：句柄直接给出当前白名单
    expect(channel.currentAllowlist()).toEqual(['+8613900000000']);

    // 陌生号消息被放行并回复（热更换立即生效，通道未重启）
    env.host.scriptReply({ text: 'hello stranger' });
    env.insertAfterStart('hi', 'HOT-1', '+8613900000000');
    await waitFor(() => env.sender.sent.length > 0, 12_000);
    expect(env.sender.sent[0]).toMatchObject({ kind: 'text', address: '+8613900000000' });
    await channel.stop();
  }, 15_000);

  it('reports both fields when locale and allowlist change together', async () => {
    const env = makeEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);

    channel.updateConfig({ locale: 'en', allowlist: ['+8613800000000', '+8613900000000'] });

    const updated = env.logLines.find((l) => l.event === 'channel.config-updated');
    expect(updated).toMatchObject({
      locale: 'en',
      allowlistCount: 2,
      changed: ['locale', 'allowlist'],
    });
    await channel.stop();
  });

  it('hot-swaps the reply style, echoes it in the log, and exposes the live value', async () => {
    const env = makeEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);

    channel.updateConfig({ chunkedReplies: true, maxChunks: 5, delayFactor: 0 });

    const updated = env.logLines.find((l) => l.event === 'channel.config-updated');
    // changed 只列真正变了的字段（与白名单/语言同款精度）
    expect(updated).toMatchObject({
      chunkedReplies: true,
      maxChunks: 5,
      delayFactor: 0,
      changed: ['chunkedReplies', 'maxChunks', 'delayFactor'],
    });
    expect(channel.currentStyle()).toEqual({ chunked: true, maxChunks: 5, delayFactor: 0 });
    await channel.stop();
  });

  it('starts with the configured reply style and echoes it in the started log', async () => {
    const env = makeEnv({
      config: { allowlist: ['+8613800000000'], chunkedReplies: true, maxChunks: 3, delayFactor: 2 },
    });

    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);
    await channel.stop();

    expect(channel.currentStyle()).toEqual({ chunked: true, maxChunks: 3, delayFactor: 2 });
    expect(env.logLines.find((l) => l.event === 'channel.started')).toMatchObject({
      chunkedReplies: true,
      maxChunks: 3,
      delayFactor: 2,
    });
  });

  it('passes the configured agent preset to new sessions and echoes it in the log', async () => {
    const env = makeEnv({
      config: { allowlist: ['+8613800000000'], agentPreset: 'dafeiyu' },
    });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);

    // 新消息 → 新会话 → router 带着 preset 调 createSession
    env.insertAfterStart('在吗', 'm-preset-1');
    await waitFor(() => env.sender.sent.some((x) => x.kind === 'text'), 5000);
    await channel.stop();

    expect(env.logLines.find((l) => l.event === 'channel.started')).toMatchObject({
      agentPreset: 'dafeiyu',
    });
    expect(env.host.services.agentsCreateMeta.lastCreateMeta?.['agentPreset']).toBe('dafeiyu');
  });

  it('hot-swaps the agent preset for future sessions', async () => {
    const env = makeEnv({
      config: { allowlist: ['+8613800000000'], agentPreset: 'plain' },
    });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);

    channel.updateConfig({ agentPreset: 'dafeiyu' });

    const updated = env.logLines.find((l) => l.event === 'channel.config-updated');
    expect(updated).toMatchObject({ agentPreset: 'dafeiyu', changed: ['agentPreset'] });
    // 已有会话不动（预设只对新建会话生效——DSH composition 定格事实）
    await channel.stop();
  });

  it('reports only the fields that actually changed', async () => {
    // 日志是排查证据：没变的字段不该出现在 changed 里（否则误导排查）
    const env = makeEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);

    channel.updateConfig({ locale: 'zh', allowlist: ['+8613800000000'] });

    const updated = env.logLines.find((l) => l.event === 'channel.config-updated');
    expect(updated).toMatchObject({ locale: 'zh', allowlistCount: 1, changed: [] });
    await channel.stop();
  });

  it('applies a locale-only patch without touching the allowlist', async () => {
    const env = makeEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);

    channel.updateConfig({ locale: 'en' });

    const updated = env.logLines.find((l) => l.event === 'channel.config-updated');
    expect(updated).toMatchObject({ locale: 'en', allowlistCount: 1, changed: ['locale'] });
    // 白名单原样保留
    expect(channel.currentAllowlist()).toEqual(['+8613800000000']);
    await channel.stop();
  });

  it('runs with a minimal config and reports the fallbacks in the started log', async () => {
    const env = makeEnv({ config: {} });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);

    // 缺省兜底：locale zh、白名单空、调优项 null（未配置）
    expect(env.logLines.find((l) => l.event === 'channel.started')).toMatchObject({
      locale: 'zh',
      allowlist: [],
      allowlistCount: 0,
      intervalMs: null,
      maxBackoffMs: null,
    });
    expect(channel.currentAllowlist()).toEqual([]);
    await channel.stop();
  });

  it('records a non-Error openDb failure as a string', () => {
    // 非 Error 抛出（如原生层字符串）也要归因到 start-failed
    const env = makeEnv({ openDbThrows: 'db locked' });
    const channel = env.start();

    expect(channel.status()).toEqual({ phase: 'start-failed', error: 'db locked' });
  });

  it('fills zh and an empty allowlist for a minimal config', () => {
    // 极简配置（宿主 schema 填默认前的裸形态）：不炸、默认生效
    const root = mkdtempSync(join(tmpdir(), 'ch-min-'));
    tempRoots.push(root);
    const channel = startImessageChannel(
      {},
      {
        services: makeFakeDshHost().services,
        events: makeFakeDshHost(),
        paths: {
          root,
          stateFile: join(root, 'state.json'),
          companionStateFile: join(root, 'companion.json'),
          stickersDir: join(root, 'stickers'),
          logDir: join(root, 'logs'),
          conversationsDir: join(root, 'conversations'),
        },
        probe: { ...greenProbe, statFile: () => false },
      },
    );
    expect(channel.status().phase).toBe('probe-failed');
    expect(channel.currentAllowlist()).toEqual([]);
  });

  it('is a harmless no-op on a start-failed channel', () => {
    const env = makeEnv({ openDbThrows: new Error('locked') });
    const channel = env.start();

    expect(channel.status().phase).toBe('start-failed');
    expect(() => channel.updateConfig({ allowlist: ['+8613900000000'] })).not.toThrow();
    expect(channel.currentAllowlist()).toEqual(['+8613900000000']);
  });

  it('is a harmless no-op on a probe-failed channel', () => {
    const env = makeEnv({ probe: { ...greenProbe, statFile: () => false } });
    const channel = env.start();

    expect(() => channel.updateConfig({ allowlist: ['+8613900000000'] })).not.toThrow();
    // 探测失败也要能答"当前配置"（RPC 活读依赖它）
    expect(channel.currentAllowlist()).toEqual(['+8613900000000']);
  });
});

// ---------------------------------------------------------------------------
// 端到端
// ---------------------------------------------------------------------------

describe('channel · end-to-end happy path', () => {
  // 15s 预算：humanize 真 sleep（思考 600–1800ms + 打字节奏）+ 轮询节奏
  it('answers an allowlisted message through the fake host and persists state', async () => {
    const env = makeEnv();
    env.host.scriptReply({ text: '在的，请讲' });

    const channel = env.start();
    // 等首启水位落定，再插入"启动后新到"的消息（水位不回放历史——M3 定案）
    await waitFor(() => env.logLines.some((l) => l.event === 'pipeline.cursor-initialized'), 1000);
    env.insertAfterStart('在吗', 'E2E-1');

    // humanize 真 sleep（思考 600–1800ms + 打字节奏），预算放宽
    await waitFor(() => env.sender.sent.length > 0, 12_000);
    await channel.stop();

    // 发送走 AI 路径（humanize 单气泡），内容是 fake 宿主的回复
    expect(env.sender.sent[0]).toMatchObject({
      kind: 'text',
      address: '+8613800000000',
    });
    expect(env.sender.sent[0]?.text).toContain('在的，请讲');
    // 状态落盘：cursor 覆盖已处理行、seenIds 记账、会话绑定建立
    const state = loadState(env.paths.stateFile);
    expect(state.cursor).toBeGreaterThanOrEqual(1);
    expect(state.seenIds).toContain('E2E-1');
    expect(state.sessions['+8613800000000']?.sessionId).toMatch(/^imessage-/u);
  }, 15_000);

  it('skips non-allowlisted messages but still advances the cursor', async () => {
    const env = makeEnv();

    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'pipeline.cursor-initialized'), 1000);
    env.insertAfterStart('spam', 'E2E-STRANGER', '+8613900000000'); // 不在白名单
    // 等 cursor 推进（拒绝路径静默无日志，以状态为准）
    await waitFor(() => loadState(env.paths.stateFile).cursor === 1, 2000);
    await channel.stop();

    expect(env.sender.sent).toHaveLength(0); // 不发送、不建会话
    const state = loadState(env.paths.stateFile);
    expect(state.cursor).toBe(1); // cursor 仍覆盖（下轮不重拉）
    expect(state.seenIds).not.toContain('E2E-STRANGER'); // 白名单拒绝不 mark
    expect(Object.keys(state.sessions)).toHaveLength(0);
  }, 15_000);
});

// ---------------------------------------------------------------------------
// 插件清单与 Config schema（D9）
// ---------------------------------------------------------------------------

describe('plugin manifest · Config schema', () => {
  it('declares the plugin name and required host services', () => {
    expect(name).toBe('dsh-imessage');
    // 探针事实：这些服务必须 inject 声明才能访问
    expect(inject).toEqual(
      expect.arrayContaining(['agents', 'workspaceRegistry', 'agentDefaultModel', 'sessionTitle']),
    );
  });

  it('fills defaults for an empty config (volatile fields as live refs)', () => {
    // schemastery 的 ~standard 类型声明含 Promise（实为同步），断言处收窄。
    // volatile 字段（loader 语义）以活引用输出：宿主端 .get() 取当前值
    const result = Config['~standard'].validate({}) as { value: Record<string, unknown> };
    const value = result.value as {
      locale: { get(): string };
      allowlist: { get(): string[] };
      intervalMs: number;
    };
    expect(value.locale.get()).toBe('zh');
    expect(value.allowlist.get()).toEqual([]);
    expect(value.intervalMs).toBe(2000);
  });

  it('rejects a non-positive interval', () => {
    const result = Config['~standard'].validate({ intervalMs: 0 }) as { issues: unknown };
    // Standard Schema 规范：非法值返回 issues（不是 errors）
    expect(result.issues).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** 轮询断言辅助：直到 predicate 为真或超时。 */
// ---------------------------------------------------------------------------
// M8 · 命令（/help /status /stop 内联；locale 热更后回执换语言）
// ---------------------------------------------------------------------------

describe('channel · commands (M8 step B)', () => {
  it('answers /Help through the assembled channel without asking the host', async () => {
    const env = makeEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'pipeline.cursor-initialized'), 1000);
    env.insertAfterStart('/Help', 'CMD-HELP');

    await waitFor(() => env.sender.sent.length > 0, 5000);
    await channel.stop();

    expect(env.sender.sent).toEqual([
      { kind: 'system', address: '+8613800000000', text: renderHelp(makeT('zh')) },
    ]);
    expect(env.logLines.some((l) => l.event === 'pipeline.ask-start')).toBe(false);
    expect(loadState(env.paths.stateFile).seenIds).toContain('CMD-HELP');
  }, 8000);

  it('answers /status with the host model and the configured preset', async () => {
    const env = makeEnv();
    env.host.setModelSelection({ provider: 'deepseek', model: 'deepseek-chat' });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'pipeline.cursor-initialized'), 1000);
    env.insertAfterStart('/status', 'CMD-STATUS');

    await waitFor(() => env.sender.sent.length > 0, 5000);
    await channel.stop();

    const lines = env.sender.sent[0]?.text.split('\n') ?? [];
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^通道：正常（\d{2}:\d{2} 启动，已处理 0 条）$/);
    expect(lines[1]).toBe('模型：deepseek/deepseek-chat');
    expect(lines[2]).toBe(`人设：${DEFAULT_PRESET_ID}`);
  }, 8000);

  it('re-renders command receipts after a locale hot swap', async () => {
    const env = makeEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'pipeline.cursor-initialized'), 1000);
    env.insertAfterStart('/help', 'CMD-HELP-ZH');
    await waitFor(() => env.sender.sent.length > 0, 5000);

    channel.updateConfig({ locale: 'en' });
    env.insertAfterStart('/help', 'CMD-HELP-EN');
    await waitFor(() => env.sender.sent.length > 1, 5000);
    await channel.stop();

    expect(env.sender.sent[0]?.text).toBe(renderHelp(makeT('zh')));
    expect(env.sender.sent[1]?.text).toBe(renderHelp(makeT('en')));
  }, 8000);
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ---------------------------------------------------------------------------
// M7 · 身份上下文（peer context）
// ---------------------------------------------------------------------------

describe('channel · M7 peer context', () => {
  function prebind(
    env: ReturnType<typeof makeEnv>,
    options: { name?: string; contacts?: Record<string, string> } = {},
  ): string {
    const sessionId = 'imessage-prebound';
    saveState(
      env.paths.stateFile,
      recordBinding(makeChannelState(), '+8613800000000', asSessionId(sessionId)),
    );
    // prebind 写 env.options.contacts 的形态：EnvOptions.contacts 是顶层键
    if (options.name !== undefined) {
      env.setContacts({ '+8613800000000': options.name });
    } else if (options.contacts !== undefined) {
      env.setContacts(options.contacts);
    }
    return sessionId;
  }

  function peerNote(env: ReturnType<typeof makeEnv>, sessionId: string): string {
    return env.host.systemPromptFake.resolve({ agent: { session: { id: sessionId } } });
  }

  it('publishes peer notes for pre-bound sessions at startup', async () => {
    const env = makeEnv();
    const sessionId = prebind(env, { name: '小陈' });

    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 1000);

    expect(peerNote(env, sessionId)).toContain('小陈');
    // 未发布的会话（桌面/web 直连）拿空串：非 iMessage 会话天然不可见
    expect(peerNote(env, 'not-ours')).toBe('');
    await channel.stop();
  }, 15_000);

  it('publishes an unknown-name note when contacts has no entry', async () => {
    const env = makeEnv();
    const sessionId = prebind(env); // 无 contacts 条目

    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 1000);

    expect(peerNote(env, sessionId)).toContain('还不知道叫什么，可以问');
    await channel.stop();
  }, 15_000);

  it('publishes for a newly bound session on its first message', async () => {
    const env = makeEnv();
    env.host.scriptReply({ text: '嗯' });
    env.setContacts({ '+8613800000000': '小陈' });

    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'pipeline.cursor-initialized'), 1000);
    env.insertAfterStart('在吗', 'M7-NEW-1');

    await waitFor(() => env.sender.sent.length > 0, 12_000);
    const state = loadState(env.paths.stateFile);
    const sessionId = state.sessions['+8613800000000']?.sessionId ?? '';
    expect(sessionId).toMatch(/^imessage-/u);
    expect(peerNote(env, sessionId)).toContain('小陈');
    await channel.stop();
  }, 15_000);

  it('re-publishes on a contacts hot-reload (updateConfig)', async () => {
    const env = makeEnv();
    const sessionId = prebind(env, { name: '小陈' });

    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 1000);
    expect(peerNote(env, sessionId)).toContain('小陈');

    // 设置页保存链路（Step C）：contacts 进 config，热更与 allowlist 同链路
    channel.updateConfig({ contacts: { '+8613800000000': '陈工' } });
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.config-updated'), 1000);

    expect(peerNote(env, sessionId)).toContain('陈工');
    // 空称呼 = 删除（下次 note 走「可以问」分支）
    channel.updateConfig({ contacts: {} });
    await waitFor(
      () => env.logLines.filter((l) => l.event === 'channel.config-updated').length === 2,
      1000,
    );
    expect(peerNote(env, sessionId)).toContain('还不知道叫什么');
    await channel.stop();
  }, 15_000);

  it('degrades gracefully when the host has no systemPrompt service', async () => {
    const env = makeEnv();
    env.host.systemPromptFake.dropService(); // 模拟老宿主
    prebind(env, { name: '小陈' });

    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 1000);

    expect(channel.status().phase).toBe('running');
    expect(env.host.systemPromptFake.registrations.map((r) => r.name)).not.toContain(
      'dsh-imessage:peer',
    );
    await channel.stop();
  }, 15_000);

  it('disposes the peer context on stop', async () => {
    const env = makeEnv();
    prebind(env, { name: '小陈' });

    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 1000);
    await channel.stop();

    expect(env.host.systemPromptFake.disposed).toContain('dsh-imessage:peer');
  }, 15_000);
});

// ---------------------------------------------------------------------------
// M8 Step C · /new /compact 经装配层全链路 + /status 人设显示名
// ---------------------------------------------------------------------------

describe('channel · /new /compact through the assembled channel (M8 step C)', () => {
  it('archives the bound session, binds a new one and publishes the peer context to it', async () => {
    const env = makeEnv();
    env.setContacts({ '+8613800000000': '小陈' });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 1000);
    env.insertAfterStart('你好', 'CMD-HELLO');
    env.host.scriptReply({ text: '嗨' });
    await waitFor(() => env.sender.sent.length > 0, 5000);
    env.insertAfterStart('/new', 'CMD-NEW');
    await waitFor(() => env.sender.sent.length > 1, 5000);
    await channel.stop();

    expect(env.sender.sent[1]).toEqual({
      kind: 'system',
      address: '+8613800000000',
      text: '已开启新会话（旧会话已归档）',
    });
    expect(env.host.archiveCalls).toHaveLength(1);
    expect(env.host.log.filter((e) => e.kind === 'agents.create')).toHaveLength(2);
    const created = env.logLines.filter((l) => l.event === 'router.session-created');
    expect(created.map((l) => l.reason)).toEqual(['fresh', 'rebind-command']);
    // 新会话首绑 → M7 称呼段随之发布到新会话（空 state 启动无全量发布；
    // 两次首绑各一条，第二条的 sessionId = rebind-command 建的那个）
    const published = env.logLines.filter((l) => l.event === 'peer.published');
    expect(published.map((l) => l.named)).toEqual([true, true]);
    expect(published[1]?.sessionId).toBe(created[1]?.sessionId);
  }, 10000);

  it('compacts the bound session and acknowledges with the host result', async () => {
    const env = makeEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'pipeline.cursor-initialized'), 1000);
    env.insertAfterStart('/compact', 'CMD-COMPACT');
    env.host.scriptCompaction({ seqs: 2, tokens: 50 });
    await waitFor(() => env.sender.sent.length > 0, 5000);
    await channel.stop();

    expect(env.sender.sent[0]?.text).toBe('已压缩 2 条较早消息（约 50 tokens）');
    expect(env.host.compactionFake.calls).toHaveLength(1);
  }, 8000);

  it('answers unsupported without a compaction service, and picks it up once it activates', async () => {
    // 真机事实：compaction-basic 激活晚于本插件，服务必须按调用现取——
    // 通道启动后才「激活」的服务也要能用
    const env = makeEnv();
    env.host.compactionFake.dropService();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'pipeline.cursor-initialized'), 1000);
    env.insertAfterStart('/compact', 'CMD-COMPACT-1');
    await waitFor(() => env.sender.sent.length > 0, 5000);
    env.host.compactionFake.restoreService();
    env.host.scriptCompaction({ seqs: 2, tokens: 50 });
    env.insertAfterStart('/compact', 'CMD-COMPACT-2');
    await waitFor(() => env.sender.sent.length > 1, 5000);
    await channel.stop();

    expect(env.sender.sent.map((s) => s.text)).toEqual([
      '当前宿主不支持压缩',
      '已压缩 2 条较早消息（约 50 tokens）',
    ]);
    expect(env.host.compactionFake.calls).toHaveLength(1);
  }, 8000);

  it('shows the preset display name in /status when the preset table has one', async () => {
    const env = makeEnv({
      config: {
        allowlist: ['+8613800000000'],
        locale: 'zh',
        intervalMs: 1,
        agentPreset: 'dafeiyu',
      },
    });
    env.host.setPresetName('dafeiyu', '达菲鱼');
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'pipeline.cursor-initialized'), 1000);
    env.insertAfterStart('/status', 'CMD-STATUS');
    await waitFor(() => env.sender.sent.length > 0, 5000);
    await channel.stop();

    expect(env.sender.sent[0]?.text.split('\n')[2]).toBe('人设：达菲鱼');
  }, 8000);
});

// ---------------------------------------------------------------------------
// M9 · companion（主动关怀装配）
// ---------------------------------------------------------------------------

describe('channel · M9 companion assembly', () => {
  function preboundEnv(options: Parameters<typeof makeEnv>[0] = {}) {
    const env = makeEnv(options);
    saveState(
      env.paths.stateFile,
      recordBinding(makeChannelState(), '+8613800000000', asSessionId('imessage-prebound')),
    );
    return env;
  }

  it('arms per-key timers for bound sessions when enabled', () => {
    const env = preboundEnv({
      companion: { enabled: true },
      setTimer: () => () => undefined,
    });
    const channel = env.start();

    expect(channel.status().phase).toBe('running');
    // armed + state 落盘（nextWakeAt per entry）
    expect(env.logLines.some((l) => l.event === 'companion.started')).toBe(true);
    expect(env.logLines.some((l) => l.event === 'companion.armed')).toBe(true);
    const raw = loadCompanionState(env.paths.companionStateFile) as {
      conversations: Record<string, { nextWakeAt: number | null }>;
    };
    expect(raw.conversations['+8613800000000']?.nextWakeAt).toEqual(expect.any(Number));
  });

  it('does not arm when disabled (default) and /status shows off', async () => {
    const env = preboundEnv({ setTimer: () => () => undefined });
    const channel = env.start();

    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);
    expect(env.logLines.some((l) => l.event === 'companion.armed')).toBe(false);

    env.insertAfterStart('/status', 's1');
    await waitFor(() => env.sender.sent.some((c) => c.kind === 'system'), 4000);
    const receipt = env.sender.sent.find((c) => c.kind === 'system')?.text ?? '';
    // 关闭 = 不追加（三行回执，M8 形态不变）
    expect(receipt.split('\n')).toHaveLength(3);
    await channel.stop();
  });

  it('wakes on the timer, asks and delivers through the full assembly', async () => {
    const env = preboundEnv({
      companion: { enabled: true },
      setTimer: () => () => undefined,
    });
    env.host.scriptReply({ text: '在忙吗' });
    const channel = env.start();

    await waitFor(() => env.timers.size > 0, 2000);
    const [firstId, first] = [...env.timers.entries()][0]!;
    env.timers.delete(firstId);
    first.fn();
    // wake → ask（fake host followup）→ deliver（fake sender 拟人直发）
    await waitFor(() => env.logLines.some((l) => l.event === 'companion.delivered'), 4000);
    expect(env.sender.sent.some((c) => c.kind === 'text' && c.text === '在忙吗')).toBe(true);
    // 送达后：counter/pending 落盘 + 重新 arm
    const raw = loadCompanionState(env.paths.companionStateFile) as {
      conversations: Record<string, { counters: { day: number }; pendingSince: number | null }>;
    };
    expect(raw.conversations['+8613800000000']?.counters.day).toBe(1);
    expect(raw.conversations['+8613800000000']?.pendingSince).toEqual(expect.any(Number));
    expect(env.timers.size).toBe(1);
    await channel.stop();
  });

  it('notifies user messages (quiet clock) but skips commands', async () => {
    const env = preboundEnv({ companion: { enabled: true }, setTimer: () => () => undefined });
    const channel = env.start();
    env.host.scriptReply({ text: '嗯' });

    env.insertAfterStart('早', 's1');
    await waitFor(() => env.logLines.some((l) => l.event === 'pipeline.message-done'), 4000);
    let raw = loadCompanionState(env.paths.companionStateFile) as {
      conversations: Record<string, { lastUserAt: number | null }>;
    };
    expect(raw.conversations['+8613800000000']?.lastUserAt).toEqual(expect.any(Number));

    // 命令（/status）不重置安静钟：lastUserAt 不变
    const before = raw.conversations['+8613800000000']!.lastUserAt;
    env.insertAfterStart('/status', 's2');
    await waitFor(() => env.sender.sent.filter((c) => c.kind === 'system').length > 0, 4000);
    raw = loadCompanionState(env.paths.companionStateFile) as typeof raw;
    expect(raw.conversations['+8613800000000']?.lastUserAt).toBe(before);
    await channel.stop();
  });

  it('hot-updates the companion config block without restart', async () => {
    const env = preboundEnv({ setTimer: () => () => undefined });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);

    channel.updateConfig({ companion: { enabled: true } });
    expect(env.logLines.some((l) => l.event === 'companion.config-updated')).toBe(true);
    expect(env.logLines.some((l) => l.event === 'companion.armed')).toBe(true);

    channel.updateConfig({ companion: { enabled: false } });
    // disarm：无新 armed（第二次 config-updated 后 timer 已清）
    expect(env.timers.size).toBe(0);
    await channel.stop();
  });

  it('stops the controller with the channel (companion.stopped)', async () => {
    const env = preboundEnv({ companion: { enabled: true }, setTimer: () => () => undefined });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'companion.armed'), 2000);

    await channel.stop();
    expect(env.logLines.some((l) => l.event === 'companion.stopped')).toBe(true);
    expect(env.timers.size).toBe(0);
  });

  it('shows the next-wake estimate on /status when enabled', async () => {
    const env = preboundEnv({
      companion: { enabled: true },
      setTimer: () => () => undefined,
    });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'companion.armed'), 2000);

    env.insertAfterStart('/status', 's1');
    await waitFor(() => env.sender.sent.some((c) => c.kind === 'system'), 4000);
    const receipt = env.sender.sent.find((c) => c.kind === 'system')?.text ?? '';
    // 45–150min 区间（fake 随机默认）→ 分钟或小时档，格式粗断言
    expect(receipt.split('\n')[3]).toMatch(/^主动：开（下次约 \d+ (分钟|小时) 后）$/);
    await channel.stop();
  });
});

// ---------------------------------------------------------------------------
// M9 relay：宿主 schedule 后台轮次 → 绑定会话中继（Step C）
// ---------------------------------------------------------------------------

describe('channel · M9 relay assembly', () => {
  /** 与 companion 用例同款预绑定（sessionId → key 反查成立）。 */
  function preboundEnv(options: Parameters<typeof makeEnv>[0] = {}) {
    const env = makeEnv(options);
    saveState(
      env.paths.stateFile,
      recordBinding(makeChannelState(), '+8613800000000', asSessionId('imessage-prebound')),
    );
    return env;
  }

  /** 广播一轮宿主 schedule 注入的后台 turn（真宿主序列的窄化复刻）。 */
  function emitScheduleTurn(
    env: ReturnType<typeof makeEnv>,
    sessionId: string,
    text: string,
    options?: { userKind?: string },
  ): void {
    env.host.emitSessionEvent('turn/start', { turn: 1 }, sessionId);
    env.host.emitSessionEvent(
      'user/message',
      {
        id: 'schedule-msg',
        role: 'user',
        content: [{ type: 'text', text: 'reminder' }],
        source: { kind: options?.userKind ?? 'schedule' },
      },
      sessionId,
    );
    env.host.emitSessionEvent(
      'assistant/message',
      { turn: 1, step: 1, message: { content: [{ type: 'text', text }] } },
      sessionId,
    );
    env.host.emitSessionEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, sessionId);
  }

  it('installs relay.started with the channel (no companion switch required)', async () => {
    const env = preboundEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'relay.started'), 2000);
    await channel.stop();
  });

  it('delivers a schedule-injected turn through the humanized sender', async () => {
    const env = preboundEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'relay.started'), 2000);

    emitScheduleTurn(env, 'imessage-prebound', '记得取快递');
    await waitFor(() => env.sender.sent.some((c) => c.kind === 'text'), 4000);
    // delivered 日志在交付 promise 的 .then 收口里，比 sender.push 晚一拍
    await waitFor(() => env.logLines.some((l) => l.event === 'relay.delivered'), 4000);

    expect(env.sender.sent).toContainEqual(
      expect.objectContaining({ kind: 'text', text: '记得取快递' }),
    );
    expect(env.logLines).toContainEqual(
      expect.objectContaining({
        event: 'relay.delivered',
        key: '+8613800000000',
        chars: 5, // 记得取快递 = 5 字
      }),
    );
    await channel.stop();
  });

  it('never relays channel-initiated turns (double-send guard, full host sequence)', async () => {
    const env = preboundEnv();
    env.host.scriptReply({ text: '正常回复' });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'relay.started'), 2000);

    // 真宿主 ask 序列含 user/message（fake 默认不发射，手动补齐）：首条
    // kind='user'（DshPort.followup 恒定）→ foreground，绝不中继
    env.host.emitSessionEvent('turn/start', { turn: 1 }, 'imessage-prebound');
    env.host.emitSessionEvent(
      'user/message',
      { content: [{ type: 'text', text: '在吗' }], source: { kind: 'user' } },
      'imessage-prebound',
    );
    env.host.emitSessionEvent(
      'assistant/message',
      { turn: 1, step: 1, message: { content: [{ type: 'text', text: '正常回复' }] } },
      'imessage-prebound',
    );
    env.host.emitSessionEvent(
      'turn/end',
      { turn: 1, reason: { kind: 'completed' } },
      'imessage-prebound',
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(env.logLines.some((l) => l.event === 'relay.delivered')).toBe(false);
    expect(env.sender.sent.filter((c) => c.kind === 'text')).toEqual([]);
    await channel.stop();
  });

  it('drops turns whose session lost the binding (relay.failed unbound)', async () => {
    const env = preboundEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'relay.started'), 2000);

    emitScheduleTurn(env, 'imessage-orphan', '没绑定的提醒');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(env.logLines).toContainEqual(
      expect.objectContaining({
        event: 'relay.failed',
        sessionId: 'imessage-orphan',
        stage: 'unbound',
      }),
    );
    expect(env.sender.sent).toEqual([]);
    await channel.stop();
  });

  it('uninstalls the relay listener on channel stop', async () => {
    const env = preboundEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'relay.started'), 2000);
    await channel.stop();

    emitScheduleTurn(env, 'imessage-prebound', '停机后的提醒');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(env.sender.sent).toEqual([]);
  });

  it('never writes relayed text into the log (privacy)', async () => {
    const env = preboundEnv();
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'relay.started'), 2000);

    emitScheduleTurn(env, 'imessage-prebound', '私密提醒内容');
    await waitFor(() => env.logLines.some((l) => l.event === 'relay.delivered'), 4000);

    const dump = JSON.stringify(env.logLines);
    expect(dump).not.toContain('私密提醒内容');
    await channel.stop();
  });
});

// ---------------------------------------------------------------------------
// M9 贴纸集：目录 → guidance → M7 管道注册（Step D，分叉⑥α）
// ---------------------------------------------------------------------------

describe('channel · M9 sticker assembly', () => {
  /** 与 companion/relay 用例同款预绑定。 */
  function preboundEnv(options: Parameters<typeof makeEnv>[0] = {}) {
    const env = makeEnv(options);
    saveState(
      env.paths.stateFile,
      recordBinding(makeChannelState(), '+8613800000000', asSessionId('imessage-prebound')),
    );
    return env;
  }

  function assemblyOf(
    sessionId: string,
  ): Parameters<ReturnType<typeof makeEnv>['host']['systemPromptFake']['resolve']>[0] {
    return { agent: { session: { id: sessionId } } } as never;
  }

  it('publishes sticker guidance for bound sessions when the directory has files', async () => {
    const env = preboundEnv({ stickers: { list: () => ['cat.gif', 'dog.png'] } });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'sticker.published'), 2000);

    expect(env.logLines).toContainEqual(
      expect.objectContaining({
        event: 'sticker.published',
        sessionId: 'imessage-prebound',
        count: 2,
      }),
    );
    // guidance 真进了 prompt 管道（M7 同款验收法：resolve 组装现场）
    const text = env.host.systemPromptFake.resolve(assemblyOf('imessage-prebound'));
    expect(text).toContain('cat.gif');
    expect(text).toContain(env.paths.stickersDir);
    await channel.stop();
  });

  it('publishes nothing when the directory is empty (feature absent, no log)', async () => {
    const env = preboundEnv({ stickers: { list: () => [] } });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);

    expect(env.logLines.some((l) => l.event === 'sticker.published')).toBe(false);
    // peer note 仍在（M7 正常），但贴纸段不得出现
    const text = env.host.systemPromptFake.resolve(assemblyOf('imessage-prebound'));
    expect(text).not.toContain('表情包');
    await channel.stop();
  });

  it('default binding reads the real stickers directory under the data root', async () => {
    // 不注入 stickers：默认 readdirSync(paths.stickersDir)——临时数据根里放一个文件
    const env = preboundEnv();
    mkdirSync(env.paths.stickersDir, { recursive: true });
    writeFileSync(join(env.paths.stickersDir, 'wave.gif'), 'fake-bytes');
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'sticker.published'), 2000);

    expect(env.logLines).toContainEqual(
      expect.objectContaining({ event: 'sticker.published', count: 1 }),
    );
    await channel.stop();
  });

  it('unregisters the sticker context on stop', async () => {
    const env = preboundEnv({ stickers: { list: () => ['cat.gif'] } });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'sticker.published'), 2000);
    await channel.stop();

    expect(env.host.systemPromptFake.disposed).toContain('dsh-imessage:stickers');
  });

  it('publishes for a newly bound session (first binding)', async () => {
    const env = preboundEnv({
      stickers: { list: () => ['cat.gif'] },
      config: { allowlist: ['+8613800000000', '+8613900000000'], locale: 'zh', intervalMs: 1 },
    });
    const channel = env.start();
    await waitFor(() => env.logLines.some((l) => l.event === 'channel.started'), 2000);

    // 新号码首条消息建会话 → 新绑定也拿到贴纸 guidance
    env.host.scriptReply({ text: '嗯' });
    env.insertAfterStart('在吗', 'STICK-1', '+8613900000000');
    await waitFor(
      () =>
        env.logLines.some(
          (l) => l.event === 'sticker.published' && l.sessionId !== 'imessage-prebound',
        ),
      8000,
    );
    await channel.stop();
  });
});
