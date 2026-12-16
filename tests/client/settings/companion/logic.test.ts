// companion 域纯函数（开关读取 / 草稿视图 / 保存载荷整块覆盖）。

import { describe, expect, it } from 'vitest';

import {
  companionDraftView,
  companionSavePayload,
  readCompanionEnabled,
  readCompanionRaw,
} from '@/client/settings/companion/logic';
import type { FormSnapshot } from '@/client/settings/form';

const EMPTY: FormSnapshot = { value: {} };

describe('readCompanionRaw', () => {
  it('returns a copy of the saved block when present', () => {
    const raw = readCompanionRaw({ value: { companion: { enabled: true, dayCap: 3 } } });
    expect(raw).toEqual({ enabled: true, dayCap: 3 });
  });

  it('returns undefined when the block is missing or not an object', () => {
    expect(readCompanionRaw(EMPTY)).toBeUndefined();
    expect(readCompanionRaw({ value: { companion: 'yes' } })).toBeUndefined();
    expect(readCompanionRaw({ value: { companion: null } })).toBeUndefined();
  });
});

describe('readCompanionEnabled', () => {
  it('is true only for an explicit boolean true', () => {
    expect(readCompanionEnabled({ value: { companion: { enabled: true } } })).toBe(true);
    expect(readCompanionEnabled({ value: { companion: { enabled: false } } })).toBe(false);
    expect(readCompanionEnabled(EMPTY)).toBe(false);
    expect(readCompanionEnabled({ value: { companion: { enabled: 'true' } } })).toBe(false);
  });
});

describe('companionDraftView', () => {
  it('follows the baseline when unedited (dirty=false)', () => {
    expect(companionDraftView(undefined, true)).toEqual({ enabled: true, dirty: false });
    expect(companionDraftView(undefined, false)).toEqual({ enabled: false, dirty: false });
  });

  it('uses the override and flags dirty when edited', () => {
    expect(companionDraftView(true, false)).toEqual({ enabled: true, dirty: true });
    expect(companionDraftView(false, true)).toEqual({ enabled: false, dirty: true });
  });
});

describe('companionSavePayload', () => {
  it('spreads the saved raw block and overrides only enabled', () => {
    // 手编高级字段（dayCap/nightStart）在保存后不丢
    expect(
      companionSavePayload(true, { enabled: false, dayCap: 3, nightStart: '23:00' }, false),
    ).toEqual({
      enabled: true,
      dayCap: 3,
      nightStart: '23:00',
    });
  });

  it('falls back to a bare switch when there is no saved block', () => {
    expect(companionSavePayload(false, undefined, true)).toEqual({ enabled: false });
  });

  it('writes the baseline value when unedited (full-overwrite save discipline)', () => {
    expect(companionSavePayload(undefined, { enabled: true }, true)).toEqual({ enabled: true });
  });
});
