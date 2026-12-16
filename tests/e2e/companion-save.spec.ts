// Real-machine e2e: enabling proactive care (companion) persists and hot-updates.
//
// 回归背景（2026-12-13 用户报障）：旧宿主进程（插件 schema 更新前启动、
// 未重启）拒绝 `set ['companion']`——宿主 settings.write 的
// isVolatilePath 找不到该字段 → 'Config field "companion" is not
// volatile' → UI「保存失败」。本用例固化新 schema 下的保存闭环：
// 开开关 → 保存 → patch 落盘 → 热更打点 → 无失败文案。部署结论：
// 插件 Config schema 变更后宿主必须重启（cordis 固有约束）。
//
// 环境隔离与清理同 support/host.ts（临时 DSH_HOME / DSH_IMESSAGE_HOME，
// 真实家目录一字不动）。

import { expect, test } from '@playwright/test';

import { startHost, type HostRun } from './support/host';

const PHONE = '+8613800000000';

let host: HostRun;

test.beforeAll(async () => {
  host = await startHost({ allowlist: [PHONE] });
});

test.afterAll(async () => {
  await host?.stop();
});

async function dismissGates(page: import('@playwright/test').Page): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if ((await page.locator('[role="dialog"]').count()) === 0) return;
    const dismiss = page
      .getByRole('button', { name: 'Continue' })
      .or(page.getByRole('button', { name: 'Close' }));
    if (
      await dismiss
        .first()
        .isVisible()
        .catch(() => false)
    ) {
      await dismiss
        .first()
        .click({ timeout: 2000 })
        .catch(() => undefined);
      continue;
    }
    await page.keyboard.press('Escape').catch(() => undefined);
    await page.waitForTimeout(200);
  }
}

test('enabling proactive care persists and hot-updates the channel', async ({ page }) => {
  await page.goto(host.url);
  const booted = await page.evaluate(
    () =>
      window.__DSH_BOOT__?.entries?.some((row) => row.id === '@chenchenyaqi/dsh-imessage') ?? false,
  );
  expect(booted, 'client row missing from the boot manifest').toBe(true);

  await dismissGates(page);
  await page.getByRole('button', { name: 'Account menu' }).click({ timeout: 10_000 });
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'iMessage', exact: true }).click();

  const card = page.locator('[data-dsh-imessage-card]');
  await expect(card).toBeVisible();

  // 切英文（词条与既有 spec 的断言面一致）
  await card.locator('select').first().selectOption('en');
  await card.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => host.readPatch(), { timeout: 15_000 }).toMatch(/locale:\s*en/u);

  // 主动关怀：默认关（卡片上恰两个 checkbox：分段回复 + 主动关怀）
  const companionToggle = card
    .locator('label:has-text("Proactive care")')
    .locator('input[type="checkbox"]');
  await expect(companionToggle).not.toBeChecked();

  // 复现步骤：开开关 → 保存（失败形态 = 'Save failed, please retry'）
  await companionToggle.check();
  await expect(card.getByRole('button', { name: 'Save' })).toBeEnabled();
  await card.getByRole('button', { name: 'Save' }).click();

  // 成功闭环：无失败文案 + patch 落 companion 块 + 热更打点
  await expect(card.getByText('Save failed, please retry')).toHaveCount(0);
  await expect
    .poll(() => host.readPatch(), { timeout: 15_000 })
    .toMatch(/companion:\s*\n?\s*enabled:\s*true/u);
  await expect
    .poll(() => host.readLog().some((row) => row.event === 'companion.config-updated'), {
      timeout: 15_000,
    })
    .toBe(true);

  // 保存后收敛 clean（宿主推送新基准，覆盖清空）
  await expect(card.getByRole('button', { name: 'Save' })).toBeDisabled();
});
