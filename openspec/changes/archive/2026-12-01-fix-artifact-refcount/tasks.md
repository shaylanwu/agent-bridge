## 1. 实现

- [x] 1.1 `src/core/session-store.ts`：`deleteSession` 事务内 `SELECT DISTINCT storage_key` 收集（CASCADE 删除前），提交后逐 key `WHERE tenant_id=?` 探测剩余引用，返回值增 `orphanedKeys: string[]`（未删除路径不带该字段）
- [x] 1.2 `src/commands/sessions.ts`：purge 后按 `orphanedKeys` 逐个删 `stateDir()/artifacts/<key>`（单失败 `out.warn` 不翻转），汇总回收文件数与字节数（`formatBytes`）
- [x] 1.3 `src/core/artifact-transfer.ts`：`cleanupOrphans({ dryRun })`——遍历 `<tenant>/sha256/<2 字符前缀>/` 两级目录与 DB 引用集合求差；CAS 根不存在返回零计数不抛错
- [x] 1.4 `src/transport/control-plane.ts`：gc body 增 `mode: "ttl"|"orphans"`（缺省 ttl 向后兼容；非法值 400）；orphans 走 `cleanupOrphans`，响应 `{ mode, dryRun, scanned, filesRemoved }`
- [x] 1.5 契约与文档：真源是 `contracts/openapi.control-plane.yaml`（gc 不在 asyncapi）——summary 与 mode/ttlDays/orphans 响应字段已更新；README×2 gc 行 + purge 注释；站点 sync-contracts + gen-reference 重生成

## 2. 测试（先红后绿）

- [x] 2.1 `test/artifact-refcount.test.ts` 引用保持判别式：同内容两会话（同 storage_key）→ purge A 后文件在、B 可下载；purge B → orphanedKeys=[key]，调用方按名单删后文件消失（store 只报告不删文件——职责切分按 design.md，测试按契约模拟调用方）
- [x] 2.2 orphanedKeys 正确性：A 持共享+独占、B 持共享 → purge A 只含独占 key；purge B 才轮到共享 key
- [x] 2.3 `cleanupOrphans`：植孤儿+被引用文件 → 孤儿删、被引用幸存；dryRun 只报告；返回计数正确；CAS 根缺失返回零计数
- [x] 2.4 控制面：`{mode:"orphans"}` 按盘对账（孤儿删/被引用幸存/响应字段）；非法 mode 400；缺省 ttl 行为不变
- [x] 2.5 CLI purge 成功/失败两形态（`AGENT_BRIDGE_CONFIG` 指临时目录直接调 `cmdSessions`）：成功形态文件真删；失败形态（CAS 路径换成目录使 rmSync 必炸）只告警、purge 结果不翻转、不碰 process.exit
- [x] 2.6 全量 vitest **81 文件 824 passed / 1 skipped**（净增 7 例）+ `npm run gate` 全绿 + `contracts:check`/`doc:check`/`site check` 全过
- [x] 2.7 突变取证：①`orphanedKeys` 探测短路 → 引用保持+orphanedKeys+CLI 成功形态 3 红；②`cleanupOrphans` 差集求反（删被引用的）→ 幸存断言红；③gc mode 分流短路 → 控制面用例红。复原全绿

## 3. 契约与文档

- [x] 3.1 README×2：gc 行改写（两种 mode + dryRun）、`sessions purge` 注释补「级联回收无引用 CAS 文件」
- [x] 3.2 `contracts/openapi.control-plane.yaml` gc 条目（mode/ttlDays/orphans 响应字段）；站点 sync + gen-reference 重生成两语 reference
- [x] 3.3 `contracts:check` ✅ + `doc:check` ✅ + `site check` ✅

## 4. 归档

- [x] 4.1 specs 增量已合并进 `openspec/specs/bridge-protocol/spec.md`（新增 Requirement「会话删除的 CAS 引用计数与孤儿回收」+ 4 个 Scenario，紧跟「附件入站扫描与隔离」）
- [ ] 4.2 由人工执行归档 mv（add-artifact-quarantine 与 fix-artifact-refcount 可一并）
