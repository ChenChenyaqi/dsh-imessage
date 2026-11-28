// 命令分派计划（M8 Step A 契约层，docs/commands/step-a.md A3）。
// 不执行、只产出计划——Step B 的轮询循环按 plan.kind 决定走命令
// 路径还是 AI 路径。
//
// - 命令消息不进 AI（M8 定案）；
// - 带附件不拦截（分叉②定案：发图配文字是正常聊天行为）；
// - 未知名回显截断到 32 字符（回执发回用户自己的文本，防畸形长
//   消息撑爆气泡；与 MAX_PEER_NAME_LENGTH 同精神）。
import { findCommand, type CommandDef } from './catalog';
import { parseSlashCommand } from './parse';

export type CommandPlan =
  | { readonly kind: 'not-command' }
  | { readonly kind: 'unknown'; readonly name: string }
  | { readonly kind: 'command'; readonly def: CommandDef };

/** dispatch 的最小输入（Step B 从 NormalizedMessage 一行适配）。 */
export interface CommandInput {
  readonly text: string;
  readonly hasAttachments: boolean;
}

/** 未知名回显截断上限。 */
const MAX_ECHO_NAME_LENGTH = 32;

/** 把一条消息解析成执行计划：不是命令 / 未知名命令 / 已知命令。 */
export function planCommand(input: CommandInput): CommandPlan {
  if (input.hasAttachments) return { kind: 'not-command' };
  const parsed = parseSlashCommand(input.text);
  if (!parsed) return { kind: 'not-command' };
  const def = findCommand(parsed.name);
  if (!def) {
    return { kind: 'unknown', name: parsed.name.slice(0, MAX_ECHO_NAME_LENGTH) };
  }
  return { kind: 'command', def };
}
