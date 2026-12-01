/**
 * 本地回环控制面（扩展能力）
 *
 * 取证重点不是"能起服务"，而是那几条**安全红线**真的生效：
 * 默认关闭、只绑回环、不带令牌 401、scope 不足 403、绝不返回 CORS 头、幂等键不重复跑任务。
 */

import { createSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { JwtVerifier } from '../src/infra/jwt.js';
import { request as httpRequest } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Emitter } from '../src/core/emitter.js';
import { SessionStore } from '../src/core/session-store.js';
import { PartialMessageTracker } from '../src/core/partial-messages.js';
import { ArtifactTransferManager } from '../src/core/artifact-transfer.js';
import { TaskRegistry } from '../src/app/task-registry.js';
import { startControlPlane, type ControlPlaneDeps } from '../src/transport/control-plane.js';
import type { RunTaskRequest, TaskFinishInfo, TaskHandle, TaskHooks } from '../src/core/task-supervisor.js';

interface Res {
  status: number;
  headers: Record<string, string | undefined>;
  body: string;
  json: <T = unknown>() => T;
}

function call(port: number, method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | undefined>,
            body,
            json: <T,>() => JSON.parse(body) as T,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function makeDeps(overrides: Partial<ControlPlaneDeps> = {}): ControlPlaneDeps {
  const emitter = new Emitter({ sink: () => undefined, ringSize: 64 });
  const store = new SessionStore(':memory:');
  return {
    emitter,
    registry: new TaskRegistry(),
    store,
    artifacts: new ArtifactTransferManager({
      store,
      rootDir: join(tmpdir(), 'agent-bridge-control-plane-artifacts'),
      emit: () => undefined,
      limits: { maxArtifactBytes: 0, maxTotalBytes: 0 },
    }),
    artifactsForTenant: (tenantId) =>
      new ArtifactTransferManager({
        store,
        rootDir: join(tmpdir(), `agent-bridge-control-plane-artifacts-${tenantId}`),
        emit: () => undefined,
        tenantId,
        limits: { maxArtifactBytes: 0, maxTotalBytes: 0 },
      }),
    startTask: (req: RunTaskRequest, hooks: TaskHooks): TaskHandle => {
      // 立即成功：测试关心的是 HTTP 层契约，不是真跑 CLI
      hooks.onStatus('success', { exitCode: 0 } satisfies TaskFinishInfo);
      void req;
      return { taskId: req.taskId, cancel: () => undefined, done: Promise.resolve('success' as const) };
    },
    scan: async () => [],
    log: () => undefined,
    capabilities: ['diff', 'queue'],
    version: '0.0.0-test',
    defaults: { maxConcurrent: 1, maxQueued: 1, diffMaxBytes: 1024, captureDiffByDefault: false },
    ...overrides,
  };
}

function jwtFixture() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const sign = (payload: Record<string, unknown>) => {
    const header = { alg: 'RS256', typ: 'JWT', kid: 'k1' };
    const input = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(
      JSON.stringify(payload),
    ).toString('base64url')}`;
    const sig = createSign('sha256').update(input).sign(privateKey);
    return `${input}.${sig.toString('base64url')}`;
  };
  const verifier = new JwtVerifier({ jwks: { keys: [{ ...jwk, kid: 'k1', alg: 'RS256' }] } });
  return { sign, verifier };
}

const started: Array<{ close: () => void }> = [];

async function start(deps: Partial<ControlPlaneDeps> = {}, port = 0) {
  const plane = await startControlPlane(
    { enabled: true, host: '127.0.0.1', port, requireToken: true },
    makeDeps(deps),
  );
  started.push(plane);
  return plane;
}

describe('本地回环控制面', () => {
  it('默认关闭：enabled=false 直接拒绝启动（不监听任何端口）', async () => {
    await expect(
      startControlPlane({ enabled: false, host: '127.0.0.1', port: 0 }, makeDeps()),
    ).rejects.toThrow(/未启用/);
  });

  it('/v1/health 免鉴权，且不返回任何 CORS 头', async () => {
    const plane = await start();
    const res = await call(plane.port, 'GET', '/v1/health');
    expect(res.status).toBe(200);
    expect(res.json<{ status: string }>().status).toBe('ok');
    // 关键红线：浏览器脚本不得静默调用本机端口
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    plane.close();
  });

  it('/v1/health 队列无容量时 ready=false', async () => {
    const plane = await start({
      defaults: {
        maxConcurrent: 1,
        maxQueued: 0,
        diffMaxBytes: 1024,
        captureDiffByDefault: false,
      },
    });
    const res = await call(plane.port, 'GET', '/v1/health');
    expect(res.status).toBe(200);
    expect(res.json<{ ready: boolean }>().ready).toBe(false);
    plane.close();
  });

  it('/v1/health 默认不跑整库自检；?integrity=quick 才带上 db 字段', async () => {
    const plane = await start();
    const plain = await call(plane.port, 'GET', '/v1/health');
    // 自检要读整库，不能挂在 CI 反复轮询的默认路径上
    expect(plain.json<{ db?: unknown }>().db).toBeUndefined();
    const deep = await call(plane.port, 'GET', '/v1/health?integrity=quick');
    expect(deep.json<{ db: { ok: boolean } }>().db).toEqual({ ok: true });
    plane.close();
  });

  it('/v1/metrics 需要鉴权并输出 Prometheus 文本', async () => {
    const plane = await start({
      verify: (token) =>
        token ? { ok: true } : { ok: false, reason: 'missing', message: '需要令牌' },
    });
    const denied = await call(plane.port, 'GET', '/v1/metrics');
    expect(denied.status).toBe(401);
    const res = await call(plane.port, 'GET', '/v1/metrics', {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain('agent_bridge_up 1');
    expect(res.body).toContain('agent_bridge_tasks_running');
    expect(res.body).toContain('agent_bridge_sessions_total');
    plane.close();
  });

  it('JWT principal 可访问 whoami，非默认租户拒绝', async () => {
    const { sign, verifier } = jwtFixture();
    const plane = await start({ jwt: verifier });
    const now = Math.floor(Date.now() / 1000);
    const token = sign({
      sub: 'user-1',
      tenant_id: 'default',
      scope: 'device:read',
      exp: now + 3600,
    });
    const ok = await call(plane.port, 'GET', '/v1/whoami', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(ok.status).toBe(200);
    expect(ok.json<{ principal: { subject: string } }>().principal.subject).toBe('user-1');

    const otherTenant = sign({
      sub: 'user-2',
      tenant_id: 'tenant_b',
      scope: 'device:read',
      exp: now + 3600,
    });
    const otherWho = await call(plane.port, 'GET', '/v1/whoami', {
      headers: { authorization: `Bearer ${otherTenant}` },
    });
    expect(otherWho.status).toBe(200);
    expect(otherWho.json<{ principal: { tenantId: string } }>().principal.tenantId).toBe('tenant_b');
    const denied = await call(plane.port, 'GET', '/v1/tasks', {
      headers: { authorization: `Bearer ${otherTenant}` },
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toContain('insufficient_scope');

    const noScope = sign({ sub: 'user-3', tenant_id: 'default', scope: 'task:read', exp: now + 3600 });
    const forbidden = await call(plane.port, 'GET', '/v1/whoami', {
      headers: { authorization: `Bearer ${noScope}` },
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body).toContain('insufficient_scope');
    plane.close();
  });

  it('JWT 看板按 tenant 过滤任务', async () => {
    const { sign, verifier } = jwtFixture();
    const registry = new TaskRegistry();
    registry.register('t_a', { agentType: 'codex', cwd: '/tmp', source: 'platform', tenantId: 'tenant_a' });
    registry.register('t_b', { agentType: 'codex', cwd: '/tmp', source: 'platform', tenantId: 'tenant_b' });
    const plane = await start({ registry, jwt: verifier });
    const now = Math.floor(Date.now() / 1000);
    const token = sign({ sub: 'u', tenant_id: 'tenant_b', scope: 'task:read', exp: now + 3600 });
    const res = await call(plane.port, 'GET', '/v1/board', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(
      res.json<{ tasks: { taskId: string }[] }>().tasks.map((task) => task.taskId),
    ).toEqual(['t_b']);
    plane.close();
  });

  it('JWT 任务按 tenant 隔离，跨租户读取/取消 404', async () => {
    const { sign, verifier } = jwtFixture();
    const plane = await start({ jwt: verifier });
    const now = Math.floor(Date.now() / 1000);
    const tokenB = sign({
      sub: 'u',
      tenant_id: 'tenant_b',
      scope: 'task:read task:create task:cancel',
      exp: now + 3600,
    });
    const tokenC = sign({
      sub: 'u',
      tenant_id: 'tenant_c',
      scope: 'task:read task:cancel',
      exp: now + 3600,
    });
    const tokenDefault = sign({
      sub: 'u',
      tenant_id: 'default',
      scope: 'task:read',
      exp: now + 3600,
    });
    const created = await call(plane.port, 'POST', '/v1/tasks', {
      headers: { authorization: `Bearer ${tokenB}` },
      body: { agentType: 'codex', cwd: '/tmp' },
    });
    expect(created.status).toBe(201);
    const taskId = created.json<{ taskId: string }>().taskId;

    const own = await call(plane.port, 'GET', `/v1/tasks/${taskId}`, {
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(own.status).toBe(200);
    const cross = await call(plane.port, 'GET', `/v1/tasks/${taskId}`, {
      headers: { authorization: `Bearer ${tokenC}` },
    });
    expect(cross.status).toBe(404);
    const cancelCross = await call(plane.port, 'POST', `/v1/tasks/${taskId}:cancel`, {
      headers: { authorization: `Bearer ${tokenC}` },
    });
    expect(cancelCross.status).toBe(404);

    const listB = await call(plane.port, 'GET', '/v1/tasks', {
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(listB.json<{ tasks: { taskId: string }[] }>().tasks.map((t) => t.taskId)).toContain(taskId);
    const listDefault = await call(plane.port, 'GET', '/v1/tasks', {
      headers: { authorization: `Bearer ${tokenDefault}` },
    });
    expect(listDefault.json<{ tasks: { taskId: string }[] }>().tasks.map((t) => t.taskId)).not.toContain(
      taskId,
    );
    plane.close();
  });

  it('cancel 是独立 scope：只有 task:read+task:create 不足以取消（403 insufficient_scope）', async () => {
    const { sign, verifier } = jwtFixture();
    const plane = await start({ jwt: verifier });
    const now = Math.floor(Date.now() / 1000);
    const tokenCreateOnly = sign({
      sub: 'u',
      tenant_id: 'tenant_d',
      scope: 'task:read task:create',
      exp: now + 3600,
    });
    const created = await call(plane.port, 'POST', '/v1/tasks', {
      headers: { authorization: `Bearer ${tokenCreateOnly}` },
      body: { agentType: 'codex', cwd: '/tmp' },
    });
    expect(created.status).toBe(201);
    const taskId = created.json<{ taskId: string }>().taskId;
    // create 能创建，但取消需要 task:cancel —— create 不隐含 cancel
    const cancelNoScope = await call(plane.port, 'POST', `/v1/tasks/${taskId}:cancel`, {
      headers: { authorization: `Bearer ${tokenCreateOnly}` },
    });
    expect(cancelNoScope.status).toBe(403);
    expect(cancelNoScope.json<{ code?: string }>().code).toBe('insufficient_scope');
    plane.close();
  });

  it('JWT 会话读取按 tenant 隔离，跨租户快照 404', async () => {
    const { sign, verifier } = jwtFixture();
    const store = new SessionStore(':memory:');
    store.createSession({ sessionId: 'bt_default', mode: 'task', agentType: 'codex', cwd: '/tmp' });
    store.createSession({
      sessionId: 'bt_b',
      mode: 'task',
      agentType: 'codex',
      cwd: '/tmp',
      tenantId: 'tenant_b',
    });
    const plane = await start({ store, jwt: verifier });
    const now = Math.floor(Date.now() / 1000);
    const token = (tenantId: string) =>
      sign({ sub: 'u', tenant_id: tenantId, scope: 'task:read', exp: now + 3600 });
    const b = await call(plane.port, 'GET', '/v1/sessions', {
      headers: { authorization: `Bearer ${token('tenant_b')}` },
    });
    expect(b.status).toBe(200);
    expect(b.json<{ sessions: { sessionId: string }[] }>().sessions.map((s) => s.sessionId)).toEqual([
      'bt_b',
    ]);
    const cross = await call(plane.port, 'GET', '/v1/sessions/bt_default', {
      headers: { authorization: `Bearer ${token('tenant_b')}` },
    });
    expect(cross.status).toBe(404);
    const own = await call(plane.port, 'GET', '/v1/sessions/bt_b', {
      headers: { authorization: `Bearer ${token('tenant_b')}` },
    });
    expect(own.status).toBe(200);
    plane.close();
  });

  it('无令牌访问受保护端点 → 401（RFC 9457 problem+json）', async () => {
    const plane = await start();
    const res = await call(plane.port, 'GET', '/v1/capabilities');
    expect(res.status).toBe(401);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json<{ code: string }>().code).toBe('unauthorized');
    plane.close();
  });

  it('scope 不足 → 403 insufficient_scope（有 task:read 还不够 task:create）', async () => {
    const plane = await start({ verify: () => ({ ok: false, reason: 'scope', message: '需要 scope: task:create' }) });
    const res = await call(plane.port, 'POST', '/v1/tasks', {
      body: { agentType: 'codex', cwd: process.cwd() },
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(res.status).toBe(403);
    expect(res.json<{ code: string }>().code).toBe('insufficient_scope');
    plane.close();
  });

  it('下发任务 → 201，且 Idempotency-Key 重复提交不重复跑', async () => {
    const plane = await start({ verify: () => ({ ok: true }) });
    const created = await call(plane.port, 'POST', '/v1/tasks', {
      body: { agentType: 'codex', cwd: process.cwd(), prompt: 'hi' },
      headers: { authorization: 'Bearer abs_x_y', 'idempotency-key': 'same-key' },
    });
    expect(created.status).toBe(201);
    const first = created.json<{ taskId: string; state: string }>();
    expect(first.state).toBe('success');

    const replay = await call(plane.port, 'POST', '/v1/tasks', {
      body: { agentType: 'codex', cwd: process.cwd(), prompt: 'hi' },
      headers: { authorization: 'Bearer abs_x_y', 'idempotency-key': 'same-key' },
    });
    expect(replay.status).toBe(200);
    const second = replay.json<{ taskId: string; idempotentReplay?: boolean }>();
    expect(second.taskId).toBe(first.taskId);
    expect(second.idempotentReplay).toBe(true);
    plane.close();
  });

  it('Idempotency-Key 在控制面重启后仍重放，异参 409 且不重复执行', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-bridge-http-idempotency-'));
    const store = new SessionStore(join(dir, 'state.db'));
    let executions = 0;
    const startTask = (req: RunTaskRequest, hooks: TaskHooks): TaskHandle => {
      executions += 1;
      hooks.onStatus('success', { exitCode: 0 });
      return { taskId: req.taskId, cancel: () => undefined, done: Promise.resolve('success' as const) };
    };
    try {
      const firstPlane = await start({ store, startTask, verify: () => ({ ok: true }) });
      const request = {
        body: { agentType: 'codex', cwd: process.cwd(), prompt: 'persist me' },
        headers: { authorization: 'Bearer abs_x_y', 'idempotency-key': 'restart-key' },
      };
      const created = await call(firstPlane.port, 'POST', '/v1/tasks', request);
      const taskId = created.json<{ taskId: string }>().taskId;
      firstPlane.close();

      const secondPlane = await start({ store, startTask, verify: () => ({ ok: true }) });
      const replay = await call(secondPlane.port, 'POST', '/v1/tasks', request);
      expect(replay.status).toBe(200);
      expect(replay.json<{ taskId: string; idempotentReplay: boolean; state: string }>()).toMatchObject({
        taskId,
        idempotentReplay: true,
        state: 'success',
      });
      const conflict = await call(secondPlane.port, 'POST', '/v1/tasks', {
        ...request,
        body: { ...request.body, prompt: 'changed' },
      });
      expect(conflict.status).toBe(409);
      expect(conflict.json<{ code: string }>().code).toBe('idempotency_conflict');
      expect(executions).toBe(1);
      secondPlane.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('GET /sessions 提供免令牌页面壳（数据仍需令牌）', async () => {
    const plane = await start();
    const res = await call(plane.port, 'GET', '/sessions');
    expect(res.status).toBe(200);
    expect(res.body).toContain('Sessions');
    expect(res.body).toContain('/v1/sessions');
    plane.close();
  });

  it('/v1/sessions 可列出持久会话并返回快照', async () => {
    const store = new SessionStore(':memory:');
    store.createSession({ sessionId: 'bt_persisted', mode: 'task', agentType: 'codex', cwd: process.cwd() });
    store.appendEvent({ sessionId: 'bt_persisted', type: 'task_status', payload: { status: 'running' } });
    const plane = await start({ store, verify: () => ({ ok: true }) });

    const list = await call(plane.port, 'GET', '/v1/sessions', {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(list.status).toBe(200);
    expect(list.json<{ sessions: { sessionId: string }[] }>().sessions[0]?.sessionId).toBe('bt_persisted');

    const snapshot = await call(plane.port, 'GET', '/v1/sessions/bt_persisted?afterEventSeq=0', {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(snapshot.status).toBe(200);
    expect(snapshot.json<{ events: unknown[] }>().events).toHaveLength(1);
    plane.close();
  });

  it('/v1/sessions/{id}/snapshot 带 half-finished 文本（与 WS 同源）', async () => {
    const store = new SessionStore(':memory:');
    store.createSession({ sessionId: 'bt_partial', mode: 'task', agentType: 'codex', cwd: process.cwd() });
    store.appendEvent({ sessionId: 'bt_partial', type: 'task_log', payload: { i: 1 } });
    const tracker = new PartialMessageTracker();
    tracker.append('bt_partial', '正在写第二段');
    const plane = await start({
      store,
      verify: () => ({ ok: true }),
      partialMessages: (taskId) => tracker.list(taskId),
    });

    const res = await call(plane.port, 'GET', '/v1/sessions/bt_partial?afterEventSeq=0', {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(res.status).toBe(200);
    const body = res.json<{ partialMessages?: { messageId: string; text: string }[] }>();
    expect(body.partialMessages?.[0]).toMatchObject({
      messageId: 'pm_bt_partial',
      text: '正在写第二段',
    });
    plane.close();
  });

  it('没注入半截消息读取时快照不带该字段（不假装空数组）', async () => {
    const store = new SessionStore(':memory:');
    store.createSession({ sessionId: 'bt_no_partial', mode: 'task', agentType: 'codex', cwd: process.cwd() });
    const plane = await start({ store, verify: () => ({ ok: true }) });
    const res = await call(plane.port, 'GET', '/v1/sessions/bt_no_partial?afterEventSeq=0', {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(res.status).toBe(200);
    expect(res.json<Record<string, unknown>>()).not.toHaveProperty('partialMessages');
    plane.close();
  });

  it('/v1/sessions/{id}/events 超过 1000 条仍能分批回放', async () => {
    const store = new SessionStore(':memory:');
    store.createSession({ sessionId: 'bt_sse_many', mode: 'task', agentType: 'codex', cwd: process.cwd() });
    for (let i = 0; i < 1005; i += 1) {
      store.appendEvent({ sessionId: 'bt_sse_many', type: 'task_log', payload: { i } });
    }
    store.closeSession('bt_sse_many', 'success');
    const plane = await start({ store, verify: () => ({ ok: true }) });
    const res = await call(plane.port, 'GET', '/v1/sessions/bt_sse_many/events?afterEventSeq=0', {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(res.status).toBe(200);
    expect((res.body.match(/event: event/g) ?? []).length).toBe(1005);
    expect(res.body).toContain('"eventSeq":1005');
    expect(res.body).toContain('event: done');

    const resumed = await call(plane.port, 'GET', '/v1/sessions/bt_sse_many/events?afterEventSeq=1000', {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect((resumed.body.match(/event: event/g) ?? []).length).toBe(5);
    expect(resumed.body).not.toContain('"eventSeq":1,');
    plane.close();
  });

  it('GET /v1/sessions/{id}/artifacts/{aid} 未找到返回 404', async () => {
    const plane = await start({ verify: () => ({ ok: true }) });
    const res = await call(plane.port, 'GET', '/v1/sessions/bt_x/artifacts/art_missing', {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(res.status).toBe(404);
    plane.close();
  });

  it('GET 被隔离的附件回 423 artifact_quarantined（资源在但被锁）', async () => {
    const store = new SessionStore(':memory:');
    store.createSession({ sessionId: 'bt_q_http', mode: 'task', agentType: 'codex', cwd: process.cwd() });
    const key = 'default/sha256/ab/abc';
    const root = join(tmpdir(), 'agent-bridge-control-plane-artifacts');
    mkdirSync(dirname(join(root, key)), { recursive: true });
    writeFileSync(join(root, key), 'dirty');
    store.putArtifact({
      tenantId: 'default',
      artifactId: 'art_quar_http',
      sessionId: 'bt_q_http',
      name: 'dirty.bin',
      mimeType: 'application/octet-stream',
      size: 5,
      sha256: 'a'.repeat(64),
      kind: 'attachment',
      storageKey: key,
      quarantineReason: 'EICAR FOUND',
    });
    const manager = new ArtifactTransferManager({
      store,
      rootDir: root,
      emit: () => undefined,
      limits: { maxArtifactBytes: 0, maxTotalBytes: 0 },
    });
    const plane = await start({
      store,
      verify: () => ({ ok: true }),
      // makeDeps 预建的 manager/artifactsForTenant 绑的是它自己的 :memory: store；
      // artifactsOf 优先取 artifactsForTenant——两个都要换成同一 store 的实例
      artifacts: manager,
      artifactsForTenant: () => manager,
    });
    const res = await call(plane.port, 'GET', '/v1/sessions/bt_q_http/artifacts/art_quar_http', {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(res.status).toBe(423);
    expect(res.json<{ code: string }>().code).toBe('artifact_quarantined');
    plane.close();
  });

  it('/v1/sessions/{id}/events 回放历史并在终态结束', async () => {
    const store = new SessionStore(':memory:');
    store.createSession({ sessionId: 'bt_sse', mode: 'task', agentType: 'codex', cwd: process.cwd() });
    store.appendEvent({ sessionId: 'bt_sse', type: 'task_message', payload: { text: 'hello' } });
    store.closeSession('bt_sse', 'success');
    const plane = await start({ store, verify: () => ({ ok: true }) });
    const res = await call(plane.port, 'GET', '/v1/sessions/bt_sse/events', {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain('event: snapshot');
    expect(res.body).toContain('event: event');
    expect(res.body).toContain('event: done');
    expect(res.body).toContain('"eventSeq":1');
    plane.close();
  });

  it('POST /v1/artifacts:gc 执行 TTL 清理（默认 dryRun 可显式）', async () => {
    const plane = await start({ verify: () => ({ ok: true }) });
    const res = await call(plane.port, 'POST', '/v1/artifacts:gc', {
      body: { ttlDays: 30, dryRun: true },
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ ttlDays: 30, dryRun: true, scanned: 0, deleted: 0 });
    plane.close();
  });

  it('POST /v1/artifacts:gc {mode:"orphans"} 按盘对账回收无引用文件；非法 mode 400', async () => {
    const store = new SessionStore(':memory:');
    store.createSession({ sessionId: 'bt_gc_orphan', mode: 'task', agentType: 'codex', cwd: process.cwd() });
    const root = mkdtempSync(join(tmpdir(), 'agent-bridge-gc-orphans-'));
    // 盘上两份：一份有行引用（幸存）、一份无引用（孤儿，回收）
    const liveKey = 'default/sha256/aa/' + 'a'.repeat(64);
    const orphanKey = 'default/sha256/bb/' + 'b'.repeat(64);
    for (const key of [liveKey, orphanKey]) {
      mkdirSync(dirname(join(root, key)), { recursive: true });
      writeFileSync(join(root, key), 'x');
    }
    store.putArtifact({
      tenantId: 'default',
      artifactId: 'art_gc_live',
      sessionId: 'bt_gc_orphan',
      name: 'live.bin',
      mimeType: 'application/octet-stream',
      size: 1,
      sha256: 'c'.repeat(64),
      kind: 'attachment',
      storageKey: liveKey,
    });
    const manager = new ArtifactTransferManager({
      store,
      rootDir: root,
      emit: () => undefined,
      limits: { maxArtifactBytes: 0, maxTotalBytes: 0 },
    });
    const plane = await start({
      store,
      verify: () => ({ ok: true }),
      artifacts: manager,
      artifactsForTenant: () => manager,
    });

    const res = await call(plane.port, 'POST', '/v1/artifacts:gc', {
      body: { mode: 'orphans' },
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ mode: 'orphans', scanned: 2, filesRemoved: 1 });
    expect(existsSync(join(root, orphanKey))).toBe(false);
    expect(existsSync(join(root, liveKey))).toBe(true); // 被引用文件幸存

    const bad = await call(plane.port, 'POST', '/v1/artifacts:gc', {
      body: { mode: 'nope' },
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(bad.status).toBe(400);

    // 缺省（不带 mode）= ttl 行为不变
    const legacy = await call(plane.port, 'POST', '/v1/artifacts:gc', {
      body: { ttlDays: 30, dryRun: true },
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(legacy.status).toBe(200);
    expect(legacy.json()).toMatchObject({ ttlDays: 30, scanned: 1, deleted: 0 });
    plane.close();
  });

  it('缺 agentType/cwd → 400；未知端点 → 404', async () => {
    const plane = await start({ verify: () => ({ ok: true }) });
    const bad = await call(plane.port, 'POST', '/v1/tasks', {
      body: { agentType: 'codex' },
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(bad.status).toBe(400);
    const missing = await call(plane.port, 'GET', '/v1/nope');
    expect(missing.status).toBe(404);
    plane.close();
  });

  it('任务台账与 diff 端点可查，句柄不进 JSON', async () => {
    const plane = await start({ verify: () => ({ ok: true }) });
    const created = await call(plane.port, 'POST', '/v1/tasks', {
      body: { agentType: 'codex', cwd: process.cwd() },
      headers: { authorization: 'Bearer abs_x_y' },
    });
    const { taskId } = created.json<{ taskId: string }>();

    const list = await call(plane.port, 'GET', '/v1/tasks', { headers: { authorization: 'Bearer abs_x_y' } });
    expect(list.json<{ tasks: Array<{ taskId: string }> }>().tasks.map((t) => t.taskId)).toContain(taskId);

    const one = await call(plane.port, 'GET', `/v1/tasks/${taskId}`, { headers: { authorization: 'Bearer abs_x_y' } });
    expect(one.status).toBe(200);
    expect(one.body).not.toContain('"handle"');

    const diff = await call(plane.port, 'GET', `/v1/tasks/${taskId}/diff`, { headers: { authorization: 'Bearer abs_x_y' } });
    expect(diff.json<{ changedFiles: string[] }>().changedFiles).toEqual([]);
    plane.close();
  });

  it('已终态再取消 → 200 alreadySettled（幂等，不报错）', async () => {
    const plane = await start({ verify: () => ({ ok: true }) });
    const created = await call(plane.port, 'POST', '/v1/tasks', {
      body: { agentType: 'codex', cwd: process.cwd() },
      headers: { authorization: 'Bearer abs_x_y' },
    });
    const { taskId } = created.json<{ taskId: string }>();
    const cancel = await call(plane.port, 'POST', `/v1/tasks/${taskId}:cancel`, {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(cancel.status).toBe(200);
    expect(cancel.json<{ alreadySettled?: boolean }>().alreadySettled).toBe(true);
    plane.close();
  });

  it('SSE：订阅后能收到该任务的事件（补发 + 实时）', async () => {
    const plane = await start({ verify: () => ({ ok: true }) });
    const created = await call(plane.port, 'POST', '/v1/tasks', {
      body: { agentType: 'codex', cwd: process.cwd() },
      headers: { authorization: 'Bearer abs_x_y' },
    });
    const { taskId } = created.json<{ taskId: string }>();

    const chunks = await new Promise<string>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: plane.port, method: 'GET', path: `/v1/tasks/${taskId}/events` },
        (res) => {
          let acc = '';
          res.on('data', (c: Buffer) => {
            acc += c.toString('utf8');
            // 收到终态就够判定了：不在这里死等连接关闭
            if (acc.includes('"status":"success"') || acc.includes('"status": "success"')) {
              req.destroy();
              resolve(acc);
            }
          });
          res.on('end', () => resolve(acc));
        },
      );
      req.on('error', reject);
      req.end();
      setTimeout(() => {
        req.destroy();
        resolve('');
      }, 3000);
    });

    expect(chunks).toContain('event: hello');
    expect(chunks).toContain(taskId);
    plane.close();
  });

  it('Web 面板壳 GET / 免令牌（页面本身不含数据），且内嵌脚本语法合法', async () => {
    const plane = await start();
    const res = await call(plane.port, 'GET', '/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('任务面板');
    // 官网品牌资产与主题色（2026-10-25 用户要求）：同一几何 Logo、同一品牌绿，不再使用 AB 蓝色替代标
    expect(res.body).toContain('<rect x="4" y="10" width="11" height="12" rx="2.5" fill="none" stroke="#1A2029"');
    expect(res.body).toContain('fill="#17A67F"');
    expect(res.body).toContain('--brand:#17A67F');
    expect(res.body).not.toContain('brand-mark">AB');
    // 红线不变：面板壳也不返回 CORS 头
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    // 2026-10-25 白屏事故护栏：模板串转义曾把正则写坏。提取 <script> 做 parse-only 校验
    const m = res.body.match(/<script>([\s\S]*?)<\/script>/);
    expect(m).not.toBeNull();
    expect(() => new Function(m![1])).not.toThrow();
    plane.close();
  });

  it('/v1/board：无令牌 401；带令牌返回计数 + 容量 + 任务视图（与注册表同源）', async () => {
    const plane = await start({
      verify: (token) => (token ? { ok: true } : { ok: false, reason: 'missing', message: '缺令牌' }),
    });
    const denied = await call(plane.port, 'GET', '/v1/board');
    expect(denied.status).toBe(401);

    const created = await call(plane.port, 'POST', '/v1/tasks', {
      body: { agentType: 'codex', cwd: process.cwd() },
      headers: { authorization: 'Bearer abs_x_y' },
    });
    const { taskId } = created.json<{ taskId: string }>();

    const board = await call(plane.port, 'GET', '/v1/board', { headers: { authorization: 'Bearer abs_x_y' } });
    expect(board.status).toBe(200);
    const data = board.json<{ counts: { success: number }; capacity: { maxTasks: number }; tasks: Array<{ taskId: string; status: string }> }>();
    expect(data.capacity.maxTasks).toBe(1);
    expect(data.tasks.map((t) => t.taskId)).toContain(taskId);
    expect(data.tasks.find((t) => t.taskId === taskId)?.status).toBe('success');
    expect(data.counts.success).toBe(1);
    plane.close();
  });

  it('?token= 兜底：EventSource 场景可从 query 取令牌（与 Bearer 同口径校验）', async () => {
    const seen: string[] = [];
    const plane = await start({
      verify: (token, _scope) => {
        if (token) seen.push(token);
        return { ok: true };
      },
    });
    const res = await call(plane.port, 'GET', '/v1/board?token=abs_q_uery');
    expect(res.status).toBe(200);
    expect(seen).toContain('abs_q_uery');
    plane.close();
  });

  it('平台任务的 diff 端点从注册表兜底（无控制面 records 也不 404）', async () => {
    const registry = new TaskRegistry();
    const plane = await start({ registry, verify: () => ({ ok: true }) });
    registry.register('platform-task', { agentType: 'claude-code', cwd: process.cwd(), source: 'platform' });
    registry.updateStatus('platform-task', 'success', { diff: 'diff --git a/x b/x', changedFiles: ['x.ts'], diffTruncated: false });
    const res = await call(plane.port, 'GET', '/v1/tasks/platform-task/diff', { headers: { authorization: 'Bearer abs_x_y' } });
    expect(res.status).toBe(200);
    expect(res.json<{ diff: string; changedFiles: string[] }>()).toMatchObject({ diff: 'diff --git a/x b/x', changedFiles: ['x.ts'] });
    plane.close();
  });

  it('步骤时间线端点：未知任务 404；已跟踪任务返回步骤序列', async () => {
    const plane = await start({ verify: () => ({ ok: true }) });
    const missing = await call(plane.port, 'GET', '/v1/tasks/nope/steps', { headers: { authorization: 'Bearer abs_x_y' } });
    expect(missing.status).toBe(404);

    const created = await call(plane.port, 'POST', '/v1/tasks', {
      body: { agentType: 'codex', cwd: process.cwd() },
      headers: { authorization: 'Bearer abs_x_y' },
    });
    const { taskId } = created.json<{ taskId: string }>();
    const steps = await call(plane.port, 'GET', `/v1/tasks/${taskId}/steps`, { headers: { authorization: 'Bearer abs_x_y' } });
    expect(steps.status).toBe(200);
    const data = steps.json<{ taskId: string; status: string; steps: unknown[] }>();
    expect(data.taskId).toBe(taskId);
    expect(data.status).toBe('success');
    expect(Array.isArray(data.steps)).toBe(true);
    plane.close();
  });

  it('文件预览端点：穿越路径 403；存在文件 200 且 content-type 按扩展名', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ab-preview-'));
    writeFileSync(join(dir, 'note.md'), '# 标题\n内容');
    const plane = await start({ verify: () => ({ ok: true }) });
    const created = await call(plane.port, 'POST', '/v1/tasks', {
      body: { agentType: 'codex', cwd: dir },
      headers: { authorization: 'Bearer abs_x_y' },
    });
    const { taskId } = created.json<{ taskId: string }>();

    const escape = await call(plane.port, 'GET', `/v1/tasks/${taskId}/file?path=../../etc/passwd`, {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(escape.status).toBe(403);

    const ok = await call(plane.port, 'GET', `/v1/tasks/${taskId}/file?path=note.md`, {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toContain('text/markdown');
    expect(ok.body).toContain('# 标题');

    const missing = await call(plane.port, 'GET', `/v1/tasks/${taskId}/file?path=nope.txt`, {
      headers: { authorization: 'Bearer abs_x_y' },
    });
    expect(missing.status).toBe(404);
    plane.close();
  });
});

// ---------------------------------------------------------------------------
// 交互端点（1.0）：HTTP 侧也要能看与答，否则只做 HTTP 集成的调用方永远答不了权限确认
// ---------------------------------------------------------------------------

describe('控制面 /v1/interactions', () => {
  const seeding = (kind: 'permission' | 'form' = 'permission') => {
    const store = new SessionStore(':memory:');
    store.createSession({
      sessionId: 'task-int',
      mode: 'task',
      agentType: 'codebuddy-cli',
      cwd: tmpdir(),
    });
    store.requestInteraction({
      sessionId: 'task-int',
      requestId: 'ir_1',
      kind,
      payload: { toolCall: { kind: 'execute', title: 'Run tests' }, options: [] },
    });
    return store;
  };

  it('缺读 scope 回 403，且错误体是 problem+json', async () => {
    const { sign, verifier } = jwtFixture();
    const plane = await start({ store: seeding(), jwt: verifier });
    const res = await call(plane.port, 'GET', '/v1/interactions?state=pending', {
      headers: { authorization: `Bearer ${sign({ sub: 'svc', scope: 'device:read' })}` },
    });
    expect(res.status).toBe(403);
    expect(res.headers['content-type']).toContain('application/problem+json');
    // RFC 9457 扩展成员：受控错误码放在顶层 `code`，与 WS 的 errorCode 同名同值
    const body = res.json<{ code?: string; title?: string; type?: string }>();
    expect(body.code).toBe('insufficient_scope');
    expect(body.title).toBe('insufficient_scope');
    expect(body.type).toContain('/errors/insufficient_scope');
    plane.close();
  });

  it('session:read 可列 pending，也兼容旧的 task:read', async () => {
    const { sign, verifier } = jwtFixture();
    const plane = await start({ store: seeding(), jwt: verifier });
    for (const scope of ['session:read', 'task:read']) {
      const res = await call(plane.port, 'GET', '/v1/interactions?state=pending', {
        headers: { authorization: `Bearer ${sign({ sub: 'svc', scope })}` },
      });
      expect(res.status).toBe(200);
      const list = res.json<{ interactions: Array<{ requestId: string; kind: string }> }>().interactions;
      expect(list).toHaveLength(1);
      expect(list[0]?.requestId).toBe('ir_1');
      expect(list[0]?.kind).toBe('permission');
    }
    plane.close();
  });

  it('非法 state 回 400（不静默当成全量）', async () => {
    const { sign, verifier } = jwtFixture();
    const plane = await start({ store: seeding(), jwt: verifier });
    const res = await call(plane.port, 'GET', '/v1/interactions?state=whatever', {
      headers: { authorization: `Bearer ${sign({ sub: 'svc', scope: 'session:read' })}` },
    });
    expect(res.status).toBe(400);
    plane.close();
  });

  it('permission 交互要 task:approve，不是 task:respond', async () => {
    const { sign, verifier } = jwtFixture();
    const store = seeding();
    const plane = await start({
      store,
      jwt: verifier,
      respondInteraction: () => ({ ok: true, state: 'accepted' }),
    });
    const wrong = await call(plane.port, 'POST', '/v1/interactions/ir_1:respond', {
      headers: { authorization: `Bearer ${sign({ sub: 'svc', scope: 'task:respond' })}` },
      body: { state: 'accepted' },
    });
    expect(wrong.status).toBe(403);
    const ok = await call(plane.port, 'POST', '/v1/interactions/ir_1:respond', {
      headers: { authorization: `Bearer ${sign({ sub: 'svc', scope: 'task:approve' })}` },
      body: { state: 'accepted', payload: { optionId: 'allow_once' } },
    });
    expect(ok.status).toBe(200);
    expect(ok.json<{ state: string }>().state).toBe('accepted');
    plane.close();
  });

  it('form 交互要 task:respond，并回显 responseId/resultSeq', async () => {
    const { sign, verifier } = jwtFixture();
    let seen: { requestId?: string; state?: string } = {};
    const plane = await start({
      store: seeding('form'),
      jwt: verifier,
      respondInteraction: (msg) => {
        seen = { requestId: msg.requestId, state: msg.state };
        return { ok: true, state: 'accepted', responseId: 'rs_x', resultSeq: 7 };
      },
    });
    const res = await call(plane.port, 'POST', '/v1/interactions/ir_1:respond', {
      headers: { authorization: `Bearer ${sign({ sub: 'svc', scope: 'task:respond' })}` },
      body: { state: 'accepted', payload: { content: { env: 'staging' } } },
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual({ requestId: 'ir_1', state: 'accepted' });
    expect(res.json<{ resultSeq: number }>().resultSeq).toBe(7);
    plane.close();
  });

  it('未注入响应通道时回 501，不假装成功', async () => {
    const { sign, verifier } = jwtFixture();
    const plane = await start({ store: seeding(), jwt: verifier });
    const res = await call(plane.port, 'POST', '/v1/interactions/ir_1:respond', {
      headers: { authorization: `Bearer ${sign({ sub: 'svc', scope: 'task:approve' })}` },
      body: { state: 'declined' },
    });
    expect(res.status).toBe(501);
    plane.close();
  });

  it('dispatch 的细分失败映射成状态码（409 / 410）', async () => {
    const { sign, verifier } = jwtFixture();
    const cases: Array<[string, number]> = [
      ['interaction_already_resolved', 409],
      ['interaction_expired', 410],
    ];
    for (const [errorCode, status] of cases) {
      const plane = await start({
        store: seeding(),
        jwt: verifier,
        respondInteraction: () => ({ ok: false, errorCode }),
      });
      const res = await call(plane.port, 'POST', '/v1/interactions/ir_1:respond', {
        headers: { authorization: `Bearer ${sign({ sub: 'svc', scope: 'task:approve' })}` },
        body: { state: 'declined' },
      });
      expect(res.status).toBe(status);
      plane.close();
    }
  });

  it('未知 requestId 回 404', async () => {
    const { sign, verifier } = jwtFixture();
    const plane = await start({ store: seeding(), jwt: verifier, respondInteraction: () => ({ ok: true }) });
    const res = await call(plane.port, 'POST', '/v1/interactions/ir_nope:respond', {
      headers: { authorization: `Bearer ${sign({ sub: 'svc', scope: 'task:approve' })}` },
      body: { state: 'accepted' },
    });
    expect(res.status).toBe(404);
    plane.close();
  });
});

/**
 * 交互申请（add-interaction-optin）：通道只能申请，最终由本机 `--interaction-enabled` 二重决定。
 * 这三态必须分别成立，否则「能不能弹权限」就变成看实现心情。
 */
describe('控制面任务的交互申请', () => {
  const capturingDeps = () => {
    const seen: RunTaskRequest[] = [];
    return {
      seen,
      startTask: (req: RunTaskRequest, hooks: TaskHooks): TaskHandle => {
        seen.push(req);
        hooks.onStatus('success', { exitCode: 0 } satisfies TaskFinishInfo);
        return { taskId: req.taskId, cancel: () => undefined, done: Promise.resolve('success' as const) };
      },
    };
  };

  const createWith = async (
    plane: Awaited<ReturnType<typeof start>>,
    body: Record<string, unknown>,
    sign: (claims: Record<string, unknown>) => string,
  ) =>
    call(plane.port, 'POST', '/v1/tasks', {
      headers: { authorization: `Bearer ${sign({ sub: 'u', scope: 'task:create task:read' })}` },
      body: { agentType: 'codex', cwd: '/tmp', ...body },
    });

  it('未申请：interactive=false（本机已开交互也一样）', async () => {
    const { seen, startTask } = capturingDeps();
    const { sign, verifier } = jwtFixture();
    const plane = await start({ startTask, jwt: verifier, defaults: { maxConcurrent: 1, maxQueued: 1, diffMaxBytes: 1024, captureDiffByDefault: false, interactionEnabled: true } });
    const res = await createWith(plane, {}, sign);
    expect(res.status).toBe(201);
    expect(seen[0]?.interactive).toBe(false);
    plane.close();
  });

  it('申请但本机未开交互：仍按非交互执行（申请不绕过本地策略）', async () => {
    const { seen, startTask } = capturingDeps();
    const { sign, verifier } = jwtFixture();
    const plane = await start({ startTask, jwt: verifier, defaults: { maxConcurrent: 1, maxQueued: 1, diffMaxBytes: 1024, captureDiffByDefault: false, interactionEnabled: false } });
    const res = await createWith(plane, { allowInteractive: true }, sign);
    expect(res.status).toBe(201);
    expect(seen[0]?.interactive).toBe(false);
    plane.close();
  });

  it('申请且本机已开：interactive=true，并写进 turn.execution（续轮继承）', async () => {
    const { seen, startTask } = capturingDeps();
    const { sign, verifier } = jwtFixture();
    const store = new SessionStore(':memory:');
    const plane = await start({ startTask, store, jwt: verifier, defaults: { maxConcurrent: 1, maxQueued: 1, diffMaxBytes: 1024, captureDiffByDefault: false, interactionEnabled: true } });
    const res = await createWith(plane, { allowInteractive: true }, sign);
    expect(res.status).toBe(201);
    expect(seen[0]?.interactive).toBe(true);
    const taskId = res.json<{ taskId: string }>().taskId;
    // 终态已由桩 onStatus 立即置为 success，按会话查 turn（getActiveTurn 会查不到）
    const turn = store.listTurns(taskId, 'default').at(-1);
    expect(turn?.execution?.allowInteractive).toBe(true);
    plane.close();
  });

  it('allowInteractive 非布尔：400（不猜 "true"/1）', async () => {
    const { seen, startTask } = capturingDeps();
    const { sign, verifier } = jwtFixture();
    const plane = await start({ startTask, jwt: verifier, defaults: { maxConcurrent: 1, maxQueued: 1, diffMaxBytes: 1024, captureDiffByDefault: false, interactionEnabled: true } });
    const res = await createWith(plane, { allowInteractive: 'true' }, sign);
    expect(res.status).toBe(400);
    expect(seen).toHaveLength(0);
    plane.close();
  });
});

// 收尾：防止有测试漏关导致端口悬挂
process.on('exit', () => {
  for (const p of started) {
    try {
      p.close();
    } catch {
      /* 已关闭 */
    }
  }
});
