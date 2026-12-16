// CompanionSection 渲染契约：开关受控于草稿视图；「立即唤醒」按钮在
// 白名单为空时禁用并提示无目标（点击路径的 RPC 面在 useCompanion 测试）。

// @vitest-environment jsdom
import { createElement } from 'react';

import { describe, expect, it, vi, afterEach } from 'vitest';

import { CompanionSection } from '@/client/settings/companion/CompanionSection';
import { renderCard } from '../../../helpers/render-card';
import { act } from 'react';

const MESSAGES = (await import('@/client/i18n/text')).settingsMessages.zh;
const PHONE = '+8613800000000';

function checkboxOf(container: HTMLElement): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>('input[type="checkbox"]');
}

describe('CompanionSection', () => {
  it('renders label, hint and unchecked switch when disabled', () => {
    const view = renderCard(createElement(CompanionSection), {
      saved: { allowlist: [PHONE], companionEnabled: false },
    });

    expect(checkboxOf(view.container)?.checked).toBe(false);
    expect(view.container.textContent).toContain(MESSAGES.companionLabel);
    expect(view.container.textContent).toContain(MESSAGES.companionHint);
    view.unmount();
  });

  it('checks the switch when the saved baseline is on', () => {
    const view = renderCard(createElement(CompanionSection), {
      saved: { allowlist: [PHONE], companionEnabled: true },
    });

    expect(checkboxOf(view.container)?.checked).toBe(true);
    view.unmount();
  });

  it('toggling the switch writes the companionEnabled draft', () => {
    const view = renderCard(createElement(CompanionSection), {
      saved: { allowlist: [PHONE], companionEnabled: false },
    });

    // checkbox 的受控变更走 click（React onChange 对 checkbox = click 事件）
    const box = checkboxOf(view.container) as HTMLInputElement;
    act(() => {
      box.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(checkboxOf(view.container)?.checked).toBe(true);
    // 草稿落进 store（保存聚合据此判 dirty）
    expect(view.store.getSnapshot().companionEnabled).toBe(true);
    view.unmount();
  });

  it('disables the wake button and shows the no-targets hint when allowlist is empty', () => {
    const view = renderCard(createElement(CompanionSection), {
      saved: { allowlist: [], companionEnabled: true },
    });

    const button = [...view.container.querySelectorAll('button')].find(
      (b) => b.textContent === MESSAGES.companionTrigger,
    );
    expect(button?.disabled).toBe(true);
    expect(view.container.textContent).toContain(MESSAGES.companionNoTargets);
    view.unmount();
  });

  it('follows host pushes of the baseline (rerender with saved)', () => {
    const view = renderCard(createElement(CompanionSection), {
      saved: { allowlist: [PHONE], companionEnabled: false },
    });

    view.rerender({ saved: { allowlist: [PHONE], companionEnabled: true } });
    expect(checkboxOf(view.container)?.checked).toBe(true);
    view.unmount();
  });
});

// ---------------------------------------------------------------------------
// 立即唤醒按钮的点击路径（fetch stub 注入；RPC 面细节在 useCompanion 测试）
// ---------------------------------------------------------------------------

describe('CompanionSection · wake button', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function clickWake(view: { container: HTMLElement }): Promise<void> {
    const button = [...view.container.querySelectorAll('button')].find(
      (b) => b.textContent === MESSAGES.companionTrigger,
    ) as HTMLButtonElement;
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  it('shows the done hint after a successful wake', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              type: 'server-response',
              rpcId: 'rpc-x',
              result: { ok: true, value: { delivered: true } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    const view = renderCard(createElement(CompanionSection), {
      saved: { allowlist: [PHONE], companionEnabled: true },
    });

    await clickWake(view);

    expect(view.container.textContent).toContain(MESSAGES.companionTriggerDone);
    view.unmount();
  });

  it('shows the failed hint when the wake rpc reports failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              type: 'server-response',
              rpcId: 'rpc-x',
              result: { ok: false, error: 'companion disabled' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    const view = renderCard(createElement(CompanionSection), {
      saved: { allowlist: [PHONE], companionEnabled: true },
    });

    await clickWake(view);

    expect(view.container.textContent).toContain(MESSAGES.companionTriggerFailed);
    view.unmount();
  });

  it('reset the feedback when the switch is toggled after a wake', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              type: 'server-response',
              rpcId: 'rpc-x',
              result: { ok: true, value: { delivered: true } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    const view = renderCard(createElement(CompanionSection), {
      saved: { allowlist: [PHONE], companionEnabled: false },
    });

    await clickWake(view);
    expect(view.container.textContent).toContain(MESSAGES.companionTriggerDone);

    const box = checkboxOf(view.container) as HTMLInputElement;
    act(() => {
      box.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // 反馈复位（idle：不再显示 done）
    expect(view.container.textContent).not.toContain(MESSAGES.companionTriggerDone);
    view.unmount();
  });
});
