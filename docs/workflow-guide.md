# DeepReview Maintainer 操作指南

本指南说明如何在日常 PR 维护中结合 **AI Review Skill**、**GitHub Actions** 与 **DeepReview 看板** 高效推进大量 PR。

---

## 1. 推荐的每日 Review 节奏

1. **收进看板**：无论是 Slack / Teams / 邮件 / GitHub 通知来的 PR，按快捷键 `a` 打开「添加 PR」，直接粘贴 PR 链接或编号（支持一次粘贴多个）钉入看板，并拖拽到对应优先级分组（如 `P0 紧急处理`、`待人工 Review`、`CI 观察 / 待合并`）。
2. **生成 AI 报告**：
   - 本地模式：运行 `deepreview` Skill 拉取 Diff + Buildkite 基线并推送报告；
   - 云端模式：在 PR 评论区回复 `/deepreview` 或在 Actions 手动触发 `Run DeepReview AI Review`。
3. **扫一眼状态列做分流**：
   - `Merge conflicts` → 直接留给作者解决冲突；
   - `N failures, likely unrelated` → 核实 `N/M on base` 或 `also #PR` 证据后，直接点行内 **Retry failed jobs**（发送 `/ci retry`，3 秒内可撤销）；
   - `CI not started` → 落后 Base 时点 **Update branch & run CI**，同步后自动触发 `/ci run`；
   - `Ready to merge` → 确认无遗留评论后点 **Merge…**（校验 `head_sha` 防竞态合入）；
   - `CI passed · needs review` / `N failures to look at` → 进入人工深度 Review。
4. **借助 AI 报告快速人工 Review**：
   - 按 `i` 打开完整报告，先读 **Part A（§1–§6）** 与 Mermaid 架构图补齐上下文；
   - 检查顶部是否提示 **PR has new commits since this review**——若作者推送了新提交，一键复制重跑命令更新报告；
   - 核实 **Part B（§7）** 中哪些意见真正成立、哪些属于 AI 误判；
   - 切换到 **英文评论草稿（§9 & §10）** 标签页，挑选认可的意见一键复制粘贴到 GitHub Diff 行级评审界面。

---

## 2. 看板快捷键速查

| 快捷键 | 功能 |
| --- | --- |
| `j` / `k` | 向下 / 向上切换选中 PR |
| `i` | 打开当前 PR 的完整 AI Review 报告（含 Mermaid 与 §9/§10 英文评论） |
| `o` | 打开默认仓库选择器（或点击顶栏仓库按钮） |
| `a` | 打开「添加 PR」弹窗 |
| `r` | 立即刷新所有 PR、Base 基线与 AI 报告目录索引 |
| `u` | 对当前 PR 执行 `Update branch`（3 秒撤销保护） |
| `v` | 打开 `Approve` 确认弹窗 |
| `m` | 打开 `Merge…` 确认弹窗 |
| `l` | 管理当前 PR 标签 |
| `g` | 新建自定义分组 |
| `?` | 打开快捷键面板 |
| `Esc` | 关闭当前弹窗 |

---

## 3. 配置多报告源与优先级

在看板 **设置 → AI Review 报告来源** 中，每行定义一个来源，**从上到下即匹配优先级**：

```text
Label | report-owner/report-repo | path/template/pr-{number}-review.md | target-pr-repo-or-*
```

示例：

```text
专项安全审查 | my-org/security-reviews | reports/{owner}/{repo}/pr-{number}-review.md | *
DeepReview | ekeneifobi12341111/deepreview | reports/{owner}/{repo}/pr-{number}-review.md | *
vLLM ROCm | shen-shanshan/vllm-dev-skills | skills/vllm-rocm-pr-review/outputs/pr-{number}-review.md | vllm-project/vllm
```

- 看板每 10 分钟调用一次 GitHub Contents API 索引报告目录（使用独立 REST 配额，不挤占 GraphQL 刷 PR 状态的配额）。
- 报告正文按 Git Blob SHA 缓存；仅当仓库中报告更新、SHA 变化时才重新拉取。

---

## 4. 按仓库自定义 Buildkite / GitHub Actions 配置

### 方式 A：在 `config/repo-profiles.json` 中声明（影响 Skill 与云端 CI）

```json
"my-org/my-service": {
  "extends": "buildkite-default",
  "main_pipeline": "backend-ci",
  "domains": ["backend-api"],
  "roadmap_paths": ["docs/roadmap.md", "ROADMAP.md"],
  "max_roadmap_chars": 14000,
  "rlcr": {
    "verify_commands": ["pytest"],
    "reviewer_provider": "openai",
    "critic_provider": "openai",
    "critic_policy": "auto",
    "max_rounds": 3,
    "needs_work_policy": "pragmatic"
  },
  "backbone_files": {
    "tier1": ["internal/billing/**", "migrations/**"],
    "tier2": ["internal/api/**"],
    "tier3": [".buildkite/**", "Dockerfile*"]
  }
}
```

### 方式 B：在看板「设置 → 按仓库覆盖 CI Profile (JSON)」中覆盖（即时生效）

```json
{
  "my-org/my-frontend": {
    "preset": "github-actions"
  },
  "my-org/my-service": {
    "preset": "buildkite-default",
    "mainPipeline": "backend-ci",
    "ciCommands": {
      "run": "/buildkite run",
      "retry": "/buildkite retry",
      "cancel": "/buildkite cancel"
    }
  }
}
```

---

## 5. Roadmap 锚点、Delta 增量多轮与异构 RLCR 闭环

- **Roadmap / Spec 锚点**：在 PR 描述中写 `Roadmap: docs/spec.md`（或 `Spec: #42`），或通过 `--roadmap` 显式指定。AI 会在不挤占 Diff 预算的前提下对照路线图核验阶段目标，并区分硬约束违背（🔴）、评测遗漏（⚠️）与路线图文档滞后（📝 回写建议）。
- **Delta 增量多轮追踪**：当看板出现 `PR has new commits since this review` 提示时，点击 **「复制增量重跑命令」**（自动附带 `--prev-report`）。工具链会拉取两轮增量 Diff（遇 force-push/rebase 自动降级为 `rebased_fallback`），校验上轮未关闭 Finding ID（`R1-F1` 等）是否全部追踪，并在看板显示 `Round N` 徽章与 `已修 · 待修 · 新增` 计分条。
- **云端异构 Critic**：在 Actions 或 `/deepreview --critic-provider openai` 开启双模型复核，默认按风险门控仅对命中 `tier1` 或初稿 `block` 的 PR 唤醒异构 Critic 剪枝误报。
- **本地异构 RLCR Loop**：在独立开发分支上运行 `run_rlcr_loop.py`，内置单测前置门禁（失败绝不调 Reviewer API）、防震荡回滚检测、连续停滞熔断与反作弊审计，收敛前自动产出修复工单或升级交由人工裁决。

---

## 6. 数据安全与备份

- **Token 隔离**：看板为纯静态页面，Token 仅存入浏览器的 `sessionStorage`（默认）或 `localStorage`（勾选记住登录时），只发往 `https://api.github.com`。
- **备份与迁移**：看板分组、钉入的 PR 列表、关注作者与自定义来源保存在浏览器 `localStorage` 中（按 GitHub 用户名隔离）。更换浏览器或设备前，可在 **设置** 中点击 **导出看板备份 (.json)** 并在新设备导入。
