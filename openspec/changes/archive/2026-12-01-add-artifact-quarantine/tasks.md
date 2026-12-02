## 1. 实现

- [x] 1.1 `src/core/errors.ts` 受控错误码 33 → 34：`artifact_quarantined`（HTTP 423）
- [x] 1.2 `src/infra/config.ts` `[artifact]` 段 +3：`scan_command`（非空字符串数组校验）、`scan_timeout_ms`（`resolveArtifactScan` 夹 1000~600000，默认 30000）、`on_scan_error`（枚举校验，默认 quarantine）；serialize 同步
- [x] 1.3 `src/core/artifact-scan.ts`：`spawnSync` 纯数组无 shell + `windowsHide` + maxBuffer 64KiB；exit 0=干净 / 非 0=判不净（与策略无关）；spawn 失败与超时（signal）= 扫描器故障 → `onScanError` 归属；reason 首行 ≤200 单行 `redactDiagnostic` 脱敏；空 command 防御守卫（noUncheckedIndexedAccess）
- [x] 1.4 `session-store.ts`：CREATE TABLE 加列 + `table_info` 探测 ALTER（SCHEMA_VERSION 6→7）；`ArtifactRecord/ArtifactRow` 增字段；`commitArtifact` 透传 + 持久化事件 payload 带 `quarantineReason`；`releaseQuarantine` 三态返回
- [x] 1.5 `artifact-transfer.ts`：`completeUpload` SHA 校验后同步扫描——**扫描对象恒为 target**（e2e 抓出的真 bug：按 rename 前的旧布尔值会扫到已消失的 temp）；emit 与持久化事件带字段；`startDownload` 拒绝隔离件；`artifactPath` 返回 `quarantineReason`
- [x] 1.6 `task-dispatch.ts` `dispatchGetArtifact`：归属校验后、读取前 deny `artifact_quarantined`
- [x] 1.7 `control-plane.ts` `handleArtifactDownload`：423 problem `artifact_quarantined`
- [x] 1.8 `protocol.ts`：`task_artifact` 增可选 `quarantineReason?: string`（gate 高风险检查确认活跃提案覆盖）
- [x] 1.9 CLI `agent-bridge artifacts list | release <artifactId>`（新 `src/commands/artifacts.ts` + dispatch + help；release 写审计日志 `artifact_release`）

## 2. 测试（先红后绿）

- [x] 2.1 `test/artifact-scan.test.ts` 8 例：真实 node 进程四形态（exit 0 / 非 0 带输出 / 非 0 无输出 / stderr 回退）× `on_scan_error` 两策略 + reason 压行截断脱敏（home→~、LONG_RUN 折叠）+ 末参传递验证
- [x] 2.2 `test/artifact-quarantine.test.ts` 7 例：判不净全链（提交成功带原因、CAS 保留、上行与持久化事件带字段、配额照计）、startDownload+get_artifact 拒绝（正文不进帧）、release 三处恢复、release 三态、扫描器故障两策略、未配置=行为不变、扫描对象是 rename 后 target
- [x] 2.3 迁移：`session-store-migrate.test.ts` 扩 v6→v7（DROP COLUMN + user_version=6 复刻老库 → 补列、老行 NULL=可用、新行可带标记）
- [x] 2.4 控制面：`GET /v1/sessions/:sid/artifacts/:aid` 隔离件回 423 + problem code（坑：makeDeps 预建 manager 绑自己的 :memory: store，且 `artifactsOf` 优先 `artifactsForTenant`——两个都要换绑测试 store）
- [x] 2.5 WS e2e：真上传全链（start→ready→chunk→ack→complete→committed）→ `task_artifact` 带 `quarantineReason` → `get_artifact` 回 found:false+码。**坑**：上传挂已终态任务时 `task_artifact` 被 Emitter 终态幂等闸门丢掉（设计内——事件不豁免，平台靠 upload_result+快照补），改用只建会话行、从未跑任务的 taskId
- [x] 2.6 全量 vitest **80 文件 817 passed / 1 skipped**（净增 18 例）+ `npm run gate` 全绿（类型/单测/构建/protocol 高风险提案检查/契约/提案/归档 ✅）+ `harness:validate` 通过
- [x] 2.7 突变取证：①扫描钩子+startDownload+get_artifact+release 四处同时短路 → 隔离单测 5 红（不依赖扫描的 2 例保持绿）；②控制面 423 短路 → 控制面 + e2e 各红一例。复原全绿

## 3. 契约与文档

- [x] 3.1 README×2：命令清单 + `artifacts` 组、`[artifact]` 段 +3 行、错误码表 +1（423）、扫描与隔离说明段（契约/归属/释放/不回溯）
- [x] 3.2 asyncapi：错误码 +1、`task_artifact.quarantineReason` 字段说明；站点 overview 两语 +1 行、cli.md 两语 + `artifacts` 节；`gen-reference.mjs` 重生成
- [x] 3.3 `contracts:check` ✅（受控错误码 34 个）+ `doc:check` ✅（命令清单含 artifacts）+ `site check` ✅（i18n 对等 15×2）

## 4. 归档

- [x] 4.1 specs 增量已合并进 `openspec/specs/bridge-protocol/spec.md`（新增 Requirement「附件入站扫描与隔离」+ 5 个 Scenario，紧跟「附件存储配额」）
- [ ] 4.2 由人工执行 `mv openspec/changes/add-artifact-quarantine openspec/changes/archive/<日期>-add-artifact-quarantine`
