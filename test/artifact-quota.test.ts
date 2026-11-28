/**
 * 附件存储配额（add-artifact-quota）：
 *  - 单件上限 / 租户总量上限（committed CAS 去重合计 + 在途 upload 声明量 + 本件）；
 *  - 记账口径的三个易错点：同 sha256 只按一份计、download 方向不计、aborted 不计；
 *  - ENOSPC → storage_full 且传输当场置 aborted（幽灵占位回归：不得停留 uploading，
 *    否则其声明量永久占用在途记账，把后续全部上传系统性误拒）；
 *  - 幂等重放不重新计费（配额检查点在所有幂等 return 之后）。
 *
 * writeSync 走 vi.mock 包裹（真实现透传）：ENOSPC 无法在 CI 真实制造（磁盘满不可注入），
 * 只能 mock 单次抛错——与 macOS EPIPE 用例同一取舍：行为断言为主。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactTransferManager, ArtifactTransferError } from '../src/core/artifact-transfer.js';
import { SessionStore } from '../src/core/session-store.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeSync: vi.fn(actual.writeSync),
  };
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  vi.clearAllMocks();
});

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

function setup(limits: { maxArtifactBytes: number; maxTotalBytes: number }) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-bridge-quota-'));
  const store = new SessionStore(join(dir, 'state.db'));
  store.createSession({ sessionId: 'bt_quota', mode: 'task', agentType: 'codex', cwd: dir });
  const sent: Array<Record<string, unknown>> = [];
  const manager = new ArtifactTransferManager({
    store,
    rootDir: join(dir, 'artifacts'),
    emit: (msg) => sent.push(msg as unknown as Record<string, unknown>),
    limits,
  });
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, manager, sent };
}

/** 单 chunk 完成一次完整上传并提交 CAS */
function upload(manager: ArtifactTransferManager, opts: { operationId: string; bytes: Buffer }) {
  const body = opts.bytes;
  const ready = manager.startUpload({
    sessionId: 'bt_quota',
    operationId: opts.operationId,
    name: `${opts.operationId}.bin`,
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

function expectTransferError(fn: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ArtifactTransferError);
  expect((thrown as ArtifactTransferError).code).toBe(code);
}

describe('ArtifactTransferManager 存储配额', () => {
  it('单件超 max_artifact_bytes：start 阶段拒绝，零 chunk 落盘', () => {
    const { store, manager } = setup({ maxArtifactBytes: 1000, maxTotalBytes: 0 });
    expectTransferError(
      () =>
        manager.startUpload({
          sessionId: 'bt_quota',
          operationId: 'op_single',
          name: 'big.bin',
          mimeType: 'application/octet-stream',
          size: 1001,
          sha256: 'a'.repeat(64),
        }),
      'artifact_quota_exceeded',
    );
    // 拒绝必须「零残留」：无传输记录、无在途记账、无临时文件（配额检查在 temp 创建之前）
    expect(store.getTransferByOperation('bt_quota', 'op_single', 'default')).toBeUndefined();
    expect(store.uploadingBytes('default')).toBe(0);
  });

  it('总量超 max_total_bytes：committed + 在途 + 本件合计拒绝', () => {
    const { manager } = setup({ maxArtifactBytes: 0, maxTotalBytes: 100 });
    upload(manager, { operationId: 'op_a', bytes: Buffer.alloc(60, 1) });
    // 已提交 60 + 本件 41 = 101 > 100
    expectTransferError(
      () =>
        manager.startUpload({
          sessionId: 'bt_quota',
          operationId: 'op_b',
          name: 'over.bin',
          mimeType: 'application/octet-stream',
          size: 41,
          sha256: 'b'.repeat(64),
        }),
      'artifact_quota_exceeded',
    );
    // 60 + 40 = 100 恰好打满（> 才拒）——边界含等号
    const ready = manager.startUpload({
      sessionId: 'bt_quota',
      operationId: 'op_c',
      name: 'edge.bin',
      mimeType: 'application/octet-stream',
      size: 40,
      sha256: 'c'.repeat(64),
    });
    expect(ready.nextOffset).toBe(0);
  });

  it('在途上传计入总量：并发各不超限也拦得住合计', () => {
    const { manager } = setup({ maxArtifactBytes: 0, maxTotalBytes: 100 });
    // 第一个未完成上传（只 start 不发 chunk）声明 60
    manager.startUpload({
      sessionId: 'bt_quota',
      operationId: 'op_inflight1',
      name: 'p1.bin',
      mimeType: 'application/octet-stream',
      size: 60,
      sha256: 'd'.repeat(64),
    });
    // 在途 60 + 本件 41 = 101 > 100 —— 只查 committed 会漏掉这洞
    expectTransferError(
      () =>
        manager.startUpload({
          sessionId: 'bt_quota',
          operationId: 'op_inflight2',
          name: 'p2.bin',
          mimeType: 'application/octet-stream',
          size: 41,
          sha256: 'e'.repeat(64),
        }),
      'artifact_quota_exceeded',
    );
  });

  it('CAS 去重：同 sha256 两份只按一份计（真实占盘），配额按去重后总量判定', () => {
    const { dir, store, manager } = setup({ maxArtifactBytes: 0, maxTotalBytes: 1000 });
    const content = Buffer.alloc(60, 7); // 两次上传同内容 → 同 storage_key，真实占盘只有一份
    upload(manager, { operationId: 'op_dup1', bytes: content });
    upload(manager, { operationId: 'op_dup2', bytes: content });
    expect(store.artifactCasBytes('default')).toBe(60);

    // 同一 store/目录上换紧限额 manager：若按行 SUM（120）误计，60+0+40=160>100 会被拒；
    // 按去重后 60 计，60+0+40=100 恰好放行——「放行」本身就是去重口径成立的证据。
    // （注意：重传同内容在新件计法下是保守拒绝，见 design.md 已知偏差——所以这里用新内容。）
    const strict = new ArtifactTransferManager({
      store,
      rootDir: join(dir, 'artifacts'),
      emit: () => undefined,
      limits: { maxArtifactBytes: 0, maxTotalBytes: 100 },
    });
    const ready = strict.startUpload({
      sessionId: 'bt_quota',
      operationId: 'op_third',
      name: 'third.bin',
      mimeType: 'application/octet-stream',
      size: 40,
      sha256: 'f'.repeat(64),
    });
    expect(ready.nextOffset).toBe(0);
  });

  it('已知保守偏差（钉住防漂移）：重传同内容按新件计，提前拒绝而非去重豁免', () => {
    const { manager } = setup({ maxArtifactBytes: 0, maxTotalBytes: 100 });
    const content = Buffer.alloc(60, 7);
    upload(manager, { operationId: 'op_once', bytes: content });
    // 已提交 60（去重后也是 60）+ 本件 60 = 120 > 100 —— 拒绝。
    // 语义边界：配额是「写入流量的闸门」不是「CAS 查重器」；同内容重传仍占一份预算
    // 是有意保守（提前拒绝方向），要去重应先清理或调大配额，而不是让闸门替你查重。
    expectTransferError(
      () =>
        manager.startUpload({
          sessionId: 'bt_quota',
          operationId: 'op_again',
          name: 'again.bin',
          mimeType: 'application/octet-stream',
          size: 60,
          sha256: sha(content),
        }),
      'artifact_quota_exceeded',
    );
  });

  it('在途口径：download 方向与 aborted 传输不计入总量记账', () => {
    const { store, manager } = setup({ maxArtifactBytes: 0, maxTotalBytes: 1000 });
    // committed 一份可下载的 artifact
    const committed = upload(manager, { operationId: 'op_dl', bytes: Buffer.alloc(20, 3) });
    // 开始下载：transfers 表里会出现 direction='download' 且 state='uploading' 的行（历史命名），
    // 但它只读不写盘——必须不计入在途记账
    manager.startDownload({
      sessionId: 'bt_quota',
      artifactId: committed.artifactId ?? '',
      operationId: 'op_download',
    });
    expect(store.uploadingBytes('default')).toBe(0);

    // abort 一个在途上传：声明量必须立刻从记账里消失
    const pending = manager.startUpload({
      sessionId: 'bt_quota',
      operationId: 'op_abortme',
      name: 'pending.bin',
      mimeType: 'application/octet-stream',
      size: 500,
      sha256: '1'.repeat(64),
    });
    expect(store.uploadingBytes('default')).toBe(500);
    manager.abortTransfer(pending.transferId);
    expect(store.uploadingBytes('default')).toBe(0);
  });

  it('幂等重放不重新计费：同 operationId 再 start 返回原传输，不被自身声明量卡死', () => {
    const { manager } = setup({ maxArtifactBytes: 0, maxTotalBytes: 100 });
    const first = manager.startUpload({
      sessionId: 'bt_quota',
      operationId: 'op_replay',
      name: 'replay.bin',
      mimeType: 'application/octet-stream',
      size: 60,
      sha256: '2'.repeat(64),
    });
    // 在途已计 60；若配额检查误放在幂等 return 之前，0+60+60=120>100 会把重放误拒
    const second = manager.startUpload({
      sessionId: 'bt_quota',
      operationId: 'op_replay',
      name: 'replay.bin',
      mimeType: 'application/octet-stream',
      size: 60,
      sha256: '2'.repeat(64),
    });
    expect(second.transferId).toBe(first.transferId);
  });

  it('0 = 关闭该维度：单件与总量分别不限', () => {
    const { manager } = setup({ maxArtifactBytes: 0, maxTotalBytes: 0 });
    const ready = manager.startUpload({
      sessionId: 'bt_quota',
      operationId: 'op_unlimited',
      name: 'huge.bin',
      mimeType: 'application/octet-stream',
      size: 10 ** 9,
      sha256: '3'.repeat(64),
    });
    expect(ready.nextOffset).toBe(0);
  });

  it('ENOSPC：回 storage_full、临时文件删除、传输置 aborted（幽灵占位回归）', () => {
    const { dir, store, manager } = setup({ maxArtifactBytes: 0, maxTotalBytes: 100000 });
    const ready = manager.startUpload({
      sessionId: 'bt_quota',
      operationId: 'op_enospc',
      name: 'fill.bin',
      mimeType: 'application/octet-stream',
      size: 100,
      sha256: sha(Buffer.alloc(100, 9)),
      chunkSize: 100,
    });
    const tempPath = store.getTransfer(ready.transferId, 'default')?.tempPath;
    expect(tempPath && existsSync(tempPath)).toBe(true);

    vi.mocked(writeSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('write ENOSPC, disk full'), { code: 'ENOSPC' });
    });
    expectTransferError(
      () =>
        manager.writeChunk({
          transferId: ready.transferId,
          offset: 0,
          data: Buffer.alloc(100, 9).toString('base64'),
          chunkSha256: sha(Buffer.alloc(100, 9)),
        }),
      'storage_full',
    );

    // 幽灵占位回归的三件套：临时文件已删、DB 状态 aborted、在途记账归零
    expect(tempPath && existsSync(tempPath)).toBe(false);
    expect(store.getTransfer(ready.transferId, 'default')?.state).toBe('aborted');
    expect(store.uploadingBytes('default')).toBe(0);

    // 后续新上传不被已中止传输的声明量误拒（0 + 0 + size 100000 恰好放行）
    const after = manager.startUpload({
      sessionId: 'bt_quota',
      operationId: 'op_after_enospc',
      name: 'after.bin',
      mimeType: 'application/octet-stream',
      size: 100000,
      sha256: '4'.repeat(64),
    });
    expect(after.nextOffset).toBe(0);
    void dir;
  });
});
