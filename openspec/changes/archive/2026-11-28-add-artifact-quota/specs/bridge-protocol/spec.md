## ADDED Requirements

### Requirement: 附件存储配额

bridge SHALL 对平台上传的附件执行两级配额：单件体积上限（`[artifact] max_artifact_bytes`，默认
512 MiB）与租户 CAS 总量上限（`[artifact] max_total_bytes`，默认 2 GiB；任一维度置 `0` 即关闭
该维约束，非法值按 0 失败关闭）。总量记账 SHALL 覆盖已提交 CAS（同内容按 storage_key 去重合计）
与在途上传（direction=upload 且 state=uploading 的声明体积合计；下载方向与已中止传输不计入）。

命中任一配额时 bridge SHALL 在 `artifact_upload_start` 阶段拒绝并回
`artifact_upload_result { status:'failed', errorCode:'artifact_quota_exceeded' }`，不得开始接收
chunk。`artifact_upload_start` 因任何原因失败（配额、会话不存在等）SHALL 回失败帧，不得只写
本地日志对平台静默。写盘遇到 ENOSPC/EDQUOT 时 bridge SHALL 中止该传输、清理临时文件、回
`artifact_upload_result { status:'failed', errorCode:'storage_full' }`，且传输记录不得停留在
uploading 状态（否则其声明量会永久占用在途记账，系统性误拒后续上传）。

#### Scenario: 单件超限

- **WHEN** 平台声明的上传 `size` 超过 `max_artifact_bytes`
- **THEN** start 阶段拒绝并回 `artifact_quota_exceeded`，零 chunk 落盘

#### Scenario: 租户总量超限

- **WHEN** 已提交 CAS（去重合计）+ 在途上传声明量 + 本件体积超过 `max_total_bytes`
- **THEN** start 阶段拒绝并回 `artifact_quota_exceeded`；同 sha256 内容在 CAS 中只按一份计

#### Scenario: 磁盘写满

- **WHEN** chunk 写入遇到 ENOSPC
- **THEN** 传输中止、临时文件被清理、平台收到 `storage_full` 失败帧；该传输不再计入在途记账，
  后续上传不被幽灵占位误拒

#### Scenario: start 拒绝必须可感知

- **WHEN** `artifact_upload_start` 因配额或会话不存在等原因失败
- **THEN** 平台收到 `artifact_upload_result` 失败帧（`transferId` 为本次 `operationId`），
  而不是只写本地日志后静默
