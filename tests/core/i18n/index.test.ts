import { describe, expect, it } from 'vitest';

import { LOCALES, makeT, messageKeys } from '@/core/i18n';
import { COMMAND_CATALOG } from '@/core/commands/catalog';

describe('makeT · lookup', () => {
  it('translates a key in the bound locale', () => {
    expect(makeT('zh')('common.error')).toBe('出错了，请稍后再试');
    expect(makeT('en')('common.error')).toBe('Something went wrong, please try later');
  });

  it('serves every locale in LOCALES', () => {
    for (const locale of LOCALES) {
      expect(typeof makeT(locale)('common.error')).toBe('string');
    }
  });
});

describe('makeT · interpolation', () => {
  it('fills {placeholder} values', () => {
    expect(makeT('zh')('common.unknownCommand', { command: '/foo' })).toBe('不认识的命令：/foo');
    expect(makeT('en')('common.unknownCommand', { command: '/foo' })).toBe('Unknown command: /foo');
  });

  it('accepts numbers and ignores extra params', () => {
    expect(makeT('en')('common.unknownCommand', { command: 42, unused: 'x' })).toBe(
      'Unknown command: 42',
    );
  });

  it('keeps placeholders that have no matching param', () => {
    expect(makeT('en')('common.unknownCommand', {})).toBe('Unknown command: {command}');
  });
});

describe('makeT · fallback chain', () => {
  it('returns the key itself when both locales miss', () => {
    expect(makeT('zh')('nope.nope')).toBe('nope.nope');
    expect(makeT('en')('nope.nope')).toBe('nope.nope');
  });
});

describe('dictionary integrity', () => {
  it('keeps zh and en key sets in sync (no silent missing translations)', () => {
    const keys = messageKeys();
    expect(keys.zh).toEqual(keys.en);
  });

  it('exposes a non-empty dictionary', () => {
    expect(messageKeys().zh.length).toBeGreaterThan(0);
  });

  it('interpolates the file name into the M6.2 failure notice', () => {
    // 两语言都要插值成功（漏插值会把 {name} 原样发给对方）
    expect(makeT('zh')('file.sendFailed', { name: '报表.pdf' })).not.toContain('{name}');
    expect(makeT('en')('file.sendFailed', { name: 'a.png' })).toBe(
      'Could not send a.png; ask me to try again in a moment',
    );
  });

  it('ships all M8 command reply keys in both locales', () => {
    const commandKeys = [
      'command.help.new',
      'command.help.stop',
      'command.help.compact',
      'command.help.status',
      'command.help.help',
      'command.stop.done',
      'command.stop.sending',
      'command.stop.idle',
      'command.new.done',
      'command.new.failed',
      'command.compact.done',
      'command.compact.nothing',
      'command.compact.busy',
      'command.compact.failed',
      'command.compact.unsupported',
    ];
    const keys = messageKeys();
    for (const key of commandKeys) {
      expect(keys.zh, key).toContain(key);
      expect(keys.en, key).toContain(key);
    }
  });

  it('renders the /status template as exactly three lines in both locales', () => {
    const params = { since: '09:30', processed: 42, model: 'deepseek-chat', preset: '默认' };
    const zh = makeT('zh')('command.status', params).split('\n');
    const en = makeT('en')('command.status', params).split('\n');
    expect(zh).toHaveLength(3);
    expect(en).toHaveLength(3);
    // 四个占位符全部插值成功，不留 {xxx}
    expect(zh.join('\n')).not.toContain('{');
    expect(en.join('\n')).not.toContain('{');
  });

  it('interpolates compaction counters in the compact.done receipt', () => {
    expect(makeT('zh')('command.compact.done', { seqs: 5, tokens: 1200 })).not.toContain('{');
    expect(makeT('en')('command.compact.done', { seqs: 5, tokens: 1200 })).not.toContain('{');
  });

  it('has a help entry for every catalog command in both locales', () => {
    const keys = messageKeys();
    for (const def of COMMAND_CATALOG) {
      const key = `command.help.${def.name}`;
      expect(keys.zh, key).toContain(key);
      expect(keys.en, key).toContain(key);
    }
  });
});
