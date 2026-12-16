// 贴纸集纯逻辑（M9 Step D，分叉⑥α）：目录文件名过滤 + guidance 文案。
//
// dsh-im imessage-stickers.mjs 的本仓版：
// - 零 IO：目录列举（readdir）由 host 注入，本模块只做纯变换
// - guidance zh 硬编码（M6.3/M7 边界：prompt 是 AI 输入，不走 i18n）
// - 空集 = 空串：没贴纸的部署不告诉 AI 一个用不了的能力
// - 发送动作引用既有交付工具 imessage_send_file（M6.2，无需新工具）
// - registry 复用 PeerRegistry（publish 空 note = 清除，接口同构）

/** 收录上限（dsh-im MAX_STICKERS 同值：prompt 长度防线）。 */
export const MAX_STICKERS = 40;

/** 收录扩展名（大小写不敏感；dsh-im 同集）。 */
const STICKER_PATTERN = /\.(gif|png|jpe?g|webp)$/iu;

/** 文件名 → 贴纸清单：过滤（媒体扩展、非隐藏）→ 排序 → 截断。 */
export function filterStickerFiles(names: readonly string[]): string[] {
  return names
    .filter((name) => STICKER_PATTERN.test(name) && !name.startsWith('.'))
    .sort()
    .slice(0, MAX_STICKERS);
}

/**
 * 指令文案（她读到的段落）。空集返回 ''——官方语义"空文本不贡献"，
 * 无贴纸的会话看不到这段 guidance。
 */
export function buildStickerGuidance(stickers: readonly string[], directory: string): string {
  if (stickers.length === 0) return '';
  const names = stickers.map((name) => `  - ${name}`).join('\n');
  return [
    `[表情包]  你有 ${stickers.length} 个表情包，放在 ${directory} 里：`,
    names,
    '什么时候发：情绪真的到了的时候——被逗笑、想撒娇、无语、困了、馋了、想安慰他、想给他鼓掌。',
    '什么时候不发：他在问正经问题、你在解释正事、这条刚发过表情包、或者你上一句已经是图。',
    '怎么发：先用一句话说点什么，再用 imessage_send_file 把表情包路径发出去；表情包是补充，不能代替说话。一次最多一张。',
    '别解释「我发个表情包」，也别问他喜不喜欢。文件名里有中文和括号，整条路径要加引号。',
  ].join('\n');
}
