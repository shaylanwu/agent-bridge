## 1. 实现

- [ ] 1.1 `src/core/session-store.ts`：`deleteSession` 事务内收集本会话 artifacts 的 storage_key，提交后对每个 key 探测同租户剩余引用，返回值增 `orphanedKeys: string[]`
- [ ] 1.2 `src/commands/sessions.ts`：purge 后对 `orphanedKeys` 逐个删 `stateDir()/artifacts/<key>`（单失败告警不翻转结果），汇总回收文件数与字节数
- [ ] 1.3 `src/core/artifact-transfer.ts`：新增 `cleanupOrphans({ dryRun })`——扫 CAS 根 `<tenant>/sha256/xx/` 与 DB 引用集合求差，删差集文件；返回 `{ scanned, filesRemoved }`
- [ ] 1.4 `src/transport/control-plane.ts`：`POST /v1/artifacts:gc` body 增 `mode: "ttl" | "orphans"`（默认 ttl 向后兼容；非法值 400）；orphans 转发 `cleanupOrphans`
- [ ] 1.5 asyncapi gc 消息 + README×2（purge 行为、gc mode 参数）+ 站点同步

## 2. 测试（先红后绿）

- [ ] 2.1 引用保持判别式：同内容传两个会话（同 storage_key）→ purge A 后文件在、B 可读；purge B 后文件删（`test/artifact-refcount.test.ts` 新建）
- [ ] 2.2 `orphanedKeys` 正确性：A、B 共享 + C 独占 → purge A 返回 C 的 key 不含共享 key；purge B 返回共享 key
- [ ] 2.3 `cleanupOrphans`：盘上无引用文件删、被引用文件幸存、dryRun 只报告不删；返回计数正确
- [ ] 2.4 控制面：`gc {mode:"orphans"}` 走孤儿扫描、`{mode:"ttl"}` 行为不变、缺省行为不变、非法 mode 400
- [ ] 2.5 purge CLI：orphanedKeys 删除成功/失败两形态（失败不翻转 purge 结果）
- [ ] 2.6 全量 vitest + `npm run gate` + `harness:validate` 全绿（贴输出）
- [ ] 2.7 突变取证：①`orphanedKeys` 探测去掉（恒返回空数组）→ 引用保持用例红；②`cleanupOrphans` 差集求反（删被引用的）→ 幸存断言红；③gc mode 分流短路 → 控制面用例红

## 3. 契约与文档

- [ ] 3.1 README×2：`sessions purge` 增「级联回收无引用 CAS 文件」说明；`/v1/artifacts:gc` 增 `mode` 参数表
- [ ] 3.2 asyncapi gc 请求/响应字段；站点 control-plane reference 重生成
- [ ] 3.3 `contracts:check` + `doc:check` + `site check` 全绿

## 4. 归档

- [ ] 4.1 specs 增量合并进 `openspec/specs/bridge-protocol/spec.md`
- [ ] 4.2 由人工执行归档 mv（与 add-artifact-quarantine 一并）
