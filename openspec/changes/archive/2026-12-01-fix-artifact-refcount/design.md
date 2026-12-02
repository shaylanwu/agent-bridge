# design：删除路径的职责切分（fix-artifact-refcount）

## 文件删除为什么放调用方，不放进 store

`SessionStore` 全程不持有 CAS 根目录（那是 `ArtifactTransferManager` 构造参数与 CLI 的
`stateDir()/artifacts`）。两条路合成一比强行给 store 注入根目录，职责就混了。切法：

- **store 只回答「哪些 key 刚刚失去全部引用」**（`orphanedKeys`）——这是纯 DB 事实，
  在删除事务提交后立刻可判：`SELECT 1 FROM artifacts WHERE tenant_id=? AND storage_key=?`
  对每个候选 key 探测，无行 = 失去全部引用；
- **调用方负责盘上删除**：CLI purge（增量）与 gc orphans 模式（存量扫描）。

## 引用判定必须同租户

storage_key 形如 `<tenant>/sha256/<ab>/<hex>`，物理上带租户前缀，跨租户不可能撞 key——
但引用探测仍显式 `WHERE tenant_id = ?`：语义上引用账本按租户记账，不给「跨租户同 key」
留任何假想的共享通道。

## 为什么需要孤儿扫描（增量修复不够）

`deleteSession` 修复只防**未来**的泄漏；存量部署里已经泄漏的文件（行已删、文件还在）
没有账本可查，只能按盘对账：扫 CAS 两级目录 → 与 DB 全部引用 key 集合求差 → 删差集。
这也是误删兜底：purge 时单个文件删除失败（Windows 句柄占用等）只告警，下次
`gc {mode:"orphans"}` 补收。

## purge 的错误语义

行删除（事务）成功 = purge 成功；文件删除失败**不翻转结果**——只 `out.warn` 单条 +
汇总里体现。理由：purge 的协议承诺是 `session_deleted`（410 生效），那是行层面的事；
文件晚点删不违反任何契约，多等一个 gc 周期而已。

## gc 端点的 mode 而非新端点

`POST /v1/artifacts:gc` 已存在（TTL 语义、dryRun 已有约定、`task:cancel` 权限）。
孤儿扫描是同一资源（CAS）同一动作（回收）的另一维度，加 `mode` 字段比开新端点干净；
默认 `ttl` 完全向后兼容——老调用方不带 mode 行为不变。

## 测试判别式（去重是引用计数最容易测错的点）

同内容上传到两个会话 → 同一 storage_key：purge 会话 A 后**文件必须在、B 的 artifact
仍可读**；再 purge B 后文件才删。只测「删了就没了」测不出引用计数——判别式必须是
「删一个、引用还在 → 保留」。孤儿扫描同理：被引用文件混在盘上必须幸存。
