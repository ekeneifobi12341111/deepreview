# DeepReview Reports Directory

本目录用于存放由本地 AI Review Skill 或 GitHub Actions 工作流生成的 PR Review 报告，并作为 PR 看板（`dashboard/`）的数据源。

## 目录与命名规范

推荐采用多仓库目录结构（支持一个 DeepReview 仓库同时服务多个 GitHub 仓库）：

```text
reports/
  <owner>/
    <repo>/
      pr-<NUMBER>-review.md
```

例如：

- `reports/vllm-project/vllm/pr-52921-review.md`
- `reports/example/demo-repo/pr-101-review.md`

看板在配置报告来源时，使用如下路径模板即可自动匹配任意仓库：

```text
DeepReview | ekeneifobi12341111/deepreview | reports/{owner}/{repo}/pr-{number}-review.md | *
```

如果只需要针对单个仓库，也完全兼容扁平结构：

```text
My Repo Review | <your-org>/<your-reports-repo> | reports/pr-{number}-review.md | <target-org>/<target-repo>
```

## Front Matter 协议

每份报告必须以如下 YAML Front Matter 开头（纯 `key: value` 行，不嵌套），看板通过它提取结论徽章、评审时间，并将 `head_sha` 与 PR 当前最新的 Head Commit 比对以判断报告是否过期：

```yaml
---
pr: 101
repo: example/demo-repo
head_sha: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b
verdict: needs-work
reviewed_at: 2026-12-28T10:30:00Z
skill: deepreview
domain: backend-api
---
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `pr` | 是 | PR 编号（纯整数） |
| `repo` | 是 | 目标仓库，格式 `owner/repo` |
| `head_sha` | 是 | 评审时 PR Head Commit 的完整 40 位 SHA |
| `verdict` | 是 | 最终结论：`block` / `needs-work` / `lgtm`（需与 §8 一致） |
| `reviewed_at` | 是 | 生成时间，ISO 8601 UTC（如 `2026-12-28T10:30:00Z`） |
| `skill` | 否 | 生成该报告的 Skill 或工作流名称（默认 `deepreview`） |
| `domain` | 否 | 启用的领域规则包（如 `general`、`backend-api`、`systems-ml-infra`） |
| `ci_status` | 否 | 评审时的 CI 状态摘要（如 `failed-flaky`、`passed`、`running`） |

## 校验命令

提交报告前可运行内置校验器检查格式、结论一致性与 §10 字数约束：

```bash
python3 skills/deepreview/scripts/validate_report.py reports/example/demo-repo/pr-101-review.md
```
