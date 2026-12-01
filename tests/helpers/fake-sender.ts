// Fake ImessageSender：捕获发送 + 分阶段故障注入（pipeline 测试用）。
// humanize 不进 pipeline 测试（有自己的单测），这里直发即达，
// 专注验证 pipeline 的时序与状态机。

import { type ImessageSender, SendError } from '@/core/imessage/sender';

export interface SentCall {
  readonly kind: 'text' | 'system' | 'file';
  readonly address: string;
  readonly text: string;
  /** kind='file' 时的暂存路径。 */
  readonly path?: string;
}

export interface FakeSender extends ImessageSender {
  readonly sent: SentCall[];
  /** 注入：第 n 次（0 基）sendText 调用抛出（n 越界不生效）。 */
  failTextAt(index: number, err: Error): void;
  /** 注入：下一次 sendSystem 抛出（一次性）。 */
  failNextSystem(err: Error): void;
  /** 注入：第 n 次（0 基）sendFile 调用抛出（M6.2 Step B 用）。 */
  failFileAt(index: number, err: Error): void;
  /** 注入：第 n 次（0 基）sendText 调用在 gate 放行前挂起（真实语义：
   *  osascript 发送在途；M8 /stop 的 send 阶段用例）。 */
  holdTextAt(index: number, gate: Promise<void>): void;
  /** 注入：第 n 次（0 基）sendSystem 调用在 gate 放行前挂起（内联回执在途）。 */
  holdSystemAt(index: number, gate: Promise<void>): void;
}

export function makeFakeSender(): FakeSender {
  const sent: SentCall[] = [];
  let failText: { index: number; err: Error } | null = null;
  let failSystem: Error | null = null;
  let failFile: { index: number; err: Error } | null = null;
  let holdText: { index: number; gate: Promise<void> } | null = null;
  let holdSystem: { index: number; gate: Promise<void> } | null = null;
  let fileSeq = 0;

  const maybeFail = (isText: boolean) => {
    if (isText && failText && failText.index === sent.length) {
      const { err } = failText;
      failText = null;
      throw err;
    }
    if (!isText && failSystem) {
      const err = failSystem;
      failSystem = null;
      throw err;
    }
  };

  return {
    sent,
    failTextAt(index, err) {
      failText = { index, err };
    },
    failNextSystem(err) {
      failSystem = err;
    },
    failFileAt(index, err) {
      failFile = { index, err };
    },
    holdTextAt(index, gate) {
      holdText = { index, gate };
    },
    holdSystemAt(index, gate) {
      holdSystem = { index, gate };
    },
    async sendText(address, text) {
      maybeFail(true);
      if (holdText && holdText.index === sent.length) await holdText.gate;
      sent.push({ kind: 'text', address, text });
    },
    async sendSystem(address, text) {
      maybeFail(false);
      if (holdSystem && holdSystem.index === sent.length) await holdSystem.gate;
      sent.push({ kind: 'system', address, text });
    },
    async sendFile(address, path) {
      if (failFile && failFile.index === fileSeq) {
        const { err } = failFile;
        failFile = null;
        throw err;
      }
      fileSeq += 1;
      sent.push({ kind: 'file', address, text: '', path });
    },
  };
}

/** 权限类发送错误（stderr -1743 同款分类）。 */
export function permissionError(): SendError {
  return new SendError(
    'automation-permission',
    '+8613800000000',
    new Error('execution error: Not authorized (-1743)'),
  );
}
