// useCompanion：主动关怀开关草稿 + 立即唤醒的触发通道（M9）。
//
// 开关与其他域同纪律（store 覆盖 + SaveBar 保存）；「立即唤醒」不走
// 保存链路——它是一次 RPC 动作（分叉⑦：forced 中性，不改任何配置），
// 浏览器端直接 document-relative fetch 宿主 connection 层（同 status
// 端点的路由），对白名单草稿的归一化号码逐个触发。

import { useCardContext } from '../card-context';
import { useDraftField } from '../useDraftField';
import { normalizePhone } from '@/core/types/phone';
import { COMPANION_TRIGGER_ENDPOINT } from '@/core/endpoints';
import { companionDraftView, type CompanionDraftView } from './logic';

/** useCompanion 的返回面。 */
export interface UseCompanion extends CompanionDraftView {
  setCompanionEnabled(value: boolean): void;
  /** 白名单草稿的归一化键（立即唤醒的目标）。 */
  readonly targets: readonly string[];
  /** 触发一次立即唤醒（逐 key POST）；返回全部成功与否。 */
  triggerNow(): Promise<boolean>;
}

/** 随机 rpcId（envelope 关联用；crypto 在浏览器与测试环境均可用）。 */
function nextRpcId(): string {
  return `rpc-${Math.random().toString(36).slice(2)}`;
}

/**
 * 主动关怀草稿与触发面（在 CompanionSection 内执行）。
 * @returns 开关草稿、编辑动作与触发通道。
 */
export function useCompanion(): UseCompanion {
  const { store, saved } = useCardContext();
  const override = useDraftField(store, 'companionEnabled');
  const allowlistOverride = useDraftField(store, 'allowlist');
  const allowlistDraft = allowlistOverride ?? saved.allowlist;
  const targets = [
    ...new Set(allowlistDraft.map(normalizePhone).filter((k): k is string => k !== null)),
  ].sort();

  return {
    ...companionDraftView(override, saved.companionEnabled ?? false),
    setCompanionEnabled(value: boolean) {
      store.set('companionEnabled', value);
    },
    targets,
    async triggerNow() {
      if (targets.length === 0) return false;
      let allOk = true;
      for (const key of targets) {
        try {
          const response = await fetch(COMPANION_TRIGGER_ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              type: 'client-request',
              rpcId: nextRpcId(),
              payload: { conversationKey: key },
            }),
          });
          const body = (await response.json()) as {
            result?: { ok?: boolean; value?: { delivered?: boolean } };
          };
          // RPC 对非抛错结果恒回 ok:true——真成功必须 delivered:true
          // （busy/disabled/no-target 都是 ok:true + delivered:false）
          if (!body.result?.ok || body.result?.value?.delivered !== true) allOk = false;
        } catch {
          allOk = false;
        }
      }
      return allOk;
    },
  };
}
