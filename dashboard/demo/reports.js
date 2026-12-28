/* DeepReview Dashboard — Sample Markdown AI Review Reports for Demo Mode */

export const REPORT_101 = `---
pr: 101
repo: example/demo-repo
head_sha: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b
verdict: needs-work
reviewed_at: 2026-12-28T10:30:00Z
skill: deepreview
domain: backend-api
ci_status: failed-likely-unrelated
roadmap_ref: docs/webhook-reliability-roadmap.md
roadmap_hash: 8a3f91c20b4d
roadmap_status: partial
review_round: 2
prev_head_sha: 4e2c1190b77a65c12098fe4310a5520c8b7f1200
delta_mode: incremental
delta_counts: resolved:1,open:2,new:0
reviewer_models: anthropic:claude-sonnet-4 + openai:gpt-4.1
---

# PR #101: Add idempotent webhook retry queue with exponential backoff

> **Author**: @alex-chen | **State**: OPEN | **Date**: 2026-12-28
> **Branch**: \`feat/webhook-retry-queue\` → \`main\` | **Labels**: \`backend\`, \`ready\`
> **Changes**: +342 -48 lines across 6 files | **规则域**: \`general\`, \`backend-api\` | **Round**: 2 (\`incremental\`)

---

## 1. 总结 (Summary)

本 PR 为 Webhook 投递子系统新增了带指数退避（Exponential Backoff）的异步重试队列，并通过 \`delivery_id\` 幂等键避免上游超时重试导致的重复投递。第 2 轮已修复默认退避基线配置问题（\`R1-F3\`），但数据库事务持锁期间执行外部 HTTP 调用以及幂等键并发写入竞态仍待解决。

## 2. 背景与动机 (Background & Motivation)

下游 Webhook 接收端偶发 502/504 时，旧实现仅在 API 请求线程内重试一次，导致偶发抖动直接丢事件并拖慢接口响应。新方案引入落盘队列表与 Worker 退避调度。

## 3. 代码修改分析 (Code Change Analysis)

### 3.1 修改的模块

| 模块 | 文件 | 核心改动 | 风险分级 |
| --- | --- | --- | --- |
| 数据库迁移 | \`src/storage/migrations/0014_webhook_queue.sql\` | 新增 \`webhook_deliveries\` 表与状态索引 | Tier 1 |
| 队列调度器 | \`src/api/webhook_worker.py\` | 拉取、投递、退避与死信流转 | Tier 2 |
| 入口契约 | \`src/api/webhooks.py\` | 写入 \`delivery_id\` 幂等键 | Tier 2 |

### 3.2 架构 / 流程图

\`\`\`mermaid
flowchart TD
    A["业务事件触发"] --> B["webhooks.py 生成 delivery_id"]
    B --> C{"数据库幂等检查"}
    C -->|"已存在"| D["直接返回 200"]
    C -->|"不存在"| E["写入 PENDING 队列"]
    E --> F["webhook_worker.py 拉取"]
    F --> G["HTTP POST 投递"]
    G -->|"2xx"| H["标记 DELIVERED"]
    G -->|"5xx / 超时"| I["计算指数退避 next_retry_at"]
\`\`\`

## 6. 风险与潜在问题 (Risk Analysis)

### 路线对齐与细节回写建议

| 已兑现项 | 偏离或遗漏项 | 建议回写路线图 |
| --- | --- | --- |
| Phase 2 异步持久化重试队列与指数退避状态机 | 多 Worker 并发隔离（\`SKIP LOCKED\`）与连接池隔离尚未落地 | 已引入 \`WEBHOOK_BASE_DELAY_MS=1000\`，建议同步更新路线图默认参数表 |

## 7. Review 意见 (Findings)

### 本轮变更追踪表 (Round 2)

| ID | 严重度 | 上轮问题 | 当前状态 | 证据锚点 |
| --- | :---: | --- | :---: | --- |
| R1-F1 | ⚠️ | 数据库事务持有期间执行外部 HTTP POST | Unresolved | \`src/api/webhook_worker.py:74-96\` |
| R1-F2 | ⚠️ | 多 Worker 拉取缺少 \`SKIP LOCKED\` 且 \`delivery_id\` 无唯一约束 | Unresolved | \`src/storage/migrations/0014_webhook_queue.sql:8\` |
| R1-F3 | 📝 | \`WEBHOOK_BASE_DELAY_MS\` 默认值过低（500ms） | Resolved | \`src/config/settings.py:19\` 已调整为 \`1000\` |

**⚠️ [R1-F1]【性能】数据库事务持有期间执行外部 HTTP POST 投递** \`[已验证]\`
- **问题**：\`src/api/webhook_worker.py:74-96\` 在 \`with db.transaction():\` 内部直接调用 \`http_client.post(..., timeout=15)\`。
- **触发条件与影响**：下游超时高峰期会占满数据库连接池，拖垮主站 API。
- **行动**：建议作者拆分为短事务抢占租约 + 事务外 HTTP 投递 + 短事务写回状态。

**⚠️ [R1-F2]【正确性】多 Worker 拉取缺少 \`FOR UPDATE SKIP LOCKED\` 且 \`delivery_id\` 无唯一约束** \`[已验证]\`
- **问题**：\`src/storage/migrations/0014_webhook_queue.sql:8\` 仅建普通索引，Worker 使用普通 \`SELECT ... LIMIT 50\`。
- **触发条件与影响**：双副本并发时会重复投递同一批 Webhook。
- **行动**：建议作者补充 \`UNIQUE\` 约束与 \`SKIP LOCKED\`。

## 8. 结论 (Verdict)

⚠️ NEEDS WORK — 需将外部 HTTP 调用移出数据库事务并补齐并发隔离；Buildkite 红灯 \`integration-flaky-network\` 在 \`main\` 近期失败 \`3/20\`，疑似 Flaky，可在看板一键重试。

## 9. 英文 Review 评论 (Copy-Paste English Comments)

**C1** \`src/api/webhook_worker.py:74-96\` — ⚠️ comment

\`\`\`text
Executing the outbound HTTP webhook request inside \`with db.transaction():\` holds a database connection open for up to 15s per delivery. Under downstream latency spikes, this can quickly exhaust the DB pool. Could you split this into a short claim transaction (marking rows as IN_PROGRESS with a lease timestamp), run the HTTP POST outside the transaction, and commit the result in a second short transaction?
\`\`\`

**C2** \`src/storage/migrations/0014_webhook_queue.sql:8\` — ⚠️ comment

\`\`\`text
The index on \`delivery_id\` is currently non-unique and the worker query reads pending rows without \`FOR UPDATE SKIP LOCKED\`, allowing duplicate deliveries across replicas. Consider adding a UNIQUE constraint with ON CONFLICT DO NOTHING and claiming batches via SKIP LOCKED.
\`\`\`

## 10. 英文总结评论 (Overall Review Summary)

\`\`\`text
Thanks for adding the persistent webhook retry queue—the backoff state machine and migration structure look clean. Before merging, please move outbound HTTP delivery outside the database transaction and add a UNIQUE constraint on delivery_id alongside FOR UPDATE SKIP LOCKED for multi-worker safety. The failing Buildkite integration-flaky-network job is also flaking on main (3/20 commits) and looks unrelated.
\`\`\`
`;

export const REPORT_104_STALE = `---
pr: 104
repo: example/demo-repo
head_sha: 7c1a9e2b3301f09ab2187710a8c50d992011ab42
verdict: needs-work
reviewed_at: 2026-12-27T18:10:00Z
skill: deepreview
domain: backend-api
ci_status: failed-to-look-at
---

# PR #104: Rotate JWT signing keys without invalidating active sessions

## 1. 总结 (Summary)

本 PR 引入双密钥环（Active + Previous Signing Key）以实现零停机 JWT 密钥轮换。旧版提交中 \`verify_token()\` 在 \`kid\` 缺失时未正确回退到上一代公钥，且当前分支在评审后又有新提交，需要重新运行 Skill 检查最新变更。

## 8. 结论 (Verdict)

⚠️ NEEDS WORK — 评审基于旧提交 \`7c1a9e2\`，作者已推送新提交 \`e4f281a\`，请重新触发 DeepReview。

## 9. 英文 Review 评论 (Copy-Paste English Comments)

**C1** \`src/auth/jwt_keyring.py:52-64\` — ⚠️ comment

\`\`\`text
When a legacy token arrives without a \`kid\` header, \`verify_token\` currently short-circuits after trying only the active key. Please iterate over both active and grace-period keys so existing sessions stay valid during rotation.
\`\`\`

## 10. 英文总结评论 (Overall Review Summary)

\`\`\`text
The dual-keyring design is solid for zero-downtime JWT rotation, but legacy tokens without a kid header need a fallback check against the previous key during the grace window.
\`\`\`
`;

export const REPORT_108_LGTM = `---
pr: 108
repo: example/demo-repo
head_sha: 51b8d4209e7a041f8c23b910e6d577ab092f31cc
verdict: lgtm
reviewed_at: 2026-12-28T09:15:00Z
skill: deepreview
domain: general
ci_status: passed
---

# PR #108: Add structured JSON output mode to CLI status command

## 1. 总结 (Summary)

为 CLI \`status\` 子命令新增 \`--json\` 输出选项，保持原有表格输出完全向后兼容，单测覆盖正常、空列表与错误退出码三种场景。Buildkite 全部任务绿灯，代码简洁清晰。

## 8. 结论 (Verdict)

✅ LGTM — 接口向后兼容，测试覆盖充分，CI 全绿，可直接合入。

## 10. 英文总结评论 (Overall Review Summary)

\`\`\`text
Clean, minimal addition of --json output for the status command with full backward compatibility and solid unit test coverage. CI is green—LGTM!
\`\`\`
`;

export const REPORT_119_BLOCK = `---
pr: 119
repo: example/demo-repo
head_sha: d8a0047c11f2be9014c70319aa42f6610bc3190e
verdict: block
reviewed_at: 2026-12-28T08:05:00Z
skill: deepreview
domain: backend-api
ci_status: failed-to-look-at
---

# PR #119: Cache tenant billing quota in in-memory LRU

## 1. 总结 (Summary)

本 PR 为租户计费配额查询新增了进程内 LRU 缓存以降低数据库读压力。但缓存键未包含 \`tenant_id\`，在多租户请求同一 \`plan_name\` 时会发生跨租户配额串读（🔴 严重安全与计费正确性缺陷）。

## 7. Review 意见 (Findings)

**🔴【安全】缓存键缺失 \`tenant_id\` 导致跨租户配额串读** \`[已验证]\`
- **问题**：\`src/billing/quota_cache.py:31\` 使用 \`key = f"quota:{plan_name}"\`。
- **触发条件与影响**：租户 A（已用完额度）与租户 B（同一 \`pro\` 套餐且余额充足）先后请求时，租户 B 会直接命中租户 A 的缓存并被错误限流，反之则导致超额免费放行。
- **行动**：作者应当立即将缓存键修改为 \`f"quota:{tenant_id}:{plan_name}"\` 并补充跨租户隔离单测。

## 8. 结论 (Verdict)

🔴 BLOCK — 缓存键缺失 \`tenant_id\` 会在多租户场景下直接触发跨租户配额串读，必须修复并解决分支冲突后方可合入。

## 9. 英文 Review 评论 (Copy-Paste English Comments)

**C1** \`src/billing/quota_cache.py:31\` — 🔴 blocking

\`\`\`text
The LRU cache key is currently keyed only by \`plan_name\` (\`quota:{plan_name}\`) without \`tenant_id\`. When two tenants on the same plan hit the same worker, one tenant's remaining quota is served to the other, either blocking valid requests or bypassing billing limits. Please include \`tenant_id\` in the cache key and add a multi-tenant isolation test.
\`\`\`

## 10. 英文总结评论 (Overall Review Summary)

\`\`\`text
Caching quota lookups makes sense, but the cache key in quota_cache.py omits tenant_id, causing cross-tenant quota leakage whenever two tenants share a plan on the same worker. Blocking until tenant_id is added to the cache key with a regression test and merge conflicts are resolved.
\`\`\`
`;
