// host/index.ts apply() 生命周期测试（M4 Step 4）。
//
// apply 是插件与宿主的边界：ctx → env 映射、通道启动、effect 注册
// （stop 与 status 路由卸载）。用最小 fake ctx 驱动，验证接线正确、
// 卸载干净——不重复测 channel/rpc 的内部行为（各有专测）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// 包一层真实现：捕获 apply 传给 startImessageChannel 的 env（可选服务接线
// 断言用）；行为仍是真 channel，其余用例不受影响
vi.mock('@/host/channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/host/channel')>();
  return { ...actual, startImessageChannel: vi.fn(actual.startImessageChannel) };
});

// env 覆盖：让 resolvePaths 落到临时目录（apply 内部自解析路径）
const tempRoot = mkdtempSync(join(tmpdir(), 'apply-test-'));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));
process.env['DSH_IMESSAGE_HOME'] = tempRoot;

const { apply } = await import('@/host/index');
const { makeFakeDshHost } = await import('../helpers/fake-dsh-api');
const { startImessageChannel } = await import('@/host/channel');

/** 探测失败（不碰真 macOS IO）。 */
const failingProbe = {
  statFile: () => false,
  readFileHead: () => undefined,
  runAppleScript: () => undefined,
};

// 探测依赖一律注入（真 osascript 会触发 TCC 弹窗，测试禁止碰）。
// 默认注入"探测失败"，聚焦验证接线：effect 注册、status 路由挂载、
// 卸载不抛错——也覆盖真实宿主里权限缺失时的降级路径。
type RouteHandler = (request: {
  method: string;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}) => Promise<Response>;

function makeCtx(
  options: {
    connectionFetch?: unknown;
    attachments?: unknown;
    tools?: unknown;
    systemPrompt?: unknown;
    compaction?: unknown;
  } = {},
) {
  const listeners = new Map<string, Array<(payload?: unknown) => void>>();
  /** 触发一个已注册事件（模拟 loader 提交 volatile 更新）。 */
  const emit = (event: string, payload?: unknown) => {
    for (const cb of listeners.get(event) ?? []) cb(payload);
  };
  const host = makeFakeDshHost();
  const disposers: Array<() => unknown> = [];
  const routes: string[] = [];
  const handlers = new Map<string, RouteHandler>();
  const fetchRegistry = {
    register(definition: { path: string; fetch: RouteHandler }) {
      routes.push(definition.path);
      handlers.set(definition.path, definition.fetch);
      return () => {
        routes.splice(routes.indexOf(definition.path), 1);
        handlers.delete(definition.path);
      };
    },
  };
  const connectionService =
    'connectionFetch' in options && options.connectionFetch === undefined
      ? { fetch: undefined }
      : { fetch: fetchRegistry };
  const ctx: Record<string, unknown> = {
    agents: host.services.agents,
    workspaceRegistry: host.services.workspaceRegistry,
    agentDefaultModel: host.services.agentDefaultModel,
    sessionTitle: host.services.sessionTitle,
    // cordis 动态服务获取面（agentPresets/attachments 同源）：有则返回，
    // 无该服务返回 undefined（老宿主降级路径）
    get(name: string) {
      if (name === 'attachments' && 'attachments' in options) return options.attachments;
      if (name === 'tools' && 'tools' in options) return options.tools;
      if (name === 'systemPrompt' && 'systemPrompt' in options) return options.systemPrompt;
      if (name === 'compaction' && 'compaction' in options) return options.compaction;
      return undefined;
    },
    effect(fn: () => () => unknown) {
      disposers.push(fn());
    },
    on(event: string, cb: (payload?: unknown) => void) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return () => {
        const rest = (listeners.get(event) ?? []).filter((x) => x !== cb);
        listeners.set(event, rest);
      };
    },
    // 真 cordis 语义（官方 inspector / cot-translation 同款）：动态注入的
    // 服务在**回调参数**（child ctx）上，外层 ctx 永远访问不到。fake 按此
    // 造 child——M4 初版从外层读 connection 的 bug 曾被这里的老实现（把
    // 服务挂回外层）纵容过去，真机 status 路由从未注册。
    inject(names: readonly string[], callback: (child: typeof ctx) => unknown) {
      if (!names.includes('connection')) return;
      // 不用 {...ctx} 展开（会触发外层 connection getter 的哨兵）；原型链
      // 继承外层可见属性，connection 作为自有属性覆盖
      const child = Object.create(ctx, {
        connection: { value: connectionService, enumerable: true },
        effect: {
          value: (fn: () => () => unknown) => {
            disposers.push(fn());
          },
          enumerable: true,
        },
      });
      void callback(child as typeof ctx);
    },
  };
  // 真 cordis 语义（实测事实）：访问未 inject 声明的服务属性直接抛错，
  // 不是返回 undefined——顶层直接访问 ctx.connection 的写法在单测里
  // 必须同样炸掉（防止"单测全绿、真机必炸"的回归）
  Object.defineProperty(ctx, 'connection', {
    get() {
      throw new Error('cannot get property "connection" without inject');
    },
    enumerable: true,
    configurable: true,
  });

  /** 调一次已挂载的 status 路由（触发惰性 status 回调）。 */
  const callStatus = async (): Promise<{ ok: boolean; value: Record<string, unknown> }> => {
    const handler = handlers.get('/api/dsh-imessage/status');
    if (!handler) throw new Error('status route not registered');
    const response = await handler({
      method: 'POST',
      headers: {
        get: (name) =>
          name.toLowerCase() === 'host'
            ? 'localhost:3080'
            : name.toLowerCase() === 'content-type'
              ? 'application/json'
              : null,
      },
      json: async () => ({ type: 'client-request', rpcId: 'r1', payload: {} }),
    });
    const envelope = (await response.json()) as {
      result: { ok: boolean; value: Record<string, unknown> };
    };
    return envelope.result;
  };
  return { ctx, disposers, routes, callStatus, emit };
}

// ---------------------------------------------------------------------------
// volatile 配置（设置页可见可热改）
// ---------------------------------------------------------------------------

describe('apply · volatile config', () => {
  it('marks locale and allowlist as volatile in the Config schema', async () => {
    // 设置页只渲染 volatile 字段（settings/src/schema.ts volatileForm）
    const { Config } = await import('@/host/index');
    const dict = (
      Config as unknown as {
        dict: Record<string, { meta?: { volatile?: boolean } }>;
      }
    ).dict;
    expect(dict.locale?.meta?.volatile).toBe(true);
    expect(dict.allowlist?.meta?.volatile).toBe(true);
    // 调优字段保持普通（改动走重挂载，不进设置页）
    expect(dict.intervalMs?.meta?.volatile).toBeUndefined();
    expect(dict.maxBackoffMs?.meta?.volatile).toBeUndefined();
  });

  it('resolves volatile references from the loader at startup', async () => {
    // 真 loader 语义：volatile 字段是活引用（.get() 取当前值），不是死值
    const { ctx, disposers, callStatus } = makeCtx();
    const ref = { get: () => ['+8613800000000', '+8613900000000'] };
    apply(ctx as never, { locale: 'zh', allowlist: ref as never }, { probe: failingProbe });

    const result = await callStatus();
    expect(result.value).toMatchObject({ allowlistCount: 2 });
    for (const dispose of disposers) void dispose();
  });

  it('resolves an en locale reference and a missing allowlist', async () => {
    const { ctx, disposers, callStatus } = makeCtx();
    const locale = { get: () => 'en' };
    apply(ctx as never, { locale: locale as never }, { probe: failingProbe });

    const result = await callStatus();
    expect(result.value).toMatchObject({ allowlistCount: 0 }); // 缺省 → []
    for (const dispose of disposers) void dispose();
  });

  it('wires the compaction service through when the host provides one (M8)', () => {
    // 老宿主无该服务 → undefined（/compact 回「不支持」）；有则透传给 port；
    // 非函数形状（脏服务）同样降级
    const wired = (options: Parameters<typeof makeCtx>[0]): unknown => {
      const made = makeCtx(options);
      apply(made.ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe });
      for (const dispose of made.disposers) void dispose();
      const calls = vi.mocked(startImessageChannel).mock.calls;
      const services = (calls.at(-1)?.[1] as unknown as { services: Record<string, unknown> })
        .services;
      // 接缝是取值函数：每次调用现取（服务可能晚于插件激活）
      const accessor = services.compaction as () => unknown;
      return typeof accessor === 'function' ? accessor() : accessor;
    };
    const good = { compactNow: async () => null };
    expect(wired({ compaction: good })).toBe(good);
    expect(wired({ compaction: { compactNow: 'not-a-function' } })).toBeUndefined();
    expect(wired({ compaction: undefined })).toBeUndefined();
    expect(wired({})).toBeUndefined();
  });

  it('wires the attachments service through when the host provides one (M6.1)', () => {
    // 老宿主无该服务 → undefined 降级；有则透传（动态获取，同 agentPresets）
    const withService = makeCtx({ attachments: { saveImages: async () => [] } });
    expect(() =>
      apply(withService.ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe }),
    ).not.toThrow();
    for (const dispose of withService.disposers) void dispose();
    // 无服务路径（ctx.get 返回 undefined）同样不抛
    const withoutService = makeCtx();
    expect(() =>
      apply(withoutService.ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe }),
    ).not.toThrow();
    for (const dispose of withoutService.disposers) void dispose();
  });

  it('wires the tools service through when the host provides one (M6.2)', () => {
    // 老宿主无该服务 → undefined 降级（发文件能力缺，文本不受影响）；
    // 有则透传给 channel（交付工具注册）。非函数形状（脏服务）也降级。
    const good = makeCtx({ tools: { register: () => () => undefined } });
    expect(() =>
      apply(good.ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe }),
    ).not.toThrow();
    for (const dispose of good.disposers) void dispose();
    const dirty = makeCtx({ tools: { register: 'not-a-function' } });
    expect(() =>
      apply(dirty.ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe }),
    ).not.toThrow();
    for (const dispose of dirty.disposers) void dispose();
    const withoutService = makeCtx();
    expect(() =>
      apply(withoutService.ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe }),
    ).not.toThrow();
    for (const dispose of withoutService.disposers) void dispose();
  });

  it('wires the systemPrompt service through when the host provides one (M7)', () => {
    // 老宿主无该服务 → undefined 降级（不注入身份段，聊天不受影响）；
    // 有则透传给 channel（peer context 注册）。非函数形状（脏服务）也降级。
    const good = makeCtx({ systemPrompt: { context: () => () => undefined } });
    expect(() =>
      apply(good.ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe }),
    ).not.toThrow();
    for (const dispose of good.disposers) void dispose();
    const dirty = makeCtx({ systemPrompt: { context: 'not-a-function' } });
    expect(() =>
      apply(dirty.ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe }),
    ).not.toThrow();
    for (const dispose of dirty.disposers) void dispose();
    const withoutService = makeCtx();
    expect(() =>
      apply(withoutService.ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe }),
    ).not.toThrow();
    for (const dispose of withoutService.disposers) void dispose();
  });

  it('skips the volatile listener when the host has no ctx.on', () => {
    // 极简宿主防御：没有 on API 就不注册（不抛错）
    const { ctx, disposers } = makeCtx();
    delete (ctx as { on?: unknown }).on;
    expect(() =>
      apply(ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe }),
    ).not.toThrow();
    for (const dispose of disposers) void dispose();
  });

  it('volatile-update with a companion block on a probe-failed channel does not throw (TDZ guard)', async () => {
    // #2 回归：volatile-update 恒带 companion 块（宿主 schema default 活引用），
    // probe-failed 通道上 controller 未装配——热更不得抛 ReferenceError
    const { ctx, disposers, emit } = makeCtx();
    const companion = { get: () => ({ enabled: true }) };
    apply(
      ctx as never,
      { locale: 'zh', allowlist: [], companion: companion as never },
      {
        probe: failingProbe,
      },
    );

    expect(() => emit('loader/volatile-update', [['companion']])).not.toThrow();

    for (const dispose of disposers) void dispose();
  });

  it('applies a volatile update when the host emits loader/volatile-update', async () => {
    const { ctx, disposers, callStatus, emit } = makeCtx();
    let allowlist = ['+8613800000000'];
    const ref = { get: () => allowlist };
    apply(ctx as never, { locale: 'zh', allowlist: ref as never }, { probe: failingProbe });
    expect((await callStatus()).value).toMatchObject({ allowlistCount: 1 });

    // UI 改配置 → loader 提交新引用 → 广播事件 → 通道热更
    allowlist = ['+8613800000000', '+8613900000000'];
    emit('loader/volatile-update', [['allowlist']]);

    expect((await callStatus()).value).toMatchObject({ allowlistCount: 2 });
    for (const dispose of disposers) void dispose();
  });
});

describe('apply · wiring', () => {
  it('registers the status and companion routes with effect disposers', () => {
    const { ctx, disposers, routes } = makeCtx();

    apply(ctx as never, { locale: 'zh', allowlist: ['+8613800000000'] }, { probe: failingProbe });

    expect(routes).toEqual(['/api/dsh-imessage/status', '/api/dsh-imessage/companion/trigger']);
    // channel.stop + status rpc unregister + companion rpc unregister
    expect(disposers).toHaveLength(3);
  });

  it('skips the route when the connection service has no fetch registry', () => {
    // 服务挂载了但 fetch registry 缺失：动态注入回调内部降级返回
    const { ctx, disposers, routes } = makeCtx({ connectionFetch: undefined });

    apply(ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe });

    expect(routes).toEqual([]);
    expect(disposers).toHaveLength(1); // 仅 channel.stop
  });

  it('disposers run without throwing and clean up the route', async () => {
    const { ctx, disposers, routes } = makeCtx();
    apply(ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe });

    for (const dispose of [...disposers].reverse()) {
      await dispose();
    }

    expect(routes).toEqual([]);
  });

  it('exposes the live channel status through the route', async () => {
    const { ctx, disposers, callStatus } = makeCtx();
    apply(ctx as never, { locale: 'zh', allowlist: ['+8613800000000'] }, { probe: failingProbe });

    const result = await callStatus();

    // 注入的探测必然失败 → probe-failed 快照（惰性 status 回调被调用）
    expect(result.value).toMatchObject({ phase: 'probe-failed', allowlistCount: 1 });
    for (const dispose of disposers) void dispose();
  });

  it('accepts the en locale and a missing allowlist field', async () => {
    const { ctx, disposers, callStatus } = makeCtx();
    // locale 'en' 走收窄分支；allowlist 缺省走 ?? [] 兜底
    apply(ctx as never, { locale: 'en' }, { probe: failingProbe });

    const result = await callStatus();

    expect(result.value).toMatchObject({ phase: 'probe-failed', allowlistCount: 0 });
    for (const dispose of disposers) void dispose();
  });

  it('skips the route when the context exposes no inject API', () => {
    // 防御分支：极简/自定义宿主可能没有 ctx.inject
    const { ctx, disposers, routes } = makeCtx();
    // 不能展开 ctx（会触发 connection 的抛错 getter），直接删掉 inject
    delete (ctx as { inject?: unknown }).inject;

    apply(ctx as never, { locale: 'zh', allowlist: [] }, { probe: failingProbe });

    expect(routes).toEqual([]);
    expect(disposers).toHaveLength(1); // 仅 channel.stop
  });

  it('treats a non-en locale as zh', () => {
    const { ctx, disposers } = makeCtx();
    // schema 层是宽松 string：非法值应在 apply 处收窄为 zh（i18n 回退一致）
    expect(() =>
      apply(ctx as never, { locale: 'fr', allowlist: [] }, { probe: failingProbe }),
    ).not.toThrow();
    for (const dispose of disposers) void dispose();
  });
});
