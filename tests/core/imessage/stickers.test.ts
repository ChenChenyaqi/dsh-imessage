// core/imessage/stickers 纯逻辑的规格测试（M9 Step D · 分叉⑥α）。
//
// 贴纸集 = ~/.dsh-imessage/stickers/ 里的 gif/png/jpg/webp（用户手动放），
// 启动时读一次（重启生效，无热更）；guidance 是 zh 硬编码的 prompt
// （M6.3/M7 边界：prompt 是 AI 输入，不走 i18n）；发送复用既有
// imessage_send_file 工具——本模块零 IO（目录列举由 host 注入）。

import { describe, expect, it } from 'vitest';
import { buildStickerGuidance, filterStickerFiles, MAX_STICKERS } from '@/core/imessage/stickers';

describe('filterStickerFiles', () => {
  it('keeps sticker extensions, drops hidden and non-media files, sorts, caps at 40', () => {
    const input = [
      'zz-last.gif', // 排序应在后
      '.hidden.png', // 隐藏文件（macOS 元数据惯例）→ 丢弃
      'cat.gif',
      'dog.PNG', // 大写扩展名（大小写不敏感）
      'photo.jpeg',
      'pic.jpg',
      'wave.webp',
      'notes.txt', // 非媒体 → 丢弃
      'archive.tar.gz', // 复合扩展名（.gz 结尾）→ 丢弃
      'noext', // 无扩展名 → 丢弃
      'subdir/', // 目录名 → 丢弃
    ];
    const out = filterStickerFiles(input);
    // 排序：cat.gif < dog.PNG（字典序，大小写敏感排序但同字母时大写在前
    // ——ASCII 'P'(80) < 'c'(99)，dog.PNG 排在 cat.gif 后 photo.jpeg 前）
    expect(out).toEqual([
      'cat.gif',
      'dog.PNG',
      'photo.jpeg',
      'pic.jpg',
      'wave.webp',
      'zz-last.gif',
    ]);
  });

  it('caps the collection at MAX_STICKERS (40) after sorting', () => {
    // 45 个文件排序后取前 40：a00 … a39（a40–a44 被截断）
    const many = Array.from({ length: 45 }, (_, i) => `a${String(i).padStart(2, '0')}.png`);
    const out = filterStickerFiles(many);
    expect(out).toHaveLength(MAX_STICKERS);
    expect(out[0]).toBe('a00.png');
    expect(out.at(-1)).toBe('a39.png');
  });

  it('empty input yields an empty list', () => {
    expect(filterStickerFiles([])).toEqual([]);
  });
});

describe('buildStickerGuidance', () => {
  it('renders the instruction with directory, count, and file list', () => {
    const text = buildStickerGuidance(
      ['cat.gif', 'dog.png'],
      '/Users/alice/.dsh-imessage/stickers',
    );
    expect(text).toContain('/Users/alice/.dsh-imessage/stickers');
    expect(text).toContain('2 个表情包');
    expect(text).toContain('- cat.gif');
    expect(text).toContain('- dog.png');
    // 发送动作指既有交付工具（deliver-tool 的 imessage_send_file）
    expect(text).toContain('imessage_send_file');
    // 克制三防：什么时候发 / 什么时候不发 / 怎么发（dsh-im 成熟文案同构）
    expect(text).toContain('什么时候发');
    expect(text).toContain('什么时候不发');
    expect(text).toContain('一次最多一张');
  });

  it('returns an empty string when the collection is empty (feature absent, no prompt)', () => {
    // 空目录 = 功能不存在：AI 不该被告知一个用不了的能力（dsh-im 同款）
    expect(buildStickerGuidance([], '/any/stickers')).toBe('');
  });
});
