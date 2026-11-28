# 提案：附件存储配额（add-artifact-quota）

## Why

CAS 附件存储目前**零配额**，是磁盘写满风险的最后一个无闸门入口（`openspec/project.md` 台账「附件容量与安全」的首项）：

- **单件体积无上限**：`artifact_upload_start` 接受平台声明的任意 `size`，写盘直到磁盘耗尽；
- **租户总量无上限**：committed CAS 无总量约束；
- **在途传输不计数**：N 个并发上传各自不超限也能合计撑爆盘（临时文件先落盘后提交）；
- **ENOSPC 无语义**：`writeChunk` 的 `writeSync` 裸抛 errno 错误，平台收到的是兜底码
  `artifact_upload_failed`，无法区分「重试有用」与「磁盘真满」；
- **start 阶段拒绝静默**：`startUpload` 失败只写本地日志、**对平台零帧**（`session.ts` 仅
  `opts.log('error')`）。配额拒绝若维持此行为，平台将无从得知要停，继续发 chunk 后收到
  `transfer_not_found`——错误码与真实原因脱节。

磁盘写满的爆炸半径是同机所有任务 + SQLite 状态库（事件写入同盘），与「EPIPE 带崩整个 bridge」
同级别的系统性风险。

## What Changes

- `src/infra/config.ts` 新增 `[artifact]` 段：`max_artifact_bytes`（单件上限，默认 512 MiB）、
  `max_total_bytes`（租户 CAS 总量上限，默认 2 GiB）；`0 = 关闭该维度`，非法值按 0 失败关闭
  （沿用 `[feed]` 段既有约定）。
- `ArtifactTransferManager` 构造注入 limits；`startUpload` 增两查：
  1. 单件：声明 `size > max_artifact_bytes` → 拒绝 `artifact_quota_exceeded`；
  2. 总量：`committed CAS（同 sha256 按 storage_key 去重合计） + 在途上传声明量（direction=upload
     且 state=uploading） + 本件 size > max_total_bytes` → 拒绝 `artifact_quota_exceeded`。
- `src/app/session.ts`：`artifact_upload_start` 失败**必须回帧**——
  `artifact_upload_result { transferId: msg.operationId, status:'failed', errorCode }`
  （沿用 download 方向 start 失败用 operationId 当 transferId 的既有先例）；default 与 perTenant
  两个 manager 实例都注入同一 limits。
- `writeChunk` 包住 `writeSync` 识别 errno `ENOSPC`/`EDQUOT`：传输置 `aborted`（**不得停留在
  uploading**——否则在途记账永久含它，把后续上传全部误拒）、删临时文件、抛 `storage_full`
  → 由既有 catch 链回 `artifact_upload_result{failed}`。
- `src/core/session-store.ts` 新增两条聚合查询：CAS 去重总量、在途 upload 声明量（按 tenantId）。
- 受控错误码 31 → **33**：`artifact_quota_exceeded`（HTTP 413）、`storage_full`（HTTP 507）。
  `artifact_upload_result.errorCode` 本就是自由字符串——**protocol.ts 零改动**。

## Impact

- 协议：无新 wire 消息、无字段变更（复用 `artifact_upload_result` 的既有形态）；新增 2 个受控
  错误码（不递增 `PROTOCOL_VERSION`）。
- CLI：无新命令；配置文件新增 `[artifact]` 段（可选，缺省用默认值）。
- 适配器：无。
- 文档：两份 README（错误码表 + `[artifact]` 配置段）、`contracts/asyncapi-3.0.yaml`、站点
  messages 页（`gen-reference.mjs` 重生成）、`errors.ts` 受控表、正式 spec 增量。
- 风险级别：medium（`artifact-transfer.ts` / `session-store.ts` / `config.ts`，均非高风险文件）。
- 版本影响：feat（新增配置能力 + 2 受控错误码）→ minor（1.2.3 → 1.3.0）；**发版须用户同意**。

## Non-goals

- 引用计数（GC 已有 TTL + 孤儿文件清理，`cleanupArtifacts`）；
- 入站附件扫描 / quarantine（台账下一项，另行提案）；
- per-session 存储配额（feed 已有 per-session artifact 窗口约束，磁盘保护的真正目标是租户级；
  维度越多配置心智越重，先两级起步）；
- `capacity_update` / `hello` 不加 artifact 水位字段（任务水位与存储水位属不同生命周期，混发
  会让平台把两者耦合处理；真需要再提案）。
