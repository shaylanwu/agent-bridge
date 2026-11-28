/**
 * 入站附件扫描（add-artifact-quarantine）。
 *
 * 契约（proposal/design 定死）：
 *  - spawnSync **纯数组**传参（`[...command.slice(1), path]`），永不经 shell、不做任何拼接——
 *    与 infra/git.ts 同一红线；扫描器输出路径带空格也不例外；
 *  - 判决只认「跑起来给的结果」：exit 0 = 干净；exit 非 0 = **判不净**（隔离，与策略无关——
 *    扫描器 ran and judged，bridge 不猜退出码表）；
 *  - 「没跑起来」= spawn 抛错/返回 error（ENOENT 等）或超时被杀（signal）→ 属「扫描器故障」，
 *    归属交给 `onScanError`：默认 quarantine（失败关闭——用户配了扫描器就声明了不信任入站内容，
 *    扫描器坏了恰是最不该放行的时刻），显式 `allow` 才放行；
 *  - reason 取 stdout/stderr 首个非空行，压单行、≤200 字符、按日志同口径脱敏
 *    （redactDiagnostic：剥 URL query/fragment + 长串折叠 + home→~）——
 *    它会进 task_artifact 事件与 DB，不进 get_artifact 拒绝帧（码可分支，正文不进协议载荷）。
 */

import { spawnSync } from 'node:child_process';
import { redactDiagnostic } from './redact.js';

const REASON_MAX_CHARS = 200;

export interface ArtifactScanOptions {
  /** 扫描器 argv；文件路径由本函数追加为最后一个参数 */
  command: string[];
  timeoutMs: number;
  /** 待扫描文件路径（提交前的临时文件或 CAS 内文件） */
  path: string;
  /** 扫描器无法执行/超时的归属 */
  onScanError: 'quarantine' | 'allow';
}

export interface ArtifactScanResult {
  clean: boolean;
  /** 不干净时的原因（已脱敏压行截断）；clean 时不存在 */
  reason?: string;
}

function firstLine(text: string | undefined): string {
  if (!text) return '';
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== '') return trimmed;
  }
  return '';
}

function capReason(raw: string): string {
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  const redacted = redactDiagnostic(singleLine);
  return redacted.length > REASON_MAX_CHARS ? `${redacted.slice(0, REASON_MAX_CHARS)}…` : redacted;
}

export function scanArtifact(opts: ArtifactScanOptions): ArtifactScanResult {
  const bin = opts.command[0];
  if (!bin) {
    // 防御：config 解析层已挡空数组，这里不信任上游（noUncheckedIndexedAccess 也逼着显式处理）
    if (opts.onScanError === 'allow') return { clean: true };
    return { clean: false, reason: 'scan_failed: scan_command 为空' };
  }
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(bin, [...opts.command.slice(1), opts.path], {
      timeout: opts.timeoutMs,
      shell: false,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
  } catch (error) {
    // spawnSync 极少抛（参数非法等）；与 result.error 同归「扫描器故障」
    if (opts.onScanError === 'allow') return { clean: true };
    return { clean: false, reason: capReason(`scan_failed: ${(error as Error).message}`) };
  }
  if (result.error) {
    // ENOENT / 权限等：扫描器没跑起来 → onScanError 归属
    if (opts.onScanError === 'allow') return { clean: true };
    return { clean: false, reason: capReason(`scan_failed: ${result.error.message}`) };
  }
  if (result.status === 0) return { clean: true };
  if (result.status === null) {
    // 被信号终止（含超时 SIGTERM）：没有判决 → 扫描器故障 → onScanError 归属
    if (opts.onScanError === 'allow') return { clean: true };
    return {
      clean: false,
      reason: capReason(`scan_failed: terminated by ${result.signal ?? 'signal'} (timeout=${opts.timeoutMs}ms)`),
    };
  }
  // 扫描器跑完并给出非 0 判决 = 判不净（与 onScanError 无关）
  const detail = firstLine(result.stdout?.toString('utf8')) || firstLine(result.stderr?.toString('utf8'));
  return { clean: false, reason: capReason(detail || `scanner exit=${result.status}`) };
}
