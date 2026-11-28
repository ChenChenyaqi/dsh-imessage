// COMMAND_CATALOG 契约：五条命令、mode 分派、/help 渲染。
//
// mode（plan.md「α 终态状态机」）：inline = 轮询循环内即时处理
// （/stop /help /status）；locked = 经 per-key 锁与会话在途工作串行
// （/new /compact）。守护「加命令忘了定 mode」。
import { describe, expect, it } from 'vitest';

import { makeT } from '@/core/i18n';
import { COMMAND_CATALOG, findCommand, renderHelp } from '@/core/commands/catalog';

describe('COMMAND_CATALOG', () => {
  it('contains exactly the five decided commands in help order', () => {
    expect(COMMAND_CATALOG.map((def) => def.name)).toEqual([
      'new',
      'stop',
      'compact',
      'status',
      'help',
    ]);
  });

  it('marks stop/help/status inline and new/compact locked', () => {
    const byName = new Map(COMMAND_CATALOG.map((def) => [def.name, def.mode]));
    expect(byName.get('stop')).toBe('inline');
    expect(byName.get('help')).toBe('inline');
    expect(byName.get('status')).toBe('inline');
    expect(byName.get('new')).toBe('locked');
    expect(byName.get('compact')).toBe('locked');
  });
});

describe('findCommand', () => {
  it('finds a known command', () => {
    expect(findCommand('new')).toEqual({ name: 'new', mode: 'locked' });
    expect(findCommand('status')).toEqual({ name: 'status', mode: 'inline' });
  });

  it('returns undefined for an unknown name', () => {
    expect(findCommand('xyz')).toBeUndefined();
    expect(findCommand('')).toBeUndefined();
  });
});

describe('renderHelp', () => {
  it('renders five aligned zh lines in catalog order', () => {
    // 列起点 = 最长命令名（compact，7）+ 1 空格
    expect(renderHelp(makeT('zh'))).toBe(
      [
        '/new     开一个新会话',
        '/stop    停止当前回答',
        '/compact 压缩当前会话的上下文',
        '/status  查看通道、模型和人设',
        '/help    显示这份帮助',
      ].join('\n'),
    );
  });

  it('renders en lines with the same structure', () => {
    const lines = renderHelp(makeT('en')).split('\n');
    expect(lines).toHaveLength(5);
    expect(lines.map((line) => line.split(' ')[0])).toEqual([
      '/new',
      '/stop',
      '/compact',
      '/status',
      '/help',
    ]);
    expect(lines[4]).toContain('Show this help');
  });

  it('never leaks the historical [dsh] prefix', () => {
    expect(renderHelp(makeT('zh'))).not.toContain('[dsh]');
    expect(renderHelp(makeT('en'))).not.toContain('[dsh]');
  });

  it('aligns the description column across lines', () => {
    const lines = renderHelp(makeT('zh')).split('\n');
    const starts = lines.map((line) => line.search(/\S+$/));
    // 每行说明起始列一致（比例字体下大致整齐即可，这里保证精确一致）
    expect(new Set(starts).size).toBe(1);
  });
});
