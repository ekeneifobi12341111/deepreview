#!/usr/bin/env python3
"""Headless AI Review runner for GitHub Actions / CLI automation.

Reads a PR JSON bundle produced by `fetch_pr_data.py`, composes the DeepReview
SKILL instructions + universal rules + matched domain rule packs + optional
Roadmap anchor and Delta multi-round context, calls a configured primary LLM
provider (`anthropic`, `openai`, or `gemini`) over HTTPS using Python stdlib
only, optionally triggers a risk-gated Heterogeneous Critic pass, ensures valid
YAML Front Matter, validates the output, and writes the final Markdown report.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Callable

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from llm_client import (  # noqa: E402
    DEFAULT_MODELS,
    _http_post_json,
    call_llm,
    resolve_api_key,
    resolve_model_name,
)
from pr_data.delta import (  # noqa: E402
    compute_delta_counts,
    extract_section,
    format_delta_counts,
    parse_section7_findings,
)
from validate_report import (  # noqa: E402
    VALID_ROADMAP_STATUSES,
    parse_delta_counts,
    parse_front_matter,
    validate_report_text,
)

# Prompt context quota allocation (Section 7 #1):
# Prevent prompt bloat when Full Diff + Delta + Roadmap + Prev Findings co-exist.
DEFAULT_PROMPT_BUDGET = {
    "diff": 90000,       # ~60%
    "delta": 30000,      # ~20%
    "roadmap": 22000,    # ~15%
    "prev_findings": 8000,  # ~5%
}


def load_skill_context(skill_dir: Path, domains: list[str]) -> str:
    parts: list[str] = []
    skill_md = skill_dir / "SKILL.md"
    if skill_md.is_file():
        parts.append(skill_md.read_text(encoding="utf-8"))

    universal = skill_dir / "references" / "universal-review-rules.md"
    if universal.is_file():
        parts.append("\n\n---\n\n" + universal.read_text(encoding="utf-8"))

    for domain in domains:
        if domain == "general":
            continue
        domain_file = skill_dir / "references" / "domains" / f"{domain}.md"
        if domain_file.is_file():
            parts.append("\n\n---\n\n" + domain_file.read_text(encoding="utf-8"))

    return "\n".join(parts)


def _bound_text(text: str, limit: int, label: str) -> str:
    if len(text) <= limit:
        return text
    return text[:limit].rstrip() + f"\n... [{label} capped at {limit} chars to protect context budget] ..."


def _format_prev_findings_block(delta: dict[str, Any], max_chars: int) -> str:
    prev_findings = delta.get("prev_findings") or []
    if not prev_findings:
        return "上轮报告未记录结构化 Findings（或为 LGTM）。"

    lines = [
        "| Finding ID | 严重度 | 上轮状态 | 代码锚点 | 核心问题与触发条件 |",
        "| --- | :---: | :---: | --- | --- |",
    ]
    for item in prev_findings:
        fid = item.get("id", "?")
        sev = item.get("severity_emoji") or item.get("severity") or ""
        status = item.get("status", "Open")
        anchors = ", ".join(f"`{a}`" for a in (item.get("file_anchors") or [])[:3]) or "-"
        summary = (item.get("title") or "") + (
            f" — {item['trigger_summary']}" if item.get("trigger_summary") else ""
        )
        summary = summary.replace("|", "\\|").replace("\n", " ")[:220]
        lines.append(f"| {fid} | {sev} | {status} | {anchors} | {summary} |")

    return _bound_text("\n".join(lines), max_chars, "prev_findings")


def build_user_prompt(
    bundle: dict[str, Any],
    reviewed_at: str,
    *,
    skill_name: str = "deepreview-ci",
    ground_truth_summary: str | None = None,
    anti_gaming_signals: list[dict[str, Any]] | None = None,
    prompt_budget: dict[str, int] | None = None,
) -> str:
    budget = {**DEFAULT_PROMPT_BUDGET, **(prompt_budget or {})}
    pr = bundle["pr"]
    profile = bundle.get("profile", {})
    domains = profile.get("resolved_domains", ["general"])
    ci_summary = bundle.get("ci_summary") or {}
    ci_status = ci_summary.get("status", "not-started")
    roadmap = bundle.get("roadmap")
    delta = bundle.get("delta")

    compact_files = [
        {
            "filename": f["filename"],
            "status": f.get("status"),
            "additions": f.get("additions"),
            "deletions": f.get("deletions"),
            "backbone_tier": f.get("backbone_tier"),
        }
        for f in bundle.get("files", [])
    ]

    prompt_payload = {
        "repo": bundle["repo"],
        "pr_number": bundle["pr_number"],
        "reviewed_at": reviewed_at,
        "domains": domains,
        "ci_status": ci_status,
        "pr": pr,
        "tier_summary": bundle.get("tier_summary", {}),
        "files": compact_files,
        "ci_summary": ci_summary,
        "reviews": (delta.get("new_reviews") if delta else bundle.get("reviews", []))[-15:],
        "issue_comments": (delta.get("new_issue_comments") if delta else bundle.get("issue_comments", []))[-20:],
        "review_comments": (delta.get("new_review_comments") if delta else bundle.get("review_comments", []))[-30:],
    }

    fm_lines = [
        f"- pr: {bundle['pr_number']}",
        f"- repo: {bundle['repo']}",
        f"- head_sha: {pr['head']['sha']}",
        f"- reviewed_at: {reviewed_at}",
        f"- skill: {skill_name}",
        f"- domain: {','.join(domains)}",
        f"- ci_status: {ci_status}",
    ]
    if roadmap:
        fm_lines.extend(
            [
                f"- roadmap_ref: {roadmap['roadmap_ref']}",
                f"- roadmap_hash: {roadmap['roadmap_hash']}",
                "- roadmap_status: aligned | partial | drifted | n/a",
            ]
        )
    if delta:
        fm_lines.extend(
            [
                f"- review_round: {delta['review_round']}",
                f"- prev_head_sha: {delta['prev_head_sha']}",
                f"- delta_mode: {delta['delta_mode']}",
                "- delta_counts: resolved:<n>,open:<n>,new:<n>",
            ]
        )

    sections = [
        "请严格遵循 DeepReview Skill 规范，基于下面的 PR 元数据、CI 基线、可选路线图锚点、多轮 Delta 上下文和 Diff，"
        "生成一份完整的中文 Review 报告（必须直接以 `---` 开头的 YAML Front Matter 开始，"
        "不要包裹在额外 Markdown 代码块中）。\n\n"
        "强制 Front Matter 字段值：\n"
        + "\n".join(fm_lines),
        "### PR 元数据、讨论与 CI 基线 (JSON)\n```json\n"
        + json.dumps(prompt_payload, ensure_ascii=False, indent=2)
        + "\n```",
    ]

    if roadmap:
        rm_content = _bound_text(roadmap.get("content") or "", budget["roadmap"], "roadmap")
        omitted_note = ""
        if roadmap.get("truncated"):
            omitted = roadmap.get("omitted_sections") or []
            omitted_note = f"\n- **裁剪提示**：路线图已按预算裁剪（省略章节：{', '.join(omitted[:10]) or '部分次要章节'}）"
        sections.append(
            "### 模块一：技术路线 / 设计规格锚点 (Roadmap / Spec Anchor)\n"
            f"- **来源层级**：`{roadmap.get('source_level', 'unknown')}` | **锚点**：`{roadmap.get('roadmap_ref', '')}` | **指纹**：`{roadmap.get('roadmap_hash', '')}`"
            f"{omitted_note}\n"
            "- **评审纪律**：\n"
            "  1. 回答 Step 4 第 6 题并在 §6 末尾或 §3.3 输出「路线对齐与细节回写建议」三栏表（已兑现项 / 偏离或遗漏项 / 建议回写路线图）；\n"
            "  2. **Spec 过期防误判原则**：单纯与 Roadmap 文本不一致不得自动判 🔴 `block`——违反硬不变量且有明确触发输入才给 🔴；遗漏承诺评测项或设计分歧给 ⚠️；实现更合理而文档滞后给 📝 建议回写。\n\n"
            "```markdown\n"
            + rm_content
            + "\n```"
        )

    if delta:
        open_ids = ", ".join(delta.get("open_finding_ids") or []) or "无"
        closed_ids = ", ".join(delta.get("closed_finding_ids") or []) or "无"
        mode_note = (
            f"检测到 `{delta.get('fallback_reason')}`，已自动降级为 `rebased_fallback`（已丢弃 rebase 噪声增量 Diff）。"
            "请直接对照最新全量 Diff 逐条核验上轮未关闭 Finding 的当前状态，严禁将上游 Base 分支变更误判为作者改动。"
            if delta.get("delta_mode") == "rebased_fallback"
            else "请优先结合下方增量 Diff 与新增提交逐条核验上轮 Finding 是否已真正修复，以及新提交是否引入回归。"
        )
        delta_lines = [
            f"### 模块二：渐进式多轮 Review 上下文 (Round {delta['review_round']} · `{delta['delta_mode']}`)",
            f"- **上轮基线**：`{delta['prev_head_sha'][:12]}`（verdict=`{delta.get('prev_verdict')}`，时间=`{delta.get('prev_reviewed_at')}`）",
            f"- **未关闭 Finding IDs（必须全部出现在 §7 追踪表中）**：`{open_ids}`",
            f"- **已封存 Finding IDs（永久不可复用为 New）**：`{closed_ids}`",
            f"- **本轮新发现编号前缀**：`{delta.get('next_finding_prefix', 'R2-F')}<序号>`（严禁将 `R{{k}}-F{{n}}` 泄漏到 §9/§10 英文评论）",
            f"- **模式说明**：{mode_note}",
            f"- **Roadmap 基线变更**：`{'是，请重新核对对齐状态' if delta.get('roadmap_changed') else '否'}`",
            "",
            "#### 上轮结构化 Findings 清单",
            _format_prev_findings_block(delta, budget["prev_findings"]),
        ]
        if delta.get("commits_since_prev"):
            commit_lines = [
                f"- `{c['sha']}` {c['message']} ({c.get('author') or '?'})"
                for c in delta["commits_since_prev"][:25]
            ]
            delta_lines.extend(["", "#### 本轮新增提交", *commit_lines])
        if delta.get("delta_mode") == "incremental" and delta.get("incremental_diff"):
            inc_diff = _bound_text(delta["incremental_diff"], budget["delta"], "incremental_diff")
            delta_lines.extend(["", "#### 两轮之间的增量 Unified Diff", "```diff", inc_diff, "```"])
        sections.append("\n".join(delta_lines))

    if ground_truth_summary:
        sections.append(
            "### 本地 Ground Truth 验证结果（单测 / 静态检查）\n```text\n"
            + _bound_text(ground_truth_summary, 4000, "ground_truth")
            + "\n```"
        )

    if anti_gaming_signals:
        sig_lines = [
            f"- [{s.get('severity', 'warn')}] `{s.get('kind')}` @ `{s.get('file', '?')}`: {s.get('detail')}"
            for s in anti_gaming_signals
        ]
        sections.append(
            "### 反作弊审计信号 (Anti-Gaming Pre-Check)\n"
            "以下信号由确定性 Diff 扫描检出，请重点核查是否存在删减测试断言、放宽类型、吞异常或擅改 Roadmap 验收标准等行为：\n"
            + "\n".join(sig_lines)
        )

    diff_body = _bound_text(bundle.get("diff") or "", budget["diff"], "diff")
    sections.append("### PR Unified Diff\n```diff\n" + diff_body + "\n```")

    return "\n\n".join(sections) + "\n"


def strip_outer_markdown_fence(text: str) -> str:
    cleaned = text.strip()
    match = re.match(r"^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$", cleaned)
    return match.group(1).strip() if match else cleaned


def extract_verdict_from_report(report_text: str) -> str:
    cleaned = strip_outer_markdown_fence(report_text)
    meta, body = parse_front_matter(cleaned)
    verdict = meta.get("verdict", "").strip().lower()
    if verdict in {"block", "needs-work", "lgtm"}:
        return verdict
    sec8 = extract_section(body, 8) or body
    verdict_match = re.search(r"\b(BLOCK|NEEDS[ -]WORK|LGTM)\b", sec8, re.IGNORECASE)
    if verdict_match:
        tok = verdict_match.group(1).upper().replace(" ", "-")
        return {"BLOCK": "block", "NEEDS-WORK": "needs-work", "LGTM": "lgtm"}[tok]
    return "needs-work"


def should_trigger_critic(
    bundle: dict[str, Any],
    draft_report: str,
    *,
    critic_provider: str | None,
    critic_policy: str = "auto",
) -> tuple[bool, list[str]]:
    """Risk-gated trigger check for Mode B Heterogeneous Critic cross-review."""
    if not critic_provider or critic_provider == "none" or critic_policy == "never":
        return False, []
    if critic_policy == "always":
        return True, ["policy_always"]

    reasons: list[str] = []
    tier1_files = (bundle.get("tier_summary") or {}).get("tier1") or []
    if tier1_files:
        reasons.append(f"tier1_touched({len(tier1_files)})")
    if extract_verdict_from_report(draft_report) == "block":
        reasons.append("primary_verdict_block")
    return bool(reasons), reasons


def build_critic_prompt(
    bundle: dict[str, Any],
    draft_report: str,
    reviewed_at: str,
    *,
    primary_label: str,
    critic_label: str,
    trigger_reasons: list[str],
    prompt_budget: dict[str, int] | None = None,
) -> str:
    """Build targeted adversarial Critic review prompt (Section 4.3)."""
    budget = {**DEFAULT_PROMPT_BUDGET, **(prompt_budget or {})}
    tier1_files = (bundle.get("tier_summary") or {}).get("tier1") or []
    roadmap = bundle.get("roadmap")
    delta = bundle.get("delta")

    parts = [
        f"你现在扮演 DeepReview 的 **Heterogeneous Critic（异构对抗复核模型：`{critic_label}`）**，"
        f"正在复核 Primary Reviewer（`{primary_label}`）生成的初稿报告。\n"
        f"触发复核原因：`{', '.join(trigger_reasons) or 'manual'}`。\n\n"
        "请执行以下三项定向对抗职责（**不要机械重写无争议段落，而是修正误判、补全高危漏报并校准锚点**）：\n"
        "1. **反证 / 剪枝**：逐条审问初稿中的每一条 🔴 `block` 意见——触发输入是否真的成立？是否误读了 Diff 上下文、忽略了同文件其他分支或混淆了文档滞后？若证据不足或无法构造明确触发输入，必须降级为 ⚠️ 或删除，并相应修正 §8 与 Front Matter `verdict`。\n"
        "2. **盲点补漏**：专门对照 Tier 1 高危文件清单"
        f"（`{', '.join(tier1_files) if tier1_files else '无'}`）、领域规则与 Roadmap 锚点，检查 Primary 是否遗漏了严重的正确性、安全、并发或数据损坏问题。\n"
        "3. **锚点与契约校准**：\n"
        "   - 核实 §9 英文评论的 `file:line` 行号真实落在下方 Unified Diff 右侧（新文件）Hunk 中；\n"
        "   - 确保 §10 英文总结 ≤ 100 词且不含 Emoji；\n"
        "   - 确保内部规则编号与 `R{n}-F{m}` ID 未泄漏至 §9/§10；\n"
        "   - 若为多轮 Delta 评审，确保 §7 追踪表覆盖上轮所有未关闭 Finding ID，且存在未解 🔴 时 `verdict` 不得为 `lgtm`。\n\n"
        f"请直接输出仲裁整合后的完整最终报告（以 `---` 开头的 YAML Front Matter 开始，不要包裹在额外 Markdown 代码块中，并在 Front Matter 写入 `reviewer_models: {primary_label} + {critic_label}`，`reviewed_at: {reviewed_at}`）。",
        "### Primary Reviewer 初稿报告\n```markdown\n"
        + strip_outer_markdown_fence(draft_report)
        + "\n```",
    ]

    if roadmap:
        parts.append(
            f"### Roadmap 锚点摘要 (`{roadmap.get('roadmap_ref')}` · `{roadmap.get('roadmap_hash')}`)\n```markdown\n"
            + _bound_text(roadmap.get("content") or "", min(budget["roadmap"], 14000), "roadmap")
            + "\n```"
        )

    if delta:
        parts.append(
            f"### 上轮 Delta 约束 (Round {delta['review_round']} · open={delta.get('open_finding_ids', [])})\n"
            + _format_prev_findings_block(delta, budget["prev_findings"])
        )

    parts.append(
        "### PR Unified Diff（用于核验触发条件与 §9 右侧行号）\n```diff\n"
        + _bound_text(bundle.get("diff") or "", budget["diff"], "diff")
        + "\n```"
    )
    return "\n\n".join(parts) + "\n"


def ensure_canonical_front_matter(
    report_text: str,
    bundle: dict[str, Any],
    reviewed_at: str,
    skill_name: str = "deepreview-ci",
    *,
    reviewer_models: str | None = None,
) -> str:
    """Ensure required and optional v2 Front Matter fields match exact PR metadata."""
    cleaned = strip_outer_markdown_fence(report_text)
    meta, body = parse_front_matter(cleaned)
    verdict = extract_verdict_from_report(cleaned)

    domains = bundle.get("profile", {}).get("resolved_domains", ["general"])
    ci_status = (bundle.get("ci_summary") or {}).get("status", "not-started")

    front_lines = [
        "---",
        f"pr: {bundle['pr_number']}",
        f"repo: {bundle['repo']}",
        f"head_sha: {bundle['pr']['head']['sha']}",
        f"verdict: {verdict}",
        f"reviewed_at: {reviewed_at}",
        f"skill: {meta.get('skill') or skill_name}",
        f"domain: {','.join(domains)}",
        f"ci_status: {ci_status}",
    ]

    # Module 1: Optional Roadmap fields
    roadmap = bundle.get("roadmap")
    if roadmap:
        front_lines.append(f"roadmap_ref: {roadmap['roadmap_ref']}")
        front_lines.append(f"roadmap_hash: {roadmap['roadmap_hash']}")
        rm_status = (meta.get("roadmap_status") or "").strip().lower()
        front_lines.append(f"roadmap_status: {rm_status if rm_status in VALID_ROADMAP_STATUSES else 'partial'}")
    else:
        if meta.get("roadmap_ref"):
            front_lines.append(f"roadmap_ref: {meta['roadmap_ref']}")
        if meta.get("roadmap_hash"):
            front_lines.append(f"roadmap_hash: {meta['roadmap_hash']}")
        if meta.get("roadmap_status") in VALID_ROADMAP_STATUSES:
            front_lines.append(f"roadmap_status: {meta['roadmap_status']}")

    # Module 2: Optional Delta fields
    delta = bundle.get("delta")
    if delta:
        review_round = int(delta["review_round"])
        front_lines.append(f"review_round: {review_round}")
        if delta.get("prev_head_sha"):
            front_lines.append(f"prev_head_sha: {delta['prev_head_sha']}")
        if delta.get("delta_mode"):
            front_lines.append(f"delta_mode: {delta['delta_mode']}")
        raw_counts = meta.get("delta_counts", "")
        if parse_delta_counts(raw_counts) is not None:
            front_lines.append(f"delta_counts: {raw_counts}")
        else:
            sec7 = extract_section(body, 7)
            sec7_info = parse_section7_findings(sec7, default_round=review_round)
            front_lines.append(f"delta_counts: {format_delta_counts(compute_delta_counts(sec7_info, review_round))}")
    else:
        if meta.get("review_round"):
            front_lines.append(f"review_round: {meta['review_round']}")
        if meta.get("prev_head_sha"):
            front_lines.append(f"prev_head_sha: {meta['prev_head_sha']}")
        if meta.get("delta_mode"):
            front_lines.append(f"delta_mode: {meta['delta_mode']}")
        if meta.get("delta_counts") and parse_delta_counts(meta["delta_counts"]) is not None:
            front_lines.append(f"delta_counts: {meta['delta_counts']}")

    # Module 3: Dual/Single reviewer model provenance
    models_str = reviewer_models or meta.get("reviewer_models")
    if models_str:
        front_lines.append(f"reviewer_models: {models_str}")

    front_lines.extend(["---", ""])
    return "\n".join(front_lines) + body.lstrip("\r\n") + "\n"


def generate_review_report(
    bundle: dict[str, Any],
    *,
    skill_dir: Path,
    reviewed_at: str,
    provider: str = "anthropic",
    model: str | None = None,
    api_key: str | None = None,
    base_url: str | None = None,
    max_tokens: int = 8192,
    skill_name: str = "deepreview-ci",
    critic_provider: str = "none",
    critic_model: str | None = None,
    critic_api_key: str | None = None,
    critic_base_url: str | None = None,
    critic_policy: str = "auto",
    ground_truth_summary: str | None = None,
    anti_gaming_signals: list[dict[str, Any]] | None = None,
    llm_caller: Callable[..., str] = call_llm,
) -> dict[str, Any]:
    """Run Primary Reviewer and optional risk-gated Heterogeneous Critic pass."""
    domains = bundle.get("profile", {}).get("resolved_domains", ["general"])
    system_prompt = load_skill_context(skill_dir, domains)
    user_prompt = build_user_prompt(
        bundle,
        reviewed_at,
        skill_name=skill_name,
        ground_truth_summary=ground_truth_summary,
        anti_gaming_signals=anti_gaming_signals,
    )

    primary_model = resolve_model_name(provider, model, env_var="LLM_MODEL")
    primary_key = api_key if llm_caller is not call_llm else resolve_api_key(provider, api_key)
    primary_label = f"{provider}:{primary_model}"

    draft_report = llm_caller(
        provider,
        primary_model,
        system_prompt,
        user_prompt,
        api_key=primary_key or "",
        base_url=base_url,
        max_tokens=max_tokens,
    )

    triggered, trigger_reasons = should_trigger_critic(
        bundle,
        draft_report,
        critic_provider=critic_provider,
        critic_policy=critic_policy,
    )

    final_raw = draft_report
    reviewer_models = primary_label
    critic_used = False

    if triggered:
        c_model = resolve_model_name(critic_provider, critic_model, env_var="CRITIC_LLM_MODEL")
        c_key = critic_api_key if llm_caller is not call_llm else resolve_api_key(critic_provider, critic_api_key)
        c_base_url = critic_base_url or (base_url if critic_provider == provider else os.environ.get("CRITIC_LLM_BASE_URL"))
        critic_label = f"{critic_provider}:{c_model}"
        critic_prompt = build_critic_prompt(
            bundle,
            draft_report,
            reviewed_at,
            primary_label=primary_label,
            critic_label=critic_label,
            trigger_reasons=trigger_reasons,
        )
        final_raw = llm_caller(
            critic_provider,
            c_model,
            system_prompt,
            critic_prompt,
            api_key=c_key or "",
            base_url=c_base_url,
            max_tokens=max_tokens,
        )
        reviewer_models = f"{primary_label} + {critic_label}"
        critic_used = True

    final_report = ensure_canonical_front_matter(
        final_raw,
        bundle,
        reviewed_at,
        skill_name=skill_name,
        reviewer_models=reviewer_models,
    )
    return {
        "report": final_report,
        "draft_report": draft_report,
        "critic_used": critic_used,
        "critic_reasons": trigger_reasons,
        "reviewer_models": reviewer_models,
    }


def main(argv: list[str] | None = None) -> int:
    skill_dir = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description="Run headless DeepReview LLM generation for CI automation.")
    parser.add_argument("pr_json", type=Path, help="Path to JSON bundle produced by fetch_pr_data.py")
    parser.add_argument("--output", type=Path, required=True, help="Output Markdown report path")
    parser.add_argument("--provider", choices=("anthropic", "openai", "gemini"), default="anthropic")
    parser.add_argument("--model", default=None, help="Override LLM model name")
    parser.add_argument("--base-url", default=os.environ.get("LLM_BASE_URL"), help="Custom API base URL")
    parser.add_argument("--api-key", default=None, help="API key (defaults to provider env var)")
    parser.add_argument(
        "--critic-provider",
        choices=("none", "anthropic", "openai", "gemini"),
        default=None,
        help="Optional heterogeneous critic provider (defaults to repo profile rlcr.critic_provider or 'none')",
    )
    parser.add_argument("--critic-model", default=None, help="Optional critic model override")
    parser.add_argument("--critic-base-url", default=os.environ.get("CRITIC_LLM_BASE_URL"), help="Critic API base URL")
    parser.add_argument("--critic-api-key", default=None, help="Critic API key (defaults to critic provider env var)")
    parser.add_argument(
        "--critic-policy",
        choices=("auto", "always", "never"),
        default=None,
        help="Critic trigger policy: auto (tier1 or draft block), always, or never",
    )
    parser.add_argument(
        "--prev-report",
        type=Path,
        default=None,
        help="Optional previous-round report path for strict delta validation",
    )
    parser.add_argument("--max-tokens", type=int, default=8192)
    parser.add_argument("--dry-run-prompt", type=Path, default=None, help="Write composed prompt to file and exit")
    args = parser.parse_args(argv)

    bundle = json.loads(args.pr_json.read_text(encoding="utf-8"))
    domains = bundle.get("profile", {}).get("resolved_domains", ["general"])
    rlcr_cfg = bundle.get("profile", {}).get("rlcr") or {}
    reviewed_at = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    explicit_critic = args.critic_provider is not None
    critic_provider = args.critic_provider if explicit_critic else (rlcr_cfg.get("critic_provider") or "none")
    critic_model = args.critic_model or rlcr_cfg.get("critic_model")
    critic_policy = args.critic_policy or rlcr_cfg.get("critic_policy") or "auto"

    if not explicit_critic and critic_provider != "none" and not args.dry_run_prompt:
        try:
            resolve_api_key(critic_provider, args.critic_api_key)
        except RuntimeError:
            print(
                f"Info: Profile critic_provider='{critic_provider}' skipped because no API key is configured.",
                file=sys.stderr,
            )
            critic_provider = "none"

    if args.dry_run_prompt:
        system_prompt = load_skill_context(skill_dir, domains)
        user_prompt = build_user_prompt(bundle, reviewed_at)
        args.dry_run_prompt.parent.mkdir(parents=True, exist_ok=True)
        args.dry_run_prompt.write_text(
            f"# SYSTEM PROMPT\n\n{system_prompt}\n\n# USER PROMPT\n\n{user_prompt}",
            encoding="utf-8",
        )
        print(f"Wrote dry-run prompt to {args.dry_run_prompt}")
        return 0

    result = generate_review_report(
        bundle,
        skill_dir=skill_dir,
        reviewed_at=reviewed_at,
        provider=args.provider,
        model=args.model,
        api_key=args.api_key,
        base_url=args.base_url,
        max_tokens=args.max_tokens,
        critic_provider=critic_provider,
        critic_model=critic_model,
        critic_api_key=args.critic_api_key,
        critic_base_url=args.critic_base_url,
        critic_policy=critic_policy,
    )
    final_report = result["report"]

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(final_report, encoding="utf-8")

    prev_text: str | None = None
    prev_path = args.prev_report
    if prev_path is None and (bundle.get("delta") or {}).get("prev_report_path"):
        cand = Path(bundle["delta"]["prev_report_path"])
        if cand.is_file():
            prev_path = cand
    if prev_path and prev_path.is_file():
        prev_text = prev_path.read_text(encoding="utf-8")

    validation = validate_report_text(final_report, str(args.output), prev_report_text=prev_text)
    if not validation["ok"]:
        print("Warning: Generated report has validation errors:", file=sys.stderr)
        for err in validation["errors"]:
            print(f"  ERROR: {err}", file=sys.stderr)
        return 1

    critic_note = f" | critic={','.join(result['critic_reasons'])}" if result["critic_used"] else ""
    print(
        f"Generated and validated report: {args.output} "
        f"({validation['meta'].get('verdict')} | models={result['reviewer_models']}{critic_note})"
    )
    return 0


__all__ = [
    "DEFAULT_MODELS",
    "DEFAULT_PROMPT_BUDGET",
    "_http_post_json",
    "build_critic_prompt",
    "build_user_prompt",
    "call_llm",
    "ensure_canonical_front_matter",
    "extract_verdict_from_report",
    "generate_review_report",
    "load_skill_context",
    "main",
    "resolve_api_key",
    "resolve_model_name",
    "should_trigger_critic",
    "strip_outer_markdown_fence",
]

if __name__ == "__main__":
    raise SystemExit(main())
