/**
 * 本地回环控制面（扩展能力，默认关闭）
 *
 * 服务对象是**本机上的其它程序**（IDE 插件、本机脚本、MCP server、CI runner），
 * **不是**远程平台 —— 远程平台永远走那条出站 WebSocket，控制面是**另一条**通道，两者互不干扰。
 *
 * 安全红线（护栏 `protocol-boundary-check` 硬校验，本文件必须同时满足三条）：
 *  1. 只绑回环 `127.0.0.1` / `::1`；
 *  2. 有 `enabled` 开关且默认关闭（不配置就一个端口都不监听）；
 *  3. 绝不返回 CORS 头（浏览器侧脚本无法静默调用本机端口）。
 *
 * 另外：端点一律要求 scoped Bearer（复用 P0-8 的 `abs_<kid>_<secret>`，不引入第二套身份体系），
 * 每次调用落审计；任务统一走 `TaskSupervisor`，并发上限与队列对两条通道**同时**生效。
 *
 * 零新增运行时依赖：`node:http` 手写路由。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { extname, resolve as resolvePath, sep } from 'node:path';
import { Emitter, type Upstream } from '../core/emitter.js';
import type { PermissionPolicyName } from '../core/permission-policy.js';
import { hasAnsi } from '../core/ansi.js';
import { capResultText } from '../core/result-text.js';
import { isBridgeErrorCode, toProblem, type BridgeErrorCode } from '../core/errors.js';
import type { SessionLog } from '../app/session-log.js';
import type { TaskRegistry } from '../app/task-registry.js';
import type { SessionStore, InteractionState } from '../core/session-store.js';
import type { ArtifactTransferManager } from '../core/artifact-transfer.js';
import { DASHBOARD_HTML } from './control-plane-page.js';
import { SESSIONS_HTML } from './control-plane-sessions-page.js';
import { OFFICE_MIME_TYPES, renderOfficePreview } from './office-preview.js';
import { createGatewayHandlers, type GatewayAgentInfo, type GatewayConversationOps } from './gateway.js';
import type {
  ClientMessage,
  AgentListItem,
  TaskPhase,
  InteractionResponseCommand,
  SnapshotPartialMessage,
} from '../protocol.js';
import {
  verifyServiceToken,
  type ServiceTokenRecord,
  type ServiceScope,
  type VerifyResult,
} from '../infra/service-token.js';
import { writeAudit } from '../infra/audit.js';
import type { RunTaskRequest, TaskFinishInfo, TaskHandle, TaskHooks } from '../core/task-supervisor.js';
import type { TaskStatus } from '../protocol.js';
import { DEFAULT_TENANT, fingerprintIdempotency } from '../core/session-store.js';
import type { JwtPrincipal, JwtVerifier } from '../infra/jwt.js';

/** 请求体上限：控制面只收任务参数，1 MB 足够，超了直接 413 */
const MAX_BODY_BYTES = 1024 * 1024;
export interface ControlPlaneDeps {
  /** 唯一上行出口：控制面**订阅**它来看全部任务事件，不另开一条出口 */
  emitter: Emitter;
  /** 任务提交（注入 `TaskSupervisor.submit`，便于单测替换） */
  startTask: (req: RunTaskRequest, hooks: TaskHooks) => TaskHandle;
  /** 任务注册表（与终端面板共享同一视图） */
  registry: TaskRegistry;
  /** 持久 Session/Turn/Event 权威源（只读查询） */
  store: SessionStore;
  /** 附件 TTL 管理 */
  artifacts: ArtifactTransferManager;
  /** 按租户取附件管理器；缺省复用 artifacts */
  artifactsForTenant?: (tenantId: string) => ArtifactTransferManager;
  scan: (opts: { fresh?: boolean }) => Promise<AgentListItem[]>;
  /**
   * 响应一次交互（HTTP 通道）。由 `startSession` 注入，内部复用 WS 的同一套判定；
   * 不注入时 `/v1/interactions/{id}:respond` 回 501，而不是假装成功。
   */
  respondInteraction?: (msg: InteractionResponseCommand) => Promise<{
    ok: boolean;
    state?: string;
    responseId?: string;
    resultSeq?: number;
    errorCode?: string;
  }>;
  log: SessionLog;
  /**
   * 半截消息读取（1.0）：与 WS 的 `task_snapshot.partialMessages` 同源，
   * 否则「本地面板能看到正在写的半句、远程平台看不到」这种不对称会很难解释。
   * 不注入时不带该字段。
   */
  partialMessages?: (taskId: string) => SnapshotPartialMessage[];
  /** 能力清单（与 `hello.capabilities` 同源） */
  capabilities: readonly string[];
  version: string;
  /** 任务默认参数（并发/队列/diff 上限等，来自本地配置） */
  defaults: {
    allowedCwd?: string[];
    maxConcurrent: number;
    maxQueued: number;
    diffMaxBytes: number;
    captureDiffByDefault: boolean;
    /** 本机权限策略（1.0）：控制面与 WS **共用同一套**策略，不能被本地通道绕过 */
    permissionPolicy?: PermissionPolicyName;
    /** 本机是否声明 CodeBuddy full 运行在外部沙箱内 */
    externalSandbox?: boolean;
    /**
     * 本机是否开放交互（`--interaction-enabled`）。缺省 false。
     *
     * 通道只能**申请**交互（`allowInteractive`），最终是否开放由这里二重决定 ——
     * 与 `BridgeSession.interactionEnabled` 同一个值，不能各读一遍配置。
     */
    interactionEnabled?: boolean;
  };
  /**
   * conversation 编排（add-acp-session-memory）：由 `startSession` 注入
   * （BridgeSession.conversation）。与 WS 通道同一份 dispatchOptions——鉴权/账本/审计/
   * 续接状态（residentSessions）单一真源。不注入时 ACP 网关的 session/prompt 报 501。
   */
  conversation?: GatewayConversationOps;
  /** 令牌校验器（默认 `infra/service-token`；注入以便单测） */
  verify?: (
    token: string | undefined,
    scope: ServiceScope | readonly ServiceScope[],
  ) => VerifyResult;
  /** 可选 principal JWT 校验器；请求按 principal.tenantId 隔离读取 */
  jwt?: JwtVerifier;
  /**
   * 网关（A2A/ACP）静态 agent 表：commands 层从适配器 AGENTS 表读出。
   * 缺省用空表 —— 网关只在 settings.gateway.enabled 时挂路由，此字段只是 card 的 skills 数据源。
   */
  gatewayAgents?: readonly GatewayAgentInfo[];
}

export interface ControlPlaneSettings {
  /**
   * 总开关（**默认关闭**）。显式传 false 时 `startControlPlane` 直接拒绝启动 ——
   * 不配置就不监听任何端口，"零入站"卖点不受影响。护栏强制本文件保留该字段。
   */
  enabled?: boolean;
  host: string;
  port: number;
  /** 要求 scope 令牌（默认 true；关掉 = 本机任意程序可调用） */
  requireToken?: boolean;
  /**
   * A2A / ACP 网关（add-a2a-acp-gateway 提案）：**默认关闭**。
   * 未启用时 `/a2a`、`/acp` 与 `/.well-known/agent-card.json` 不挂路由（404，不暴露存在性）。
   * 网关不另开端口：listen 红线限定在本文件，回环绑定与纵深防御对网关同样生效。
   */
  gateway?: {
    enabled?: boolean;
    /** A2A 协议表面（enabled 后默认 true） */
    a2a?: boolean;
    /** ACP 协议表面（enabled 后默认 true） */
    acp?: boolean;
  };
}

export interface ControlPlaneInstance {
  port: number;
  url: string;
  close: () => void;
}

interface TaskRecord {
  taskId: string;
  /** 所属租户；缺省 default */
  tenantId?: string;
  agentType: string;
  cwd: string;
  state: TaskStatus;
  phase?: TaskPhase;
  queuePosition?: number;
  exitCode?: number;
  error?: string;
  errorCode?: BridgeErrorCode;
  diff?: string;
  changedFiles?: string[];
  diffTruncated?: boolean;
  requestedBy?: string;
  purpose?: string;
  createdAt: string;
  updatedAt: string;
  /** 只有控制面下发的任务才有句柄（平台下发的任务由会话持有，控制面只能看不能杀） */
  handle?: TaskHandle;
}

interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  body: unknown;
  scope?: ServiceScope;
  /** 已验签的 principal JWT；存在时优先于 service token */
  principal?: JwtPrincipal;
  /** 请求所属租户；缺省 = default */
  tenantId?: string;
}

const json = (res: ServerResponse, status: number, payload: unknown): void => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    // 不返回 CORS 头：浏览器脚本不得静默调用本机控制面
    'cache-control': 'no-store',
  });
  res.end(body);
};

const problem = (res: ServerResponse, status: number, code: BridgeErrorCode, detail?: string): void => {
  const body = JSON.stringify(toProblem(code, { status, detail }));
  res.writeHead(status, {
    'content-type': 'application/problem+json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
};

/** 回环判定：`::ffff:127.0.0.1`（IPv4-mapped）也算回环 */
function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr === 'localhost';
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** 对外视图：句柄（含 Promise / 函数）不进 JSON */
const view = (r: TaskRecord): Omit<TaskRecord, 'handle' | 'tenantId'> => {
  const { handle: _handle, tenantId: _tenantId, ...rest } = r;
  return rest;
};

export async function startControlPlane(
  settings: ControlPlaneSettings,
  deps: ControlPlaneDeps,
): Promise<ControlPlaneInstance> {
  // 默认关闭：调用方没明确开启就一个端口都不监听（护栏：本文件必须存在 enabled 开关）
  if (settings.enabled === false) {
    throw new Error('控制面未启用（enabled=false）：本次不监听任何端口');
  }
  const requireToken = settings.requireToken !== false;
  const verify = deps.verify ?? verifyServiceToken;

  /** 任务台账：控制面下发的 + 平台下发的（同一进程下都经 emitter，视图统一） */
  const records = new Map<string, TaskRecord>();
  const order: string[] = [];
  const tenantOf = (ctx: RouteContext): string => ctx.tenantId ?? DEFAULT_TENANT;
  const visibleRecord = (ctx: RouteContext, id: string): TaskRecord | undefined => {
    const rec = records.get(id);
    if (!rec) return undefined;
    return (rec.tenantId ?? DEFAULT_TENANT) === tenantOf(ctx) ? rec : undefined;
  };
  const visibleRegistry = (ctx: RouteContext, id: string) => deps.registry.get(id, tenantOf(ctx));
  const artifactsOf = (ctx: RouteContext): ArtifactTransferManager =>
    deps.artifactsForTenant?.(tenantOf(ctx)) ?? deps.artifacts;

  const remember = (r: TaskRecord): void => {
    if (!records.has(r.taskId)) order.push(r.taskId);
    records.set(r.taskId, r);
  };

  // 订阅上行：平台下发的任务也能在控制面里看到（不另开出口，不重复实现）
  const unsubscribe = deps.emitter.subscribe((msg: Upstream) => {
    const m = msg as ClientMessage;
    if (m.type !== 'task_status') return;
    const existing = records.get(m.taskId);
    const base: TaskRecord =
      existing ??
      {
        taskId: m.taskId,
        tenantId: deps.registry.get(m.taskId)?.tenantId ?? DEFAULT_TENANT,
        agentType: 'unknown',
        cwd: '',
        state: m.status,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    remember({
      ...base,
      state: m.status,
      phase: m.phase ?? undefined,
      queuePosition: m.queuePosition ?? undefined,
      exitCode: m.exitCode,
      error: m.error,
      // wire 上的 errorCode 是 string（前向兼容未知码）：只在受控枚举内才落到台账
      errorCode: isBridgeErrorCode(m.errorCode) ? m.errorCode : undefined,
      diff: m.diff ?? base.diff,
      changedFiles: m.changedFiles ?? base.changedFiles,
      diffTruncated: m.diffTruncated ?? base.diffTruncated,
      requestedBy: m.requestedBy ?? base.requestedBy,
      updatedAt: new Date().toISOString(),
    });
  });

  // ---------- A2A / ACP 网关（add-a2a-acp-gateway；默认关闭） ----------
  // 网关是本控制面上的一个协议表面：listen 红线限定本文件，回环绑定/纵深防御天然生效。
  // baseUrl 惰性求值：port=0 自动分配时 listen 回调里才能拿到真实端口。
  let actualBaseUrl = `http://${settings.host}:${settings.port}`;
  const gatewayA2aEnabled =
    settings.gateway?.enabled === true && settings.gateway.a2a !== false;
  const gatewayAcpEnabled =
    settings.gateway?.enabled === true && settings.gateway.acp !== false;
  const gateway = gatewayA2aEnabled || gatewayAcpEnabled
    ? createGatewayHandlers({
        store: deps.store,
        registry: deps.registry,
        emitter: deps.emitter,
        version: deps.version,
        log: deps.log,
        baseUrl: () => actualBaseUrl,
        agents: deps.gatewayAgents ?? [],
        // ACP 交互响应通道：与 /v1/interactions/{id}:respond 同一条 dispatch 路径
        respondInteraction: deps.respondInteraction,
        // conversation 编排（add-acp-session-memory）：ACP session/prompt 的多轮续接
        conversation: deps.conversation,
        // 网关与 POST /v1/tasks、:cancel 共用同一条编排（createTaskCore / cancelTaskCore）：
        // 并发上限、权限策略、幂等语义、上行出口单一真源
        ops: {
          createTask: (input) => {
            const { record, replay } = createTaskCore({
              tenantId: input.tenantId,
              agentType: input.agentType,
              cwd: input.cwd,
              args: [],
              prompt: input.prompt,
              timeoutMs: input.timeoutMs,
              allowInteractive: input.allowInteractive,
              requestedBy: input.requestedBy,
              idempotencyKey: input.idempotencyKey,
              idempotencyFingerprint: input.idempotencyFingerprint,
              // 网关的幂等域独立于 HTTP（A2A messageId / ACP 会话与 HTTP Idempotency-Key 不互撞）
              idempotencyScope: 'gateway:task:create',
            });
            return { taskId: record.taskId, replay };
          },
          // 惰性转发：cancelTaskCore 在下方才定义，闭包引用在请求期才求值
          cancelTask: (id, tenantId) => cancelTaskCore(id, tenantId),
        },
      })
    : undefined;

  /**
   * 鉴权：`scope` 传数组表示**任一命中即可**（如 `['session:read','task:read']`）。
   * 1.0 新增的更窄 scope 都按这个方式接入，1.0 之前签发的粗粒度令牌不会当场失效。
   */
  const authorize = (ctx: RouteContext, scope: ServiceScope | readonly ServiceScope[]): boolean => {
    if (!requireToken) return true;
    const required = Array.isArray(scope) ? scope : [scope as ServiceScope];
    const label = required.join(' 或 ');
    if (ctx.principal) {
      const allowed =
        ctx.principal.scopes.includes('*') || required.some((s) => ctx.principal?.scopes.includes(s));
      writeAudit({
        at: new Date().toISOString(),
        action: 'control_plane',
        outcome: allowed ? 'allowed' : 'denied',
        purpose: `${ctx.req.method} ${ctx.url.pathname}`,
        serviceId: `jwt:${ctx.principal.subject}`,
        scopes: ctx.principal.scopes,
      });
      if (!allowed) {
        problem(ctx.res, 403, 'insufficient_scope', `JWT 缺少 scope: ${label}`);
        return false;
      }
      return true;
    }
    const header = ctx.req.headers['authorization'];
    const raw = Array.isArray(header) ? header[0] : header;
    let token = raw?.startsWith('Bearer ') ? raw.slice(7).trim() : undefined;
    // EventSource 无法自定义请求头：回环面板允许 ?token= 兜底（仅本机回环，文档写明勿外发）
    if (!token) {
      const q = ctx.url.searchParams.get('token');
      token = q && q.trim() ? q.trim() : undefined;
    }
    const res = verify(token, scope);
    const at = new Date().toISOString();
    if (res.ok) {
      writeAudit({
        at,
        action: 'control_plane',
        outcome: 'allowed',
        purpose: `${ctx.req.method} ${ctx.url.pathname}`,
        serviceId: res.record?.id,
        scopes: res.record?.scopes,
      });
      return true;
    }
    const reason = res.reason ?? 'missing';
    const code: BridgeErrorCode =
      reason === 'missing' || reason === 'malformed'
        ? 'unauthorized'
        : reason === 'scope'
          ? 'insufficient_scope'
          : reason === 'expired' || reason === 'revoked'
            ? 'token_expired'
            : 'invalid_token';
    writeAudit({
      at,
      action: 'control_plane',
      outcome: 'denied',
      purpose: `${ctx.req.method} ${ctx.url.pathname}`,
      serviceId: res.record?.id,
      reason: res.message,
    });
    problem(ctx.res, code === 'insufficient_scope' ? 403 : 401, code, res.message ?? `需要 scope: ${label}`);
    return false;
  };

  // ---------- 路由 ----------

  const handleHealth = (ctx: RouteContext): void => {
    const counts = deps.registry.counts();
    const queued = counts.queued;
    // 完整性自检要读整库，不能挂在 CI 反复轮询的默认路径上 —— 只有显式 ?integrity=quick 才跑
    const integrity =
      ctx.url.searchParams.get('integrity') === 'quick' ? deps.store.checkIntegrity() : undefined;
    json(ctx.res, 200, {
      status: 'ok',
      version: deps.version,
      controlPlane: { host: settings.host, port: settings.port, requireToken },
      // readiness：队列还有空位才 ready；运行满但队列可排仍算可接收（CI 用它判断"现在能不能下发"）
      ready: queued < deps.defaults.maxQueued,
      tasks: { tracked: records.size, running: counts.running, queued },
      capacity: { maxTasks: deps.defaults.maxConcurrent, maxQueued: deps.defaults.maxQueued },
      ...(integrity ? { db: integrity } : {}),
    });
  };

  const handleMetrics = (ctx: RouteContext): void => {
    const counts = deps.registry.counts(ctx.tenantId);
    const memory = process.memoryUsage();
    const sessions = deps.store.listSessions(ctx.tenantId).length;
    const lines = [
      '# HELP agent_bridge_up Bridge process is running.',
      '# TYPE agent_bridge_up gauge',
      'agent_bridge_up 1',
      '# HELP agent_bridge_uptime_seconds Process uptime.',
      '# TYPE agent_bridge_uptime_seconds gauge',
      `agent_bridge_uptime_seconds ${process.uptime().toFixed(3)}`,
      '# HELP agent_bridge_tasks_tracked Tasks currently tracked by registry.',
      '# TYPE agent_bridge_tasks_tracked gauge',
      `agent_bridge_tasks_tracked ${counts.running + counts.queued + counts.success + counts.failed}`,
      '# HELP agent_bridge_tasks_running Running tasks.',
      '# TYPE agent_bridge_tasks_running gauge',
      `agent_bridge_tasks_running ${counts.running}`,
      '# HELP agent_bridge_tasks_queued Queued tasks.',
      '# TYPE agent_bridge_tasks_queued gauge',
      `agent_bridge_tasks_queued ${counts.queued}`,
      '# HELP agent_bridge_sessions_total Persisted sessions.',
      '# TYPE agent_bridge_sessions_total gauge',
      `agent_bridge_sessions_total ${sessions}`,
      '# HELP agent_bridge_memory_rss_bytes Resident set size.',
      '# TYPE agent_bridge_memory_rss_bytes gauge',
      `agent_bridge_memory_rss_bytes ${memory.rss}`,
      '# HELP agent_bridge_memory_heap_used_bytes V8 heap used.',
      '# TYPE agent_bridge_memory_heap_used_bytes gauge',
      `agent_bridge_memory_heap_used_bytes ${memory.heapUsed}`,
    ];
    ctx.res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
    ctx.res.end(`${lines.join('\n')}\n`);
  };

  const handleCapabilities = (ctx: RouteContext): void => {
    json(ctx.res, 200, {
      capabilities: [...deps.capabilities],
      protocolVersion: 1,
      scopes: ['task:create', 'task:cancel', 'task:read', 'device:read'],
      endpoints: [
        '/v1/health',
        '/v1/metrics',
        '/v1/whoami',
        '/v1/capabilities',
        '/v1/agents',
        '/v1/agents:scan',
        '/v1/board',
        '/v1/tasks',
        '/v1/tasks/{id}',
        '/v1/tasks/{id}:cancel',
        '/v1/tasks/{id}/events',
        '/v1/tasks/{id}/diff',
      ],
    });
  };

  const handleAgents = async (ctx: RouteContext): Promise<void> => {
    const agents = await deps.scan({ fresh: ctx.url.searchParams.get('fresh') === 'true' });
    json(ctx.res, 200, { agents, scannedAt: new Date().toISOString() });
  };

  /** 任务创建核心入参（HTTP /v1/tasks 与 A2A 网关共用同一条编排） */
  interface CreateTaskInput {
    tenantId: string;
    agentType: string;
    cwd: string;
    args: string[];
    prompt?: string;
    timeoutMs?: number;
    captureDiff?: boolean;
    permissionMode?: 'default' | 'full';
    /**
     * 本任务是否申请交互（等价 WS `run_task.allowInteractive`）。
     * 生效还须本机 `defaults.interactionEnabled`；只申请不满足时按非交互执行。
     */
    allowInteractive?: boolean;
    requestedBy?: string;
    purpose?: string;
    /** 幂等键（HTTP 用 Idempotency-Key；A2A 网关用 messageId） */
    idempotencyKey?: string;
    /** 幂等指纹（canonical JSON）；同 key 异参 → idempotency_conflict */
    idempotencyFingerprint: unknown;
    /** 幂等 scope（区分通道，避免两条通道的 key 互相碰撞） */
    idempotencyScope: string;
  }

  /**
   * 任务创建核心：allocate（SQLite 会话/回合）→ registry 登记 → startTask（supervisor 调度）。
   * `POST /v1/tasks` 与 A2A `SendMessage` 都走这里 —— 并发上限、权限策略、上行出口单一真源。
   * 返回 `replay: true` 表示同幂等键重放（未重复执行副作用）。
   * 抛出：`SessionStoreError('idempotency_conflict')`（同 key 异参）；`startTask` 的受控拒绝（device_busy 等）。
   */
  const createTaskCore = (input: CreateTaskInput): { record: TaskRecord; replay: boolean } => {
    const allocate = (): TaskRecord => {
      const allocated: TaskRecord = {
        taskId: `bt_${randomBytes(6).toString('hex')}`,
        tenantId: input.tenantId,
        agentType: input.agentType,
        cwd: input.cwd,
        state: 'running',
        requestedBy: input.requestedBy,
        purpose: input.purpose,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      deps.store.createSession({
        sessionId: allocated.taskId,
        tenantId: allocated.tenantId,
        mode: 'task',
        agentType: input.agentType,
        cwd: input.cwd,
        phase: 'queued',
      });
      deps.store.createTurn({
        sessionId: allocated.taskId,
        tenantId: allocated.tenantId,
        status: 'queued',
        execution: {
          args: input.args,
          prompt: input.prompt,
          timeoutMs: input.timeoutMs,
          captureDiff: input.captureDiff ?? deps.defaults.captureDiffByDefault,
          permissionMode: input.permissionMode,
          allowInteractive: input.allowInteractive,
          requestedBy: input.requestedBy,
          purpose: input.purpose,
        },
      });
      return allocated;
    };
    let record: TaskRecord;
    if (input.idempotencyKey) {
      const saved = deps.store.runIdempotent<TaskRecord>(
        {
          tenantId: input.tenantId,
          scope: input.idempotencyScope,
          key: input.idempotencyKey,
          fingerprint: fingerprintIdempotency(input.idempotencyFingerprint),
        },
        allocate,
      );
      record = saved.value;
      if (saved.replay) return { record, replay: true };
    } else {
      record = allocate();
    }
    const taskId = record.taskId;
    remember(record);
    deps.registry.register(taskId, {
      agentType: input.agentType,
      cwd: input.cwd,
      source: 'control-plane',
      tenantId: input.tenantId,
    });

    const handle = deps.startTask(
      {
        taskId,
        agentType: input.agentType,
        cwd: input.cwd,
        args: input.args,
        prompt: input.prompt,
        timeoutMs: input.timeoutMs,
        allowedCwd: deps.defaults.allowedCwd,
        maxConcurrent: deps.defaults.maxConcurrent,
        maxQueued: deps.defaults.maxQueued,
        captureDiff: input.captureDiff ?? deps.defaults.captureDiffByDefault,
        diffMaxBytes: deps.defaults.diffMaxBytes,
        // 交互：调用方只能申请；本机未开放时按非交互跑（supervisor 会直接拒绝 ACP 权限请求）
        interactive: input.allowInteractive === true && deps.defaults.interactionEnabled === true,
        // 权限：平台/本地调用方可以请求，但本机策略同样适用（受管参数模式不会被本地通道绕过）
        permissionMode: input.permissionMode,
        permissionPolicy: deps.defaults.permissionPolicy,
        externalSandbox: deps.defaults.externalSandbox,
      },
      {
        onBeforeLaunch: () => {
          const turn = deps.store.getActiveTurn(taskId, input.tenantId);
          return turn ? deps.store.claimTurnForLaunch(taskId, turn.turnId, input.tenantId) : false;
        },
        onLog: (_stream, data) =>
          deps.emitter.emit({ type: 'task_log', taskId, stream: _stream, data, isAnsi: hasAnsi(data) }),
        // 步骤流（B 批次）：控制面任务与平台任务同口径上行
        onStep: (step) => {
          deps.registry.updateStep(taskId, step);
          deps.emitter.emit({ type: 'task_step', taskId, ...step, at: new Date().toISOString() });
        },
        onPlan: (items) => {
          deps.registry.updatePlan(taskId, items);
        },
        onStatus: (status: TaskStatus, info?: TaskFinishInfo) => {
          try {
            // 最终回答先落 canonical task_message，再落终态（与 WS dispatch 同口径：
            // 平台/网关按 eventSeq 可完整重建；HTTP 与网关通道此前缺这段导致 history 为空）
            if (status !== 'running' && info?.result?.trim()) {
              const at = new Date().toISOString();
              const messageId = `msg_${taskId}_final`;
              const messageEvent = deps.store.appendEvent({
                sessionId: taskId,
                tenantId: input.tenantId,
                type: 'task_message',
                payload: {
                  messageId,
                  role: 'agent',
                  state: 'complete',
                  text: info.result,
                  at,
                },
              });
              deps.emitter.emit({
                type: 'task_message',
                taskId,
                messageId,
                role: 'agent',
                state: 'complete',
                text: info.result,
                eventSeq: messageEvent.eventSeq,
                at,
              });
            }
            const turn = deps.store.getActiveTurn(taskId, input.tenantId);
            const phase = status === 'running' ? info?.phase ?? 'running' : 'settled';
            deps.store.updateSession(taskId, { phase }, input.tenantId);
            if (turn) {
              deps.store.updateTurn(taskId, turn.turnId, {
                status: status === 'running' && phase === 'queued' ? 'queued' : status,
                startedAt: status === 'running' && phase !== 'queued' ? new Date().toISOString() : turn.startedAt,
                finishedAt: status === 'running' ? turn.finishedAt : new Date().toISOString(),
              }, input.tenantId);
            }
            deps.store.appendEvent({
              sessionId: taskId,
              tenantId: input.tenantId,
              type: 'task_status',
              payload: {
                status,
                phase,
                exitCode: info?.exitCode,
                error: info?.error,
                errorCode: info?.errorCode,
                permissionMode: info?.permissionMode,
                // 与 WS dispatch 同口径（fix-task-status-result）：终态带最终回答，非终态不带
                result: status === 'running' ? undefined : capResultText(info?.result),
              },
            });
            if (status !== 'running') deps.store.closeSession(taskId, status, info?.error, input.tenantId);
          } catch (error) {
            deps.log('error', `[control-plane] 持久化任务状态失败 ${taskId}：${(error as Error).message}`);
          }
            deps.registry.updateStatus(taskId, status, info);
          const prev = records.get(taskId) ?? record;
          remember({
            ...prev,
            state: status,
            phase: info?.phase ?? undefined,
            queuePosition: info?.queuePosition ?? undefined,
            exitCode: info?.exitCode,
            error: info?.error,
            errorCode: info?.errorCode,
            diff: info?.diff,
            changedFiles: info?.changedFiles,
            updatedAt: new Date().toISOString(),
          });
          // 控制面下发的任务同样经 Emitter 上行：平台侧视图不出现"半边失踪"
          deps.emitter.emit({
            type: 'task_status',
            taskId,
            status,
            exitCode: info?.exitCode,
            error: info?.error,
            errorCode: info?.errorCode,
            phase: info?.phase,
            queuePosition: info?.queuePosition,
            diff: info?.diff,
            changedFiles: info?.changedFiles,
            diffTruncated: info?.diffTruncated,
            requestedBy: record.requestedBy,
            // 与 WS 通道同口径回显：控制面创建的任务也要能看出按哪个权限模式跑的
            permissionMode: info?.permissionMode,
            stopReason: info?.stopReason,
            feedIncomplete: info?.feedIncomplete,
          });
        },
      },
    );
    void handle.done.then(() => undefined);
    // 以**最新**台账为准：startTask 可能同步就把终态回调了（此时 record 还是 running）
    remember({ ...(records.get(taskId) ?? record), handle });
    return { record: records.get(taskId) ?? record, replay: false };
  };

  const handleCreateTask = (ctx: RouteContext): void => {
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const agentType = str(body['agentType']);
    const cwd = str(body['cwd']);
    if (!agentType || !cwd) {
      problem(ctx.res, 400, 'protocol_incompatible', '缺 agentType 或 cwd');
      return;
    }
    // 交互申请必须是**布尔**：字符串 "true"/1 这类猜测会让「本机到底开没开交互」变得不可推理
    const allowInteractiveRaw = body['allowInteractive'];
    if (allowInteractiveRaw !== undefined && typeof allowInteractiveRaw !== 'boolean') {
      problem(ctx.res, 400, 'protocol_incompatible', 'allowInteractive 必须是布尔');
      return;
    }
    const allowInteractive = allowInteractiveRaw === true;

    // SQLite 是唯一权威：同 key 同 body 重放原 taskId，异参冲突；进程重启/记录数量均不失效。
    const idemRaw = ctx.req.headers['idempotency-key'];
    const idemHeader = Array.isArray(idemRaw) ? idemRaw[0] : idemRaw;
    try {
      const { record, replay } = createTaskCore({
        tenantId: tenantOf(ctx),
        agentType,
        cwd,
        args: Array.isArray(body['args']) ? body['args'].filter((a): a is string => typeof a === 'string') : [],
        prompt: str(body['prompt']),
        timeoutMs: typeof body['timeoutMs'] === 'number' ? body['timeoutMs'] : undefined,
        captureDiff: body['captureDiff'] === true || deps.defaults.captureDiffByDefault,
        permissionMode: body['permissionMode'] === 'full' ? 'full' : body['permissionMode'] === 'default' ? 'default' : undefined,
        allowInteractive,
        requestedBy: str(body['requestedBy']),
        purpose: str(body['purpose']),
        idempotencyKey: idemHeader ?? undefined,
        idempotencyFingerprint: body,
        idempotencyScope: 'http:task:create',
      });
      if (replay) {
        const persisted = deps.store.getSession(record.taskId, record.tenantId);
        const current = records.get(record.taskId) ??
          (persisted ? { ...record, state: persisted.status, updatedAt: persisted.updatedAt } : record);
        json(ctx.res, 200, { ...view(current), idempotentReplay: true });
        return;
      }
      json(ctx.res, 201, { ...view(records.get(record.taskId) ?? record), events: `/v1/tasks/${record.taskId}/events` });
    } catch (error) {
      if ((error as { code?: string }).code === 'idempotency_conflict') {
        problem(ctx.res, 409, 'idempotency_conflict', '同一 Idempotency-Key 的请求内容不同');
        return;
      }
      throw error;
    }
  };

  const handleListTasks = (ctx: RouteContext): void => {
    const limit = Math.min(200, Math.max(1, Number(ctx.url.searchParams.get('limit') ?? 50) || 50));
    const cursor = ctx.url.searchParams.get('cursor');
    const start = cursor ? order.indexOf(cursor) + 1 : 0;
    const slice = order.slice(Math.max(0, start), Math.max(0, start) + limit);
    const tenant = tenantOf(ctx);
    const items = slice
      .map((id) => records.get(id))
      .filter((r): r is TaskRecord => r !== undefined && (r.tenantId ?? DEFAULT_TENANT) === tenant)
      .map(view);
    const last = items.at(-1)?.taskId;
    json(ctx.res, 200, {
      tasks: items,
      // 游标而非 offset：任务列表会滚动，offset 会漏/重
      nextCursor: slice.length === limit && last ? last : null,
    });
  };

  const handleGetTask = (ctx: RouteContext, id: string): void => {
    const rec = visibleRecord(ctx, id);
    if (!rec) {
      problem(ctx.res, 404, 'internal', `未跟踪的任务：${id}`);
      return;
    }
    json(ctx.res, 200, view(rec));
  };

  const handleDiff = (ctx: RouteContext, id: string): void => {
    const rec = visibleRecord(ctx, id);
    // 平台任务没有控制面 records 台账：用共享注册表兜底，保证结果页双通道一致
    const viewFromRegistry = visibleRegistry(ctx, id);
    if (!rec && !viewFromRegistry) {
      problem(ctx.res, 404, 'internal', `未跟踪的任务：${id}`);
      return;
    }
    json(ctx.res, 200, {
      taskId: id,
      diff: rec?.diff ?? viewFromRegistry?.diff ?? '',
      changedFiles: rec?.changedFiles ?? viewFromRegistry?.changedFiles ?? [],
      diffTruncated: rec?.diffTruncated ?? viewFromRegistry?.diffTruncated ?? false,
    });
  };

  /** 步骤时间线（C 批次）：任务注册表出完整步骤序列 + 最终回答 */
  const handleSteps = (ctx: RouteContext, id: string): void => {
    const v = visibleRegistry(ctx, id);
    if (!v) {
      problem(ctx.res, 404, 'internal', `未跟踪的任务：${id}`);
      return;
    }
    json(ctx.res, 200, {
      taskId: id,
      status: v.status,
      phase: v.phase,
      queuePosition: v.queuePosition,
      stepCount: v.stepCount,
      steps: v.steps,
      plan: v.plan,
      finalText: v.finalText,
      error: v.error,
    });
  };

  /** 文件预览（结果查看入口）：只读、锁任务 cwd、≤512KB、按扩展名给 content-type */
  const MAX_FILE_PREVIEW = 512 * 1024;
  const CONTENT_TYPES: Record<string, string> = {
    '.md': 'text/markdown; charset=utf-8',
    '.markdown': 'text/markdown; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.tsv': 'text/tab-separated-values; charset=utf-8',
    '.pdf': 'application/pdf',
    '.docx': OFFICE_MIME_TYPES['.docx']!,
    '.xlsx': OFFICE_MIME_TYPES['.xlsx']!,
    '.pptx': OFFICE_MIME_TYPES['.pptx']!,
  };
  const handleFilePreview = (ctx: RouteContext, id: string): void => {
    const cwd = visibleRegistry(ctx, id) ? deps.registry.cwdOf(id) : undefined;
    if (!cwd) {
      problem(ctx.res, 404, 'internal', `未跟踪的任务：${id}`);
      return;
    }
    const rel = ctx.url.searchParams.get('path') ?? '';
    if (!rel) {
      problem(ctx.res, 400, 'protocol_incompatible', '缺少 path 参数');
      return;
    }
    const abs = resolvePath(cwd, rel);
    // 防穿越：解析后必须仍在任务 cwd 内
    if (abs !== cwd && !abs.startsWith(cwd.endsWith(sep) ? cwd : cwd + sep)) {
      problem(ctx.res, 403, 'cwd_not_allowed', '路径越出任务工作目录');
      return;
    }
    // allowed_cwd 白名单（配置时才生效）——任务提交时已查过，这里纵深再查一次
    const allowed = deps.defaults.allowedCwd;
    if (allowed && allowed.length > 0) {
      const ok = allowed.some((root) => {
        const r = resolvePath(root);
        return abs === r || abs.startsWith(r.endsWith(sep) ? r : r + sep);
      });
      if (!ok) {
        problem(ctx.res, 403, 'cwd_not_allowed', '路径不在 allowed_cwd 范围');
        return;
      }
    }
    let st;
    try {
      st = statSync(abs);
    } catch {
      problem(ctx.res, 404, 'internal', `文件不存在：${rel}`);
      return;
    }
    if (!st.isFile()) {
      problem(ctx.res, 400, 'protocol_incompatible', '不是文件');
      return;
    }
    if (st.size > MAX_FILE_PREVIEW) {
      problem(ctx.res, 413, 'internal', `文件超过 512KB 预览上限（${st.size} 字节）`);
      return;
    }
    const ctype = CONTENT_TYPES[extname(abs).toLowerCase()] || 'application/octet-stream';
    const isBinaryPreview = ctype.startsWith('image/') || ctype === 'application/pdf' || ctype.includes('officedocument');
    const maxBytes = isBinaryPreview ? 20 * 1024 * 1024 : MAX_FILE_PREVIEW;
    if (st.size > maxBytes) {
      problem(ctx.res, 413, 'internal', `文件超过 ${maxBytes / 1024 / 1024}MB 预览上限（${st.size} 字节）`);
      return;
    }
    if (ctx.url.searchParams.get('render') === '1') {
      const html = renderOfficePreview(abs);
      if (html) {
        ctx.res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        ctx.res.end(html);
        return;
      }
    }
    if (ctx.req.method === 'HEAD') {
      ctx.res.writeHead(200, { 'content-type': ctype, 'content-length': String(st.size), 'cache-control': 'no-store' });
      ctx.res.end();
      return;
    }
    ctx.res.writeHead(200, { 'content-type': ctype, 'content-length': String(st.size), 'cache-control': 'no-store' });
    ctx.res.end(readFileSync(abs));
  };

  /**
   * 取消核心：HTTP `:cancel` 与 A2A `CancelTask` 共用。
   * - `not_found`：跨租户/不存在/本进程未跟踪（对网关统一按 -32001 处理）
   * - `terminal`：已终态（HTTP 幂等 200；A2A 按规范回 TaskNotCancelableError）
   * - `not_owned`：不是本地通道（控制面/网关）下发的，无权替平台做决定
   * - `cancelled`：已向 supervisor 发取消（SIGTERM → 2s → SIGKILL），终态经 Emitter 回传
   */
  const cancelTaskCore = (id: string, tenantId: string): 'not_found' | 'terminal' | 'not_owned' | 'cancelled' => {
    const rec = records.get(id);
    if (!rec || (rec.tenantId ?? DEFAULT_TENANT) !== tenantId) return 'not_found';
    if (rec.state === 'success' || rec.state === 'failed' || rec.state === 'cancelled' || rec.state === 'timeout') {
      return 'terminal';
    }
    if (!rec.handle) return 'not_owned';
    rec.handle.cancel();
    return 'cancelled';
  };

  const handleCancel = (ctx: RouteContext, id: string): void => {
    const rec = visibleRecord(ctx, id);
    if (!rec) {
      problem(ctx.res, 404, 'internal', `未跟踪的任务：${id}`);
      return;
    }
    // 幂等：已终态再取消不报错
    if (rec.state === 'success' || rec.state === 'failed' || rec.state === 'cancelled' || rec.state === 'timeout') {
      json(ctx.res, 200, { ...view(rec), alreadySettled: true });
      return;
    }
    if (!rec.handle) {
      // 平台下发的任务由平台会话持有句柄：控制面只能看，不能替平台做决定
      problem(ctx.res, 409, 'cwd_not_allowed', `任务 ${id} 不是由控制面下发，无法从此通道取消`);
      return;
    }
    // 真正的取消走 supervisor（SIGTERM → 2s → SIGKILL）；终态由它经 Emitter 回传，不在这里代发
    cancelTaskCore(id, tenantOf(ctx));
    json(ctx.res, 200, view(rec));
  };

  const handleSessions = (ctx: RouteContext): void => {
    if (!authorize(ctx, SESSION_READ)) return;
    const limitRaw = Number(ctx.url.searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 50;
    json(ctx.res, 200, {
      sessions: deps.store.listSessions(ctx.tenantId).slice(-limit).map((session) => {
        const window = deps.store.eventWindow(session.sessionId, ctx.tenantId);
        return { ...session, ...window };
      }),
    });
  };

  /** 只读 scope：会话侧统一按「窄 scope 优先、旧 scope 兼容」判定 */
  const SESSION_READ: readonly ServiceScope[] = ['session:read', 'task:read'];

  /** 交互记录对外视图：Form 答案只留字段名（本来就只存字段名），不额外暴露 payload 内部结构 */
  const viewInteraction = (rec: {
    sessionId: string;
    requestId: string;
    turnId?: string;
    kind: string;
    state: string;
    payload: unknown;
    expiresAt?: string;
    responseId?: string;
    resultSeq?: number;
    resultPayload?: unknown;
    createdAt: string;
  }): Record<string, unknown> => ({
    taskId: rec.sessionId,
    requestId: rec.requestId,
    kind: rec.kind,
    state: rec.state,
    payload: rec.payload,
    ...(rec.turnId ? { turnId: rec.turnId } : {}),
    ...(rec.expiresAt ? { expiresAt: rec.expiresAt } : {}),
    ...(rec.responseId ? { responseId: rec.responseId } : {}),
    ...(rec.resultSeq !== undefined ? { resultSeq: rec.resultSeq } : {}),
    ...(rec.resultPayload !== undefined ? { resultPayload: rec.resultPayload } : {}),
    createdAt: rec.createdAt,
  });

  /**
   * `GET /v1/interactions`：有界列出交互（缺省全部状态，最常用的是 `state=pending`）。
   * 只读 —— 回答问题的写入口是下面那条 `:respond`。
   */
  const handleInteractions = (ctx: RouteContext): void => {
    if (!authorize(ctx, SESSION_READ)) return;
    const STATES: InteractionState[] = [
      'pending',
      'submitting',
      'accepted',
      'declined',
      'cancelled',
      'expired',
      'failed',
    ];
    const stateRaw = ctx.url.searchParams.get('state');
    if (stateRaw && !STATES.includes(stateRaw as InteractionState)) {
      problem(ctx.res, 400, 'protocol_incompatible', `state 非法：${stateRaw}`);
      return;
    }
    const taskId = ctx.url.searchParams.get('taskId') ?? undefined;
    const limitRaw = Number(ctx.url.searchParams.get('limit') ?? '50');
    const rows = deps.store.queryInteractions({
      tenantId: ctx.tenantId,
      ...(taskId ? { sessionId: taskId } : {}),
      ...(stateRaw ? { state: stateRaw as InteractionState } : {}),
      limit: Number.isFinite(limitRaw) ? limitRaw : 50,
    });
    json(ctx.res, 200, { interactions: rows.map(viewInteraction) });
  };

  /** `GET /v1/interactions/{requestId}`：单条快照（pending 的请求 + 已结算的结果） */
  const handleInteraction = (ctx: RouteContext, requestId: string): void => {
    if (!authorize(ctx, SESSION_READ)) return;
    const rec = deps.store.findInteractionByRequestId(requestId, ctx.tenantId);
    if (!rec) {
      problem(ctx.res, 404, 'internal', `未找到交互：${requestId}`);
      return;
    }
    json(ctx.res, 200, { interaction: viewInteraction(rec) });
  };

  /**
   * `POST /v1/interactions/{requestId}:respond`：HTTP 侧回答问题。
   *
   * 鉴权分两层，都不可省：本函数按交互种类要 `task:approve`（permission）或 `task:respond`
   * （form / auth-url）；随后 dispatch 内部再按同一规则复核一次 —— 两条通道共用一套判定，
   * 不能因为“从 HTTP 来的”就放宽。
   */
  const handleInteractionRespond = async (ctx: RouteContext, requestId: string): Promise<void> => {
    const rec = deps.store.findInteractionByRequestId(requestId, ctx.tenantId);
    if (!rec) {
      problem(ctx.res, 404, 'internal', `未找到交互：${requestId}`);
      return;
    }
    const respond = deps.respondInteraction;
    if (!respond) {
      problem(ctx.res, 501, 'internal', '当前进程未启用交互响应通道（只读模式）');
      return;
    }
    if (!authorize(ctx, rec.kind === 'permission' ? 'task:approve' : 'task:respond')) return;

    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const state = body['state'];
    if (state !== 'accepted' && state !== 'declined' && state !== 'cancelled') {
      problem(ctx.res, 400, 'protocol_incompatible', 'state 必须是 accepted/declined/cancelled');
      return;
    }
    const given =
      typeof body['responseId'] === 'string' && body['responseId'].trim()
        ? body['responseId'].trim()
        : undefined;
    const responseId = given ?? `rs_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const payload =
      typeof body['payload'] === 'object' && body['payload'] !== null
        ? (body['payload'] as Record<string, unknown>)
        : undefined;
    const header = ctx.req.headers['authorization'];
    const raw = Array.isArray(header) ? header[0] : header;
    const token = raw?.startsWith('Bearer ') ? raw.slice(7).trim() : undefined;

    const outcome = await respond({
      type: 'task_interaction_response',
      taskId: rec.sessionId,
      requestId,
      responseId,
      tenantId: rec.tenantId,
      state,
      ...(payload ? { payload } : {}),
      ...(token ? { serviceToken: token } : {}),
    });
    if (!outcome.ok) {
      // 受控错误码只有 18 个（WS 与 HTTP 共用），交互侧的细分失败必须映射进来，
      // 不能为了「好看的错误名」往协议里塞新码。
      const reason = outcome.errorCode ?? 'internal';
      const mapped =
        reason === 'interaction_not_found'
          ? { status: 404, code: 'internal' as BridgeErrorCode }
          : reason === 'interaction_already_resolved'
            ? { status: 409, code: 'protocol_incompatible' as BridgeErrorCode }
          : reason === 'interaction_expired'
            ? { status: 410, code: 'timeout' as BridgeErrorCode }
            : reason === 'interaction_delivery_unknown'
              ? { status: 500, code: 'interaction_delivery_unknown' as BridgeErrorCode }
              : reason === 'insufficient_scope' ||
                  reason === 'unauthorized' ||
                  reason === 'invalid_token' ||
                  reason === 'token_expired'
                ? { status: 403, code: reason as BridgeErrorCode }
                : isBridgeErrorCode(reason)
                  ? { status: 400, code: reason as BridgeErrorCode }
                  : { status: 400, code: 'protocol_incompatible' as BridgeErrorCode };
      problem(ctx.res, mapped.status, mapped.code, `交互响应失败：${reason}`);
      return;
    }
    json(ctx.res, 200, {
      taskId: rec.sessionId,
      requestId,
      state: outcome.state,
      ...(outcome.responseId ? { responseId: outcome.responseId } : {}),
      ...(outcome.resultSeq !== undefined ? { resultSeq: outcome.resultSeq } : {}),
    });
  };

  const handleArtifactDownload = (ctx: RouteContext, sessionId: string, artifactId: string): void => {
    if (!authorize(ctx, 'task:read')) return;
    const found = artifactsOf(ctx).artifactPath(sessionId, artifactId);
    if (!found) {
      problem(ctx.res, 404, 'internal', `未找到附件：${artifactId}`);
      return;
    }
    // 隔离拦截（add-artifact-quarantine）：423 Locked——资源存在但被锁，语义正对
    if (found.artifact.quarantineReason) {
      problem(ctx.res, 423, 'artifact_quarantined', `附件被扫描隔离：${found.artifact.quarantineReason}`);
      return;
    }
    ctx.res.writeHead(200, {
      'content-type': found.artifact.mimeType || 'application/octet-stream',
      'content-length': String(found.artifact.size),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(found.artifact.name)}`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    const stream = createReadStream(found.path);
    stream.on('error', () => {
      try {
        ctx.res.destroy();
      } catch {
        /* closed */
      }
    });
    stream.pipe(ctx.res);
  };

  const handleArtifactsGc = (ctx: RouteContext): void => {
    if (!authorize(ctx, 'task:cancel')) return;
    const body = (ctx.body ?? {}) as { ttlDays?: unknown; dryRun?: unknown; mode?: unknown };
    const mode = body.mode === undefined ? 'ttl' : body.mode;
    if (mode !== 'ttl' && mode !== 'orphans') {
      problem(ctx.res, 400, 'cwd_not_allowed', `mode 必须是 'ttl' 或 'orphans'`);
      return;
    }
    const dryRun = body.dryRun === true;
    if (mode === 'orphans') {
      // 孤儿扫描（fix-artifact-refcount）：按盘对账回收无引用文件——存量泄漏的唯一恢复通道
      const result = artifactsOf(ctx).cleanupOrphans({ dryRun });
      json(ctx.res, 200, { mode, dryRun, ...result });
      return;
    }
    const ttlDays = typeof body.ttlDays === 'number' ? Math.floor(body.ttlDays) : 30;
    if (!Number.isFinite(ttlDays) || ttlDays <= 0) {
      problem(ctx.res, 400, 'cwd_not_allowed', 'ttlDays 必须是正整数');
      return;
    }
    const result = artifactsOf(ctx).cleanupArtifacts({
      olderThanMs: ttlDays * 24 * 60 * 60 * 1000,
      dryRun,
    });
    json(ctx.res, 200, { ttlDays, dryRun, ...result });
  };

  const handleSessionSnapshot = (ctx: RouteContext, id: string): void => {
    if (!authorize(ctx, SESSION_READ)) return;
    try {
      const afterRaw = Number(ctx.url.searchParams.get('afterEventSeq') ?? '0');
      const limitRaw = Number(ctx.url.searchParams.get('limit') ?? '200');
      const snapshot = deps.store.snapshot(id, {
        afterEventSeq: Number.isFinite(afterRaw) ? Math.max(0, Math.floor(afterRaw)) : 0,
        limit: Number.isFinite(limitRaw) ? Math.min(1000, Math.max(1, Math.floor(limitRaw))) : 200,
        tenantId: ctx.tenantId,
      });
      const partial = deps.partialMessages?.(id) ?? [];
      json(ctx.res, 200, { ...snapshot, ...(partial.length ? { partialMessages: partial } : {}) });
    } catch {
      problem(ctx.res, 404, 'internal', `未找到会话：${id}`);
    }
  };

  /**
   * 会话 SSE：先回放 SQLite 历史（afterEventSeq 之后），再接实时上行。
   * event: snapshot / event / wire / heartbeat / done
   */
  const handleSessionEvents = (ctx: RouteContext, id: string): void => {
    if (!authorize(ctx, SESSION_READ)) return;
    let snapshot: ReturnType<SessionStore['snapshot']>;
    try {
      snapshot = deps.store.snapshot(id, { afterEventSeq: 0, limit: 1000, tenantId: ctx.tenantId });
    } catch {
      problem(ctx.res, 404, 'internal', `未找到会话：${id}`);
      return;
    }
    const afterRaw = Number(ctx.url.searchParams.get('afterEventSeq') ?? '0');
    const after = Number.isFinite(afterRaw) ? Math.max(0, Math.floor(afterRaw)) : 0;
    ctx.res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const writeEvent = (event: string, data: unknown): void => {
      try {
        ctx.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* 客户端已断开 */
      }
    };
    writeEvent('snapshot', {
      session: snapshot.session,
      oldestEventSeq: snapshot.oldestEventSeq,
      latestEventSeq: snapshot.latestEventSeq,
      // 首帧就是「现在的样子」，半截文本正是它比事件回放多出来的那点信息
      partialMessages: deps.partialMessages?.(id) ?? [],
    });

    // 慢消费者断线后可能落后 >1000 条；分批按 eventSeq 追平，避免一次性截断造成缺口。
    let lastSeq = after;
    for (;;) {
      const replay = deps.store.listEvents(id, {
        afterEventSeq: lastSeq,
        limit: 1000,
        tenantId: ctx.tenantId,
      });
      for (const item of replay) {
        writeEvent('event', {
          eventSeq: item.eventSeq,
          type: item.type,
          payload: item.payload,
          createdAt: item.createdAt,
        });
      }
      if (replay.length < 1000) break;
      const next = replay.at(-1)?.eventSeq;
      if (next === undefined || next <= lastSeq) break;
      lastSeq = next;
    }
    if (snapshot.session.status !== 'running') {
      writeEvent('done', { taskId: id, status: snapshot.session.status });
      ctx.res.end();
      return;
    }

    let closed = false;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      off();
      clearInterval(heartbeat);
      try {
        ctx.res.end();
      } catch {
        /* already ended */
      }
    };
    const send = (upstream: Upstream): void => {
      if (closed) return;
      const raw = upstream as ClientMessage & { specversion?: string; data?: ClientMessage };
      const msg = raw.specversion && raw.data ? raw.data : raw;
      if (!('taskId' in msg) || msg.taskId !== id) return;
      const seq =
        'eventSeq' in msg && typeof msg.eventSeq === 'number' ? msg.eventSeq : undefined;
      if (seq !== undefined && seq <= lastSeq) return;
      if (seq !== undefined) lastSeq = seq;
      writeEvent('wire', msg);
      const current = deps.store.getSession(id, ctx.tenantId);
      if (!current || current.status !== 'running') {
        writeEvent('done', { taskId: id, status: current?.status ?? 'unknown' });
        cleanup();
      }
    };
    const off = deps.emitter.subscribe(send);
    const heartbeat = setInterval(() => writeEvent('heartbeat', { at: Date.now() }), 15_000);
    heartbeat.unref?.();
    ctx.req.on('close', cleanup);
    ctx.res.on('close', cleanup);
  };

  /** SSE：晚订阅先从环形缓冲补发，再接实时事件 */
  const handleEvents = (ctx: RouteContext, id: string): void => {
    if (!visibleRecord(ctx, id) && !visibleRegistry(ctx, id)) {
      problem(ctx.res, 404, 'internal', `未跟踪的任务：${id}`);
      return;
    }
    ctx.res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    ctx.res.write(`event: hello\ndata: ${JSON.stringify({ taskId: id })}\n\n`);

    const send = (msg: Upstream): void => {
      const m = msg as ClientMessage;
      const belongs =
        (m.type === 'task_log' || m.type === 'task_status' || m.type === 'task_step') &&
        'taskId' in m &&
        m.taskId === id;
      if (!belongs) return;
      try {
        ctx.res.write(`data: ${JSON.stringify(m)}\n\n`);
      } catch {
        /* 客户端已断开 */
      }
    };
    // 补发：只补本任务的近期事件
    for (const m of deps.emitter.recent(256)) send(m);
    const off = deps.emitter.subscribe(send);
    const bye = (): void => {
      off();
      try {
        ctx.res.end();
      } catch {
        /* 已结束 */
      }
    };
    ctx.req.on('close', bye);
    ctx.res.on('close', bye);
  };

  // ---------- 分发 ----------

  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        if (!isLoopback(req.socket.remoteAddress)) {
          // 绑回环后理论不可能命中；留作纵深防御（例如被端口转发）
          problem(res, 403, 'cwd_not_allowed', '控制面只接受回环来源');
          return;
        }
        const host = req.headers['host'] ?? '127.0.0.1';
        const url = new URL(req.url ?? '/', `http://${host}`);
        const path = url.pathname;

        const raw = ['POST', 'PUT', 'PATCH'].includes(req.method ?? 'GET') ? await readBody(req) : '';
        let body: unknown = undefined;
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            problem(res, 400, 'protocol_incompatible', '请求体不是合法 JSON');
            return;
          }
        }
        const ctx: RouteContext = { req, res, url, body };

        if (path !== '/v1/health' && deps.jwt) {
          const header = req.headers['authorization'];
          const raw = Array.isArray(header) ? header[0] : header;
          const bearer = raw?.startsWith('Bearer ') ? raw.slice(7).trim() : undefined;
          if (bearer && bearer.split('.').length === 3) {
            try {
              ctx.principal = await deps.jwt.verify(bearer);
            } catch (error) {
              problem(res, 401, 'invalid_token', `JWT 校验失败：${(error as Error).message}`);
              return;
            }
            ctx.tenantId = ctx.principal.tenantId ?? DEFAULT_TENANT;
          }
        }

        if (path === '/v1/health') return handleHealth(ctx);

        // A2A / ACP 网关（默认关闭）：未启用时这些路径落到底部 404 —— 不暴露存在性。
        // agent card 免鉴权（静态描述，无任务数据，与面板页壳同口径）；/a2a、/acp 逐方法鉴权。
        if (gateway) {
          if (path === '/.well-known/agent-card.json' && gatewayA2aEnabled) {
            gateway.agentCard(ctx);
            return;
          }
          if (path === '/a2a' && req.method === 'POST' && gatewayA2aEnabled) {
            gateway.a2a(ctx, (scope) => authorize(ctx, scope));
            return;
          }
          if (path === '/acp' && req.method === 'POST' && gatewayAcpEnabled) {
            gateway.acp(ctx, (scope) => authorize(ctx, scope));
            return;
          }
        }

        if (path === '/v1/whoami' && req.method === 'GET') {
          if (!authorize(ctx, 'device:read')) return;
          json(res, 200, {
            authenticated: true,
            principal: ctx.principal
              ? {
                  subject: ctx.principal.subject,
                  tenantId: ctx.principal.tenantId,
                  scopes: ctx.principal.scopes,
                }
              : { service: true },
          });
          return;
        }
        if (path === '/v1/metrics' && req.method === 'GET') {
          if (!authorize(ctx, 'device:read')) return;
          return handleMetrics(ctx);
        }
        if (path === '/favicon.ico' && req.method === 'GET') {
          ctx.res.writeHead(204);
          ctx.res.end();
          return;
        }
        // Web 任务面板（C 批次）：页面壳免令牌（不含数据），数据仍走带鉴权的 /v1/* 端点
        if (path === '/' && req.method === 'GET') {
          ctx.res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          ctx.res.end(DASHBOARD_HTML);
          return;
        }
        if (path === '/sessions' && req.method === 'GET') {
          ctx.res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          ctx.res.end(SESSIONS_HTML);
          return;
        }
        // 面板聚合视图：任务注册表（与终端面板同源）+ 计数 + 容量
        if (path === '/v1/artifacts:gc' && req.method === 'POST') {
          return handleArtifactsGc(ctx);
        }
        if (path === '/v1/sessions' && req.method === 'GET') {
          return handleSessions(ctx);
        }
        // 交互（1.0）：HTTP 侧也能看与答，否则只做 HTTP 集成的调用方永远答不了权限确认
        if (path === '/v1/interactions' && req.method === 'GET') {
          return handleInteractions(ctx);
        }
        const interactionRespondMatch = /^\/v1\/interactions\/([^/:]+):respond$/.exec(path);
        if (interactionRespondMatch && req.method === 'POST') {
          return await handleInteractionRespond(ctx, decodeURIComponent(interactionRespondMatch[1] ?? ''));
        }
        const interactionMatch = /^\/v1\/interactions\/([^/:]+)$/.exec(path);
        if (interactionMatch && req.method === 'GET') {
          return handleInteraction(ctx, decodeURIComponent(interactionMatch[1] ?? ''));
        }
        const artifactMatch = /^\/v1\/sessions\/([^/]+)\/artifacts\/([^/]+)$/.exec(path);
        if (artifactMatch && req.method === 'GET') {
          return handleArtifactDownload(
            ctx,
            decodeURIComponent(artifactMatch[1] ?? ''),
            decodeURIComponent(artifactMatch[2] ?? ''),
          );
        }
        const sessionEventsMatch = /^\/v1\/sessions\/([^/]+)\/events$/.exec(path);
        if (sessionEventsMatch && req.method === 'GET') {
          return handleSessionEvents(ctx, decodeURIComponent(sessionEventsMatch[1] ?? ''));
        }
        const sessionMatch = /^\/v1\/sessions\/([^/]+)$/.exec(path);
        if (sessionMatch && req.method === 'GET') {
          return handleSessionSnapshot(ctx, decodeURIComponent(sessionMatch[1] ?? ''));
        }
        if (path === '/v1/board' && req.method === 'GET') {
          if (!authorize(ctx, 'task:read')) return;
          const counts = deps.registry.counts(ctx.tenantId);
          json(ctx.res, 200, {
            counts,
            capacity: {
              running: counts.running,
              queued: counts.queued,
              maxTasks: deps.defaults.maxConcurrent,
              maxQueued: deps.defaults.maxQueued,
            },
            tasks: deps.registry.list(ctx.tenantId),
          });
          return;
        }
        if (path === '/v1/capabilities') {
          if (!authorize(ctx, 'device:read')) return;
          return handleCapabilities(ctx);
        }
        if (path === '/v1/agents') {
          if (!authorize(ctx, 'device:read')) return;
          return await handleAgents(ctx);
        }
        if (path === '/v1/agents:scan') {
          if (!authorize(ctx, 'device:read')) return;
          return await handleAgents(ctx);
        }
        if (path === '/v1/tasks' && req.method === 'GET') {
          if (!authorize(ctx, 'task:read')) return;
          return handleListTasks(ctx);
        }
        if (path === '/v1/tasks' && req.method === 'POST') {
          if (!authorize(ctx, 'task:create')) return;
          return handleCreateTask(ctx);
        }
        // id 不含 `/` 与 `:`：否则 `:cancel` 会被贪婪的 id 部分吃掉
        const m = path.match(/^\/v1\/tasks\/([^/:]+)(:cancel|\/events|\/diff|\/steps|\/file)?$/);
        if (m) {
          const id = decodeURIComponent(m[1] as string);
          const suffix = m[2] ?? '';
          if (suffix === '/events') {
            if (!authorize(ctx, 'task:read')) return;
            return handleEvents(ctx, id);
          }
          if (suffix === '/steps') {
            if (!authorize(ctx, 'task:read')) return;
            return handleSteps(ctx, id);
          }
          if (suffix === '/file') {
            if (!authorize(ctx, 'task:read')) return;
            return handleFilePreview(ctx, id);
          }
          if (suffix === ':cancel' && req.method === 'POST') {
            if (!authorize(ctx, 'task:cancel')) return;
            return handleCancel(ctx, id);
          }
          if (suffix === '/diff') {
            if (!authorize(ctx, 'task:read')) return;
            return handleDiff(ctx, id);
          }
          if (!suffix && req.method === 'GET') {
            if (!authorize(ctx, 'task:read')) return;
            return handleGetTask(ctx, id);
          }
        }
        problem(res, 404, 'protocol_incompatible', `未知端点：${req.method} ${path}`);
      } catch (e) {
        deps.log('error', `[control-plane] ${(e as Error).message}`);
        if (!res.headersSent) problem(res, 500, 'internal', (e as Error).message);
      }
    })();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(settings.port, settings.host, () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : settings.port;
      actualBaseUrl = `http://${settings.host}:${port}`;
      deps.log('info', `[control-plane] 回环控制面已启动 http://${settings.host}:${port}`);
      if (gateway) {
        const surfaces = [
          ...(gatewayA2aEnabled ? ['POST /a2a（agent card 见 /.well-known/agent-card.json）'] : []),
          ...(gatewayAcpEnabled ? ['POST /acp（ACP v1 over HTTP）'] : []),
        ];
        if (surfaces.length) deps.log('info', `[control-plane] 网关已启用：${surfaces.join('，')} @ ${actualBaseUrl}`);
      }
      resolve({
        port,
        url: `http://${settings.host}:${port}`,
        close: () => {
          unsubscribe();
          server.close();
        },
      });
    });
  });
}
