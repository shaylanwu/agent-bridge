## ADDED Requirements

### Requirement: 会话删除的 CAS 引用计数与孤儿回收

bridge SHALL 在删除会话（`sessions purge`）时对被级联删除的 artifacts 做引用计数：
事务内收集本会话全部 `storage_key`，提交后对每个 key 探测**同租户**剩余引用，
无任何行引用的 key 视为孤儿并由调用方删除对应 CAS 文件；仍有行引用的文件 SHALL 保留
（同内容被其他会话共享时，删一个会话不得使其他会话的附件不可读）。

bridge SHALL 提供按盘对账的孤儿扫描（`POST /v1/artifacts:gc` 的 `mode: "orphans"`，
默认 `"ttl"` 向后兼容）：遍历 CAS `<tenant>/sha256/` 目录与 DB 引用集合求差，
无引用文件删除（支持 dryRun 只报告）。这是存量泄漏（修复前 purge 遗留的孤儿文件）
的唯一恢复通道。purge 时单个 CAS 文件删除失败 SHALL NOT 翻转 purge 结果（行删除成功 =
`session_deleted` 生效；漏删由孤儿扫描兜底）。

#### Scenario: 共享内容引用保持

- **WHEN** 两个会话上传了相同内容（同 storage_key），purge 其中一个会话
- **THEN** CAS 文件保留，另一会话的 artifact 仍可正常读取

#### Scenario: 最后一个引用释放

- **WHEN** 删除持有某 storage_key 最后一个引用的会话
- **THEN** 对应 CAS 文件被删除，磁盘不再保留无引用内容

#### Scenario: 孤儿扫描回收存量泄漏

- **WHEN** 执行 `POST /v1/artifacts:gc { mode: "orphans" }`
- **THEN** 盘上无任何行引用的文件被删除（dryRun 只报告不删），被引用文件全部幸存

#### Scenario: purge 文件删除失败不翻转结果

- **WHEN** purge 成功删除会话行，但某个孤儿 CAS 文件删除失败（如句柄占用）
- **THEN** purge 仍成功（`session_deleted` 生效）；失败文件留待下一次孤儿扫描补收
