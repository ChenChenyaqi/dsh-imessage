// 通道装配：core 全组件 + 宿主适配层 → 一条可启停的 iMessage 通道。
//
// apply(ctx) 是本模块的薄壳（ctx → env 映射 + effect 注册 stop），
// 装配逻辑全部在此独立可测。规格见 tests/host/channel.test.ts。
//
// 启动门卫（M4 定案）：
// - 权限探测失败 → 不启动轮询（半瘫防线：轮询能跑但发送必失败，
//   消息会被 claim 掉却回不出去——宁可不动，等人工修权限后重载插件）
// - 探测通过但 db 打不开 → start-failed（与权限失败分开归因）

import type { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { promisify } from 'node:util';
import type { Locale, TFunction } from '@/core/i18n';
import { makeT } from '@/core/i18n';
import type { ReplyStyle } from '@/core/imessage/humanize';
import { DEFAULT_CONFIG, DEFAULT_PRESET_ID } from '@/core/types/config';
import type { ImessageSender } from '@/core/imessage/sender';
import { makeSender, SendError } from '@/core/imessage/sender';
import { defaultChatDbPath, nodeProbeDeps, probeEnvironment } from '@/core/imessage/env';
import type { ProbeDeps } from '@/core/imessage/env';
import { fetchBatch, openChatDb, readMaxRowId } from '@/core/imessage/chatdb';
import { loadImages } from '@/core/imessage/media';
import type { LoadImagesResult, MediaDeps } from '@/core/imessage/media';
import type { MessageAttachment } from '@/core/types/messages';
import type { LogSink, Logger } from '@/core/log/jsonl';
import { makeFileSink, makeLogger } from '@/core/log/jsonl';
import { resolvePaths } from '@/core/paths';
import type { Paths } from '@/core/paths';
import { runPipeline } from '@/core/router/pipeline';
import { makeArtifactCollector } from '@/core/router/artifacts';
import { makeSessionRouter } from '@/core/router/session-router';
import { sendHumanized } from '@/core/imessage/humanize';
import { sweepStaleOutbound, stageOutboundFile } from '@/core/imessage/outbound';
import { createCompanionController } from '@/core/companion/controller';
import { loadCompanionState, saveCompanionState } from '@/core/stores/companion-store';
import type { OutboundDeps } from '@/core/imessage/outbound';
import { installDeliverTool } from '@/host/deliver-tool';
import { loadState, saveState } from '@/core/stores/state-store';
import { buildPeerNote } from '@/core/identity/peer-note';
import { PeerRegistry } from '@/core/identity/peer-registry';
import { asSessionId } from '@/core/types/dsh';
import { installPeerContext } from '@/host/peer-context';
import { installStickerContext } from '@/host/sticker-context';
import { buildStickerGuidance } from '@/core/imessage/stickers';
import { installRelay } from '@/host/relay';
import type { EnvProbe } from '@/core/imessage/env';
import { makeDshPort } from '@/host/dsh-port';
import type { DshEventSource, DshPortServices } from '@/host/dsh-port';

// ---------------------------------------------------------------------------
// 配置与环境
// ---------------------------------------------------------------------------

/** 通道配置（apply 侧由 Config schema 校验并填默认后传入）。 */
export interface ChannelConfig {
  readonly locale?: Locale;
  readonly allowlist?: readonly string[];
  readonly intervalMs?: number;
  readonly maxBackoffMs?: number;
  /** 分段回复开关（缺省 false：整段直发、零等待）。 */
  readonly chunkedReplies?: boolean;
  /** 最大分段数（缺省 8）。 */
  readonly maxChunks?: number;
  /** 延时系数（缺省 1；0 = 分段不延时）。 */
  readonly delayFactor?: number;
  /** agent 预设 id（人设组合；缺省内置预设 dafeiyu，仅新建会话生效）。 */
  readonly agentPreset?: string;
  /** M7 称呼表（键 = 归一化号码；缺省空 = 全部未设置）。 */
  readonly contacts?: Readonly<Record<string, string>>;
  /** M9 companion 配置（宽松输入；缺省 = 归一化后全默认，enabled=false）。 */
  readonly companion?: unknown;
}

/** 装配环境：宿主面必填，macOS IO 可注入（默认 node 实现）。 */
export interface ChannelEnv {
  /** DSH 宿主服务（真宿主来自 inject；测试来自 fake host）。 */
  readonly services: DshPortServices;
  /** 事件源（真宿主传 ctx；测试传 fake host）。 */
  readonly events: DshEventSource;
  /** 数据根解析结果（默认 resolvePaths()；测试注入临时目录）。 */
  readonly paths?: Paths;
  /** 权限探测依赖（默认 nodeProbeDeps）。 */
  readonly probe?: ProbeDeps;
  /** 发送器（默认 makeSender() 走真 osascript；测试注入 fake）。 */
  readonly sender?: ImessageSender;
  /** 媒体加载器（默认 node 真 IO 绑定；测试注入 fake，M6.1）。 */
  readonly media?: { load(attachments: readonly MessageAttachment[]): Promise<LoadImagesResult> };
  /** 外发暂存 IO（默认 node 真 fs；测试注入 fake，M6.2）。 */
  readonly outbound?: OutboundDeps;
  /** M9 贴纸目录列举（默认 readdirSync(paths.stickersDir)；测试注入 fake）。
   *  启动读一次、重启生效（目录内容无热更——文件系统不是 Config）。 */
  readonly stickers?: { list(): string[] };
  /** 交付工具文件读依赖（默认 node 真 fs；测试注入 fake，M6.2）。 */
  readonly deliverToolFs?: {
    readFile(path: string): Promise<Uint8Array>;
    stat(path: string): Promise<{ size: number }>;
  };
  /** chat.db 打开（默认 openChatDb；测试注入内存库）。 */
  readonly openDb?: (path: string) => DatabaseSync;
  /** chat.db 路径（默认 defaultChatDbPath）。 */
  readonly chatDbPath?: string;
  /** 日志 sink（默认按天滚动的文件 sink）。 */
  readonly logSink?: LogSink;
  /** 轮询/打字 sleep（默认真 sleep；测试注入 no-op）。 */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** M9 companion 排程原语（默认 node setTimeout unref；测试注入 fake）。 */
  readonly setTimer?: (ms: number, fn: () => void) => () => void;
}

// ---------------------------------------------------------------------------
// node 媒体依赖（真 IO；core 无真 IO，组装层绑定）
// ---------------------------------------------------------------------------

/** readFile/writeFile/unlink/sips/tmpdir/homedir 的真实现绑定。 */
const execFileAsync = promisify(execFile);

export function nodeMediaDeps(): MediaDeps {
  return {
    readFile: (path) => readFile(path),
    writeFile: (path, data) => writeFile(path, data),
    unlink: (path) => unlink(path),
    exec: (cmd, args) => execFileAsync(cmd, args).then(() => undefined),
    tmpdir,
    homedir,
  };
}

/** /status 的模型展示：`provider/model`（agentDefaultModel.currentSelection() 字段）。 */
const formatModel = (selection: { readonly provider: string; readonly model: string }): string =>
  `${selection.provider}/${selection.model}`;

/** 人设显示名：预设表 resolve 的 name（P4：可选字段）；服务缺席 / 预设不存在 /
 *  解析抛错都回退 id（/status 是只读回执，不许因它炸通道）。 */
async function presetDisplayName(services: DshPortServices, presetId: string): Promise<string> {
  const name = await services.agentPresets?.resolve(presetId).then(
    (resolved) => resolved.name,
    () => undefined,
  );
  return name ?? presetId;
}

/** 外发暂存/清扫真 fs 绑定（M6.2；同 nodeMediaDeps 纪律）。 */
export function nodeOutboundDeps(): OutboundDeps {
  return {
    tmpdir,
    writeFile: (path, data, mode) => writeFile(path, data, { mode }),
    readdir: (dir) => readdir(dir),
    stat: (path) => stat(path).then((s) => ({ mtimeMs: s.mtimeMs })),
    rm: (path) => rm(path),
  };
}

// ---------------------------------------------------------------------------
// 状态与句柄
// ---------------------------------------------------------------------------

export type ChannelStatus =
  | { readonly phase: 'probe-failed'; readonly probe: EnvProbe }
  | { readonly phase: 'start-failed'; readonly error: string }
  | { readonly phase: 'running' }
  | { readonly phase: 'stopped'; readonly reason: string };

/** 热更新载荷（UI 改 volatile 字段 → loader/volatile-update）。 */
export interface HotConfigPatch {
  readonly locale?: Locale;
  readonly allowlist?: readonly string[];
  readonly chunkedReplies?: boolean;
  readonly maxChunks?: number;
  readonly delayFactor?: number;
  readonly agentPreset?: string;
  /** M7 称呼表（键 = 归一化号码；整字段覆盖写）。 */
  readonly contacts?: Readonly<Record<string, string>>;
  /** M9 companion 配置块（宽松形状；热更透传给 controller.updateConfig）。 */
  readonly companion?: unknown;
}

export interface ChannelHandle {
  /** 当前通道状态（RPC 查询面，Step 4 消费）。 */
  status(): ChannelStatus;
  /** 热更新配置：不重启通道立即生效（白名单/语言），并留痕日志。 */
  updateConfig(patch: HotConfigPatch): void;
  /** 当前生效白名单（RPC 活读；probe-failed 通道也可答）。 */
  currentAllowlist(): readonly string[];
  /** 当前生效回复风格（RPC 活读；probe-failed 通道也可答）。 */
  currentStyle(): ReplyStyle;
  /** M9：「立即唤醒」一次（设置页按钮 → controller.triggerNow；分叉⑦）。 */
  triggerCompanion(
    conversationKey: string,
  ): Promise<import('@/core/companion/controller').TriggerResult>;
  /** 停止：abort → 等收尾 → 关库。幂等。 */
  stop(): Promise<void>;
}

// ---------------------------------------------------------------------------
// 装配
// ---------------------------------------------------------------------------

export function startImessageChannel(config: ChannelConfig, env: ChannelEnv): ChannelHandle {
  // 生效配置的活容器：updateConfig 改它 + deps 字段（运行中的循环
  // 用时读 deps，立即生效）；probe-failed 也能答"当前配置"
  // M9 companion 引用提升：probe-failed/start-failed 分支在装配区之前 return，
  // 那两条通道上 controller 永不初始化——applyHotConfig 判空跳过（TDZ 防线）
  let companionController: ReturnType<typeof createCompanionController> | undefined = undefined;

  const live: {
    locale: Locale;
    allowlist: readonly string[];
    intervalMs?: number;
    maxBackoffMs?: number;
    style: ReplyStyle;
    agentPreset: string;
    contacts: Readonly<Record<string, string>>;
  } = {
    locale: config.locale ?? 'zh',
    allowlist: config.allowlist ?? [],
    intervalMs: config.intervalMs,
    maxBackoffMs: config.maxBackoffMs,
    style: {
      chunked: config.chunkedReplies ?? false,
      maxChunks: config.maxChunks ?? DEFAULT_CONFIG.maxChunks,
      delayFactor: config.delayFactor ?? DEFAULT_CONFIG.delayFactor,
    },
    agentPreset: config.agentPreset ?? DEFAULT_CONFIG.agentPreset,
    contacts: config.contacts ?? {},
  };
  // 生效意图：未设置 = dafeiyu（未装则 dsh-port 降级宿主默认并 warn）

  // 可变 deps：运行中通道才登记（probe-failed 保持 undefined，热更新仅记录）
  // 运行中通道才登记（probe-failed 保持 undefined，热更新仅记录）
  const mutableDeps: {
    current:
      | {
          policy: { allowlist: readonly string[] };
          sessionSwitchedText: string;
          replyUnavailableText: string;
          /** M8 命令回执的翻译函数（locale 热更时整体替换）。 */
          t: TFunction;
          replyStyle: () => ReplyStyle;
        }
      | undefined;
  } = { current: undefined };

  const paths = env.paths ?? resolvePaths();
  const log: Logger = makeLogger({
    sink: env.logSink ?? makeFileSink(paths.logDir),
  });

  // -- M9 贴纸集（分叉⑥α：目录 → guidance → M7 管道） ------------------
  // 启动读一次（重启生效）；空目录 = guidance 空串 = 功能不存在（AI
  // 不被告知用不了的能力，dsh-im 同款）。registry 复用 PeerRegistry
  // 形态（publish 空 note = 清除，接口同构）。
  const stickerFiles = (env.stickers ?? { list: () => listStickerDir(paths.stickersDir) }).list();
  const stickerGuidance = buildStickerGuidance(stickerFiles, paths.stickersDir);
  const stickers = new PeerRegistry();

  function publishStickerNote(sessionId: string): void {
    stickers.publish(asSessionId(sessionId), stickerGuidance);
    // 空集不打点：没贴纸的部署没有「贴纸发布」这个事件（心跳纪律同款）
    if (stickerGuidance === '') return;
    log.info('sticker.published', { sessionId, count: stickerFiles.length });
  }

  /** 全量发布：遍历绑定表（装配完成后调，与 republishPeers 并排）。 */
  function republishStickers(): void {
    for (const binding of Object.values(loadState(paths.stateFile).sessions)) {
      publishStickerNote(binding.sessionId);
    }
  }

  /** 贴纸目录列举的 node 默认（readdirSync 失败 = 目录不存在 = 空集）。 */
  function listStickerDir(dir: string): string[] {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  }

  // -- M7 身份上下文（分叉③α：启动全量 + 热更 + 新绑定） --------------
  // registry 是纯内存表，发布零 IO；称呼数据源 = live.contacts（Config），
  // 只在发布时读（键域已由写入侧归一化）。probe 失败/无 systemPrompt 服务
  // 时注册不发生，发布空转无害（peerActive 门挡掉日志噪音）。
  const peers = new PeerRegistry();
  const peerActive = { current: false };

  function publishPeerNote(conversationKey: string, sessionId: string): void {
    const note = buildPeerNote({
      handle: conversationKey,
      name: live.contacts[conversationKey] ?? null,
    });
    peers.publish(asSessionId(sessionId), note);
    log.info('peer.published', {
      conversationKey,
      sessionId,
      named: note !== '',
    });
  }

  /** 全量重发布：遍历绑定表（启动/热更）。空表不打点（心跳纪律）。
   *  前置：只在装配完成后被调（peerActive 由调用点保证）。 */
  function republishPeers(): void {
    for (const [conversationKey, binding] of Object.entries(loadState(paths.stateFile).sessions)) {
      publishPeerNote(conversationKey, binding.sessionId);
    }
  }

  /** 热更新落点：改 live 容器 + 运行中的 deps 字段，打一行留痕日志。 */
  function applyHotConfig(patch: HotConfigPatch): void {
    const changed: string[] = [];
    if (patch.locale !== undefined && patch.locale !== live.locale) changed.push('locale');
    // 白名单按元素比较：顺序即用户输入顺序，长度或任一位不同才算变
    const sameAllowlist =
      patch.allowlist !== undefined &&
      patch.allowlist.length === live.allowlist.length &&
      patch.allowlist.every((entry, index) => entry === live.allowlist[index]);
    if (patch.allowlist !== undefined && !sameAllowlist) changed.push('allowlist');
    if (patch.locale !== undefined) live.locale = patch.locale;
    if (patch.allowlist !== undefined) live.allowlist = patch.allowlist;
    if (patch.chunkedReplies !== undefined && patch.chunkedReplies !== live.style.chunked) {
      changed.push('chunkedReplies');
    }
    if (patch.maxChunks !== undefined && patch.maxChunks !== live.style.maxChunks) {
      changed.push('maxChunks');
    }
    if (patch.delayFactor !== undefined && patch.delayFactor !== live.style.delayFactor) {
      changed.push('delayFactor');
    }
    if (
      patch.chunkedReplies !== undefined ||
      patch.maxChunks !== undefined ||
      patch.delayFactor !== undefined
    ) {
      live.style = {
        chunked: patch.chunkedReplies ?? live.style.chunked,
        maxChunks: patch.maxChunks ?? live.style.maxChunks,
        delayFactor: patch.delayFactor ?? live.style.delayFactor,
      };
    }
    if (patch.agentPreset !== undefined && patch.agentPreset !== live.agentPreset) {
      changed.push('agentPreset');
    }
    if (patch.agentPreset !== undefined) live.agentPreset = patch.agentPreset;
    // 称呼热更（M7）：contacts 与 allowlist 同为 config 整字段；有变化才重发
    if (patch.contacts !== undefined) {
      const sameContacts =
        Object.keys(patch.contacts).length === Object.keys(live.contacts).length &&
        Object.entries(patch.contacts).every(([key, value]) => live.contacts[key] === value);
      if (!sameContacts) changed.push('contacts');
      live.contacts = patch.contacts;
      if (peerActive.current && !sameContacts) republishPeers();
    }
    // M9 companion 热更：配置块透传（controller 自己判 enabled 转换与重排）；
    // 失败通道上未装配 → 跳过（留 changed 标记不撒谎：未生效就不记）
    if (patch.companion !== undefined) {
      if (companionController !== undefined) {
        changed.push('companion');
        companionController.updateConfig(patch.companion);
      }
    }
    // 运行中的 pipeline 用时读 deps：直接改字段即热生效
    if (mutableDeps.current !== undefined) {
      const t = makeT(live.locale);
      if (patch.allowlist !== undefined)
        mutableDeps.current.policy = { allowlist: patch.allowlist };
      mutableDeps.current.sessionSwitchedText = t('session.switched');
      mutableDeps.current.replyUnavailableText = t('reply.unavailable');
      mutableDeps.current.t = t;
    }
    log.info('channel.config-updated', {
      locale: live.locale,
      allowlistCount: live.allowlist.length,
      agentPreset: live.agentPreset,
      chunkedReplies: live.style.chunked,
      maxChunks: live.style.maxChunks,
      delayFactor: live.style.delayFactor,
      changed,
    });
  }

  // -- 权限门卫：两项探测任一失败都不启动（半瘫防线） --------------
  const probe = probeEnvironment(env.chatDbPath ?? defaultChatDbPath(), env.probe ?? nodeProbeDeps);
  if (!probe.disk.ok || !probe.automation.ok) {
    log.error('channel.probe-failed', {
      disk: probe.disk.detail ?? 'ok',
      automation: probe.automation.detail ?? 'ok',
    });
    return {
      status: () => ({ phase: 'probe-failed', probe }),
      updateConfig: (patch) => applyHotConfig(patch),
      currentAllowlist: () => live.allowlist,
      currentStyle: () => live.style,
      // controller 在组装区才创建：失败通道上「立即唤醒」= 不可用（不引用 TDZ 变量）
      triggerCompanion: async () => ({ delivered: false, reason: 'channel-unavailable' }),
      stop: async () => undefined,
    };
  }

  // 探测通过：把真实探测结果留痕（权限问题的第一现场）
  log.info('channel.probe-ok', {
    chatDbPath: probe.chatDbPath,
    disk: probe.disk.ok,
    automation: probe.automation.ok,
  });

  // -- 打开 chat.db（探测与打开之间的竞态单独归因） ------------------
  const dbPath = env.chatDbPath ?? defaultChatDbPath();
  let db: DatabaseSync;
  try {
    db = env.openDb ? env.openDb(dbPath) : openChatDb(dbPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    log.error('channel.start-failed', { error: detail });
    return {
      status: () => ({ phase: 'start-failed', error: detail }),
      updateConfig: (patch) => applyHotConfig(patch),
      currentAllowlist: () => live.allowlist,
      currentStyle: () => live.style,
      triggerCompanion: async () => ({ delivered: false, reason: 'channel-unavailable' }),
      stop: async () => undefined,
    };
  }

  // -- 全组件组装 -------------------------------------------------------
  const sender = env.sender ?? makeSender();
  // 媒体加载：node 真 IO 绑定（sips/heic 转码细节在 core/imessage/media）
  const media = env.media ?? {
    load: (atts: readonly MessageAttachment[]) => loadImages(atts, nodeMediaDeps()),
  };
  const t = makeT(live.locale);
  const stateFile = paths.stateFile;
  const channelAbort = new AbortController();

  // 外发交付（M6.2）：collector 在工具执行（ask 流内）与 pipeline 交付段
  //（reply-sent 后）之间接力；暂存/清扫走 nodeOutboundDeps 真 fs
  const collector = makeArtifactCollector();
  const outbound = env.outbound ?? nodeOutboundDeps();
  const deliverToolFs = env.deliverToolFs ?? {
    readFile: (path: string) => readFile(path),
    stat: (path: string) => stat(path).then((s) => ({ size: s.size })),
  };

  const port = makeDshPort({
    services: env.services,
    events: env.events,
    dataRoot: paths.root,
  });
  const router = makeSessionRouter({
    port,
    // 用时读：热更预设只影响之后新建的会话（composition 定格事实）。
    // 未设置（空）→ 意图 dafeiyu；装没装由 dsh-port 的 roster resolve 兜底
    preset: () => live.agentPreset || DEFAULT_PRESET_ID,
    loadState: () => loadState(stateFile),
    saveState: (state) => saveState(stateFile, state),
    log,
    // 首绑与换绑即发布（新会话不等下一次热更）。门在调用点：装配
    // 完成（peerActive）后 router 才可能建会话，这里无需再挡。
    onSessionCreated: (conversationKey, sessionId) => {
      publishPeerNote(conversationKey, sessionId);
      // M9 贴纸：新绑定同发 guidance（与 peer note 并排）
      publishStickerNote(sessionId);
      // M9：新绑定进入 companion 调度（enabled 时 arm）
      controller.attach(conversationKey);
    },
  });

  // -- M9 companion（分叉①C：自研节奏；装配见 plan.md「架构落点」） ----
  // busy 表：pipeline 的 onBusyChange 维护（0→1 入队 / 1→0 清空），
  // controller 唤醒前查询（分叉②α：在途则让路重排）
  const busyKeys = new Set<string>();
  // ask 闭包：route（懒验证三态含归档换绑）→ collector 开轮 → port.ask
  // 流收口。SKIP 判别在 controller（core 单一事实源）。
  const companionAsk = async (
    key: string,
    prompt: string,
    signal: AbortSignal,
  ): Promise<string> => {
    const routed = await router.route(key);
    collector.open(routed.sessionId);
    const chunks: string[] = [];
    for await (const chunk of port.ask({ sessionId: routed.sessionId, prompt, signal })) {
      chunks.push(chunk);
    }
    return chunks.join('');
  };
  // 公共交付：非用户发起轮次的发送段（companion wake 与 relay 共用，
  // plan「共享拟人发送 + 附件交付底层」）：拟人分段 → take 附件 → 外发。
  // 错误语义归调用方（companion 交 controller 重排，relay 只记日志）
  const deliverProactiveText = async (
    key: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    await sendHumanized(sender, key, text, {
      // env.sleep 可选：不注入时用 humanize 内置默认（同 pipeline 注入纪律）
      ...(signal === undefined ? {} : { signal }),
      ...(env.sleep === undefined ? {} : { deps: { sleep: env.sleep } }),
      style: live.style,
    });
    // take 用交付时刻的当前绑定：wake/relay 期间绑定可能被 /new 重绑（归档
    // 旧会话开新会话），附件跟当前会话走（与 pipeline 同构）
    const routed = await router.route(key);
    const artifacts = collector.take(routed.sessionId);
    if (artifacts.length > 0) {
      const swept = await sweepStaleOutbound(outbound, { now: Date.now });
      if (swept.deleted > 0) log.info('outbound.swept', { deleted: swept.deleted });
    }
    for (const artifact of artifacts) {
      let staged: Awaited<ReturnType<typeof stageOutboundFile>>;
      try {
        staged = await stageOutboundFile(artifact.bytes, artifact.fileName, outbound, {
          now: Date.now,
        });
      } catch (err) {
        log.warn('outbound.stage-failed', {
          key,
          name: artifact.fileName,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      log.info('outbound.staged', { key, name: artifact.fileName, bytes: artifact.bytes.length });
      try {
        await sender.sendFile(key, staged.path);
      } catch (err) {
        log.warn('file-send-failed', {
          key,
          name: artifact.fileName,
          code: err instanceof SendError ? err.kind : 'unknown',
        });
        try {
          await sender.sendSystem(
            key,
            makeT(live.locale)('file.sendFailed', { name: artifact.fileName }),
          );
        } catch {
          // at-most-once：通知自身失败不翻案（M6.2 定案同款）
        }
      }
    }
  };
  // companion deliver 闭包：controller 签名（快照 sessionId 仅作记录，
  // 交付以当前绑定为准）
  const companionDeliver = (
    key: string,
    _sessionId: string,
    text: string,
    signal: AbortSignal,
  ): Promise<void> => deliverProactiveText(key, text, signal);
  // relay 交付：不带 signal（stop 只卸监听，在途交付发完为止）
  const relayDeliver = (key: string, text: string): Promise<void> =>
    deliverProactiveText(key, text);
  const controller = createCompanionController({
    config: config.companion,
    loadState: () => loadCompanionState(paths.companionStateFile),
    saveState: (state) => saveCompanionState(paths.companionStateFile, state),
    targets: () =>
      Object.entries(loadState(stateFile).sessions).map(([conversationKey, binding]) => ({
        conversationKey,
        sessionId: binding.sessionId,
      })),
    ask: companionAsk,
    deliver: companionDeliver,
    busy: (key) => busyKeys.has(key),
    log,
    ...(env.setTimer === undefined ? {} : { setTimer: env.setTimer }),
  });
  // 提升给 applyHotConfig（失败通道上恒 undefined）
  companionController = controller;

  const deps = {
    fetchRows: (cursor: number, limit: number) => fetchBatch(db, cursor, limit),
    currentMaxRowId: () => readMaxRowId(db) ?? 0,
    sender,
    port,
    router,
    policy: { allowlist: config.allowlist ?? [] },
    sessionSwitchedText: t('session.switched'),
    replyUnavailableText: t('reply.unavailable'),
    fileFailedNotice: (fileName: string) => t('file.sendFailed', { name: fileName }),
    t,
    // /status 的模型与人设（M8）：默认模型服务是必选面（同步调用，探针实测）；
    // 人设 = 预设表 resolve 的显示名（P4：AgentPreset.name 可选），拿不到回退
    // 生效预设 id；无预设服务的宿主同样回退 id。抛错由 pipeline 降级为 '-'
    commandStatus: async () => ({
      model: formatModel(env.services.agentDefaultModel.currentSelection()),
      preset: await presetDisplayName(env.services, live.agentPreset || DEFAULT_PRESET_ID),
    }),
    replyStyle: () => live.style,
    media,
    collector,
    outbound,
    // M9 companion：认领通知（命令标记）/ busy 信号 / /status 第四行
    onUserMessage: (key: string, options: { command: boolean }) =>
      controller.noteUserMessage(key, options),
    onBusyChange: (key: string, busy: boolean) => {
      if (busy) busyKeys.add(key);
      else busyKeys.delete(key);
    },
    companionLine: (key: string) => {
      const line = controller.statusLine(key);
      const t = makeT(live.locale);
      // 关闭时整行不追加（克制：诊断回执不为不存在的功能占行）
      if (!line.enabled) return undefined;
      if (line.nextWakeAt === null) {
        return t('companion.line', { state: t('companion.on') });
      }
      // 相对时长粗粒度概览：<60min 分钟档，≥60min 小时档（1 起步）
      const ms = Math.max(0, line.nextWakeAt - Date.now());
      const duration =
        ms < 60 * 60_000
          ? t('duration.minutes', { n: Math.max(1, Math.round(ms / 60_000)) })
          : t('duration.hours', { n: Math.max(1, Math.round(ms / 3_600_000)) });
      return t('companion.line', { state: t('companion.on-next', { duration }) });
    },
    loadState: () => loadState(stateFile),
    saveState: (state: Parameters<typeof saveState>[1]) => saveState(stateFile, state),
    log,
  };
  mutableDeps.current = deps;

  // 交付工具注册（探测通过后的组装区 = 只在通道可用时给 AI 这个工具；
  // stop 时卸载）。无 tools 服务的老宿主 = installDeliverTool 返回 no-op。
  const uninstallDeliverTool = installDeliverTool(
    { tools: env.services.tools, collector, conversationKeyOf: router.conversationKeyOf },
    { ...deliverToolFs, log },
  );
  // 身份上下文注册（M7）：无 systemPrompt 服务的老宿主 = no-op 降级。
  // 注册即激活发布时机（启动全量 + 热更 + 新绑定都只对着活注册发）。
  const uninstallPeerContext = installPeerContext(env.services.systemPrompt, peers);
  // M9 贴纸：同一 systemPrompt 服务（老宿主缺服务 → no-op 降级同款）
  const uninstallStickerContext = installStickerContext(env.services.systemPrompt, stickers);
  peerActive.current = true;
  republishPeers();
  republishStickers();
  // M9 relay：宿主 schedule 后台轮次中继（判别/翻译见 host/relay.ts；
  // 交付与 companion 共用 deliverProactiveText——「非用户发起轮次」同底座）。
  // 恒装无开关：用户显式要的提醒到点必达（分叉①C 定案，不受 companion
  // enabled 影响）
  const uninstallRelay = installRelay({
    events: env.events,
    conversationKeyOf: (sessionId) => router.conversationKeyOf(sessionId),
    deliver: relayDeliver,
    log,
  });
  const run = runPipeline(deps, {
    signal: channelAbort.signal,
    intervalMs: config.intervalMs,
    maxBackoffMs: config.maxBackoffMs,
    sleep: env.sleep,
  });
  // M9：companion 与轮询同生命周期（组装完成才启动；stop 时先于 abort 收口）
  controller.start();

  // 启动成功：一行交代生效配置 + 起始水位（排查"配置到底生效没"）
  log.info('channel.started', {
    locale: config.locale ?? 'zh',
    allowlist: config.allowlist ?? [],
    allowlistCount: (config.allowlist ?? []).length,
    agentPreset: live.agentPreset || DEFAULT_PRESET_ID,
    chunkedReplies: live.style.chunked,
    maxChunks: live.style.maxChunks,
    delayFactor: live.style.delayFactor,
    intervalMs: config.intervalMs ?? null,
    maxBackoffMs: config.maxBackoffMs ?? null,
    companionEnabled: controller.isEnabled(),
    cursor: loadState(stateFile).cursor ?? readMaxRowId(db) ?? 0,
  });

  // pipeline 的 fatal 形态：RunResult 或 reject（首启 cursor-init 落盘
  // 在循环 try 外）——两种都收敛为 stopped 状态，不区分展示
  let status: ChannelStatus = { phase: 'running' };
  const settled = run.then(
    (result) => {
      status = { phase: 'stopped', reason: result.reason };
      if (result.reason !== 'aborted') {
        log.warn('channel.stopped-unexpectedly', { reason: result.reason });
      }
      log.info('channel.stopped', { reason: result.reason, processed: result.processed });
      return result;
    },
    (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      // 我们主动 stop 触发的顶层抛出（abort 原因）是正常收尾，不是 fatal
      const reason = channelAbort.signal.aborted ? 'aborted' : 'fatal';
      status = { phase: 'stopped', reason };
      if (reason === 'fatal') log.error('channel.fatal', { error: detail });
      log.info('channel.stopped', { reason });
      throw error;
    },
  );
  // 防 unhandledRejection：fatal 时 settled 已有消费方（stop/无人 stop）
  settled.catch(() => undefined);

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    // 卸载/禁用/宿主关闭都走这里：先留痕再中止
    log.info('channel.stop-requested');
    controller.stop();
    uninstallDeliverTool();
    uninstallPeerContext();
    uninstallStickerContext();
    uninstallRelay();
    channelAbort.abort();
    try {
      await settled;
    } catch {
      // fatal 已记录日志；stop 只负责收尾不重复抛
    }
    db.close();
  };

  return {
    status: () => status,
    updateConfig: (patch) => applyHotConfig(patch),
    currentAllowlist: () => live.allowlist,
    currentStyle: () => live.style,
    triggerCompanion: (key: string) => controller.triggerNow(key),
    stop,
  };
}
