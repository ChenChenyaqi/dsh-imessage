// relay 装配（M9 Step C）：宿主 schedule 到期投递的后台 turn → 绑定的
// iMessage 会话（"五分钟后提醒我"闭环的下半程）。
//
// 职责边界：
// - 判别归 core/relay/detect（分叉⑤α：turn 首条 user/message 的
//   source.kind='schedule' → 后台轮次）；本层只做事件翻译 + 交付编排
// - 翻译：宿主事件 data 包装（user/message 的 data 即消息本体；
//   assistant/message 的 data.message 才是消息）→ detect 的扁平形状
// - 交付：注入的 deliver（channel 装配传拟人发送 + 附件 take）；失败只
//   记日志不重试（at-most-once；文本仍留在宿主 session 里不丢）
// - foreground 轮次（DshPort.ask 发起，kind='user'）绝不中继——防双发
// - stop 只卸监听（uninstall）：在途交付不带 signal，发完为止——提醒
//   消息「正在关插件」被掐断没有产品价值
//
// 隐私：正文永不入日志（relay.delivered 只记 chars）。

import type { DshEventSource } from '@/host/dsh-port';
import type { HostSessionEvent, HostSessionObject } from '@/host/dsh-api';
import type { Logger } from '@/core/log/jsonl';
import { createRelayDetector } from '@/core/relay/detect';
import type { RelaySessionEvent } from '@/core/relay/detect';

/** relay 装配依赖（全部注入：channel 装配区供真件，测试供 fake）。 */
export interface RelayDeps {
  /** 宿主事件源（ctx.on 的最小面）。 */
  readonly events: DshEventSource;
  /** sessionId → 绑定的 conversationKey 反查（无绑定 = undefined）。 */
  readonly conversationKeyOf: (sessionId: string) => string | undefined;
  /** 交付动作（拟人分段发送 + 附件交付；由 channel 公共装配传入）。 */
  readonly deliver: (key: string, text: string) => Promise<void>;
  readonly log: Logger;
}

/** 宿主事件 → detect 扁平形状（不关心的类型返回 undefined）。 */
function translate(event: HostSessionEvent): RelaySessionEvent | undefined {
  // HostSessionEvent 的兑底分支（type: string）让 switch narrow 失效（data
  // 落回 Record<string, unknown>）——沿 dsh-port 流收口同款：显式宽转后
  // 手工判别（形状事实见 dsh-api.ts 注释）
  const data = event.data as {
    turn?: number;
    source?: { kind?: string };
    content?: readonly unknown[];
    message?: { content?: readonly unknown[] };
  };
  switch (event.type) {
    case 'turn/start':
    case 'turn/end':
      return { type: event.type, turn: data.turn };
    case 'user/message':
      // data 即消息本体：source/content 直接透传
      return {
        type: 'user/message',
        message: { source: data.source, content: data.content },
      };
    case 'assistant/message':
      // data.message 才是消息（data 还带 turn/step/stream 等元数据）
      return { type: 'assistant/message', message: data.message };
    default:
      return undefined;
  }
}

/**
 * 安装 relay 监听。返回卸载函数（通道 stop 时调）。
 * 永不为单轮抛错：判别/无绑定/交付失败全部记日志收敛。
 */
export function installRelay(deps: RelayDeps): () => void {
  const { events, conversationKeyOf, deliver, log } = deps;
  const detector = createRelayDetector();

  const dispose = events.on('session/event', (session, event) => {
    const sessionId = sessionOf(session);
    if (sessionId === '') return;
    const relayEvent = translate(event);
    if (relayEvent === undefined) return;
    const outcome = detector.onEvent(relayEvent, sessionId);
    if (outcome.kind === 'silent') {
      log.info('relay.silent', { sessionId });
      return;
    }
    if (outcome.kind !== 'relay') return; // none / foreground：不打点不交付
    const key = conversationKeyOf(sessionId);
    if (key === undefined) {
      // 绑定已消失（/new 归档、解绑）：迟到投递无处可去
      log.warn('relay.failed', { sessionId, stage: 'unbound' });
      return;
    }
    log.info('relay.background-turn', { sessionId });
    const text = outcome.text;
    // 交付异步收口：turn/end 回调是 fire-and-forget 广播，不得阻塞宿主
    void deliver(key, text)
      .then(() => {
        log.info('relay.delivered', { key, chars: text.length });
      })
      .catch((err: unknown) => {
        // at-most-once：不重试；文本仍在宿主 session 内（用户可在宿主 UI 查）
        log.warn('relay.failed', {
          sessionId,
          stage: 'deliver',
          error: err instanceof Error ? err.message : String(err),
        });
      });
  });
  log.info('relay.started');
  return dispose;
}

/** Session 对象 → id 字符串（空/异常形状 = ''）。 */
function sessionOf(session: HostSessionObject | undefined): string {
  const id = (session as { id?: unknown } | undefined)?.id;
  return typeof id === 'string' ? id : '';
}
