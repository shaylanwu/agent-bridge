/**
 * `agent-bridge artifacts` —— 隔离附件的本机管理面（add-artifact-quarantine）
 *
 * 只有两个子命令，都只碰本机状态库：
 *  - `list`：列出被扫描隔离的附件（定位要复核/释放的 artifactId）；
 *  - `release <artifactId>`：清除隔离标记，恢复全部读回通道。
 *
 * 为什么 release 只存在于此：释放 = 「本机主人推翻扫描判决」。WS / 控制面不开任何
 * 释放端点——否则一个被入侵的平台（或拿到服务令牌的进程）就能直接释放自己推上来的
 * 恶意附件，隔离形同虚设。释放动作写审计日志。
 */

import { posFlag, strFlag, type Flags } from '../cli/flags.js';
import { C, out } from '../cli/render.js';
import { DEFAULT_TENANT, SessionStore } from '../core/session-store.js';
import { stateDbPath } from '../infra/config.js';
import { writeAudit } from '../infra/audit.js';

export function cmdArtifacts(flags: Flags): void {
  const sub = posFlag(flags, 1) || 'list';
  const tenantId = strFlag(flags, 'tenant') ?? DEFAULT_TENANT;

  if (sub !== 'list' && sub !== 'release') {
    out.error("未知子命令。用法：agent-bridge artifacts list | artifacts release <artifactId>");
    process.exit(1);
  }

  const store = new SessionStore(stateDbPath());
  try {
    if (sub === 'list') {
      const quarantined = store
        .listAllArtifacts(tenantId)
        .filter((artifact) => artifact.quarantineReason);
      if (!quarantined.length) {
        out.info('当前没有被隔离的附件。');
        return;
      }
      console.log(
        C.bold('\nARTIFACT_ID             SESSION                  大小       原因'),
      );
      console.log(C.dim('─'.repeat(100)));
      for (const artifact of quarantined) {
        console.log(
          `${artifact.artifactId.padEnd(24)}${artifact.sessionId.padEnd(25)}${String(artifact.size).padEnd(11)}${artifact.quarantineReason}`,
        );
      }
      console.log('');
      out.info(`共 ${quarantined.length} 个隔离附件。释放：agent-bridge artifacts release <artifactId>`);
      return;
    }

    const artifactId = posFlag(flags, 2);
    if (!artifactId || artifactId.trim() === '') {
      out.error('用法：agent-bridge artifacts release <artifactId>');
      process.exit(1);
    }
    const result = store.releaseQuarantine(artifactId, tenantId);
    if (result === 'not_found') {
      out.error(`未找到附件：${artifactId}`);
      process.exit(1);
    }
    if (result === 'not_quarantined') {
      out.info(`${artifactId} 没有隔离标记，无需释放。`);
      return;
    }
    writeAudit({
      at: new Date().toISOString(),
      action: 'artifact_release',
      outcome: 'allowed',
      taskId: artifactId,
      reason: 'quarantine cleared by local CLI',
    });
    out.ok(`✅ 已释放 ${artifactId}（隔离标记清除，读回通道恢复）`);
  } finally {
    store.close();
  }
}
