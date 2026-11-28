/**
 * 入站扫描器判定矩阵（add-artifact-quarantine）。
 *
 * 全部用真实 node 进程当扫描器（CI/本机都稳定存在），不 mock spawnSync——
 * 行为断言优先于实现断言。四个形态 × 归属策略：
 *  - exit 0 → 干净
 *  - exit 非 0（带输出/不带输出）→ 判不净（与 onScanError 无关：扫描器 ran and judged）
 *  - 超时被杀 → 扫描器故障 → onScanError 归属
 *  - 无法执行（ENOENT）→ 扫描器故障 → onScanError 归属
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { scanArtifact } from '../src/core/artifact-scan.js';

const NODE = process.execPath;
const dirs: string[] = [];

function aFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-bridge-scan-'));
  dirs.push(dir);
  const path = join(dir, 'sample.bin');
  writeFileSync(path, 'payload');
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('scanArtifact', () => {
  it('exit 0 = 干净', () => {
    const verdict = scanArtifact({
      command: [NODE, '-e', 'process.exit(0)'],
      timeoutMs: 10_000,
      path: aFile(),
      onScanError: 'quarantine',
    });
    expect(verdict).toEqual({ clean: true });
  });

  it('exit 非 0 带 stdout 首行 → 判不净，reason 取该行（onScanError 不影响判决）', () => {
    for (const onScanError of ['quarantine', 'allow'] as const) {
      const verdict = scanArtifact({
        command: [NODE, '-e', `process.stdout.write('Eicar-Test-Signature FOUND'); process.exit(1)`],
        timeoutMs: 10_000,
        path: aFile(),
        onScanError,
      });
      expect(verdict.clean).toBe(false);
      expect(verdict.reason).toBe('Eicar-Test-Signature FOUND');
    }
  });

  it('exit 非 0 无输出 → reason 回退为 scanner exit=N', () => {
    const verdict = scanArtifact({
      command: [NODE, '-e', 'process.exit(3)'],
      timeoutMs: 10_000,
      path: aFile(),
      onScanError: 'quarantine',
    });
    expect(verdict).toEqual({ clean: false, reason: 'scanner exit=3' });
  });

  it('stdout 空时回退 stderr 首行', () => {
    const verdict = scanArtifact({
      command: [NODE, '-e', `process.stderr.write('db is stale'); process.exit(1)`],
      timeoutMs: 10_000,
      path: aFile(),
      onScanError: 'quarantine',
    });
    expect(verdict.reason).toBe('db is stale');
  });

  it('超时被杀 = 扫描器故障：默认隔离，显式 allow 放行', () => {
    const base = {
      command: [NODE, '-e', 'setTimeout(() => {}, 10_000)'],
      timeoutMs: 300,
      path: aFile(),
    };
    const strict = scanArtifact({ ...base, onScanError: 'quarantine' });
    expect(strict.clean).toBe(false);
    expect(strict.reason).toContain('scan_failed');
    const lenient = scanArtifact({ ...base, onScanError: 'allow' });
    expect(lenient).toEqual({ clean: true });
  });

  it('无法执行（ENOENT）= 扫描器故障：默认隔离，显式 allow 放行', () => {
    const base = {
      command: ['definitely-not-a-real-scanner-binary-xyz'],
      timeoutMs: 10_000,
      path: aFile(),
    };
    const strict = scanArtifact({ ...base, onScanError: 'quarantine' });
    expect(strict.clean).toBe(false);
    expect(strict.reason).toContain('scan_failed');
    const lenient = scanArtifact({ ...base, onScanError: 'allow' });
    expect(lenient).toEqual({ clean: true });
  });

  it('reason 压单行、截 200 字符、home 路径脱敏为 ~', () => {
    const home = homedir();
    const long = `infected at ${join(home, 'very', 'deep')} ${'x'.repeat(400)} second line`;
    const verdict = scanArtifact({
      command: [NODE, '-e', `process.stdout.write(${JSON.stringify(long)}); process.exit(1)`],
      timeoutMs: 10_000,
      path: aFile(),
      onScanError: 'quarantine',
    });
    expect(verdict.reason).toBeDefined();
    expect(verdict.reason).not.toContain('\n');
    expect(verdict.reason!.length).toBeLessThanOrEqual(201);
    expect(verdict.reason).not.toContain(home);
    // Windows 是 `~\`，POSIX 是 `~/`
    expect(verdict.reason).toMatch(/^infected at ~[/\\]/);
  });

  it('文件路径作为末参传给扫描器（argv 追加，不经 shell）', () => {
    const path = aFile();
    const verdict = scanArtifact({
      // 扫描器把「末参」原样输出并退出 0：证明 bridge 把 path 放在了 argv 最后
      command: [NODE, '-e', 'process.stdout.write(process.argv[process.argv.length - 1]); process.exit(0)'],
      timeoutMs: 10_000,
      path,
      onScanError: 'quarantine',
    });
    expect(verdict.clean).toBe(true);
  });
});
