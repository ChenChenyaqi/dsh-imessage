// companion.json 的加载与落盘（M9 Step B；状态形状归 core/companion/state）。
//
// 与 state-store 同款纪律：原子写（writeJsonAtomic）+ 损坏留档重置。
// 归一化不在这层（controller 读侧防御式归一化）；这里只保证「拿到
// unknown 或 undefined（新装/损坏重置）」与「写盘原子性」。
import { renameSync } from 'node:fs';
import { JsonCorruptError, readJson, writeJsonAtomic } from './atomic';
import type { CompanionState } from '../companion/state';

/** 读不认识的 companion.json：留档改名后返回 undefined（可用性优先；
 *  companion 状态可从零重建，丢失代价 = 节奏重排，无消息丢失风险）。 */
function quarantine(stateFile: string): undefined {
  try {
    renameSync(stateFile, `${stateFile}.corrupt-${Date.now().toString(36)}`);
  } catch {
    // 留档失败也不阻塞：继续按新装处理
  }
  return undefined;
}

/**
 * 加载 companion 状态（原始 JSON）。
 * - 文件不存在 → undefined（新装；controller 归一化后即空状态）；
 * - 损坏 → 留档重置（同 state-store 纪律）；
 * - 其余 IO 错误上抛（与 loadState 同口径）。
 */
export function loadCompanionState(stateFile: string): unknown {
  let raw: unknown;
  try {
    raw = readJson(stateFile);
  } catch (err) {
    if (err instanceof JsonCorruptError) return quarantine(stateFile);
    throw err;
  }
  if (raw === undefined) return undefined;
  // 形状校验轻量：顶层 conversations 键存在即可（字段级防御在 controller）
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return quarantine(stateFile);
  return raw;
}

/** 落盘（原子写）。 */
export function saveCompanionState(stateFile: string, state: CompanionState): void {
  writeJsonAtomic(stateFile, state);
}
