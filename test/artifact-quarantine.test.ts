/**
 * 附件隔离端到端（add-artifact-quarantine）：manager → store → dispatchGetArtifact 全链。
 *
 *  - 判不净 → 提交成功但带 quarantineReason（证据保留：CAS 文件在、配额照计）；
 *    task_artifact 上行与持久化事件都带字段；
 *  - 三处读回拦截之一（WS get_artifact）与分块下载（startDownload）拒绝；
 *  - release 后全部恢复；未配置扫描 = 行为与今天完全一致。
 * 控制面 423 在 test/control-plane.test.ts 覆盖；WS e2e 在 e2e-ws-dispatch 覆盖。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactTransferManager, ArtifactTransferError } from '../src/core/artifact-transfer.js';
import { SessionStore } from '../src/core/session-store.js';
import { dispatchGetArtifact, type TaskDispatchOptions } from '../src/app/task-dispatch.js';
import type { ClientMessage } from '../src/protocol.js';

const NODE = process.execPath;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

interface SetupOpts {
  scan?: { command: string[]; timeoutMs: number; onScanError: 'quarantine' | 'allow' };
}

function setup(opts: SetupOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-bridge-quar-'));
  const store = new SessionStore(join(dir, 'state.db'));
  store.createSession({ sessionId: 'bt_q', mode: 'task', agentType: 'codex', cwd: dir });
  const sent: ClientMessage[] = [];
  const manager = new ArtifactTransferManager({
    store,
    rootDir: join(dir, 'artifacts'),
    emit: (msg) => sent.push(msg),
    limits: { maxArtifactBytes: 0, maxTotalBytes: 0 },
    ...(opts.scan ? { scan: opts.scan } : {}),
  });
  const emitted: ClientMessage[] = [];
  const dispatchOpts = {
    emitter: { emit: (msg: ClientMessage) => emitted.push(msg) },
    store,
    requireServiceToken: false,
    artifactRootDir: join(dir, 'artifacts'),
    log: () => {},
  } as unknown as TaskDispatchOptions;
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, manager, sent, emitted, dispatchOpts };
}

/** 完整走一次 start → chunk → complete，返回 commit 结果 */
function upload(manager: ArtifactTransferManager, operationId: string, body: Buffer) {
  const ready = manager.startUpload({
    sessionId: 'bt_q',
    operationId,
    name: `${operationId}.bin`,
    mimeType: 'application/octet-stream',
    size: body.length,
    sha256: sha(body),
    chunkSize: body.length,
  });
  manager.writeChunk({
    transferId: ready.transferId,
    offset: 0,
    data: body.toString('base64'),
    chunkSha256: sha(body),
  });
  return manager.completeUpload({ transferId: ready.transferId, size: body.length, sha256: sha(body) });
}

describe('附件隔离', () => {
  it('判不净：提交成功但带 quarantineReason（CAS 保留、配额照计、事件带字段）', () => {
    const { dir, store, manager, sent } = setup({
      scan: { command: [NODE, '-e', `process.stdout.write('EICAR FOUND'); process.exit(1)`], timeoutMs: 10_000, onScanError: 'quarantine' },
    });
    const body = Buffer.alloc(32, 1);
    const result = upload(manager, 'op_dirty', body);
    expect(result.committed).toBe(true);

    const record = store.getArtifact(result.artifactId!, 'default');
    expect(record?.quarantineReason).toBe('EICAR FOUND');
    // 证据保留：CAS 文件还在（隔离 ≠ 删除）
    expect(record && existsSync(join(dir, 'artifacts', record.storageKey))).toBe(true);
    // 上行 task_artifact 带字段
    const event = sent.find((m) => m.type === 'task_artifact') as Record<string, unknown> | undefined;
    expect(event?.quarantineReason).toBe('EICAR FOUND');
    // 持久化事件也带（平台断线重连后从快照仍能看到）
    const persisted = store.getArtifactEvent('bt_q', result.artifactId!, 'default');
    expect((persisted?.payload as Record<string, unknown>).quarantineReason).toBe('EICAR FOUND');
    // 配额照计（占盘就是占盘，隔离不豁免）
    expect(store.artifactCasBytes('default')).toBe(32);
  });

  it('隔离拦截：startDownload 拒绝 artifact_quarantined；get_artifact 回 found:false+码（正文不进帧）', () => {
    const { store, manager, emitted, dispatchOpts } = setup({
      scan: { command: [NODE, '-e', 'process.exit(1)'], timeoutMs: 10_000, onScanError: 'quarantine' },
    });
    const result = upload(manager, 'op_blocked', Buffer.alloc(16, 2));

    expect(() =>
      manager.startDownload({ sessionId: 'bt_q', artifactId: result.artifactId!, operationId: 'op_dl' }),
    ).toThrowError(expect.objectContaining({ code: 'artifact_quarantined' }));

    dispatchGetArtifact(
      { type: 'get_artifact', taskId: 'bt_q', artifactId: result.artifactId!, requestId: 'r1' },
      dispatchOpts,
    );
    const frame = emitted[0] as Record<string, unknown>;
    expect(frame).toMatchObject({ type: 'artifact_content', found: false, errorCode: 'artifact_quarantined' });
    expect(frame).not.toHaveProperty('quarantineReason');
    void store;
  });

  it('release 后三处恢复：quarantineReason 清除、startDownload 放行、get_artifact 回内容', () => {
    const { store, manager, sent, emitted, dispatchOpts } = setup({
      scan: { command: [NODE, '-e', 'process.exit(1)'], timeoutMs: 10_000, onScanError: 'quarantine' },
    });
    const body = Buffer.alloc(16, 3);
    const result = upload(manager, 'op_release', body);
    expect(store.releaseQuarantine(result.artifactId!, 'default')).toBe('released');

    const record = store.getArtifact(result.artifactId!, 'default');
    expect(record?.quarantineReason).toBeUndefined();

    manager.startDownload({ sessionId: 'bt_q', artifactId: result.artifactId!, operationId: 'op_dl2' });
    const ready = sent.find((m) => m.type === 'artifact_download_ready');
    expect(ready).toBeDefined();

    dispatchGetArtifact(
      { type: 'get_artifact', taskId: 'bt_q', artifactId: result.artifactId!, requestId: 'r2' },
      dispatchOpts,
    );
    expect(emitted[0]).toMatchObject({ type: 'artifact_content', found: true });
  });

  it('release 边界：未隔离回 not_quarantined，未知 id 回 not_found', () => {
    const { store, manager } = setup();
    const result = upload(manager, 'op_clean', Buffer.alloc(8, 4));
    expect(store.releaseQuarantine(result.artifactId!, 'default')).toBe('not_quarantined');
    expect(store.releaseQuarantine('art_missing', 'default')).toBe('not_found');
  });

  it('扫描器故障（无法执行）默认隔离；on_scan_error=allow 放行', () => {
    const broken = { command: ['definitely-not-a-real-scanner-xyz'], timeoutMs: 10_000 };
    const strict = setup({ scan: { ...broken, onScanError: 'quarantine' } });
    const r1 = upload(strict.manager, 'op_strict', Buffer.alloc(8, 5));
    expect(strict.store.getArtifact(r1.artifactId!, 'default')?.quarantineReason).toContain('scan_failed');

    const lenient = setup({ scan: { ...broken, onScanError: 'allow' } });
    const r2 = upload(lenient.manager, 'op_lenient', Buffer.alloc(8, 6));
    expect(lenient.store.getArtifact(r2.artifactId!, 'default')?.quarantineReason).toBeUndefined();
    expect(lenient.sent.some((m) => m.type === 'task_artifact' && 'quarantineReason' in m)).toBe(false);
  });

  it('未配置扫描 = 行为与今天完全一致（提交即可读，无 quarantineReason）', () => {
    const { store, manager, sent, emitted, dispatchOpts } = setup();
    const body = Buffer.alloc(8, 7);
    const result = upload(manager, 'op_noscan', body);
    const record = store.getArtifact(result.artifactId!, 'default');
    expect(record?.quarantineReason).toBeUndefined();
    expect(sent.some((m) => m.type === 'task_artifact' && 'quarantineReason' in m)).toBe(false);

    dispatchGetArtifact(
      { type: 'get_artifact', taskId: 'bt_q', artifactId: result.artifactId!, requestId: 'r3' },
      dispatchOpts,
    );
    expect(emitted[0]).toMatchObject({ type: 'artifact_content', found: true });
  });

  it('隔离的传输被 abort 后临时文件清理不影响已提交判定（扫描对象是提交后文件）', () => {
    // 边界钉住：complete 时 temp 可能已 rename 成 target（正常路径）——
    // 扫描必须扫「真正落盘的那份」，不扫已消失的 temp。这里走正常 rename 路径覆盖。
    const { store, manager } = setup({
      scan: { command: [NODE, '-e', `process.stdout.write('found ' + process.argv.at(-1)); process.exit(1)`], timeoutMs: 10_000, onScanError: 'quarantine' },
    });
    const body = Buffer.alloc(8, 8);
    const result = upload(manager, 'op_renamed', body);
    const record = store.getArtifact(result.artifactId!, 'default');
    // reason 要带 CAS 内路径（证明扫的是 rename 后的 target，不是已消失的 temp）。
    // 注意：64 位 hex 文件名命中脱敏 LONG_RUN_RE 折叠为「前 6 字符…[64]」，
    // 所以只比折叠保留前缀 + CAS 路径专属段 `sha256`（无分隔符，跨平台稳定）。
    const casFile = record!.storageKey.split('/').pop()!;
    expect(record?.quarantineReason).toContain('sha256');
    expect(record?.quarantineReason).toContain(casFile.slice(0, 6));
  });
});
