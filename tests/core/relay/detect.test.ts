// relay 判别状态机契约（M9 Step A，docs/proactive-care/plan.md，分叉⑤α）：
// 宿主 session 事件流 → 「这一轮是不是 schedule 注入的后台轮次」。
//
// 判别口径：turn/start 后**第一条** user/message 的 source.kind——
// 'schedule' → 后台轮次（中继）；'user' → 我们 DshPort.ask 发起的正常
// 轮次（不中继）；其他 → 保守不中继。宿主任务变更通知走 agent.inject
// （"never opens a turn of its own"）排在我们 followup 之后，不影响首条
// 判别。SKIP/空文本 → 静默（relay.silent），非空文本 → 中继候选。
// 纯状态机零 IO：host 装配层喂数据（session/event 二参（Session, event））。
import { describe, expect, it } from 'vitest';
import { createRelayDetector, type RelaySessionEvent } from '@/core/relay/detect';

const S = 'session-x';
const turn = (n: number): RelaySessionEvent => ({ type: 'turn/start', turn: n });
const turnEnd = (n: number): RelaySessionEvent => ({ type: 'turn/end', turn: n });
const userMessage = (kind: string, n: number): RelaySessionEvent => ({
  type: 'user/message',
  turn: n,
  message: { source: { kind }, content: [{ type: 'text', text: 'wake up' }] },
});
const assistantMessage = (n: number, text: string): RelaySessionEvent => ({
  type: 'assistant/message',
  turn: n,
  message: { source: { kind: 'model' }, content: [{ type: 'text', text }] },
});

describe('createRelayDetector (single session stream)', () => {
  it('relays a full schedule-driven background turn with text', () => {
    const detector = createRelayDetector();
    expect(detector.onEvent(turn(1), S)).toEqual({ kind: 'none' });
    expect(detector.onEvent(userMessage('schedule', 1), S)).toEqual({ kind: 'none' });
    expect(detector.onEvent(assistantMessage(1, '记得'), S)).toEqual({ kind: 'none' });
    expect(detector.onEvent(assistantMessage(1, '喝水'), S)).toEqual({ kind: 'none' });
    // 多段文本换行拼接
    expect(detector.onEvent(turnEnd(1), S)).toEqual({ kind: 'relay', text: '记得\n喝水' });
  });

  it('does not relay our own ask turns (source.kind === user)', () => {
    const detector = createRelayDetector();
    detector.onEvent(turn(2), S);
    detector.onEvent(userMessage('user', 2), S);
    detector.onEvent(assistantMessage(2, '你好呀'), S);
    // 我们发起的轮次结算为 foreground：host 不中继、可打点区分
    expect(detector.onEvent(turnEnd(2), S)).toEqual({ kind: 'foreground' });
  });

  it('stays silent on a background turn whose reply is SKIP or empty', () => {
    for (const reply of ['SKIP', '  SKIP  ', '`SKIP`', '']) {
      const detector = createRelayDetector();
      detector.onEvent(turn(3), S);
      detector.onEvent(userMessage('schedule', 3), S);
      detector.onEvent(assistantMessage(3, reply), S);
      expect(detector.onEvent(turnEnd(3), S)).toEqual({ kind: 'silent' });
    }
  });

  it('silent when the background turn produced no assistant message at all', () => {
    const detector = createRelayDetector();
    detector.onEvent(turn(4), S);
    detector.onEvent(userMessage('schedule', 4), S);
    expect(detector.onEvent(turnEnd(4), S)).toEqual({ kind: 'silent' });
  });

  it('unknown first user/message kinds are conservative non-relay', () => {
    const detector = createRelayDetector();
    detector.onEvent(turn(5), S);
    detector.onEvent(userMessage('something-else', 5), S);
    detector.onEvent(assistantMessage(5, '文本'), S);
    expect(detector.onEvent(turnEnd(5), S)).toEqual({ kind: 'foreground' });
  });

  it('assistant messages outside an open turn are ignored (orphan events)', () => {
    // 乱序/迟到事件（无 turn/start 配对）：保守忽略
    const detector = createRelayDetector();
    expect(detector.onEvent(assistantMessage(9, '孤儿文本'), S)).toEqual({ kind: 'none' });
    expect(detector.onEvent(turnEnd(9), S)).toEqual({ kind: 'none' });
  });

  it('other event types pass through as none', () => {
    const detector = createRelayDetector();
    expect(detector.onEvent({ type: 'session/title', turn: 1 }, S)).toEqual({ kind: 'none' });
    // 已结算后再来的迟到 assistant 文本不复活该轮
    detector.onEvent(turn(6), S);
    detector.onEvent(userMessage('schedule', 6), S);
    detector.onEvent(assistantMessage(6, 'hi'), S);
    detector.onEvent(turnEnd(6), S);
    expect(detector.onEvent(assistantMessage(6, '迟到'), S)).toEqual({ kind: 'none' });
  });

  it('unknown event types inside an open turn are ignored too', () => {
    // 有 entry 时收到无关类型（session/title 等）→ 尾部 none，轮次不被破坏
    const detector = createRelayDetector();
    detector.onEvent(turn(12), S);
    detector.onEvent(userMessage('schedule', 12), S);
    expect(detector.onEvent({ type: 'session/title', turn: 12 }, S)).toEqual({ kind: 'none' });
    detector.onEvent(assistantMessage(12, '提醒'), S);
    expect(detector.onEvent(turnEnd(12), S)).toEqual({ kind: 'relay', text: '提醒' });
  });

  it('tolerates malformed message payloads (no/odd content or source)', () => {
    // 防御路径：content 非数组 / message 缺失 / source 缺失（保守不中继）
    const detector = createRelayDetector();
    detector.onEvent(turn(13), S);
    // user/message 无 source → kind undefined ≠ 'schedule' → foreground
    detector.onEvent({ type: 'user/message', message: { content: [] } }, S);
    // assistant/message 的 content 非数组 → 文本空
    detector.onEvent(
      {
        type: 'assistant/message',
        message: {
          source: { kind: 'model' },
          content: 'not-array' as unknown as readonly unknown[],
        },
      },
      S,
    );
    expect(detector.onEvent(turnEnd(13), S)).toEqual({ kind: 'foreground' });

    const detector2 = createRelayDetector();
    detector2.onEvent(turn(14), S);
    detector2.onEvent(userMessage('schedule', 14), S);
    // message 整个缺失 → 保守忽略
    detector2.onEvent({ type: 'assistant/message' }, S);
    expect(detector2.onEvent(turnEnd(14), S)).toEqual({ kind: 'silent' });
  });

  it('repeated user messages in one turn do not flip the settled verdict', () => {
    // 首条 user/message 落定归属后，第二条（宿主 inject 的通知）不改判：
    // 我们发起的轮里混入 schedule 通知 → 仍是 foreground（防双发）
    const detector = createRelayDetector();
    detector.onEvent(turn(15), S);
    detector.onEvent(userMessage('user', 15), S);
    detector.onEvent(userMessage('schedule', 15), S);
    detector.onEvent(assistantMessage(15, '正常回复'), S);
    expect(detector.onEvent(turnEnd(15), S)).toEqual({ kind: 'foreground' });
  });

  it('a new turn/start resets the entry (late events may interleave across turns)', () => {
    const detector = createRelayDetector();
    detector.onEvent(turn(7), S);
    detector.onEvent(userMessage('schedule', 7), S);
    detector.onEvent(assistantMessage(7, '被下一轮打断'), S);
    // 未 turn/end 就来了新 turn：丢弃旧 entry，新轮重新判别
    detector.onEvent(turn(8), S);
    expect(detector.onEvent(userMessage('user', 8), S)).toEqual({ kind: 'none' });
    expect(detector.onEvent(turnEnd(8), S)).toEqual({ kind: 'foreground' });
  });

  it('accumulates only text blocks and trims the final text', () => {
    const detector = createRelayDetector();
    detector.onEvent(turn(10), S);
    detector.onEvent(userMessage('schedule', 10), S);
    // 非文本块（图片等）被跳过
    detector.onEvent(
      {
        type: 'assistant/message',
        turn: 10,
        message: {
          source: { kind: 'model' },
          content: [
            { type: 'image', url: 'file:///tmp/x.png' },
            { type: 'text', text: '  头条  ' },
            { type: 'text', text: '尾部\n' },
          ],
        },
      },
      S,
    );
    expect(detector.onEvent(turnEnd(10), S)).toEqual({ kind: 'relay', text: '头条\n尾部' });
  });

  it('a stale turn/end with a mismatched number does not settle the in-flight turn', () => {
    // Step C 装配层实测暴露的缺口：turn 2 在途时收到 turn 1 的迟到收口
    // ——不得结算（真正的 turn 2 end 还在后面）
    const detector = createRelayDetector();
    detector.onEvent(turn(2), S);
    detector.onEvent(userMessage('schedule', 2), S);
    detector.onEvent(
      {
        type: 'assistant/message',
        message: { source: { kind: 'model' }, content: [{ type: 'text', text: '在途' }] },
      },
      S,
    );
    expect(detector.onEvent(turnEnd(1), S)).toEqual({ kind: 'none' });
    // 真 end 正常结算
    expect(detector.onEvent(turnEnd(2), S)).toEqual({ kind: 'relay', text: '在途' });
  });

  it('missing turn numbers are tolerated (matched loosely, still guarded by turn/start)', () => {
    // 宿主事件带不带 turn 号由装配层保证；状态机对缺号事件挂在最近 open turn 上
    const detector = createRelayDetector();
    detector.onEvent(turn(11), S);
    detector.onEvent({ type: 'user/message', message: { source: { kind: 'schedule' } } }, S);
    detector.onEvent(
      {
        type: 'assistant/message',
        message: { source: { kind: 'model' }, content: [{ type: 'text', text: 'ok' }] },
      },
      S,
    );
    expect(detector.onEvent({ type: 'turn/end' }, S)).toEqual({ kind: 'relay', text: 'ok' });
  });
});

describe('multiple sessions share one detector', () => {
  it('tracks sessions independently', () => {
    const detector = createRelayDetector();
    // session A 的后台轮次与 session B 的我们发起轮次互不串扰
    detector.onEvent(turn(1), 'session-a');
    detector.onEvent(turn(1), 'session-b');
    expect(detector.onEvent(userMessage('schedule', 1), 'session-a')).toEqual({ kind: 'none' });
    expect(detector.onEvent(userMessage('user', 1), 'session-b')).toEqual({ kind: 'none' });
    expect(detector.onEvent(turnEnd(1), 'session-b')).toEqual({ kind: 'foreground' });
    expect(detector.onEvent(assistantMessage(1, '提醒'), 'session-a')).toEqual({ kind: 'none' });
    expect(detector.onEvent(turnEnd(1), 'session-a')).toEqual({ kind: 'relay', text: '提醒' });
  });

  it('bounds tracked sessions (memory guard, same as state cap)', () => {
    const detector = createRelayDetector();
    // 开满超过上限的 open entry，结算时触发逐出分支（最老 session 先出）
    for (let i = 0; i < 34; i += 1) {
      detector.onEvent(turn(1), `s${i}`);
    }
    expect(detector.onEvent(turnEnd(1), 's0')).toEqual({ kind: 'foreground' });
    // 逐出后新 session 照常工作，不抛错
    expect(detector.onEvent(turn(2), 's-overflow')).toEqual({ kind: 'none' });
    detector.onEvent(userMessage('schedule', 2), 's-overflow');
    detector.onEvent(assistantMessage(2, 'ok'), 's-overflow');
    expect(detector.onEvent(turnEnd(2), 's-overflow')).toEqual({ kind: 'relay', text: 'ok' });
  });
});
