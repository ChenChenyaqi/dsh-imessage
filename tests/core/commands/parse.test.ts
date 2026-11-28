// parseSlashCommand 契约：整条消息是一个斜杠命令才命中，否则 null。
//
// 识别规则（M8 分叉②定案细化）：trim 后全角斜杠归一为 /，
// ^/([a-z]+)$ 大小写不敏感；严格无参——命令名后跟任何内容都不算
// 命令（本期五条命令都不吃参数，最小误判面）。
import { describe, expect, it } from 'vitest';

import { parseSlashCommand } from '@/core/commands/parse';

describe('parseSlashCommand', () => {
  it('parses a lowercase command', () => {
    expect(parseSlashCommand('/new')).toEqual({ name: 'new' });
  });

  it('is case-insensitive and lowercases the name (iOS autoshape)', () => {
    expect(parseSlashCommand('/New')?.name).toBe('new');
    expect(parseSlashCommand('/STATUS')?.name).toBe('status');
    expect(parseSlashCommand('/Stop')?.name).toBe('stop');
  });

  it('tolerates surrounding whitespace and newlines', () => {
    expect(parseSlashCommand('  /help  ')?.name).toBe('help');
    expect(parseSlashCommand('\n/compact\n')?.name).toBe('compact');
  });

  it('normalizes the fullwidth solidus (CJK keyboards)', () => {
    expect(parseSlashCommand('／new')?.name).toBe('new');
    expect(parseSlashCommand('　／stop　')?.name).toBe('stop');
  });

  it('rejects trailing content (commands take no arguments)', () => {
    expect(parseSlashCommand('/new now')).toBeNull();
    expect(parseSlashCommand('/help me write a poem')).toBeNull();
    expect(parseSlashCommand('/status please')).toBeNull();
  });

  it('rejects multi-slash paths and double slashes', () => {
    expect(parseSlashCommand('/path/to')).toBeNull();
    expect(parseSlashCommand('//new')).toBeNull();
  });

  it('rejects a bare slash and a slash followed by space', () => {
    expect(parseSlashCommand('/')).toBeNull();
    expect(parseSlashCommand('/ new')).toBeNull();
  });

  it('rejects commands not at the start of the text', () => {
    expect(parseSlashCommand('hi /new')).toBeNull();
  });

  it('rejects digits and punctuation in the name', () => {
    expect(parseSlashCommand('/2fa')).toBeNull();
    expect(parseSlashCommand('/new!')).toBeNull();
    expect(parseSlashCommand('/新会话')).toBeNull();
  });

  it('rejects empty and whitespace-only text', () => {
    expect(parseSlashCommand('')).toBeNull();
    expect(parseSlashCommand('   ')).toBeNull();
  });
});
