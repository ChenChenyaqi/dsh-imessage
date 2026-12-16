// relay 判别状态机：宿主 session 事件流 → 后台轮次识别（M9 Step A，
// docs/proactive-care/plan.md，分叉⑤α）。
//
// 口径：turn/start 后**第一条** user/message 的 source.kind——
// - 'schedule' → 宿主 schedule 服务注入的后台轮次（agent.followup，
//   runtime.ts:386）→ 中继候选；
// - 'user' → 我们 DshPort.ask 发起（source.kind 恒为 'user'）→ foreground
//   （正常链路，绝不中继，防双发）；
// - 其他 → 保守不中继。
//
// 宿主任务变更通知走 agent.inject（"a notice never opens a turn of its
// own"），即使混进我们 ask 的 turn 也排在其后，不影响首条判别。
// SKIP/空文本 → silent（模型选择沉默，dsh-im 同款三防之一）。
//
// 纯状态机零 IO：host 装配层订阅 session/event 并喂数据；事件形状是宿主
// 事件的窄化子集（core 不 import 宿主类型，接缝留在装配层）。

import { isSkipReply } from '@/core/companion/motives';

/** 装配层关心的宿主 session 事件子集（窄化：多余字段被忽略）。 */
export interface RelaySessionEvent {
  readonly type: string;
  readonly turn?: number;
  readonly message?: {
    readonly source?: { readonly kind?: string };
    readonly content?: readonly unknown[];
  };
}

/** 一轮结算的产出。 */
export type RelayOutcome =
  /** 无事发生（轮内事件/无关事件类型）。 */
  | { readonly kind: 'none' }
  /** 后台轮次结束且文本非空非 SKIP → 中继候选。 */
  | { readonly kind: 'relay'; readonly text: string }
  /** 后台轮次结束但模型沉默（SKIP/空）。 */
  | { readonly kind: 'silent' }
  /** 我们发起的轮次结束（不中继；供 host 打点区分）。 */
  | { readonly kind: 'foreground' };

/** 一轮的跟踪 entry（per session）。 */
interface TurnEntry {
  readonly turn: number | undefined;
  /** 首条 user/message 的 kind 落定前为 undefined。 */
  background: boolean | undefined;
  text: string;
}

/** 跟踪的 session 上限（内存防线；与 companion 状态上限同量级）。 */
const MAX_TRACKED_SESSIONS = 32;

function textOf(content: readonly unknown[] | undefined): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (
      typeof block === 'object' &&
      block !== null &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      // 每块目 trim：块内首尾空白对发送无意义，trim 后为空的块跳过
      const text = (block as { text: string }).text.trim();
      if (text !== '') parts.push(text);
    }
  }
  return parts.join('\n');
}

/**
 * 多 session 共享一个判别器（host 只装一个 session/event 监听器）。
 * 每个 sessionId 一份独立轮次状态；同 session 的 turn 串行（宿主 agent
 * 单驱动），跨 session 互不串扰。
 */
export function createRelayDetector(): {
  onEvent(event: RelaySessionEvent, sessionId: string): RelayOutcome;
} {
  const entries = new Map<string, TurnEntry>();
  const onEvent = (event: RelaySessionEvent, sessionId: string): RelayOutcome => {
    if (event.type === 'turn/start') {
      // 新 turn 顶掉未结算的旧 entry（迟到事件不复活）
      entries.delete(sessionId);
      entries.set(sessionId, { turn: event.turn, background: undefined, text: '' });
      return { kind: 'none' };
    }
    const entry = entries.get(sessionId);
    if (entry === undefined) return { kind: 'none' };
    if (event.type === 'user/message') {
      // 首条 user/message 落定归属；之后的通知（inject）不改判
      if (entry.background === undefined) {
        const kind = event.message?.source?.kind;
        entry.background = kind === 'schedule';
      }
      return { kind: 'none' };
    }
    if (event.type === 'assistant/message') {
      if (entry.background === true) {
        const chunk = textOf(event.message?.content);
        entry.text = entry.text === '' ? chunk : `${entry.text}\n${chunk}`;
      }
      return { kind: 'none' };
    }
    if (event.type === 'turn/end') {
      // 迟到收口（双方都有号且不匹配，如 turn 2 在途中收到 turn 1 的 end）：
      // 不结算也不逐出；缺号事件维持宽松匹配（旧语义，挂最近 open turn）
      if (event.turn !== undefined && entry.turn !== undefined && event.turn !== entry.turn) {
        return { kind: 'none' };
      }
      entries.delete(sessionId);
      if (entry.background !== true) return { kind: 'foreground' };
      const text = entry.text.trim();
      if (text === '' || isSkipReply(text)) return { kind: 'silent' };
      return { kind: 'relay', text };
    }
    return { kind: 'none' };
  };
  return {
    onEvent: (event, sessionId) => {
      const outcome = onEvent(event, sessionId);
      // 内存防线：结算输出后检查容量（趁早逐出，防监听器长期运行膨胀）
      if (!entries.has(sessionId) && entries.size >= MAX_TRACKED_SESSIONS) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      return outcome;
    },
  };
}
