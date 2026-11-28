# design：配额维度与记账口径（add-artifact-quota）

## 维度选择（两个，不做 per-session）

- `max_artifact_bytes`（单件，默认 512 MiB）：最直观的第一道闸——单件超大直接拒在 start。
- `max_total_bytes`（租户 CAS 总量，默认 2 GiB）：磁盘保护的真正目标。
- **不做 per-session**：feed 预算已有 per-session artifact 事件窗口（默认 50 条）约束「一个任务能
  产生多少条目」；存储侧再切 session 维对磁盘保护是冗余切分，且配置心智翻倍。真实诉求出现再加。

## 记账口径（关键决策）

总量 = **committed CAS 去重合计 + 在途 upload 声明量 + 本件 size**：

1. **committed 按 storage_key 去重**：CAS 是内容寻址，同 sha256 两份 artifact（不同 artifactId）
   只占一个文件。按行 SUM 会高估占用（把去重红利抹掉），按
   `SELECT COALESCE(SUM(s),0) FROM (SELECT MAX(size) AS s, storage_key FROM artifacts WHERE
   tenant_id=? GROUP BY storage_key)` 计真实占盘。
2. **在途必须计数**：临时文件在 commit 前就真实落盘（`.tmp/`），N 个并发上传各不超限也能
   合计撑爆盘——只查 committed 会留下这个洞。在途 =
   `SELECT COALESCE(SUM(size),0) FROM artifact_transfers WHERE tenant_id=? AND direction='upload'
   AND state='uploading'`。
3. **download 方向必须排除**：`artifact_transfers` 表里下载传输的 state 也叫 `uploading`
   （历史命名），但它只读不写盘——不过滤 direction 会把下载量错计入配额。
4. **aborted 必须排除**：见下面「ENOSPC 记账陷阱」。
5. **保守偏差（已知可接受）**：本件与既有 CAS 内容同 sha256 时仍按新件计入（提前拒绝方向）；
   重放已 committed 传输走幂等分支不新增量。

## ENOSPC 记账陷阱（本提案最重要的边界）

`writeChunk` 的 `writeSync` 抛 ENOSPC 时，若只回失败帧、不把传输记录置 `aborted`：
该 transfer 永远停留在 `state='uploading'`（唯一清理路径是 24h 的
`cleanupStaleTransfers`），**在途记账永久包含它的声明量**——之后所有正常上传被系统性误拒，
磁盘已满 + 配额被幽灵占位双重卡死。所以 ENOSPC 分支必须**当场**：置 aborted、删临时文件、
回 `storage_full`。测试 2.5 专门钉这一条。

## start 拒绝回帧

现状 `startUpload` 失败只写本地日志（平台零感知）。修复沿用既有先例：download 方向
`startDownload` 失败时回 `artifact_download_result { transferId: msg.operationId }`
（`session.ts` 下载分支既有行为）。上传方向对称：`artifact_upload_result
{ transferId: msg.operationId, status:'failed', errorCode }`。不新造 wire 消息。

## HTTP 映射

- `artifact_quota_exceeded` → **413**（Payload Too Large——语义正对）；
- `storage_full` → **507**（Insufficient Storage——RFC 语义就是它）。

## 错误码与版本

`artifact_upload_result.errorCode` 是 `errorCode?: string` 自由字符串——新增受控码**不动
protocol.ts**（高风险文件零触碰）。受控表在 `src/core/errors.ts`（31 → 33），契约文档
（README×2 / asyncapi / 站点 / 受控码表）同批同步。按 `VERSIONING.md` 判定表：新增配置能力 +
新增受控错误码 = **feat → minor（1.3.0）**；发版须用户点头，提案评审时一并定。
