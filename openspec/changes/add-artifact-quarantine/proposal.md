# 提案：附件入站扫描与隔离（add-artifact-quarantine）

## Why

平台上传的附件**原样落 CAS、原样读回**：`completeUpload` 验完 SHA-256 即提交，
`get_artifact` / 控制面 `GET /v1/sessions/:sid/artifacts/:aid` / 分块下载通道把字节交给
任何 `task:read` 持有者——**没有任何环节检查内容是什么**。SHA 校验防的是「传输损坏」，
防不了「内容本身恶意」（平台被入侵、上游构建产物带毒、用户误传可执行文件）。

bridge 是用户本机上的信任边界：远端推来的东西在「被标记可用」之前应当可被检查。
现状没有扫描钩子、没有隔离态、事件与读回都不带任何判决——这是台账「附件容量与安全」
里明确列出的缺口（入站扫描/quarantine）。

## What Changes

- `[artifact]` 配置段新增三项：
  - `scan_command`（TOML 字符串数组，可选）：外置扫描器 argv，bridge 把附件临时文件路径
    **追加为最后一个参数**；纯数组传递、不经 shell（与 `spawnSync('git', [...])` 同规则）。
    不配置 = 不扫描（向后兼容，行为与今天完全一致）。
  - `scan_timeout_ms`：默认 30000，夹 1000 ~ 600000。
  - `on_scan_error`：`"quarantine" | "allow"`，默认 **`"quarantine"`（失败关闭）**——
    扫描器配了但跑不起来/超时/被杀，按「不干净」处理；宁可挡，不可漏。
- 判定契约：**退出码 0 = 干净；任何非 0 = 隔离**。不区分「染毒」与「扫描器报错」
  （各家扫描器退出码语义不一，通用契约只认 0/非 0）；`on_scan_error` 只决定后者归属。
  stdout/stderr 首行（≤200 字符、单行、按日志同口径脱敏）存为 `quarantine_reason`。
- 扫描点：`completeUpload` 整文件 SHA 校验之后、`commitArtifact` 之前，同步执行。
  隔离的附件**仍落 CAS + 落 DB 行**（证据保留、可 TTL 回收、可人工释放），
  只是带 `quarantine_reason`；`task_artifact` 上行消息增可选 `quarantineReason`
  （向后兼容，不动 PROTOCOL_VERSION）。
- 读回拦截（三处，缺一不可）：
  - WS `get_artifact` → `artifact_content { found:false, errorCode:'artifact_quarantined' }`；
  - 控制面下载端点 → Problem 423 `artifact_quarantined`（RFC 4918 Locked 语义正对）；
  - 分块下载 `startDownload` → 拒绝（否则平台绕开 get_artifact 直接拿 chunk）。
- 受控错误码 33 → **34**：`artifact_quarantined`（HTTP 423）。
- 人工释放（误报出口）：`agent-bridge artifacts release <artifactId>` 本地 CLI 子命令，
  清 `quarantine_reason` 并记日志。**只开本机管理面**——远端平台被入侵后不得成为
  释放恶意附件的后门。
- 迁移：`artifacts` 表 `ALTER TABLE artifacts ADD COLUMN quarantine_reason TEXT`
  （`table_info` 探测，沿用 `sessions.native_session_id` 先例）。列 NULL = 可用；
  扫描只作用于「启用扫描之后的新提交」，**不回溯重扫历史**。

## Impact

- 协议：`task_artifact` 增可选字段 `quarantineReason`（向后兼容）；新增受控错误码
  `artifact_quarantined`。无 PROTOCOL_VERSION 变更。
- CLI：新增 `artifacts release` 子命令（本地、无 wire 面）。
- 适配器：无（适配器提取的 workspace 产物目前是**元数据 only、不落 CAS**，无内容可扫——
  记入 non-goals，等它真正落 CAS 时再扩展）。
- 文档：README×2（配置段 + 错误码表 + release 命令）、`contracts/asyncapi-3.0.yaml`、
  站点两语 overview + reference 重生成、正式 spec 增量。
- 风险级别：medium（`artifact-transfer.ts` / `session-store.ts` / `task-dispatch.ts` /
  `control-plane.ts` / `config.ts` / `commands/`）。`protocol.ts` 增可选字段——有本提案即可改。
- 版本影响：feat（新配置能力 + 新受控错误码 + 新 CLI 子命令）→ **minor**；发版须用户同意。

## Non-goals

- 扫描适配器提取的 workspace 产物（元数据 only，无 CAS 内容；以后落 CAS 时另提）；
- 异步扫描队列 / 重扫历史（同步扫描 + 超时上限已覆盖；异步会让「先下载后扫描」成为竞态）；
- 内容嗅探 / MIME 校验 / 启发式判毒（那是扫描器的活，bridge 只做调度与隔离）；
- 病毒库管理、扫描器安装（用户自带扫描器，bridge 只执行配置的 argv）；
- 自动释放 / 过期自动放行（隔离是证据，不是缓存）。
