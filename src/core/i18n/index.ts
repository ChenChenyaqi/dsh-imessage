// 轻量 i18n（D6：zh/en 起步）。
//
// 面向 iMessage 回复给用户的文案。Error message 与日志一律英文、
// 不走本层。词条用扁平 key（'common.error'），新增词条两个语言
// 同步添加；漏译时回退到另一语言，两边都缺则返回 key 本身
// （可见、可搜索、不会炸）。

export type Locale = 'zh' | 'en';

export const LOCALES: readonly Locale[] = ['zh', 'en'];

/** 插值参数：{name} 形式的占位符替换。 */
export type TParams = Readonly<Record<string, string | number>>;

// ---------------------------------------------------------------------------
// 词条表。新增功能时同步补两个语言，保持 key 排序随意但成对出现。
// ---------------------------------------------------------------------------

const messages: Record<Locale, Readonly<Record<string, string>>> = {
  zh: {
    'common.error': '出错了，请稍后再试',
    'common.notReady': '我还没准备好，请稍后再试',
    'common.unknownCommand': '不认识的命令：{command}',
    'command.status':
      '通道：正常（{since} 启动，已处理 {processed} 条）\n模型：{model}\n人设：{preset}',
    'command.help.new': '开一个新会话',
    'command.help.stop': '停止当前回答',
    'command.help.compact': '压缩当前会话的上下文',
    'command.help.status': '查看通道、模型和人设',
    'command.help.help': '显示这份帮助',
    'command.stop.done': '已停止',
    'command.stop.sending': '回复已经在发了',
    'command.stop.idle': '没有在跑的任务',
    'companion.line': '主动：{state}',
    'companion.on': '开',
    'companion.on-next': '开（下次约 {duration} 后）',
    'duration.minutes': '{n} 分钟',
    'duration.hours': '{n} 小时',
    'command.new.done': '已开启新会话（旧会话已归档）',
    'command.new.failed': '开新会话失败，稍后再试',
    'command.compact.done': '已压缩 {seqs} 条较早消息（约 {tokens} tokens）',
    'command.compact.nothing': '没有可压缩的内容',
    'command.compact.busy': '正忙，稍后再试',
    'command.compact.failed': '压缩失败，稍后再试',
    'command.compact.unsupported': '当前宿主不支持压缩',
    'session.switched': '上一个对话已被归档，我开启了新对话继续聊',
    'reply.unavailable': '这条我暂时回不了，稍后再问一次吧',
    'file.sendFailed': '有个文件（{name}）没能发出去，稍后可以让我再试一次',
  },
  en: {
    'common.error': 'Something went wrong, please try later',
    'common.notReady': "I'm not ready yet, please try later",
    'common.unknownCommand': 'Unknown command: {command}',
    'command.status':
      'Channel: OK (started {since}, {processed} messages handled)\nModel: {model}\nPreset: {preset}',
    'command.help.new': 'Start a new conversation',
    'command.help.stop': 'Stop the current answer',
    'command.help.compact': 'Compress the earlier context of this conversation',
    'command.help.status': 'Show channel, model and preset',
    'command.help.help': 'Show this help',
    'command.stop.done': 'Stopped',
    'command.stop.sending': 'The reply is already going out',
    'command.stop.idle': 'Nothing is running',
    'companion.line': 'Companion: {state}',
    'companion.on': 'on',
    'companion.on-next': 'on (next in about {duration})',
    'duration.minutes': '{n} minutes',
    'duration.hours': '{n} hours',
    'command.new.done': 'Started a new conversation (the old one is archived)',
    'command.new.failed': 'Could not start a new conversation; try again later',
    'command.compact.done': 'Compacted {seqs} earlier messages (about {tokens} tokens)',
    'command.compact.nothing': 'Nothing to compact yet',
    'command.compact.busy': 'Busy right now, try again shortly',
    'command.compact.failed': 'Compaction failed, try again later',
    'command.compact.unsupported': 'This host does not support compaction',
    'session.switched': 'The previous conversation was archived; I started a new one',
    'reply.unavailable': "I can't answer this one right now; please ask again later",
    'file.sendFailed': 'Could not send {name}; ask me to try again in a moment',
  },
};

/** 替换 {placeholder} 占位符。多余参数忽略，缺失占位符保留原样。 */
function interpolate(template: string, params?: TParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  );
}

export type TFunction = (key: string, params?: TParams) => string;

/** 供测试与诊断：各语言的词条 key 列表（排序、冻结）。 */
export function messageKeys(): Record<Locale, readonly string[]> {
  return {
    zh: Object.freeze(Object.keys(messages.zh).sort()),
    en: Object.freeze(Object.keys(messages.en).sort()),
  };
}

/** 创建绑定语言实例的翻译函数。 */
export function makeT(locale: Locale): TFunction {
  const fallback: Locale = locale === 'zh' ? 'en' : 'zh';
  return (key, params) => {
    const template = messages[locale][key] ?? messages[fallback][key] ?? key;
    return interpolate(template, params);
  };
}
