// host/sticker-context.ts 契约测试（M9 Step D · 测试先行）。
//
// 注册形态与 peer-context 同型（M7 管道复用）：name/order/interpolate
// false/text 回调查 registry——未发布的会话（桌面/web 直连、诊断组装）
// 拿空串，对非目标会话天然不可见。order 126 沿 dsh-im
// IMESSAGE_STICKERS_ORDER（身份段 124 之后）。

import { describe, expect, it } from 'vitest';

import { PeerRegistry } from '@/core/identity/peer-registry';
import { asSessionId } from '@/core/types/dsh';
import {
  installStickerContext,
  STICKER_CONTEXT_NAME,
  STICKER_CONTEXT_ORDER,
} from '@/host/sticker-context';
import type { HostPromptAssembly, HostSystemPromptService } from '@/host/dsh-api';

/** 照官方 SystemPrompt.context 的注册记录器（fake，与 peer-context 测试同型）。 */
function makeFakeSystemPrompt() {
  const registrations: Array<Record<string, unknown>> = [];
  const disposed: string[] = [];
  const service: HostSystemPromptService = {
    context(entry) {
      registrations.push({ ...entry });
      return () => disposed.push(String(entry.name));
    },
  };
  return { service, registrations, disposed };
}

function assemblyOf(sessionId: string): HostPromptAssembly {
  return { agent: { session: { id: sessionId } } } as unknown as HostPromptAssembly;
}

describe('installStickerContext', () => {
  it('registers one context under our name and order (after the peer note)', () => {
    const { service, registrations } = makeFakeSystemPrompt();
    installStickerContext(service, new PeerRegistry());
    expect(registrations).toHaveLength(1);
    expect(registrations[0]).toMatchObject({
      name: STICKER_CONTEXT_NAME,
      order: STICKER_CONTEXT_ORDER, // 126 > 124（peer）:身份段在前
    });
    expect(typeof registrations[0]!.text).toBe('function');
  });

  it('disables variable interpolation (sticker paths may contain braces)', () => {
    const { service, registrations } = makeFakeSystemPrompt();
    installStickerContext(service, new PeerRegistry());
    expect(registrations[0]!.interpolate).toBe(false);
  });

  it('resolves the published guidance for the assembling session', () => {
    const registry = new PeerRegistry();
    registry.publish(asSessionId('s1'), '[表情包] 你有 1 个表情包…');
    const { service, registrations } = makeFakeSystemPrompt();
    installStickerContext(service, registry);
    const text = registrations[0]!.text as (a: HostPromptAssembly) => string;

    expect(text(assemblyOf('s1'))).toBe('[表情包] 你有 1 个表情包…');
    // 未发布的会话（非 iMessage 绑定）拿空串
    expect(text(assemblyOf('s-other'))).toBe('');
  });

  it('returns a working disposer', () => {
    const { service, registrations, disposed } = makeFakeSystemPrompt();
    const disposer = installStickerContext(service, new PeerRegistry());
    expect(registrations).toHaveLength(1);
    disposer();
    expect(disposed).toEqual([STICKER_CONTEXT_NAME]);
  });

  it('no-ops when the service is missing (old host)', () => {
    const disposer = installStickerContext(undefined, new PeerRegistry());
    expect(typeof disposer).toBe('function');
    disposer(); // 可直接调用，不抛
  });
});
