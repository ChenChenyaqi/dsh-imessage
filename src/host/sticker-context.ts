// M9 Step D 贴纸 guidance 的宿主侧注册（分叉⑥α：systemPrompt.context
// 官方管道，M7 peer-context 同型）。
//
// dsh-im imessage-stickers.mjs installStickerContext 的本仓版：注册一个
// PromptContext，text 回调按组装现场的 session id 查贴纸 registry——
// 未发布的会话拿空串（官方语义"Empty text contributes nothing"）。
// order 126 沿 dsh-im IMESSAGE_STICKERS_ORDER（贴纸段在身份段 124 之后）；
// interpolate 显式关掉——guidance 里的文件路径不应被变量插值破坏
// （官方默认 strict 插值，路径含 {{…}} 或用户名含花括号会报错）。

import { PeerRegistry } from '@/core/identity/peer-registry';
import { asSessionId } from '@/core/types/dsh';
import type { HostPromptAssembly, HostSystemPromptService } from './dsh-api';

/** 注册名（宿主内全局唯一；重复注册会抛官方错）。 */
export const STICKER_CONTEXT_NAME = 'dsh-imessage:stickers';

/** 组装排序档（dsh-im IMESSAGE_STICKERS_ORDER 同值：身份段 124 之后）。 */
export const STICKER_CONTEXT_ORDER = 126;

/**
 * 注册贴纸上下文。服务缺失（老宿主）→ no-op，返回可调用 disposer
 * （channel 生命周期统一调用，无需判空）。registry 与 peer note 共用
 * PeerRegistry 形态（publish 空 note = 清除，接口同构）。
 */
export function installStickerContext(
  service: HostSystemPromptService | undefined,
  registry: PeerRegistry,
): () => void {
  if (service === undefined) return () => undefined;
  return service.context({
    name: STICKER_CONTEXT_NAME,
    order: STICKER_CONTEXT_ORDER,
    interpolate: false,
    text: (assembly: HostPromptAssembly) =>
      registry.get(asSessionId(assembly?.agent?.session?.id ?? '')) ?? '',
  });
}
