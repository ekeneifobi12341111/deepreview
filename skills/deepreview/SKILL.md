---
name: deepreview
description: AI-Native GitHub PR Review Skill. Fetches PR diff, discussion, and Buildkite/GitHub Actions CI baseline, applies universal + pluggable domain review rules, generates a structured Chinese report with YAML Front Matter, Mermaid architecture diagrams, severity-ranked findings, copy-paste English review comments (§9), and an overall English summary (§10), then validates and publishes it to the DeepReview report repo for the PR Dashboard.
---

# DeepReview — AI-Native PR Review Skill

本 Skill 将人工 Maintainer 的 PR Review 过程沉淀为可复用的 10 步流水线：**让 AI 负责补齐上下文、绘制架构图、对照规则做深度体检与整理评论草稿，让看板负责追踪状态与过期检测，最终的 Review 决策仍由人把关。**

## 适用触发场景

当用户给出任意 GitHub PR 链接（如 `https://github.com/owner/repo/pull/123`）、简写（`owner/repo#123`）或 PR 编号（结合默认仓库）并要求 Review / 总结 / 生成评审报告时，按以下 10 步执行。

---

## Step 1: 一次性拉取 PR 数据与 CI 基线

运行内置脚本一次性拉取 PR 元信息、完整 Diff、文件补丁、评论、Review 记录、CI 状态以及 Base 分支近期 CI 失败基线（用于判断红掉的 Buildkite / GitHub Actions Job 是否为 Flaky）：

```bash
python3 skills/deepreview/scripts/fetch_pr_data.py <owner/repo#NUMBER 或 PR_URL> \
  --include-ci \
  --compare-base \
  --config config/repo-profiles.json \
  --output /tmp/deepreview_pr_<NUMBER>.json
```

关键字段说明：
- `pr.head.sha`：完整的 40 位 Head Commit SHA（**必须**原样写入报告 Front Matter 的 `head_sha`）。
- `profile`：从 `config/repo-profiles.json` 解析出的仓库配置（CI 类型、主流水线、启用的领域规则包）。
- `files[].backbone_tier`：按风险分级标记为 `tier1` / `tier2` / `tier3` / `standard`。
- `ci_summary`：已按 Buildkite `buildkite/<pipeline>[/pr]/<job>` 规则归一化，并对比 Base 分支最近 20 个 Commit，将失败 Job 自动归类为 `to_look_at` 与 `likely_unrelated`。

---

## Step 2: 仓库配置与领域规则路由

根据 `fetch_pr_data.py` 输出的 `profile.domains` 以及变更文件路径，决定需要加载哪些规则文档：

1. **始终加载通用规则库**：`skills/deepreview/references/universal-review-rules.md`。
2. **按仓库或路径自动追加领域规则包**（位于 `skills/deepreview/references/domains/`）：
   - `backend-api.md`：涉及 API 路由、鉴权、数据库迁移、缓存、任务队列、支付/状态机等后端改动。
   - `frontend-web.md`：涉及前端组件、状态管理、表单、样式、安全（XSS/CSP）或打包配置。
   - `systems-ml-infra.md`：涉及 GPU/CUDA/ROCm 算子、推理引擎、分布式通信、量化、环境变量或 Buildkite 多硬件 CI。
   - 若项目配置了自定义领域规则文件，一并读取。
3. **关键文件风险分级（Backbone Risk Tier）**：
   - **Tier 1（静默数据损坏 / 安全漏洞 / 核心正确性高危区）**：任何涉及 Tier 1 文件的 PR 一律执行深度 Review，必须结合上下文逐行核查边界条件与并发/数值语义。
   - **Tier 2（路由 / 分发 / 配置 / 状态编排区）**：重点检查分发条件失效、配置默认值回归与回退路径。
   - **Tier 3（CI / Docker / 构建 / 依赖清单）**：重点检查版本锁定、镜像可复现性、流水线过滤条件与跨环境兼容。

---

## Step 3: PR 深度理解（Part A: §1–§6 素材构建）

在套用任何挑刺规则之前，先完整读懂这个 PR，沉淀 Part A 所需的全部上下文：

1. **§1 总结 (Summary)**：2–4 句话讲清楚解决什么问题、采用什么核心方案、影响面是什么。
2. **§2 背景与动机 (Background & Motivation)**：结合 PR 描述、关联 Issue 和历史讨论，解释“为什么现在要做”和“为什么选这个方案而非备选方案”。
3. **§3 代码修改分析 (Code Change Analysis)**：
   - **3.1 修改的模块**：按模块分组列出表格（模块 / 文件 / 核心改动 / 风险分级）。
   - **3.2 架构 / 流程图**：至少绘制一张中文标签的 Mermaid 图（执行流用 `flowchart TD`、组件交互用 `sequenceDiagram`、接口演进用 `classDiagram`、模块依赖用 `graph LR`）。超过 20 个文件的大型 PR 优先画模块级依赖图，节点文字含括号等特殊字符时用双引号包裹。
   - **3.3 关键实现细节**：新增类/接口、关键算法或状态流转、新增配置/环境变量/Flag。
4. **§4 涉及的技术原理 (Technical Principles)**：2–5 段通俗准确的背景说明，帮不熟悉该模块的 Maintainer 快速补齐前置知识。
5. **§5 评论区讨论亮点 (Discussion Highlights)**：只提炼有实质技术含量的 Review 意见与设计争议，过滤 `lgtm`/`thanks`/CI 机器人噪音。
6. **§6 风险与潜在问题 (Risk Analysis)**：按 正确性 / 性能 / 兼容性 / 安全 / 测试覆盖 / 可维护性 列出高/中/低风险表，保持精炼；具体可执行问题留到 §7 详述并互相引用。

---

## Step 4: 套用规则前的 5 个语义理解问题

在进入 Checklist 审查前，先在内心（或草稿中）准确回答以下 5 个问题：

1. **行为 / 计算上到底改变了什么？** 精确到数据流、状态机转换、公式或控制流，不要停留在“优化了逻辑”这类空话。
2. **影响范围与运行环境是什么？** 哪些调用方、平台、配置组合、数据规模或硬件会走到新路径？
3. **对外契约（API / Schema / CLI / Env Var / 持久化格式）有哪些变化？** 是否存在向后兼容风险或灰度切换窗口问题？
4. **如果 PR 声称提升了性能或可靠性，其机制是什么？** 少了哪次 I/O、锁竞争、分配或网络往返？声称的收益是否与代码一致？
5. **PR 描述解释的是 “WHY” 还是只有 “WHAT”？** 仅罗列改动表面而缺乏动机与权衡说明的 PR，往往意味着更高的隐性设计缺陷或 AI 直接生成代码风险。

---

## Step 5: 按 PR 改动类型映射到必查规则类别

根据改动触及的模块，确定必查的规则类别（详见 `universal-review-rules.md` 及对应领域规则包）：

| PR 涉及内容 | 必查通用规则类别 | 附加检查 |
| --- | --- | --- |
| 核心业务逻辑 / 算法 / 数据处理 | A（正确性）, C（状态/资源）, G（测试） | 命中 Tier 1 时强制深度检查 |
| 对外 API / 协议 / DB Schema / 序列化 | B（契约兼容）, D（安全）, G（测试） | `domains/backend-api.md` |
| 并发 / 异步 / 锁 / 缓存 / 队列 / 连接池 | C（并发与资源）, E（性能）, A（正确性） | 重点排查死锁、竞态与泄漏 |
| 鉴权 / 权限 / 密钥 / 输入解析 / 外部请求 | D（安全）, B（契约）, G（测试） | 必须给出具体攻击/越权路径 |
| 热点路径 / 批处理 / I/O / 内存管理 | E（性能）, A（正确性）, G（基准溯源） | 检查基准数据来源 |
| 前端组件 / UI 状态 / 路由 / DOM 渲染 | A（正确性）, C（异步竞态）, D（XSS） | `domains/frontend-web.md` |
| GPU 算子 / 推理引擎 / 通信 / 量化 | A, C, E, H | `domains/systems-ml-infra.md` |
| 配置 / 环境变量 / Buildkite / CI / Docker / 依赖 | H（CI 与构建）, B（兼容）, HK | 校验多处清单一致性 |
| 任意 PR | **HK（通用规范） + AI（AI 代码诊断）** | 始终必查 |

---

## Step 6: 跨文件核实纪律（Cross-File Verification）

**严禁只看 Diff Hunk 就武断下结论！**

- 在提出“缺少校验”“未加锁”“分支遗漏”“破坏调用方”之前，如果本地有目标仓库或可以通过上下文确认，必须检查完整函数、同族实现、调用方与测试文件。
- 如果在当前上下文中**无法核实**某个符号、调用方或上游行为，严禁伪装成已确认事实——必须明确标注 `[推测]`，且 `[推测]` 条目**绝不能**升级为 🔴 阻塞意见，也不得进入 §9 英文评论或 §10 总结。

---

## Step 7: 执行规则检查与三条硬纪律

参照 `universal-review-rules.md` 与已匹配的领域规则包逐项审查，同时严格遵守三条铁律：

1. **🔴 阻塞门槛（Triggering-Input Gate）**：
   给出任何 `🔴`（必须修复）意见之前，**必须明确说出具体的触发输入或执行序列**（例如：具体参数值、空/畸形负载、并发交错顺序、特定配置或硬件架构）。说不出来就必须降级为 `⚠️` 或直接删掉。
2. **CI 失败归因纪律（CI-Failure Classification Gate）**：
   CI 变红 ≠ PR 引入了 Bug。必须结合 `fetch_pr_data.py` 输出的 `ci_summary`（Buildkite `N/M on base` 基线失败统计与流水线归类）：
   - 在 Base 分支近期也高频失败的 Job，归为 `疑似无关/Flaky`，提示 Maintainer 可在看板一键 `/ci retry`；
   - 仅在当前 PR 失败的新增红灯，才作为 `需要排查` 重点分析；
   - 过期日志或尚未跑完的运行状态不得作为结论依据。
3. **数字溯源纪律（Number Provenance Gate）**：
   PR 描述中的性能提升、吞吐、延迟、覆盖率等数据，必须能在 PR 中找到复现命令、基准配置或 CI 产出作为来源；找不到来源的一律标注 `[未验证]`，绝不转述为已证实事实。

> **重要**：规则文件中的规则编号（如 `A1`、`D2`、`HK`）仅供内部推理使用，**绝不要在最终报告中暴露内部规则编号**。

---

## Step 8: AI 代码诊断与盲点自检

对 Diff 执行专门的 AI 生成代码体检（规则库 AI 诊断章节）：

1. **幻觉符号 / API 检查**：引用的库函数、参数名、配置键、环境变量或内部辅助方法是否真实存在且签名匹配？
2. **孪生代码分叉（Twin Divergence）**：两处几乎相同的代码是否只改了一处而漏改另一处？
3. **安全剧场（Safety Theater）**：是否存在无意义的 `try/except: pass`、永远为真的空值检查、吞掉真实错误的兜底逻辑？
4. **迎合式测试（Tests Calibrated to Pass）**：新增测试是否真的断言了业务不变量和边界故障，还是仅仅 Mock 掉了被测逻辑本身或硬编码了当前实现输出？
5. **硬编码魔法常量**：是否存在未解释的阈值、超时、分块大小或平台特定常量？

最后问自己一个**盲点问题**：*除了上述清单之外，这份 Diff 中还有没有其他正确性隐患、资源泄漏、向后兼容陷阱或运维边界问题？* 如果有，补充进去。

---

## Step 9: 撰写标准中文报告（含 Front Matter + §9 + §10）

保存为 `reports/<owner>/<repo>/pr-<NUMBER>-review.md`（若用户指定其他路径则按用户路径）。默认使用**简体中文**，总长度控制在约 400–750 行以内（Part A 约 200–380 行，Part B 约 120–260 行，§9 约 40–70 行，§10 ≤ 100 英文词），发现 3–10 条高价值问题即可（宁缺毋滥）。

### 9.1 必需的 YAML Front Matter

文件开头**必须**包含以下纯 `key: value` 格式的 Front Matter（不嵌套、无需引号）：

```yaml
---
pr: <NUMBER>
repo: <owner/repo>
head_sha: <40位完整 head commit SHA>
verdict: block | needs-work | lgtm
reviewed_at: YYYY-MM-DDTHH:MM:SSZ
skill: deepreview
domain: general | backend-api | frontend-web | systems-ml-infra
ci_status: passed | running | failed-to-look-at | failed-likely-unrelated | not-started
---
```

Verdict 判定规则（Front Matter 的 `verdict` 必须与 §8 严格一致）：
- `block`（`🔴 BLOCK`）：至少存在 1 条带有明确触发输入且状态为 `[已验证]` 的 🔴 意见；
- `needs-work`（`⚠️ NEEDS WORK`）：无 🔴，但存在至少 1 条 ⚠️ 意见；
- `lgtm`（`✅ LGTM`）：无 🔴 且无 ⚠️（可仅有 📝 备注或无意见；若完全无意见可省略 §7 并在 §8 说明）。

### 9.2 报告标准结构

```markdown
---
pr: <NUMBER>
repo: <owner/repo>
head_sha: <40-char-sha>
verdict: needs-work
reviewed_at: 2026-12-28T10:30:00Z
skill: deepreview
domain: backend-api
ci_status: failed-likely-unrelated
---

# PR #<NUMBER>: <Title>

> **Author**: @author | **State**: OPEN | **Date**: YYYY-MM-DD
> **Branch**: `head` → `base` | **Labels**: `label1`, `label2`
> **Changes**: +X -Y lines across N files | **规则域**: `general`, `<domain>` | **CI 状态**: ...
> 本报告分为两部分：Part A（§1–§6）为 PR 详细总结与背景拆解，Part B（§7–§10）为审查意见与可直接粘贴的英文评论。

---

## 1. 总结 (Summary)

2–4 句话概括问题、核心方案与影响范围。

## 2. 背景与动机 (Background & Motivation)

结合 PR 描述与关联 Issue 说明背景与方案取舍。

## 3. 代码修改分析 (Code Change Analysis)

### 3.1 修改的模块

| 模块 | 文件 | 核心改动 | 风险分级 |
| --- | --- | --- | --- |

### 3.2 架构 / 流程图

```mermaid
flowchart TD
    A["输入请求"] --> B["核心处理"]
```

### 3.3 关键实现细节

- 关键实现要点……

## 4. 涉及的技术原理 (Technical Principles)

2–5 段背景原理拆解。

## 5. 评论区讨论亮点 (Discussion Highlights)

提炼核心技术讨论与未决问题（无实质讨论时写“当前评论区暂无实质性设计讨论。”）。

## 6. 风险与潜在问题 (Risk Analysis)

| 风险维度 | 严重程度 | 说明 |
| --- | --- | --- |

---

## 7. Review 意见 (Findings)

| 类型 | 🔴 必须修复 | ⚠️ 建议修复 | 📝 建议/备注 |
| --- | :---: | :---: | :---: |

按严重程度从高到低排列（🔴 → ⚠️ → 📝）：

**🔴【正确性】简洁标题** `[已验证]`
- **问题**：精确到 `path/to/file.py:42-48` 与具体代码逻辑。
- **触发条件与影响**：明确写出触发输入/执行序列以及运行期后果。
- **行动**：作者应当……

## 8. 结论 (Verdict)

⚠️ NEEDS WORK — 1–2 句话给出整体判断理由（含 CI 状态判断，如 Buildkite 失败是否疑似 Flaky）。

## 9. 英文 Review 评论 (Copy-Paste English Comments)

从 §7 最重要的 2–5 条 `[已验证]` 意见中提炼（优先 🔴，其次最关键的 ⚠️，严禁包含 `[推测]` 项）。行号**必须**是 Diff 右侧（新文件）真实出现在 Patch 中的行号（根据 `@@ -a,b +c,d @@` 计算；若问题行未改动则锚定到同一 Hunk 最近的改动行并在评论中说明）。每条 3–8 句，英文，先给结论再说原因和请求，评论正文不带 Emoji：

**C1** `path/to/file.py:42-48` — 🔴 blocking

```text
<3-8 sentences polite, direct English review comment>
```

## 10. 英文总结评论 (Overall Review Summary)

```text
<≤100-word English top-level review comment, no headings, no bullets, no emojis, no line numbers>
```
```

---

## Step 10: 校验并推送到报告仓库

1. 运行报告校验脚本，确保 Front Matter、章节完整性、Verdict 一致性与 §10 字数全部通过：

```bash
python3 skills/deepreview/scripts/validate_report.py reports/<owner>/<repo>/pr-<NUMBER>-review.md
```

2. 将报告提交并推送到 DeepReview 报告仓库（看板将按 Blob SHA 自动感知更新并展示）：

```bash
python3 skills/deepreview/scripts/publish_report.py reports/<owner>/<repo>/pr-<NUMBER>-review.md --commit --push
```

> 若用户未要求立即推送，可先省略 `--push` 或仅生成本地文件，并在聊天中用 1 句话汇报报告路径、结论（Verdict）及待确认要点。
