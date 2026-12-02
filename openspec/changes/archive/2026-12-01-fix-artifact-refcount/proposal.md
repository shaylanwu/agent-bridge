# 提案：会话删除的 CAS 引用计数与孤儿回收（fix-artifact-refcount）

## Why

台账「附件容量与安全」四项的最后一项。现状两条删除路径的引用计数行为不一致：

- `cleanupArtifacts`（TTL GC）：正确——删行后按 `storage_key` 检查剩余引用，无引用才删文件；
- `deleteSession`（`agent-bridge sessions purge` 的唯一实现）：CASCADE 删掉 artifacts 行后
  **从不删 CAS 文件**。行是引用账本的唯一载体，行一没，文件就成了任何 GC 都找不到的孤儿——
  **只进不出的磁盘泄漏**，且 CAS 去重放大它（10 个会话传同一文件只占一份盘，删 9 个会话也回收不掉）。
- 历史泄漏没有恢复通道：没有任何「按盘扫描、与引用账本对账」的机制。

## What Changes

- `SessionStore.deleteSession` 返回值增加 `orphanedKeys: string[]`：事务内先收集本会话
  artifacts 的 `storage_key`，删除后对每个 key 检查**同租户**是否仍有其他行引用，无引用者返回。
  **文件删除由调用方做**（store 不知道 CAS 根目录——store 管「引用事实」，文件系统是
  manager/CLI 的领地）。
- CLI `agent-bridge sessions purge`：拿到 `orphanedKeys` 后删 `stateDir()/artifacts/<key>`，
  单个删除失败只告警不失败（行已删、purge 已成功；漏删由孤儿扫描兜底），汇总输出回收字节数。
- `ArtifactTransferManager.cleanupOrphans({ dryRun })`（新）：遍历 CAS 根 `<tenant>/sha256/xx/`
  两级目录，与 DB 引用集合对账，无引用文件删除（或 dryRun 报告）。这是**存量泄漏的唯一恢复通道**。
- 控制面 `POST /v1/artifacts:gc` body 增 `mode: "ttl" | "orphans"`（默认 `"ttl"`，向后兼容）；
  orphans 模式转发给 `cleanupOrphans`，响应带 `scanned / filesRemoved` 同构字段。
- 不改 wire 协议、不加受控错误码（gc 响应字段向后兼容追加）。

## Impact

- 协议：无新消息；gc 端点请求/响应增可选字段（向后兼容，无 PROTOCOL_VERSION 变更）。
- CLI：`sessions purge` 行为增强（回收 CAS 文件 + 汇总输出），无新命令。
- 适配器：无。
- 文档：两份 README（sessions purge 说明、gc 端点 mode 参数）、asyncapi gc 消息、站点。
- 风险级别：medium（`session-store.ts` / `artifact-transfer.ts` / `control-plane.ts` /
  `commands/sessions.ts`；均非高风险文件）。
- 版本影响：feat（gc 新 mode + CLI 行为增强）→ minor；**与配额、隔离两个 feat 攒齐后一次推
  1.3.0**，不发零碎版本。

## Non-goals

- 自动/定时 GC（现有约定：TTL 与孤儿回收都是显式触发，不加后台任务）；
- 跨租户引用（storage_key 本身带租户前缀，物理隔离，不做跨租户引用计数）；
- 事件/turn 等其他表的级联策略（本提案只管 artifacts→CAS 文件这一条引用链）。
