// 主动关怀字段（M9）：开关 + 「立即唤醒」按钮（分叉⑦最小面）。
//
// 开关保存走 SaveBar（与其他域一次按钮）；立即唤醒是独立 RPC 动作
// （forced 中性：不花日配额/不置 pending/不改节奏），点击后短暂反馈
// 触发结果，失败不打断卡片（详细归因看日志 companion.wake / wake-skipped
// 的 reason，或 RPC 返回的 reason）。

import { useState } from 'react';

import { Button } from '@deepseek-ai/dsh-client-ui-primitives';

import { useCardContext } from '../card-context';
import { fieldStyle, hintStyle, labelStyle } from '../styles';
import { useCompanion } from './useCompanion';

/** 主动关怀字段。 */
export function CompanionSection() {
  const { messages } = useCardContext();
  const { enabled, setCompanionEnabled, targets, triggerNow } = useCompanion();
  const [triggerState, setTriggerState] = useState<'idle' | 'busy' | 'done' | 'failed'>('idle');

  return (
    <div style={fieldStyle}>
      <label style={{ ...labelStyle, display: 'flex', alignItems: 'center', gap: '8px' }}>
        {/* 原生 checkbox（同 ChunkedSection：primitives 无 Switch） */}
        <input
          type="checkbox"
          checked={enabled}
          style={{ accentColor: 'var(--dsh-alias-label-primary)' }}
          onChange={(event) => {
            setTriggerState('idle');
            setCompanionEnabled(event.target.checked);
          }}
        />
        {messages.companionLabel}
      </label>
      <span style={hintStyle}>{messages.companionHint}</span>
      <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
        <Button
          variant="ghost"
          disabled={triggerState === 'busy' || targets.length === 0}
          onClick={() => {
            setTriggerState('busy');
            void triggerNow().then((ok) => setTriggerState(ok ? 'done' : 'failed'));
          }}
        >
          {triggerState === 'busy' ? messages.companionTriggerBusy : messages.companionTrigger}
        </Button>
        {triggerState === 'done' && <span style={hintStyle}>{messages.companionTriggerDone}</span>}
        {triggerState === 'failed' && (
          <span style={hintStyle}>{messages.companionTriggerFailed}</span>
        )}
        {triggerState === 'idle' && targets.length === 0 && (
          <span style={hintStyle}>{messages.companionNoTargets}</span>
        )}
      </div>
    </div>
  );
}
