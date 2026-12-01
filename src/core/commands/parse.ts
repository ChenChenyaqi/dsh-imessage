// 斜杠命令识别（M8 分叉②定案细化，docs/commands/step-a.md A1）。
//
// 整条消息是一个斜杠命令才命中；严格无参——命令名后跟任何内容都
// 不算命令（本期五条命令都不吃参数，最小误判面：以 /help 开头的
// 长句多半是在跟 AI 说话，照常进 AI）。
//
// - 大小写不敏感（iOS 会把 /new 自动大写成 /New）；
// - 开头的全角斜杠归一为 /（中文键盘可能输出 U+FF0F）；
// - 正则限定 [a-z]+，超长未知名由 dispatch 截断回显，这里不设长度上限。
/** 一条已识别的斜杠命令（name 归一为 ASCII 小写）。 */
export interface SlashCommand {
  readonly name: string;
}

const COMMAND_RE = /^\/([a-z]+)$/;

/** 整条消息是一个斜杠命令则返回之，否则 null（= 不是命令，照常进 AI）。 */
export function parseSlashCommand(text: string): SlashCommand | null {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/^\uFF0F/, '/');
  const match = COMMAND_RE.exec(normalized);
  return match ? { name: match[1]! } : null;
}
