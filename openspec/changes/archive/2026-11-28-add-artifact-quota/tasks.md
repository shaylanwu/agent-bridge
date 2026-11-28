## 1. 实现

- [x] 1.1 `src/core/errors.ts` 受控错误码 31 → 33：`artifact_quota_exceeded`（HTTP 413）、`storage_full`（HTTP 507）
- [x] 1.2 `src/infra/config.ts` 新增 `[artifact]` 段：`max_artifact_bytes` / `max_total_bytes`（非负、0=关该维）；缺省默认 512 MiB / 2 GiB 在 `resolveArtifactLimits` 补齐（含 1:4 比例注释）
- [x] 1.3 `src/core/session-store.ts` 新增 `artifactCasBytes`（storage_key 去重 SUM）与 `uploadingBytes`（direction='upload' AND state='uploading'，注释钉住 download 排除与 aborted 排除两个易错点）
- [x] 1.4 `ArtifactTransferManager` 注入必选 `limits`；`startUpload` 增两查——检查点在全部幂等 return 之后（突变验证：挪到幂等分支之前则幂等用例变红）
- [x] 1.5 `writeChunk` 包 `writeSync` 识别 ENOSPC/EDQUOT：fd 关闭后删临时文件（Windows EBUSY）、传输置 `aborted`、抛 `storage_full`
- [x] 1.6 `src/app/session.ts`：`artifact_upload_start` 失败回 `artifact_upload_result { transferId: operationId, status:'failed', errorCode }`；default 与 perTenant 两个 manager 均注入 limits；`bootstrap.ts` 接 `resolveArtifactLimits(saved.artifact)`

## 2. 测试（先红后绿）

- [x] 2.1 单件超限：声明 size > max_artifact_bytes → start 拒绝 + 零残留（无传输记录/无在途记账/无临时文件）
- [x] 2.2 总量超限：committed + 在途 + 本件 > max_total_bytes → 拒绝；边界含等号（60+40=100 放行、60+41=101 拒）
- [x] 2.3 在途口径：未完成 upload 计入（500 字节声明可被观测）；download 方向（transfers 表 state 同叫 uploading）与 aborted 传输不计入
- [x] 2.4 `0` 关闭该维度：size 10^9 放行（另钉「已知保守偏差」用例：重传同内容按新件计、提前拒绝——防口径漂移）
- [x] 2.5 ENOSPC 模拟（vi.mock writeSync 抛 `{code:'ENOSPC'}`）：回 `storage_full`、临时文件已删、transfers 状态 aborted、后续上传不被幽灵占位误拒
- [x] 2.6 `test/e2e-ws-dispatch.test.ts` 补一例：小限额（64B）下超限上传 → 平台侧收到 `artifact_upload_result{failed, artifact_quota_exceeded}`，且无 ready 帧
- [x] 2.7 全量 vitest **77 文件 799 passed / 1 skipped**（净增 10 用例）+ `npm run gate` 全绿（8 项 ✅）+ `harness:validate` 通过

**突变取证（四组，每组只命中目标用例）**：①关配额+关回帧 → 4 个配额用例 + e2e 回帧用例红；②SQL 去重改成按行 SUM → 去重用例红；③ENOSPC 分支短路 → ENOSPC 用例红；④检查点挪到幂等分支前 → 幂等重放用例红。复原后全量回绿。

## 3. 契约与文档

- [x] 3.1 README.md / README.zh-CN.md：错误码表 +2 行；`[feed]` 段之后各加 `[artifact]` 配置段说明（默认值、0=关、记账口径、回帧语义、ENOSPC 行为）
- [x] 3.2 `contracts/asyncapi-3.0.yaml` 受控错误码 +2；站点 overview 两语错误码表 +2 行（413/507）；`gen-reference.mjs` 重生成 4 个 reference 页
- [x] 3.3 `npm run contracts:check` ✅（受控错误码 33 个与代码一致）+ `npm --prefix site run check` ✅（页脚 26×2 / changelog 11×2 / 端点 27 / i18n 15×2）

## 4. 归档

- [x] 4.1 specs 增量已合并进 `openspec/specs/bridge-protocol/spec.md`（新增 Requirement「附件存储配额」+ 4 个 Scenario，插在「会话快照、附件补取与历史分页」之后）
- [ ] 4.2 由人工执行 `mv openspec/changes/add-artifact-quota openspec/changes/archive/<日期>-add-artifact-quota`
