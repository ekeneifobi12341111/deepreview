# 领域规则包（Domain Rule Packs）

DeepReview 采用“**通用规则库 + 按仓库插拔领域规则包**”的双层架构：

- 通用规则库：`../universal-review-rules.md`（对所有 PR 生效）
- 领域规则包：本目录下的 `<domain>.md`（按仓库配置或改动路径自动加载）

## 内置领域包

| 文件 | 适用场景 |
| --- | --- |
| `backend-api.md` | 后端服务、API 网关、数据库迁移、鉴权、异步任务与分布式缓存 |
| `frontend-web.md` | Web 应用、静态看板、组件状态、异步请求竞态、XSS/CSP 与可访问性 |
| `systems-ml-infra.md` | 推理框架 / GPU 算子（CUDA/ROCm）、量化、分布式通信与 Buildkite 多硬件 CI |

## 如何为你的项目新增领域规则包

1. 在本目录新建 `<your-domain>.md`，建议包含：
   - **触发路径特征**：哪些目录或文件变更应激活该规则包
   - **高危文件分级（Tier 1 / Tier 2 / Tier 3）**：哪类文件改动必须做深度审查
   - **专项检查清单**：具体可验证的正确性、性能、兼容性与回滚规则
2. 在 [config/repo-profiles.json](../../../../config/repo-profiles.json) 的 `repositories.<owner/repo>.domains` 中加入 `"<your-domain>"`，并按需配置 `backbone_files`、`ci_prefix`、`main_pipeline` 与 `ci_commands`。
3. 本地运行 Skill 或 GitHub Actions 运行 `run_ci_review.py` 时会自动加载对应领域规则包。
