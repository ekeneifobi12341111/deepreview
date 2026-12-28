# DeepReview — AI-Native GitHub PR Review 工作流与看板

DeepReview 是一套开箱即用的 **AI-Native PR Review 全流程方案**，将「AI 读懂 PR 并产出结构化评审报告」与「纯静态 PR 看板统一管理进度与 CI」解耦并通过 Git 仓库 + YAML Front Matter 无缝衔接：

- **AI Review Skill 工具链**（`skills/deepreview/`）：兼容 Claude Code 与 Antigravity，内置通用代码审查规则库 + 按仓库插拔的领域规则包（后端 API / 前端 Web / 系统与 AI 推理框架），支持 Buildkite / GitHub Actions Base 基线对比，输出带 YAML Front Matter、Mermaid 架构图、严重度分级意见、可直接粘贴的英文行级评论（§9）与英文总结评论（§10）的中文报告。
- **纯静态 PR 看板**（`dashboard/`）：零后端、零构建，直接部署到 GitHub Pages。浏览器持个人 GitHub Token 直连 `api.github.com`，支持自定义分组拖拽、Buildkite Flaky CI 自动归因（`N/M on base` + `also #PR`）、3 秒可撤销的 `/ci run` / `/ci retry` / `Update branch` / `Approve` / `Merge` 一站式操作、10 套 GitHub 主题，以及 AI 报告自动拉取与 `head_sha` 过期检测。
- **双模式自动触发**（`.github/workflows/`）：既支持本地 Agent 运行 Skill 推送报告，也支持通过 GitHub Actions 手动触发或目标仓库评论 `/deepreview` 自动云端生成并提交报告。

---

## 整体架构

```mermaid
flowchart LR
    A["待评审 PR (任意 GitHub 仓库)"] --> B["PR 看板收拢分组 (dashboard/)"]
    A --> C["本地 Agent Skill (Claude Code / Antigravity)"]
    A --> D["云端 GitHub Actions (ai-review.yml / /deepreview)"]
    C --> E["fetch_pr_data.py 拉取 Diff + 讨论 + Buildkite 基线"]
    D --> E
    E --> F["通用规则 + 领域规则包 + AI 代码诊断"]
    F --> G["validate_report.py 校验 Front Matter & 结构"]
    G --> H["Git 仓库存储 reports/<owner>/<repo>/pr-N-review.md"]
    H -->|"Contents API 索引 + Blob SHA 缓存 + head_sha 过期对比"| B
    B --> I["Maintainer 人工判断 + 看板一键 Update / /ci retry / Approve / Merge"]
```

---

## 目录结构

```text
deepreview/
├── config/
│   └── repo-profiles.json          # 仓库 CI 预设 (Buildkite / Actions)、领域规则路由与 Tier 1/2/3 高危文件分级
├── dashboard/                      # 纯静态 PR 看板（直接部署到 GitHub Pages）
│   ├── index.html                  # 入口页面 + 防闪烁主题脚本
│   ├── styles.css                  # 样式入口（按层叠顺序导入 styles/*.css）
│   ├── styles/                     # 模块化样式（主题、基础控件、顶栏、看板、详情、弹窗、提示与响应式）
│   ├── core.js                     # 纯函数核心逻辑 barrel 出口
│   ├── core/                       # 核心纯函数模块（constants / repos / ci / reviews / markdown）
│   ├── github.js                   # GitHub GraphQL & REST 客户端
│   ├── demo.js                     # 无需 Token 即可体验的演示模式数据集（报告样本位于 demo/reports.js）
│   ├── app.js                      # 应用入口与根渲染器
│   └── app/                        # 模块化交互层（state / sync / board / actions / views / modals / shortcuts）
├── skills/deepreview/              # 本地 AI Review Skill 与命令行脚本
│   ├── SKILL.md                    # 10 步 AI-Native Review 流程规范
│   ├── references/
│   │   ├── universal-review-rules.md   # 通用规则库（A–H + HK + AI 生成代码诊断）
│   │   ├── example-report.md           # 完整报告样例
│   │   └── domains/                    # 可插拔领域规则包（backend-api / frontend-web / systems-ml-infra）
│   └── scripts/
│       ├── fetch_pr_data.py        # 零依赖 PR + Buildkite/Actions CI 基线拉取器 CLI 入口
│       ├── pr_data/                # 拉取器内部模块（config / ci / diff / github_client）
│       ├── validate_report.py      # 报告 Front Matter / 结论一致性 / §10 字数校验器
│       ├── publish_report.py       # 校验并归档/提交/推送到 reports/ 目录
│       ├── run_ci_review.py        # 云端/无头多模型（Anthropic / OpenAI / Gemini）评审执行器
│       └── install_skill.sh        # 一键软链安装到 Claude Code / Antigravity
├── reports/                        # 报告仓库目录（支持多仓库嵌套 reports/<owner>/<repo>/pr-N-review.md）
├── .github/workflows/
│   ├── deploy-pages.yml            # 自动发布 dashboard/ 到 GitHub Pages
│   ├── validate-reports.yml        # PR/Push 自动校验所有报告与运行单元测试
│   └── ai-review.yml               # 云端手动触发 / 跨仓 /deepreview 评论自动生成报告
├── docs/
│   ├── workflow-guide.md           # Maintainer 日常使用手册与快捷键速查
│   └── target-repo-trigger-workflow.yml  # 可复制到业务仓库的 `/deepreview` 自动触发模板
└── tests/
    ├── test_scripts.py             # Python 脚本单元测试
    └── test_dashboard.mjs          # Dashboard 核心逻辑单元测试
```

---

## 5 分钟快速上手

### 1. 本地体验 PR 看板（含免 Token 演示模式）

```bash
python3 -m http.server 8080 -d dashboard
```

在浏览器打开 `http://localhost:8080`：
- 点击 **「体验演示模式 (Demo)」** 可直接预览 Buildkite Flaky 归因（`3/20 on main` / `also #104`）、过期报告提示（`head_sha` 不匹配）、Mermaid 流程图、§9/§10 英文评论一键复制、10 套主题与 3 秒撤销条；
- 或输入自己的 GitHub Classic PAT（公开仓库选 `public_repo`，私有仓库选 `repo`）直连真实仓库。

### 2. 部署看板到 GitHub Pages

1. 推送本仓库至 GitHub（`main` 分支）。
2. 在 GitHub 仓库打开 **Settings → Pages → Build and deployment → Source**，选择 **GitHub Actions**。
3. 推送触发 `.github/workflows/deploy-pages.yml` 后，即可通过 `https://<your-user>.github.io/deepreview/` 访问看板。

### 3. 本地 Agent Skill 模式（Claude Code / Antigravity）

一键安装 Skill：

```bash
bash skills/deepreview/scripts/install_skill.sh all
```

日常 Review 任意 PR 时，直接对 Claude Code 或 Antigravity 说：

> 请使用 `deepreview` skill 评审 `https://github.com/owner/repo/pull/123`

Agent 会自动执行以下链路：
1. 调用 `fetch_pr_data.py --include-ci --compare-base` 拉取 Diff、评论与 Buildkite/Actions 基线；
2. 结合 `universal-review-rules.md` 与对应 `domains/*.md` 进行深度分析；
3. 生成 `reports/<owner>/<repo>/pr-123-review.md`（带标准 YAML Front Matter）；
4. 调用 `validate_report.py` 校验并通过 `publish_report.py --commit --push` 推送到仓库，看板自动读取展示。

### 4. GitHub Actions 云端自动触发模式（可选）

1. 在本仓库 **Settings → Secrets and variables → Actions** 中配置任意 LLM Key：
   - `ANTHROPIC_API_KEY`（默认 `provider=anthropic`）或 `OPENAI_API_KEY` 或 `GEMINI_API_KEY`
   - 若需评审私有目标仓库，额外配置 `DEEPREVIEW_GH_TOKEN`
2. 方式 A（手动触发）：在 **Actions → Run DeepReview AI Review → Run workflow** 填写 `target_repo` 与 `pr_number`。
3. 方式 B（目标仓库评论 `/deepreview` 自动触发）：将 [docs/target-repo-trigger-workflow.yml](docs/target-repo-trigger-workflow.yml) 复制到目标仓库的 `.github/workflows/trigger-deepreview.yml`，并在目标仓库配置 `DEEPREVIEW_DISPATCH_TOKEN`。

---

## Buildkite 与通用 CI 适配

- **Buildkite（默认优先预设）**：自动将 `buildkite/<pipeline>/pr/<job>` 归一化为 `<pipeline>/<job>`，使其与 Base 分支（`buildkite/<pipeline>/<job>`）可直接匹配统计 `N/M on base`；区分主门禁流水线与辅助流水线，并提供 `/ci run`、`/ci retry`、`/ci cancel`、`/ci run --allow-stale` 快捷按钮。
- **GitHub Actions / 通用 CI**：在看板 **设置 → 默认 CI 工作流预设**（或按仓库覆盖 JSON）中切换为 `github-actions`，即可将所有 Check 纳入监控并支持一键重试失败的 GitHub Actions Workflow。

---

## 本地测试与校验

```bash
# 校验 reports/ 下全部报告格式与 Front Matter
python3 skills/deepreview/scripts/validate_report.py --strict --dir reports

# 运行 Python 工具链单元测试
python3 -m unittest discover -s tests -p "test_*.py" -v

# 运行看板核心逻辑单元测试
node --test tests/test_dashboard.mjs
```

更多日常操作技巧、快捷键与自定义领域规则包编写方法请阅读 [docs/workflow-guide.md](docs/workflow-guide.md)。
