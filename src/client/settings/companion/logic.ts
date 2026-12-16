// companion 域纯函数（M9）：开关草稿 + 整块覆盖保存。
//
// 第一版 UI 只有开关（分叉⑦定案的最小面）：高级参数（节奏/上限/时段）
// 走 core 默认值，精调由用户手编宿主 config（companion 块 schema 校验）。
// 保存纪律与 contacts 同款：整字段覆盖写——展开已保存原始块再改
// enabled，手编的高级字段不丢。

import type { FormSnapshot } from '../form';

/** 宿主快照里的 companion 块（形状守卫：非对象 → undefined）。 */
export function readCompanionRaw(snapshot: FormSnapshot): Record<string, unknown> | undefined {
  const value = snapshot.value?.['companion'];
  return typeof value === 'object' && value !== null
    ? { ...(value as Record<string, unknown>) }
    : undefined;
}

/** 已保存的开关状态（块缺失或字段非法 → false 安全默认）。 */
export function readCompanionEnabled(snapshot: FormSnapshot): boolean {
  return readCompanionRaw(snapshot)?.['enabled'] === true;
}

/** companion 域的草稿视图。 */
export interface CompanionDraftView {
  readonly enabled: boolean;
  readonly dirty: boolean;
}

/** 草稿视图（override + 基准 → 开关与 dirty）。 */
export function companionDraftView(
  override: boolean | undefined,
  savedEnabled: boolean,
): CompanionDraftView {
  const enabled = override ?? savedEnabled;
  return { enabled, dirty: enabled !== savedEnabled };
}

/** 保存载荷（整块覆盖：基准原始块展开 + 草稿开关；基准缺失 = 仅开关）。 */
export function companionSavePayload(
  override: boolean | undefined,
  savedRaw: Record<string, unknown> | undefined,
  savedEnabled: boolean,
): Record<string, unknown> {
  const { enabled } = companionDraftView(override, savedEnabled);
  return { ...(savedRaw ?? {}), enabled };
}
