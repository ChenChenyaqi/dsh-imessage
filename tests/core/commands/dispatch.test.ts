// planCommand 契约：不执行、只产出计划——Step B 的轮询循环按
// plan.kind 决定走命令路径还是 AI 路径。命令消息不进 AI（定案）；
// 带附件不拦截（分叉②定案）；未知名回显截断防畸形长消息。
import { describe, expect, it } from 'vitest';

import { planCommand } from '@/core/commands/dispatch';

describe('planCommand', () => {
  it('plans known inline commands with their def', () => {
    expect(planCommand({ text: '/stop', hasAttachments: false })).toEqual({
      kind: 'command',
      def: { name: 'stop', mode: 'inline' },
    });
    expect(planCommand({ text: '/Help', hasAttachments: false })).toEqual({
      kind: 'command',
      def: { name: 'help', mode: 'inline' },
    });
  });

  it('plans known locked commands with their def', () => {
    expect(planCommand({ text: '/new', hasAttachments: false })).toEqual({
      kind: 'command',
      def: { name: 'new', mode: 'locked' },
    });
    expect(planCommand({ text: '/COMPACT', hasAttachments: false })).toEqual({
      kind: 'command',
      def: { name: 'compact', mode: 'locked' },
    });
  });

  it('plans unknown slash commands with the name for the echo receipt', () => {
    expect(planCommand({ text: '/xyz', hasAttachments: false })).toEqual({
      kind: 'unknown',
      name: 'xyz',
    });
  });

  it('truncates over-long unknown names to 32 chars', () => {
    const plan = planCommand({ text: `/${'a'.repeat(40)}`, hasAttachments: false });
    expect(plan).toEqual({ kind: 'unknown', name: 'a'.repeat(32) });
  });

  it('treats attachments as a conversation message even with command text', () => {
    expect(planCommand({ text: '/new', hasAttachments: true })).toEqual({ kind: 'not-command' });
  });

  it('treats plain text as a conversation message', () => {
    expect(planCommand({ text: '你好', hasAttachments: false })).toEqual({ kind: 'not-command' });
    expect(planCommand({ text: '/new now', hasAttachments: false })).toEqual({
      kind: 'not-command',
    });
  });
});
