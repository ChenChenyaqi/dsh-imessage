// host/relay.ts 装配层的规格测试（M9 Step C · 测试先行）。
//
// relay = 宿主 schedule 到期投递的后台 turn 中继到绑定会话：
// - 订阅宿主 session/event，把宿主事件形状（data 包装）翻译成 core
//   detect 状态机的扁平形状（翻译层是唯一职责之一：user/message 的
//   data 即消息本体，assistant/message 的 data.message 才是消息）
// - 判别归 core/relay/detect（分叉⑤α：turn 首条 user/message 的
//   source.kind='schedule' → 后台轮次）
// - 交付 = 注入的 deliver（channel 装配传拟人发送 + 附件 take）；失败
//   只记日志不重试（at-most-once）
// - foreground 轮次（我们 DshPort.ask 发起，kind='user'）绝不中继——
//   防双发是 relay 的存在底线

import { describe, expect, it } from 'vitest';
import type { DshEventSource } from '@/host/dsh-port';
import type { HostSessionEvent, HostSessionObject } from '@/host/dsh-api';
import type { Logger } from '@/core/log/jsonl';
import { installRelay } from '@/host/relay';

// ---------------------------------------------------------------------------
// 测试环境：最小 fake（relay 依赖面窄，不需要整个 fake host）
// ---------------------------------------------------------------------------

interface RelayHarness {
  /** 广播一条宿主 session 事件给已安装的监听器。 */
  emit(type: string, data: Record<string, unknown>, sessionId: string): void;
  events: DshEventSource;
  /** deliver 调用记录。 */
  delivered: { key: string; text: string }[];
  deliverError: Error | undefined;
  /** conversationKeyOf 的绑定表（sessionId → conversationKey）。 */
  bindings: Map<string, string>;
  logs: { event: string; fields?: Record<string, unknown> }[];
  uninstall: () => void;
}

function makeHarness(options?: { install?: boolean }): RelayHarness {
  const listeners: ((session: HostSessionObject, event: HostSessionEvent) => void)[] = [];
  const events: DshEventSource = {
    on(name, listener) {
      if (name !== 'session/event') return () => undefined;
      const fn = listener as (s: HostSessionObject, e: HostSessionEvent) => void;
      listeners.push(fn);
      return () => {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };
  const delivered: { key: string; text: string }[] = [];
  let deliverError: Error | undefined;
  const bindings = new Map<string, string>();
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const log: Logger = {
    info: (event: string, fields?: Record<string, unknown>) =>
      logs.push({ event, ...(fields ? { fields } : {}) }),
    warn: (event: string, fields?: Record<string, unknown>) =>
      logs.push({ event, ...(fields ? { fields } : {}) }),
    error: (event: string, fields?: Record<string, unknown>) =>
      logs.push({ event, ...(fields ? { fields } : {}) }),
    debug: () => undefined,
  } as unknown as Logger;
  const h: RelayHarness = {
    events,
    emit(type, data, sessionId) {
      const session = { id: sessionId } as unknown as HostSessionObject;
      const event = { type, seq: 1, data } as HostSessionEvent;
      for (const fn of [...listeners]) fn(session, event);
    },
    delivered,
    get deliverError() {
      return deliverError;
    },
    set deliverError(err) {
      deliverError = err;
    },
    bindings,
    logs,
    uninstall: () => undefined,
  };
  if (options?.install !== false) {
    h.uninstall = installRelay({
      events,
      conversationKeyOf: (sessionId) => bindings.get(sessionId),
      deliver: async (key, text) => {
        if (deliverError !== undefined) throw deliverError;
        delivered.push({ key, text });
      },
      log,
    });
  }
  return h;
}

/** 一轮完整后台 turn（schedule 注入）的事件序列。 */
function emitScheduleTurn(
  h: RelayHarness,
  sessionId: string,
  assistantText: string,
  options?: { turn?: number; firstUserKind?: string },
): void {
  const turn = options?.turn ?? 1;
  h.emit('turn/start', { turn }, sessionId);
  // 首条 user/message：schedule 注入（data 即消息本体）
  h.emit(
    'user/message',
    {
      id: 'm1',
      role: 'user',
      content: [{ type: 'text', text: 'reminder: 去取快递' }],
      source: { kind: options?.firstUserKind ?? 'schedule' },
    },
    sessionId,
  );
  // assistant/message：data.message 才是消息（翻译层职责）
  h.emit(
    'assistant/message',
    {
      turn,
      step: 1,
      message: {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'text', text: assistantText }],
        source: { kind: 'model' },
      },
      stream: [],
    },
    sessionId,
  );
  h.emit('turn/end', { turn, reason: { kind: 'completed' } }, sessionId);
}

// ---------------------------------------------------------------------------

describe('installRelay', () => {
  it('delivers a schedule-injected background turn to the bound conversation', async () => {
    const h = makeHarness();
    h.bindings.set('session-1', '+8613800000000');

    emitScheduleTurn(h, 'session-1', '该去取快递啦');
    await new Promise((resolve) => setTimeout(resolve, 0)); // 异步交付收口

    expect(h.delivered).toEqual([{ key: '+8613800000000', text: '该去取快递啦' }]);
    expect(h.logs.find((l) => l.event === 'relay.delivered')?.fields).toMatchObject({
      key: '+8613800000000',
      chars: 6,
    });
  });

  it('joins multi-block assistant text with newlines', async () => {
    const h = makeHarness();
    h.bindings.set('session-1', '+8613800000000');
    h.emit('turn/start', { turn: 1 }, 'session-1');
    h.emit('user/message', { content: [], source: { kind: 'schedule' } }, 'session-1');
    h.emit(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: '第一段' }] },
      },
      'session-1',
    );
    h.emit(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: '第二段' }] },
      },
      'session-1',
    );
    h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, 'session-1');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.delivered[0]?.text).toBe('第一段\n第二段');
  });

  it('never relays foreground turns (channel-initiated, kind=user) — double-send guard', async () => {
    const h = makeHarness();
    h.bindings.set('session-1', '+8613800000000');

    // DshPort.ask 的 followup：source.kind='user'（恒定）
    emitScheduleTurn(h, 'session-1', '正常链路的回复', { firstUserKind: 'user' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.delivered).toEqual([]);
    expect(h.logs.find((l) => l.event === 'relay.delivered')).toBeUndefined();
  });

  it('stays silent when the model replies SKIP (deliberate restraint)', async () => {
    const h = makeHarness();
    h.bindings.set('session-1', '+8613800000000');

    emitScheduleTurn(h, 'session-1', 'SKIP');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.delivered).toEqual([]);
    expect(h.logs.find((l) => l.event === 'relay.silent')?.fields).toMatchObject({
      sessionId: 'session-1',
    });
  });

  it('stays silent when the background turn produced no text', async () => {
    const h = makeHarness();
    h.bindings.set('session-1', '+8613800000000');

    h.emit('turn/start', { turn: 1 }, 'session-1');
    h.emit('user/message', { content: [], source: { kind: 'schedule' } }, 'session-1');
    h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, 'session-1');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.delivered).toEqual([]);
    expect(h.logs.find((l) => l.event === 'relay.silent')).toBeDefined();
  });

  it('first user/message decides the verdict: later injected notices do not flip it', async () => {
    const h = makeHarness();
    h.bindings.set('session-1', '+8613800000000');
    // 我们 ask 的轮次：首条 kind='user' → foreground；
    // 之后宿主 inject 的变更通知（kind 其他，甚至 schedule）不改判
    h.emit('turn/start', { turn: 1 }, 'session-1');
    h.emit('user/message', { content: [], source: { kind: 'user' } }, 'session-1');
    h.emit('user/message', { content: [], source: { kind: 'schedule' } }, 'session-1');
    h.emit(
      'assistant/message',
      { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'x' }] } },
      'session-1',
    );
    h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, 'session-1');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.delivered).toEqual([]);
  });

  it('drops a background turn whose session has no binding (stage=unbound, no throw)', async () => {
    const h = makeHarness();
    // 无绑定：归档/解绑后 schedule 迟到投递

    emitScheduleTurn(h, 'session-orphan', '发给谁');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.delivered).toEqual([]);
    expect(h.logs.find((l) => l.event === 'relay.failed')?.fields).toMatchObject({
      sessionId: 'session-orphan',
      stage: 'unbound',
    });
  });

  it('logs relay.failed and swallows delivery errors (at-most-once, no retry)', async () => {
    const h = makeHarness();
    h.bindings.set('session-1', '+8613800000000');
    h.deliverError = new Error('appleScript down');

    emitScheduleTurn(h, 'session-1', '发不出去的提醒');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(
      h.logs.find((l) => l.event === 'relay.failed' && l.fields?.['stage'] === 'deliver')?.fields,
    ).toMatchObject({ sessionId: 'session-1', error: 'appleScript down' });
  });

  it('uninstall stops the listener: later turns are not relayed', async () => {
    const h = makeHarness();
    h.bindings.set('session-1', '+8613800000000');
    h.uninstall();

    emitScheduleTurn(h, 'session-1', '停机后的提醒');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.delivered).toEqual([]);
  });

  it('keeps sessions independent (two bindings, two turns, no cross-talk)', async () => {
    const h = makeHarness();
    h.bindings.set('session-1', '+8613800000000');
    h.bindings.set('session-2', '+8613900000000');

    emitScheduleTurn(h, 'session-1', '给 A 的提醒');
    emitScheduleTurn(h, 'session-2', '给 B 的提醒', { turn: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.delivered).toEqual([
      { key: '+8613800000000', text: '给 A 的提醒' },
      { key: '+8613900000000', text: '给 B 的提醒' },
    ]);
  });

  it('ignores a stale turn/end that does not match the tracked turn', async () => {
    const h = makeHarness();
    h.bindings.set('session-1', '+8613800000000');
    // turn 2 进行中被 turn 1 的迟到 turn/end 打断收口：不结算
    h.emit('turn/start', { turn: 2 }, 'session-1');
    h.emit('user/message', { content: [], source: { kind: 'schedule' } }, 'session-1');
    h.emit(
      'assistant/message',
      { turn: 2, step: 1, message: { content: [{ type: 'text', text: '迟到轮' }] } },
      'session-1',
    );
    h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, 'session-1');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.delivered).toEqual([]);
  });

  it('treats a session object id of empty string as no session (defensive)', async () => {
    // HostSessionObject.id 恒有值；防御空 id（会话判别失败 = 静默跳过）
    const h = makeHarness();
    h.bindings.set('', '+8613800000000');

    emitScheduleTurn(h, '', '空 id 的轮次');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.delivered).toEqual([]);
    expect(h.logs.find((l) => l.event === 'relay.failed')).toBeUndefined();
  });
});
