// useCompanion 规格：开关草稿跟随基准 + 目标集派生 + 立即唤醒的 RPC 面
// （fetch stub 注入，不真发网络请求）。
//
// 契约：目标集 = 白名单草稿归一化键（去重升序）；triggerNow 对每个目标
// POST client-request envelope；全部 ok 才返回 true（单个失败/网络异常
// 不中断其余目标）。

// @vitest-environment jsdom
import { createElement } from 'react';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { settingsMessages } from '@/client/i18n/text';
import { CardProvider, type CardContextValue } from '@/client/settings/card-context';
import { createDraftStore, type DraftStore } from '@/client/settings/draft-store';
import type { SavedBaseline } from '@/client/settings/useCardForm';
import { useCompanion } from '@/client/settings/companion/useCompanion';
import { COMPANION_TRIGGER_ENDPOINT } from '@/core/endpoints';
import { act, renderHook } from '../../../helpers/render-hook';

const MESSAGES = settingsMessages.zh;
const PHONE = '+8613800000000';
const PHONE_2 = '+86 139 0000 0000'; // 归一化后 +8613900000000

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

/** stub 全局 fetch：返回固定 result 序列（越界取末项）。 */
function stubFetch(resultOk: boolean, calls: FetchCall[] = []): FetchCall[] {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          type: 'server-response',
          rpcId: 'rpc-x',
          result: {
            ok: resultOk,
            ...(resultOk ? { value: { delivered: true } } : { error: 'disabled' }),
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }),
  );
  return calls;
}

function mount(options: { saved?: Partial<SavedBaseline>; store?: DraftStore } = {}) {
  const store = options.store ?? createDraftStore();
  const value: CardContextValue = {
    store,
    saved: { locale: 'zh', allowlist: [], ...options.saved },
    mutate: async () => true,
    messages: MESSAGES,
  };
  const rendered = renderHook(() => useCompanion(), {
    wrapper: ({ children }) => createElement(CardProvider, { value }, children),
  });
  return { ...rendered, store };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useCompanion · switch draft', () => {
  it('follows the saved switch when unedited', () => {
    const { result } = mount({ saved: { companionEnabled: true } });
    expect(result.current.enabled).toBe(true);
    expect(result.current.dirty).toBe(false);
  });

  it('defaults to off when the baseline is missing', () => {
    const { result } = mount({});
    expect(result.current.enabled).toBe(false);
  });

  it('setCompanionEnabled flips the draft (override wins over baseline)', () => {
    const { result } = mount({ saved: { companionEnabled: false } });
    act(() => result.current.setCompanionEnabled(true));
    expect(result.current.enabled).toBe(true);
    expect(result.current.dirty).toBe(true);
  });
});

describe('useCompanion · targets', () => {
  it('derives targets from the allowlist draft (normalized, deduped, sorted)', () => {
    const store = createDraftStore();
    act(() => store.set('allowlist', [PHONE_2, PHONE, '+8613800000000', 'not-a-phone']));
    const { result } = mount({ store });
    expect(result.current.targets).toEqual(['+8613800000000', '+8613900000000']);
  });

  it('follows the saved allowlist when the draft is unedited', () => {
    const { result } = mount({ saved: { allowlist: [PHONE] } });
    expect(result.current.targets).toEqual([PHONE]);
  });
});

describe('useCompanion · triggerNow', () => {
  it('posts a client-request envelope per target and reports success', async () => {
    const calls = stubFetch(true);
    const { result } = mount({ saved: { allowlist: [PHONE, PHONE_2] } });

    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.triggerNow();
    });

    expect(ok).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([
      COMPANION_TRIGGER_ENDPOINT,
      COMPANION_TRIGGER_ENDPOINT,
    ]);
    const bodies = calls.map(
      (c) => JSON.parse(String(c.init.body)) as { payload: { conversationKey: string } },
    );
    expect(bodies.map((b) => b.payload.conversationKey)).toEqual([
      '+8613800000000',
      '+8613900000000',
    ]);
    expect(calls[0]?.init.method).toBe('POST');
    // HeadersInit 的 Record 形状断言（stub 自己构造的 init）
    const firstHeaders = calls[0]?.init.headers as Record<string, string>;
    expect(firstHeaders['content-type']).toBe('application/json');
  });

  it('returns false when the response envelope reports ok:false', async () => {
    stubFetch(false);
    const { result } = mount({ saved: { allowlist: [PHONE] } });

    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.triggerNow();
    });
    expect(ok).toBe(false);
  });

  it('returns false (without throwing) when fetch rejects', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down');
      }),
    );
    const { result } = mount({ saved: { allowlist: [PHONE] } });

    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.triggerNow();
    });
    expect(ok).toBe(false);
  });

  it('returns false immediately when there are no targets', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { result } = mount({ saved: { allowlist: [] } });

    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.triggerNow();
    });
    expect(ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
