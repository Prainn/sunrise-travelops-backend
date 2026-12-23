# Sunrise TravelOps Backend

遵守[根导航](../AGENTS.md)。本文件仅保留 ESLint（`eslint.config.mjs`）、迁移命名校验（`scripts/check-migration-names.mjs`）与静态不变量测试（`test/architecture-invariants.spec.ts`）无法自动捕捉的后端约定。

## 架构与模块边界
- 运行栈以 `package.json` 为准（Node ≥24、NestJS 11/Express、TypeORM 0.3/pg、PostgreSQL 16）；**当前未使用 Redis、BullMQ、PM2**，不新增假设性缓存或队列。
- 不按业务名猜测目录：没有独立 `itineraries`/`quotations` 模块（均在 `src/inquiries/`）；修改接口按实际影响核对 Controller → DTO → Service → Entity/SQL → migration → Swagger → 前端消费者（含 fixture/mock/seed/历史记录），类型断言不能证明运行时结构正确。

## API 契约与合同同步
- **操作日志**：新增功能时，人工发起的业务操作必须接入系统操作日志。按编辑保存、发布、撤销等动作各记一条，记录操作人、目标和结果，不逐字段记录。同步核对前端人工标记、后端动作映射、日志筛选与测试，避免重复记录、自动请求和敏感内容入日志。
- 业务拒绝统一抛 `BusinessException` + 现有 `ErrorCode`，保留真实 HTTP 4xx/5xx，不以 200 代替错误；单资源不存在 404，空列表 200；分页 `{ list, total, page, pageSize }`；逐端点核对状态码、响应体与前端消费者。GET/PUT 通常 200，POST 默认 201，登录/刷新为 200。204 无响应体，文件及 health 沿用各自的包装例外。删除和范围外访问遵守对应业务合同；全局 ValidationPipe 启用转换、白名单及额外字段拒绝。DTO 校验不替代 Service 的资源归属、状态与乐观锁 `version` 检查；共享下拉接口（如 `/options`）不泄漏审计字段。
- **唯一 API 合同强制同步**：新增、更新或移除 HTTP 接口时，必须在同一任务内同步更新根 `docs/api/Sunrise TravelOps 后端说明.md` 对应主题章节（按实际注册路由核对方法、字段、权限/数据范围、响应、错误、分页、版本与幂等，含公开接口、非 `/api` 前缀与非 Swagger 接口；移除接口同步清理失效引用；不拆分新合同文件；仅更新 Swagger/DTO 不能替代 API 合同）。

## 数据库与业务不变量
- 应用启动关闭自动迁移，连接禁止 synchronize。只追加迁移，不修改已部署迁移；字段或校验规则变更须同步核对 **DTO、Service 与数据库约束**三层。
- `structured-itinerary.ts` / `structured-quotes.ts` 明细表没有对应 Entity，完整 schema 以迁移链为准，禁止按 ORM 差异删除已有表或约束。
- 持久化变更（尤其 DROP、rename、type change、JSONB 转换）须检查旧数据与恢复路径；日常业务不恢复 `data` JSONB 双写，冻结存档与审计 JSON 按现有设计保留。
- 金额沿用 `numeric` 与现有分币舍入工具、HTTP 两位小数字符串（当前仅人民币无汇率模型）；迁移不得截断历史精度或用当前资源价伪造旧参考价。
- 公共资源访问仍须校验动作权限、状态及引用有效性，不能以公共共享替代业务归属检查；稳定明细 ID、父版本、业务保存、调价历史与日志保持事务一致，试算/取消/失败不记成功历史。

## 验证、发布与数据安全
- 提交或发布前必须通过完整 `pnpm verify:release`。它依次检查迁移命名、运行全量 lint、检查源码和测试文件的 TypeScript 类型，再执行构建。单测、e2e 和集成测试按改动范围另行运行。
- 修改迁移除空库重复执行外，须在隔离 PostgreSQL 上验证代表性旧数据升级、约束及关键业务读取，禁止在业务库试错（无隔离环境须明确报告）。
- 生产发布前必须针对待发布准确版本通过隔离库 `pnpm test:isolation`（见[业务隔离自测](../docs/deployment/业务隔离自测.md)）与根 `node scripts/check-role-permissions.cjs`。
- 发布前核对目标环境 pending migrations 与当前版本；DROP、删数据、不可逆 JSON 转换等破坏性迁移**严禁标记 `migrations_compatible=true`**，须先获停写/备份/迁移/恢复方案授权；回滚前核实历史兼容标记和实际库结构。应用版本回退不会恢复数据库。已知标记错误时，须先修正服务器状态并验证数据库，才可回退到结构变更前的应用；环境变量/Secrets/DNS/TLS/Nginx/Compose/根权限脚本变更须单独检查与验收；备份与凭据禁入 Git。
- 日常修改在 `dev`（push 发布 dev），`main` 须 PR 检查通过后手动发布 prod（根部署命令仅用于 dev）。获授权 push 后按 repo/branch/准确 SHA 用 `gh run watch --exit-status` 等待最终结果，成功后核对线上实际版本、`/api/health` 与关键业务路径（特别是旧询盘/行程读取），不以邮箱通知或仅 `/api/health` 判定成功；失败或取消时报告运行链接、失败阶段及仍在线版本。旧行程验收分别验证有效父记录的 200 与软删父记录的 404。告警验收覆盖异常、恢复、数据过期及实际投递。
