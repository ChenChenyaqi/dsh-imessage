// 命令目录（M8 定案五条，docs/commands/plan.md）。顺序即 /help 行序。
//
// mode（「α 终态状态机」）：inline = 轮询循环内即时处理（/stop /help
// /status，不等会话在途工作）；locked = 经 per-key 锁与会话在途工作
// 串行（/new /compact，需要独占会话状态）。Step B 按此分派。
import type { TFunction } from '@/core/i18n';

export type CommandName = 'new' | 'stop' | 'help' | 'compact' | 'status';

/** inline = 轮询循环内即时处理；locked = 经 per-key 锁串行。 */
export type CommandMode = 'inline' | 'locked';

/** locked 命令（/new /compact）：与会话在途工作串行。 */
export interface LockedCommandDef {
  readonly name: 'new' | 'compact';
  readonly mode: 'locked';
}

/** inline 命令（/stop /help /status）：轮询循环内即时回执。 */
export interface InlineCommandDef {
  readonly name: 'stop' | 'help' | 'status';
  readonly mode: 'inline';
}

/** 按 mode 可判别的联合：mode 收窄即 name 集合收窄（分派处无需死分支）。 */
export type CommandDef = LockedCommandDef | InlineCommandDef;

/** 顺序即 /help 的行序。 */
export const COMMAND_CATALOG: readonly CommandDef[] = [
  { name: 'new', mode: 'locked' },
  { name: 'stop', mode: 'inline' },
  { name: 'compact', mode: 'locked' },
  { name: 'status', mode: 'inline' },
  { name: 'help', mode: 'inline' },
];

/** 按归一化名字查命令定义（未知名 undefined，dispatch 走 unknown 回执）。 */
export function findCommand(name: string): CommandDef | undefined {
  return COMMAND_CATALOG.find((def) => def.name === name);
}

/** /help 回执：每行 `/<name>` + 对齐空格 + 说明；说明取 i18n
 *  `command.help.<name>`（单一事实来源 = catalog，漏译由测试拦）。 */
export function renderHelp(t: TFunction): string {
  const width = Math.max(...COMMAND_CATALOG.map((def) => def.name.length));
  return COMMAND_CATALOG.map(
    (def) =>
      `/${def.name}${' '.repeat(width - def.name.length + 1)}${t(`command.help.${def.name}`)}`,
  ).join('\n');
}
