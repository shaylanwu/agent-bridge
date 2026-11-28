## 1. 实现

- [ ] 1.1 `src/core/errors.ts` 受控错误码 33 → 34：`artifact_quarantined`（HTTP 423）
- [ ] 1.2 `src/infra/config.ts` `[artifact]` 段新增三项：`scan_command`（非空字符串数组，可选）、`scan_timeout_ms`（默认 30000，夹 1000~600000）、`on_scan_error`（`quarantine|allow`，默认 quarantine，非法值 invalidConfig）；`resolveArtifactScan()` 解析器 + 注释
- [ ] 1.3 `src/core/artifact-scan.ts`（新）：`scanArtifact({ command, timeoutMs, path, onError })` → `{ clean, reason? }`；`spawnSync(command[0], [...command.slice(1), path])` **纯数组无 shell**、`windowsHide`、`maxBuffer` 64 KiB、超时/非 0 按 onScanError 归属；reason 取首行 ≤200 字符单行脱敏
- [ ] 1.4 `src/core/session-store.ts`：`artifacts` 表加列 `quarantine_reason`（table_info 探测 + ALTER TABLE）；`ArtifactRecord` 增 `quarantineReason?`；`commitArtifact` 接受 `quarantineReason?`；新增 `releaseQuarantine(artifactId, tenantId)`；迁移回归用例
- [ ] 1.5 `src/core/artifact-transfer.ts`：`completeUpload` 在整文件 SHA 校验后、commitArtifact 前调 `scanArtifact`（deps 增 `scan?`）；隔离仍落 CAS+DB 行；`task_artifact` emit 带 `quarantineReason`；`startDownload` 拒绝 quarantine 的 artifact（`artifact_quarantined`）；`artifactPath()` 返回 `quarantineReason`
- [ ] 1.6 `src/app/task-dispatch.ts` `dispatchGetArtifact`：`record.quarantineReason` → `deny('artifact_quarantined')`（在归属校验之后、读取之前）
- [ ] 1.7 `src/transport/control-plane.ts` `handleArtifactDownload`：quarantine → problem 423 `artifact_quarantined`
- [ ] 1.8 `src/protocol.ts`：`task_artifact` 上行消息增可选 `quarantineReason?: string`（**高风险文件，本提案覆盖**；字段变更同批更新 asyncapi + 站点）
- [ ] 1.9 CLI `agent-bridge artifacts release <artifactId>`（新命令组 `src/commands/artifacts.ts` + 分发接线）：清 quarantine_reason + 记日志；artifactId 不存在/未隔离 → 明确报错

## 2. 测试（先红后绿）

- [ ] 2.1 单测 `test/artifact-scan.test.ts`：真实 `node -e process.exit(0)` 干净 / `exit(1)` 非干净 / 超时 / spawn 失败（不存在的命令）四形态 × `on_scan_error` 两策略
- [ ] 2.2 单测 `test/artifact-quarantine.test.ts`：非 0 → commit 后 `quarantineReason` 落库 + `task_artifact` emit 带字段；`startDownload` 回 `artifact_quarantined`；`get_artifact` 回 found:false+码；`releaseQuarantine` 后三处全部放行（读数一致）；未配置 scan_command → 行为与今天完全一致
- [ ] 2.3 迁移用例：老库（无 quarantine_reason 列）打开后列存在、老行 NULL=可用（`session-store-migrate.test.ts` 扩展）
- [ ] 2.4 控制面：`GET /v1/sessions/:sid/artifacts/:aid` 对隔离项回 423 problem
- [ ] 2.5 WS e2e：`scanCommand = [process.execPath, '-e', 'process.exit(1)']` 真走一次上传 → 平台收到带 `quarantineReason` 的 `task_artifact`；随后 `get_artifact` 回 `artifact_quarantined`
- [ ] 2.6 全量 vitest + `npm run gate` + `npm run harness:validate` 全绿（贴输出）
- [ ] 2.7 突变取证：扫描钩子短路 → 隔离用例红；读回拦截去掉任一（get_artifact / 控制面 / startDownload）→ 对应用例红；release 不清列 → 放行用例红

## 3. 契约与文档

- [ ] 3.1 README×2：`[artifact]` 段 +3 项说明（含失败关闭语义与「不回溯」约定）、错误码表 +1（423）、`artifacts release` 命令说明
- [ ] 3.2 `task_artifact` 字段文档（asyncapi + 站点 messages 表）+ 错误码同步；`gen-reference.mjs` 重生成
- [ ] 3.3 `npm run contracts:check` + `npm --prefix site run check` 全绿

## 4. 归档

- [ ] 4.1 specs 增量合并进 `openspec/specs/bridge-protocol/spec.md`
- [ ] 4.2 由人工执行 `mv openspec/changes/add-artifact-quarantine openspec/changes/archive/<日期>-add-artifact-quarantine`
