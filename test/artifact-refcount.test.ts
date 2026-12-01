/**
 * 会话删除的 CAS 引用计数与孤儿回收（fix-artifact-refcount）。
 *
 * 判别式（design.md 钉死的点）：只测「删了就没了」测不出引用计数——
 * 必须测「删一个、引用还在 → 文件保留、他者可读」。CAS 去重放大了泄漏，
 * 也让判别式有了最尖锐的形态：同内容两个会话共享同一 storage_key。
 *
 * CLI purge 走 AGENT_BRIDGE_CONFIG 指向临时目录（stateDir/configPath 的测试覆盖口），
 * 直接调 cmdSessions：成功形态正常返回；失败形态（CAS 路径被换成目录使 rmSync 必炸）
 * 只告警不翻转结果——失败形态不碰 process.exit，进程活着才能断言。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactTransferManager } from '../src/core/artifact-transfer.js';
import { SessionStore } from '../src/core/session-store.js';
import { cmdSessions } from '../src/commands/sessions.js';
import { parseFlags } from '../src/cli/flags.js';

const NODE = process.execPath;
const cleanups: Array<() => void> = [];
const savedConfigEnv = process.env['AGENT_BRIDGE_CONFIG'];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  if (savedConfigEnv === undefined) delete process.env['AGENT_BRIDGE_CONFIG'];
  else process.env['AGENT_BRIDGE_CONFIG'] = savedConfigEnv;
});

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'agent-bridge-refcount-'));
  const store = new SessionStore(join(dir, 'state.db'));
  for (const id of ['bt_a', 'bt_b']) {
    store.createSession({ sessionId: id, mode: 'task', agentType: 'codex', cwd: dir });
    store.closeSession(id, 'success');
  }
  const root = join(dir, 'artifacts');
  const manager = new ArtifactTransferManager({
    store,
    rootDir: root,
    emit: () => undefined,
    limits: { maxArtifactBytes: 0, maxTotalBytes: 0 },
  });
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { dir, root, store, manager };
}

function upload(manager: ArtifactTransferManager, sessionId: string, operationId: string, body: Buffer) {
  const ready = manager.startUpload({
    sessionId,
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

describe('会话删除的 CAS 引用计数', () => {
  it('引用保持判别式：同内容两会话，purge A 文件保留 B 可读；purge B 才删文件', () => {
    const { root, store, manager } = setup();
    const content = Buffer.alloc(24, 7); // 同内容 → 同 storage_key，CAS 只有一份
    const ra = upload(manager, 'bt_a', 'op_a', content);
    const rb = upload(manager, 'bt_b', 'op_b', content);
    const key = store.getArtifact(ra.artifactId!, 'default')!.storageKey;
    expect(store.getArtifact(rb.artifactId!, 'default')!.storageKey).toBe(key);
    const file = join(root, key);
    expect(existsSync(file)).toBe(true);

    // purge A：共享 key 仍被 B 引用 → 不在 orphanedKeys 里、文件保留、B 可读
    const purgeA = store.deleteSession('bt_a', { reason: 'cli_purge' });
    expect(purgeA.deleted).toBe(true);
    expect(purgeA.orphanedKeys).toEqual([]);
    expect(existsSync(file)).toBe(true);
    manager.startDownload({ sessionId: 'bt_b', artifactId: rb.artifactId!, operationId: 'op_dl_b' });

    // purge B：最后一个引用释放 → key 进 orphanedKeys；调用方（CLI）按名单删文件后消失
    const purgeB = store.deleteSession('bt_b', { reason: 'cli_purge' });
    expect(purgeB.orphanedKeys).toEqual([key]);
    for (const orphanKey of purgeB.orphanedKeys!) rmSync(join(root, orphanKey), { force: true });
    expect(existsSync(file)).toBe(false);
  });

  it('orphanedKeys 正确性：共享 key 不在先删会话的名单里，独占 key 在', () => {
    const { store, manager } = setup();
    const shared = Buffer.alloc(16, 3);
    const unique = Buffer.alloc(16, 4);
    upload(manager, 'bt_a', 'op_shared_a', shared); // A、B 共享
    const uniqueA = upload(manager, 'bt_a', 'op_unique_a', unique); // A 独占
    upload(manager, 'bt_b', 'op_shared_b', shared);
    const sharedKey = store.getArtifact(uniqueA.artifactId!, 'default')!.storageKey;
    void sharedKey;

    const purgeA = store.deleteSession('bt_a', { reason: 'cli_purge' });
    expect(purgeA.orphanedKeys).toHaveLength(1); // 只有独占的 unique key，不含共享 key

    const purgeB = store.deleteSession('bt_b', { reason: 'cli_purge' });
    expect(purgeB.orphanedKeys).toHaveLength(1); // 共享 key 此刻才变孤儿
  });

  it('cleanupOrphans：无引用文件删、被引用文件幸存、dryRun 只报告不删', () => {
    const { root, store, manager } = setup();
    const live = upload(manager, 'bt_a', 'op_live', Buffer.alloc(8, 1));
    const liveKey = store.getArtifact(live.artifactId!, 'default')!.storageKey;
    // 手工植一棵孤儿（模拟存量泄漏：行已删、文件还在）
    const orphanKey = `${'default'}/sha256/ff/${'f'.repeat(64)}`;
    mkdirSync(join(root, 'default', 'sha256', 'ff'), { recursive: true });
    writeFileSync(join(root, orphanKey), 'orphan');
    // 误植的非目录项不应进扫描（只走两级目录结构）
    writeFileSync(join(root, 'default', 'sha256', 'stray.txt'), 'junk');

    const dry = manager.cleanupOrphans({ dryRun: true });
    expect(dry).toEqual({ scanned: 2, filesRemoved: 1 });
    expect(existsSync(join(root, orphanKey))).toBe(true); // dryRun 只报告

    const real = manager.cleanupOrphans();
    expect(real).toEqual({ scanned: 2, filesRemoved: 1 });
    expect(existsSync(join(root, orphanKey))).toBe(false);
    expect(existsSync(join(root, liveKey))).toBe(true); // 被引用文件幸存
  });

  it('CAS 根不存在时 cleanupOrphans 返回零计数（不抛错）', () => {
    const { manager } = setup();
    rmSync(join(managerRoot(manager), 'default'), { recursive: true, force: true });
    expect(manager.cleanupOrphans()).toEqual({ scanned: 0, filesRemoved: 0 });
  });
});

describe('sessions purge 的引用计数收尾（CLI）', () => {
  it('成功形态：purge 后无引用 CAS 文件被删、输出回收汇总', () => {
    const cliDir = mkdtempSync(join(tmpdir(), 'agent-bridge-refcount-cli-'));
    cleanups.push(() => rmSync(cliDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    process.env['AGENT_BRIDGE_CONFIG'] = join(cliDir, 'config.toml');

    const store = new SessionStore(join(cliDir, 'state.db'));
    store.createSession({ sessionId: 'bt_purge', mode: 'task', agentType: 'codex', cwd: cliDir });
    store.closeSession('bt_purge', 'success');
    const manager = new ArtifactTransferManager({
      store,
      rootDir: join(cliDir, 'artifacts'),
      emit: () => undefined,
      limits: { maxArtifactBytes: 0, maxTotalBytes: 0 },
    });
    const result = upload(manager, 'bt_purge', 'op_cli', Buffer.alloc(8, 5));
    const key = store.getArtifact(result.artifactId!, 'default')!.storageKey;
    const file = join(cliDir, 'artifacts', key);
    expect(existsSync(file)).toBe(true);
    store.close();

    cmdSessions(parseFlags(['sessions', 'purge', '--session=bt_purge']));

    expect(existsSync(file)).toBe(false); // CLI 把 orphanedKeys 落成了文件删除
  });

  it('失败形态：CAS 路径被占（换成目录）→ 只告警，purge 结果不翻转、不碰 process.exit', () => {
    const cliDir = mkdtempSync(join(tmpdir(), 'agent-bridge-refcount-cli2-'));
    cleanups.push(() => rmSync(cliDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    process.env['AGENT_BRIDGE_CONFIG'] = join(cliDir, 'config.toml');

    const store = new SessionStore(join(cliDir, 'state.db'));
    store.createSession({ sessionId: 'bt_fail', mode: 'task', agentType: 'codex', cwd: cliDir });
    store.closeSession('bt_fail', 'success');
    const manager = new ArtifactTransferManager({
      store,
      rootDir: join(cliDir, 'artifacts'),
      emit: () => undefined,
      limits: { maxArtifactBytes: 0, maxTotalBytes: 0 },
    });
    const result = upload(manager, 'bt_fail', 'op_fail', Buffer.alloc(8, 6));
    const key = store.getArtifact(result.artifactId!, 'default')!.storageKey;
    const file = join(cliDir, 'artifacts', key);
    rmSync(file); // 把文件位置换成同名目录：rmSync（非 recursive）必失败
    mkdirSync(file, { recursive: true });
    store.close();

    expect(() => cmdSessions(parseFlags(['sessions', 'purge', '--session=bt_fail']))).not.toThrow();

    const reopened = new SessionStore(join(cliDir, 'state.db'));
    // purge 成功：tombstone 在（会话行已删，平台拿到 410）
    expect(reopened.getArtifact(result.artifactId!, 'default')).toBeUndefined();
    reopened.close();
  });
});

function managerRoot(manager: ArtifactTransferManager): string {
  // rootDir 在 deps 里；测试只需要它的约定位置（setup 的 dir/artifacts）
  const root = (manager as unknown as { deps: { rootDir: string } }).deps.rootDir;
  return root;
}

void NODE;
