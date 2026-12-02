## ADDED Requirements

### Requirement: 附件入站扫描与隔离

bridge SHALL 支持可选的外置扫描器：`[artifact] scan_command`（argv 字符串数组；bridge 把
附件临时文件路径追加为最后一个参数，**纯数组传递、不经 shell**）配置后，`artifact_upload_complete`
在整文件 SHA-256 校验之后、提交 CAS 之前**同步**执行扫描（超时 `scan_timeout_ms`，默认 30000，
夹 1000 ~ 600000）。判定契约：退出码 0 = 干净，任何非 0 或超时/无法执行 = 不干净；
后者可经 `on_scan_error = "quarantine" | "allow"` 调整归属（默认 **quarantine**，失败关闭）。
未配置 `scan_command` 时行为与无此能力完全一致。

判不净的附件 SHALL 仍提交到 CAS 与元数据表（证据保留、照常计入配额、可 TTL 回收），
但标记 `quarantine_reason`（扫描器输出首行，≤200 字符、单行、按日志同口径脱敏），
`task_artifact` 上行消息携带可选 `quarantineReason`。被隔离的附件 SHALL 拒绝一切内容读取：
WS `get_artifact` 回 `artifact_content { found:false, errorCode:'artifact_quarantined' }`、
控制面下载端点回 HTTP 423、分块下载 `startDownload` 拒绝。本机 CLI
`agent-bridge artifacts release <artifactId>` SHALL 清除隔离标记（本地管理面，不提供任何
远端释放通道）；扫描不回溯历史附件，配置清空不撤销既有隔离。

#### Scenario: 扫描通过

- **WHEN** 配置了 `scan_command` 且扫描器退出码为 0
- **THEN** 附件按普通路径提交：`task_artifact` 不带 `quarantineReason`，全部读回通道正常

#### Scenario: 判不净隔离

- **WHEN** 扫描器退出码非 0
- **THEN** 附件带 `quarantine_reason` 提交；`task_artifact` 携带 `quarantineReason`；
  `get_artifact` 回 `artifact_quarantined`（423）、分块下载与控制面下载均拒绝

#### Scenario: 扫描器失败按策略归属

- **WHEN** 扫描器超时或无法执行
- **THEN** `on_scan_error = "quarantine"`（默认）按判不净隔离；`= "allow"` 才提交为可用

#### Scenario: 误报释放

- **WHEN** 本机执行 `agent-bridge artifacts release <artifactId>`
- **THEN** 该 artifact 的 `quarantine_reason` 清除，三处读回通道恢复；操作写日志

#### Scenario: 未配置扫描器

- **WHEN** `[artifact]` 未配置 `scan_command`（或缺省整个段）
- **THEN** 不执行任何扫描，行为与 capabilities 引入前完全一致
