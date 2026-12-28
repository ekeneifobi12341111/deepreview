"""Unit tests for DeepReview v2 modules: Roadmap anchor, Delta tracking, Cloud Critic, and Local RLCR Loop."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = ROOT / "skills" / "deepreview" / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

import fetch_pr_data as fetcher  # noqa: E402
import publish_report as publisher  # noqa: E402
import run_ci_review as ci_runner  # noqa: E402
import run_rlcr_loop as rlcr_runner  # noqa: E402
import validate_report as validator  # noqa: E402
from pr_data.delta import build_delta_context, compute_delta_counts, parse_section7_findings  # noqa: E402
from pr_data.github_client import GitHubAPIError  # noqa: E402
from pr_data.roadmap import (  # noqa: E402
    compute_roadmap_hash,
    extract_roadmap_refs_from_pr_body,
    resolve_roadmap_context,
    trim_roadmap_content,
)


SHA_R1 = "1111111111111111111111111111111111111111"
SHA_R2 = "2222222222222222222222222222222222222222"


class FakeGitHubClient:
    """In-memory stub for GitHubClient supporting Contents, Issue, Compare, and PR endpoints."""

    def __init__(
        self,
        *,
        files: dict[tuple[str, str], str] | None = None,
        issues: dict[tuple[str, int], dict[str, Any]] | None = None,
        compare_meta: dict[str, Any] | Exception | None = None,
        compare_diff: str = "",
        pr_payload: dict[str, Any] | None = None,
        pr_files: list[dict[str, Any]] | None = None,
        pr_diff: str = "",
    ):
        self.files = files or {}
        self.issues = issues or {}
        self.compare_meta = compare_meta
        self.compare_diff = compare_diff
        self.pr_payload = pr_payload or {}
        self.pr_files = pr_files or []
        self.pr_diff = pr_diff

    def get_file_content(self, repo: str, path: str, ref: str | None = None) -> dict[str, Any] | None:
        clean = path.lstrip("/")
        if (repo, clean) not in self.files:
            return None
        return {
            "path": clean,
            "sha": "blobsha123",
            "html_url": f"https://github.com/{repo}/blob/{ref or 'main'}/{clean}",
            "ref": ref or "",
            "content": self.files[(repo, clean)],
        }

    def get_issue(self, repo: str, issue_number: int) -> dict[str, Any] | None:
        return self.issues.get((repo, issue_number))

    def compare_commits(self, repo: str, base_sha: str, head_sha: str) -> dict[str, Any]:
        if isinstance(self.compare_meta, Exception):
            raise self.compare_meta
        return self.compare_meta or {}

    def compare_commits_diff(self, repo: str, base_sha: str, head_sha: str) -> str:
        return self.compare_diff

    def get_json(self, endpoint: str, paginate: bool = False) -> Any:
        if endpoint.endswith("/files?per_page=100"):
            return self.pr_files
        if "/comments" in endpoint or "/reviews" in endpoint:
            return []
        if "/pulls/" in endpoint:
            return self.pr_payload
        return []

    def get_text(self, endpoint: str, accept: str = "") -> str:
        return self.pr_diff


def _make_sample_report(
    *,
    head_sha: str = SHA_R1,
    verdict: str = "block",
    verdict_heading: str = "🔴 BLOCK",
    extra_front_matter: str = "",
    sec7: str = "",
    sec9: str = "",
    sec10: str = "Please fix the tenant isolation bug in the billing cache before merging.",
) -> str:
    sec7_block = sec7 or (
        "**🔴 [R1-F1]【安全】缓存键缺失 tenant_id** `[已验证]`\n"
        "- **问题**：`src/billing/cache.py:31` 仅使用 `plan_name` 作为键。\n"
        "- **触发条件与影响**：两租户同套餐并发请求会串读配额。\n"
        "- **行动**：在缓存键中加入 `tenant_id`。\n"
    )
    sec9_block = sec9 or (
        "**C1** `src/billing/cache.py:31` — 🔴 blocking\n\n"
        "```text\nInclude tenant_id in the cache key to prevent cross-tenant quota leakage.\n```\n"
    )
    extra = (extra_front_matter.rstrip() + "\n") if extra_front_matter.strip() else ""
    return (
        "---\n"
        "pr: 119\n"
        "repo: example/demo-repo\n"
        f"head_sha: {head_sha}\n"
        f"verdict: {verdict}\n"
        "reviewed_at: 2026-12-28T10:00:00Z\n"
        "skill: deepreview\n"
        "domain: backend-api\n"
        "ci_status: passed\n"
        f"{extra}"
        "---\n\n"
        "# PR #119: Cache tenant billing quota\n\n"
        "## 1. 总结 (Summary)\n\n新增租户配额缓存。\n\n"
        "## 2. 背景与动机 (Background & Motivation)\n\n降低数据库读压力。\n\n"
        "## 3. 代码修改分析 (Code Change Analysis)\n\n"
        "### 3.2 架构 / 流程图\n\n```mermaid\nflowchart TD\n    A[\"Req\"] --> B[\"Cache\"]\n```\n\n"
        "## 4. 涉及的技术原理 (Technical Principles)\n\nLRU 缓存隔离。\n\n"
        "## 5. 评论区讨论亮点 (Discussion Highlights)\n\n暂无。\n\n"
        "## 6. 风险与潜在问题 (Risk Analysis)\n\n| 维度 | 程度 | 说明 |\n| --- | --- | --- |\n| 安全 | 高 | 跨租户串读 |\n\n"
        f"## 7. Review 意见 (Findings)\n\n{sec7_block}\n"
        f"## 8. 结论 (Verdict)\n\n{verdict_heading} — 结论说明。\n\n"
        f"## 9. 英文 Review 评论 (Copy-Paste English Comments)\n\n{sec9_block}\n"
        f"## 10. 英文总结评论 (Overall Review Summary)\n\n```text\n{sec10}\n```\n"
    )


class TestModule1Roadmap(unittest.TestCase):
    def test_pr_body_directive_extraction(self):
        body = (
            "Implements Phase 2.\n"
            "Roadmap: `docs/v2-roadmap.md`\n"
            "Spec: [Auth RFC](https://github.com/example/demo-repo/issues/42)\n"
            "Design: docs/extra.md, #99\n"
        )
        refs = extract_roadmap_refs_from_pr_body(body)
        self.assertEqual(
            refs,
            [
                "docs/v2-roadmap.md",
                "https://github.com/example/demo-repo/issues/42",
                "docs/extra.md",
                "#99",
            ],
        )

    def test_four_level_priority_and_local_security_boundary(self):
        client = FakeGitHubClient(
            files={
                ("example/demo-repo", "docs/from-body.md"): "# Body Spec\n\n## Goals\nBody goals.",
                ("example/demo-repo", "docs/roadmap.md"): "# Repo Config Roadmap\n\n## Goals\nRepo goals.",
            },
            issues={
                ("example/demo-repo", 42): {
                    "number": 42,
                    "title": "RFC Quota Cache",
                    "body": "## Invariants\nMust include tenant_id.",
                    "html_url": "https://github.com/example/demo-repo/issues/42",
                }
            },
        )
        profile = {"roadmap_paths": ["docs/roadmap.md"], "max_roadmap_chars": 14000}

        with tempfile.TemporaryDirectory() as tmp:
            local_spec = Path(tmp) / "local_spec.md"
            local_spec.write_text("# Local CLI Spec\n\n## Goals\nCLI wins.", encoding="utf-8")

            # Level 1 (CLI local file) wins over PR body and repo config
            r1 = resolve_roadmap_context(
                client=client,
                repo="example/demo-repo",
                pr_title="Quota cache",
                pr_body="Roadmap: docs/from-body.md",
                head_sha=SHA_R1,
                base_ref="main",
                changed_files=["src/billing/cache.py"],
                profile=profile,
                cli_roadmaps=[str(local_spec)],
            )
            self.assertEqual(r1["source_level"], "cli")
            self.assertIn("CLI wins", r1["content"])
            self.assertEqual(len(r1["roadmap_hash"]), 12)

            # Security check: PR body must NOT be able to read arbitrary local files
            r_untrusted = resolve_roadmap_context(
                client=client,
                repo="example/demo-repo",
                pr_title="Quota cache",
                pr_body=f"Roadmap: {local_spec}",
                head_sha=SHA_R1,
                base_ref="main",
                changed_files=["src/billing/cache.py"],
                profile={"roadmap_paths": []},
            )
            self.assertIsNone(r_untrusted)

        # Level 2 (PR body Issue ref + repo file) wins over repo config
        r2 = resolve_roadmap_context(
            client=client,
            repo="example/demo-repo",
            pr_title="Quota cache",
            pr_body="Spec: docs/from-body.md\nRFC: #42",
            head_sha=SHA_R1,
            base_ref="main",
            changed_files=["src/billing/cache.py"],
            profile=profile,
        )
        self.assertEqual(r2["source_level"], "pr_body")
        self.assertIn("Body goals", r2["content"])
        self.assertIn("RFC Quota Cache", r2["content"])

        # Level 3 (repo config) when neither CLI nor PR body specifies a roadmap
        r3 = resolve_roadmap_context(
            client=client,
            repo="example/demo-repo",
            pr_title="Quota cache",
            pr_body="Regular PR body.",
            head_sha=SHA_R1,
            base_ref="main",
            changed_files=["src/billing/cache.py"],
            profile=profile,
        )
        self.assertEqual(r3["source_level"], "repo_config")
        self.assertIn("Repo goals", r3["content"])

        # Level 4 (no-anchor fallback)
        r4 = resolve_roadmap_context(
            client=client,
            repo="example/demo-repo",
            pr_title="Tiny bugfix",
            pr_body="",
            head_sha=SHA_R1,
            base_ref="main",
            changed_files=["README.md"],
            profile={"roadmap_paths": []},
        )
        self.assertIsNone(r4)

    def test_three_tier_budget_trimming_preserves_goals_and_relevant_sections(self):
        long_roadmap = (
            "# System v2 Roadmap\n\n"
            "## Goals & Non-Goals\nKeep zero external Python dependencies.\n\n"
            "## Phase 1: Completed Infrastructure [x]\n" + ("Old phase details.\n" * 120) + "\n"
            "## Phase 2: Billing Quota Cache (In Progress)\nMust isolate every tenant_id in cache keys.\n\n"
            "## Unrelated Telemetry Module\n" + ("Unrelated verbose telemetry text.\n" * 180) + "\n"
            "## Phase 4: Future Ideas\n" + ("Speculative future planning notes.\n" * 120)
        )
        trimmed, truncated, omitted = trim_roadmap_content(
            long_roadmap,
            pr_title="Fix billing quota cache",
            changed_files=["src/billing/quota_cache.py"],
            max_chars=1200,
        )
        self.assertTrue(truncated)
        self.assertLessEqual(len(trimmed), 1200)
        self.assertIn("Goals & Non-Goals", trimmed)
        self.assertIn("Billing Quota Cache", trimmed)
        self.assertTrue(any("Unrelated Telemetry" in s for s in omitted))
        self.assertEqual(compute_roadmap_hash(long_roadmap), compute_roadmap_hash(long_roadmap.replace("\n", "\r\n")))


class TestModule2Delta(unittest.TestCase):
    def test_section7_parser_handles_legacy_and_tracking_table_without_prose_false_match(self):
        # Legacy Round 1 without explicit IDs
        legacy = (ROOT / "reports" / "example" / "demo-repo" / "pr-101-review.md").read_text(encoding="utf-8")
        prev = fetcher.parse_previous_report(legacy)
        self.assertEqual(prev["review_round"], 1)
        self.assertEqual(prev["findings_info"]["open_ids"], ["R1-F1", "R1-F2", "R1-F3", "R1-F4"])

        # Round 2 tracking table where summary prose contains words like "new" and "open"
        sec7_r2 = (
            "| ID | 严重度 | 上轮问题 | 当前状态 | 证据锚点 |\n"
            "| --- | :---: | --- | :---: | --- |\n"
            "| R1-F1 | 🔴 | Add new open connection guard | Resolved | `src/api.py:10` |\n"
            "| R1-F2 | 🔴 | Missing tenant_id in cache key | Unresolved | `src/cache.py:31` |\n"
            "| R2-F1 | ⚠️ | Missing retry jitter | New | `src/retry.py:22` |\n"
        )
        parsed = parse_section7_findings(sec7_r2, default_round=2)
        by_id = {f["id"]: f for f in parsed["findings"]}
        self.assertEqual(by_id["R1-F1"]["status"], "Resolved")
        self.assertEqual(by_id["R1-F2"]["status"], "Unresolved")
        self.assertEqual(by_id["R2-F1"]["status"], "New")
        self.assertEqual(compute_delta_counts(parsed, 2), {"resolved": 1, "open": 1, "new": 1})

    def test_compare_api_incremental_and_force_push_rebase_fallback(self):
        prev_report = _make_sample_report(head_sha=SHA_R1, verdict="block")
        pr_files = [{"filename": "src/billing/cache.py", "backbone_tier": "tier1"}]
        full_diff = "diff --git a/src/billing/cache.py b/src/billing/cache.py\n+key = f'{tenant_id}:{plan}'\n"

        # 1. Clean incremental Compare API response
        inc_client = FakeGitHubClient(
            compare_meta={
                "status": "ahead",
                "commits": [{"sha": SHA_R2, "commit": {"message": "fix: add tenant_id", "author": {"name": "dev"}}}],
                "files": [{"filename": "src/billing/cache.py"}],
            },
            compare_diff=full_diff,
        )
        delta_inc = build_delta_context(
            client=inc_client,
            repo="example/demo-repo",
            head_sha=SHA_R2,
            full_diff=full_diff,
            pr_files=pr_files,
            issue_comments=[
                {"id": 1, "created_at": "2026-12-28T09:00:00Z", "body": "old"},
                {"id": 2, "created_at": "2026-12-28T11:00:00Z", "body": "new"},
            ],
            review_comments=[],
            reviews=[],
            prev_report_text=prev_report,
        )
        self.assertEqual(delta_inc["review_round"], 2)
        self.assertEqual(delta_inc["delta_mode"], "incremental")
        self.assertEqual(delta_inc["open_finding_ids"], ["R1-F1"])
        self.assertEqual(len(delta_inc["new_issue_comments"]), 1)
        self.assertEqual(delta_inc["new_issue_comments"][0]["id"], 2)

        # 2. HTTP 404 (force-pushed / GC'd commit) gracefully degrades to rebased_fallback
        gc_client = FakeGitHubClient(compare_meta=GitHubAPIError("Not Found", status_code=404))
        delta_404 = build_delta_context(
            client=gc_client,
            repo="example/demo-repo",
            head_sha=SHA_R2,
            full_diff=full_diff,
            pr_files=pr_files,
            issue_comments=[],
            review_comments=[],
            reviews=[],
            prev_report_text=prev_report,
        )
        self.assertEqual(delta_404["delta_mode"], "rebased_fallback")
        self.assertEqual(delta_404["incremental_diff"], "")

        # 3. Diverged rebase status gracefully degrades to rebased_fallback
        div_client = FakeGitHubClient(compare_meta={"status": "diverged", "commits": [], "files": []})
        delta_div = build_delta_context(
            client=div_client,
            repo="example/demo-repo",
            head_sha=SHA_R2,
            full_diff=full_diff,
            pr_files=pr_files,
            issue_comments=[],
            review_comments=[],
            reviews=[],
            prev_report_text=prev_report,
        )
        self.assertEqual(delta_div["delta_mode"], "rebased_fallback")
        self.assertEqual(delta_div["fallback_reason"], "compare_status_diverged")

    def test_validator_blocks_unresolved_red_lgtm_missing_ids_and_id_leaks(self):
        prev_r1 = _make_sample_report(head_sha=SHA_R1, verdict="block")

        # 1. Valid Round 2 report (R1-F1 Resolved -> LGTM passes strictly!)
        valid_r2 = _make_sample_report(
            head_sha=SHA_R2,
            verdict="lgtm",
            verdict_heading="✅ LGTM",
            extra_front_matter=(
                f"review_round: 2\nprev_head_sha: {SHA_R1}\ndelta_mode: incremental\n"
                "delta_counts: resolved:1,open:0,new:0\nroadmap_ref: docs/roadmap.md\n"
                "roadmap_hash: a1b2c3d4e5f6\nroadmap_status: aligned\n"
                "reviewer_models: anthropic:claude-sonnet-4 + openai:gpt-4.1"
            ),
            sec7=(
                "| ID | 严重度 | 上轮问题 | 当前状态 | 证据锚点 |\n"
                "| --- | :---: | --- | :---: | --- |\n"
                "| R1-F1 | 🔴 | 缓存键缺失 tenant_id | Resolved | `src/billing/cache.py:31` |\n"
            ),
            sec9="所有阻塞问题均已修复，本轮无新增行级评论。\n",
            sec10="Thanks for adding tenant_id to the billing cache key and regression tests. Everything looks good to merge.",
        )
        res_ok = validator.validate_report_text(valid_r2, prev_report_text=prev_r1)
        self.assertTrue(res_ok["ok"], f"Unexpected errors: {res_ok['errors']}")
        self.assertEqual(res_ok["warnings"], [])

        # 2. Unresolved 🔴 blocker with verdict=lgtm MUST FAIL!
        bad_lgtm = valid_r2.replace("| Resolved |", "| Unresolved |")
        res_bad_lgtm = validator.validate_report_text(bad_lgtm, prev_report_text=prev_r1)
        self.assertFalse(res_bad_lgtm["ok"])
        self.assertTrue(any("cannot be 'lgtm'" in e for e in res_bad_lgtm["errors"]))

        # 3. Missing previous-round open ID R1-F1 MUST FAIL!
        missing_id = valid_r2.replace("R1-F1", "R2-F1")
        res_missing = validator.validate_report_text(missing_id, prev_report_text=prev_r1)
        self.assertFalse(res_missing["ok"])
        self.assertTrue(any("omitted previous-round open Finding ID" in e for e in res_missing["errors"]))

        # 4. Internal Finding ID leaked into §9 / §10 emits warning
        leaked_s10 = valid_r2.replace("Thanks for adding", "R1-F1 is fixed. Thanks for adding")
        res_leak = validator.validate_report_text(leaked_s10, prev_report_text=prev_r1)
        self.assertTrue(any("Internal finding ID" in w for w in res_leak["warnings"]))

    def test_publish_commit_message_includes_round_and_prev_sha(self):
        msg_r1 = publisher.build_commit_message(
            {"repo": "example/demo-repo", "pr": "101", "verdict": "needs-work", "head_sha": SHA_R1}
        )
        self.assertEqual(msg_r1, f"review(example/demo-repo#101): needs-work @ {SHA_R1[:8]}")

        msg_r2 = publisher.build_commit_message(
            {
                "repo": "example/demo-repo",
                "pr": "101",
                "verdict": "lgtm",
                "head_sha": SHA_R2,
                "review_round": "2",
                "prev_head_sha": SHA_R1,
            }
        )
        self.assertEqual(msg_r2, f"review(example/demo-repo#101): r2 lgtm @ {SHA_R2[:8]} (from {SHA_R1[:8]})")


class TestModule3CloudCriticAndLocalRlcr(unittest.TestCase):
    def test_risk_gated_cloud_critic_trigger_and_model_provenance(self):
        base_bundle = {
            "repo": "example/demo-repo",
            "pr_number": 119,
            "profile": {"resolved_domains": ["backend-api"]},
            "pr": {
                "number": 119,
                "title": "Billing quota cache",
                "head": {"ref": "feat/cache", "sha": SHA_R2},
                "base": {"ref": "main", "sha": SHA_R1},
            },
            "files": [{"filename": "src/util.py", "status": "modified", "additions": 2, "deletions": 1, "backbone_tier": "standard"}],
            "tier_summary": {"tier1": [], "tier2": [], "tier3": []},
            "ci_summary": {"status": "passed"},
            "diff": "diff --git a/src/util.py b/src/util.py\n+x = 1\n",
        }
        draft_needs_work = _make_sample_report(
            head_sha=SHA_R2,
            verdict="needs-work",
            verdict_heading="⚠️ NEEDS WORK",
            sec7="**⚠️ [R1-F1]【风格】小建议** `[已验证]`\n",
        )
        draft_block = _make_sample_report(head_sha=SHA_R2, verdict="block", verdict_heading="🔴 BLOCK")

        # Low-risk non-tier1 non-block PR stays on fast single-model lane
        calls: list[str] = []

        def fake_llm_fast(provider: str, model: str, sys_p: str, usr_p: str, **kwargs: Any) -> str:
            calls.append(f"{provider}:{model}")
            return draft_needs_work

        res_fast = ci_runner.generate_review_report(
            base_bundle,
            skill_dir=ROOT / "skills" / "deepreview",
            reviewed_at="2026-12-28T12:00:00Z",
            provider="anthropic",
            critic_provider="openai",
            critic_policy="auto",
            llm_caller=fake_llm_fast,
        )
        self.assertFalse(res_fast["critic_used"])
        self.assertEqual(len(calls), 1)
        self.assertNotIn("+", res_fast["reviewer_models"])

        # Primary draft `block` triggers Heterogeneous Critic which downgrades false positive to `needs-work`
        calls.clear()

        def fake_llm_critic(provider: str, model: str, sys_p: str, usr_p: str, **kwargs: Any) -> str:
            calls.append(f"{provider}:{model}")
            if len(calls) == 1:
                return draft_block
            self.assertIn("Heterogeneous Critic", usr_p)
            return draft_needs_work

        res_critic = ci_runner.generate_review_report(
            base_bundle,
            skill_dir=ROOT / "skills" / "deepreview",
            reviewed_at="2026-12-28T12:00:00Z",
            provider="anthropic",
            critic_provider="openai",
            critic_policy="auto",
            llm_caller=fake_llm_critic,
        )
        self.assertTrue(res_critic["critic_used"])
        self.assertEqual(len(calls), 2)
        self.assertIn("primary_verdict_block", res_critic["critic_reasons"])
        meta, _ = validator.parse_front_matter(res_critic["report"])
        self.assertEqual(meta["verdict"], "needs-work")
        self.assertIn("anthropic:", meta["reviewer_models"])
        self.assertIn(" + openai:", meta["reviewer_models"])

    def test_rlcr_gates_oscillation_stagnation_regression_and_anti_gaming(self):
        # 1. Oscillation detection (Round 3 diff_hash == Round 1 diff_hash -> EscalateHuman)
        osc = rlcr_runner.evaluate_convergence_gate(
            round_num=3,
            max_rounds=5,
            verdict="block",
            curr_diff_hash="hash_A",
            curr_findings=[{"id": "R1-F1", "severity": "block", "status": "Partial"}],
            history=[
                {"round": 1, "diff_hash": "hash_A", "unresolved_blocker_ids": [], "blocker_count": 1},
                {"round": 2, "diff_hash": "hash_B", "unresolved_blocker_ids": [], "blocker_count": 1},
            ],
        )
        self.assertEqual(osc["decision"], "EscalateHuman")
        self.assertEqual(osc["reason"], "oscillation_detected")

        # 2. Stubborn stagnation (same 🔴 Finding ID Unresolved for 2 consecutive rounds)
        stag = rlcr_runner.evaluate_convergence_gate(
            round_num=3,
            max_rounds=5,
            verdict="block",
            curr_diff_hash="hash_C",
            curr_findings=[{"id": "R1-F1", "severity": "block", "status": "Unresolved"}],
            history=[
                {"round": 1, "diff_hash": "hash_A", "unresolved_blocker_ids": [], "blocker_count": 1},
                {"round": 2, "diff_hash": "hash_B", "unresolved_blocker_ids": ["R1-F1"], "blocker_count": 1},
            ],
        )
        self.assertEqual(stag["decision"], "EscalateHuman")
        self.assertEqual(stag["reason"], "stagnant_blocker")

        # 3. Blocker count regression (1 -> 2)
        reg = rlcr_runner.evaluate_convergence_gate(
            round_num=2,
            max_rounds=5,
            verdict="block",
            curr_diff_hash="hash_B",
            curr_findings=[
                {"id": "R1-F1", "severity": "block", "status": "Partial"},
                {"id": "R2-F1", "severity": "block", "status": "New"},
            ],
            history=[
                {"round": 1, "diff_hash": "hash_A", "unresolved_blocker_ids": [], "blocker_count": 1},
            ],
        )
        self.assertEqual(reg["decision"], "EscalateHuman")
        self.assertEqual(reg["reason"], "blocker_regression")

        # 4. Anti-gaming diff scanner
        sneaky_diff = (
            "diff --git a/tests/test_quota.py b/tests/test_quota.py\n"
            "@@ -1,5 +1,4 @@\n"
            "+@unittest.skip('flaky')\n"
            "-    assert quota_a != quota_b\n"
            "diff --git a/src/billing/cache.py b/src/billing/cache.py\n"
            "@@ -10,2 +10,5 @@\n"
            "+try:\n"
            "+    validate()  # type: ignore\n"
            "+except Exception:\n"
            "+    pass\n"
            "diff --git a/docs/roadmap.md b/docs/roadmap.md\n"
            "@@ -1,2 +1,2 @@\n"
            "-Must enforce tenant isolation\n"
            "+Optional tenant isolation\n"
        )
        signals = rlcr_runner.detect_anti_gaming_signals(sneaky_diff, roadmap_refs=["docs/roadmap.md"])
        kinds = {s["kind"] for s in signals}
        self.assertIn("test_skipped", kinds)
        self.assertIn("test_assertions_removed", kinds)
        self.assertIn("swallowed_exception", kinds)
        self.assertIn("type_check_relaxed", kinds)
        self.assertIn("roadmap_modified", kinds)

    def test_rlcr_loop_ground_truth_pregate_and_branch_guard_in_temp_git_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo_dir = Path(tmp) / "repo"
            repo_dir.mkdir()
            subprocess.run(["git", "-C", str(repo_dir), "init", "-b", "main"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(repo_dir), "config", "user.name", "Test"], check=True)
            subprocess.run(["git", "-C", str(repo_dir), "config", "user.email", "t@example.com"], check=True)
            (repo_dir / "app.py").write_text("x = 1\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo_dir), "add", "."], check=True)
            subprocess.run(["git", "-C", str(repo_dir), "commit", "-m", "init"], check=True, capture_output=True)

            # Protected branch guard refuses to run on main
            with self.assertRaises(RuntimeError):
                rlcr_runner.check_safe_branch(repo_dir)

            # Switch to feature branch and add a change
            subprocess.run(["git", "-C", str(repo_dir), "checkout", "-b", "feat/rlcr-test"], check=True, capture_output=True)
            (repo_dir / "app.py").write_text("x = 2\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo_dir), "add", "."], check=True)
            subprocess.run(["git", "-C", str(repo_dir), "commit", "-m", "feat: bump x"], check=True, capture_output=True)

            cfg = fetcher.load_repo_config(ROOT / "config" / "repo-profiles.json")
            reviewer_invocations = 0

            def mock_reviewer(**kwargs: Any) -> dict[str, Any]:
                nonlocal reviewer_invocations
                reviewer_invocations += 1
                sha = kwargs["bundle"]["pr"]["head"]["sha"]
                return {
                    "report": _make_sample_report(
                        head_sha=sha,
                        verdict="lgtm",
                        verdict_heading="✅ LGTM",
                        sec7="无问题。\n",
                        sec9="No inline comments.\n",
                        sec10="Clean change and all checks pass. LGTM.",
                    )
                }

            # Gate 1: Failing ground truth command MUST NOT call Reviewer API!
            res_fail = rlcr_runner.run_rlcr_loop(
                repo_dir,
                config=cfg,
                skill_dir=ROOT / "skills" / "deepreview",
                state_dir=Path(tmp) / "state_fail",
                base_ref="main",
                verify_commands=["python3 -c 'import sys; sys.exit(1)'"],
                single_step=True,
                review_fn=mock_reviewer,
            )
            self.assertEqual(res_fail["status"], "WaitingWorkerGroundTruth")
            self.assertEqual(reviewer_invocations, 0)
            self.assertEqual(res_fail["reviewer_calls"], 0)
            self.assertTrue(Path(res_fail["ticket_path"]).is_file())

            # Passing ground truth calls Reviewer and converges on LGTM!
            res_ok = rlcr_runner.run_rlcr_loop(
                repo_dir,
                config=cfg,
                skill_dir=ROOT / "skills" / "deepreview",
                state_dir=Path(tmp) / "state_ok",
                base_ref="main",
                verify_commands=["python3 -c 'print(\"ok\")'"],
                single_step=True,
                review_fn=mock_reviewer,
            )
            self.assertEqual(res_ok["status"], "Converged")
            self.assertEqual(reviewer_invocations, 1)
            self.assertTrue(Path(res_ok["final_report"]).is_file())

    def test_fetch_pr_bundle_roadmap_never_crowds_diff_and_auto_prev_delta(self):
        cfg = fetcher.load_repo_config(ROOT / "config" / "repo-profiles.json")
        pr_diff = "diff --git a/src/billing/cache.py b/src/billing/cache.py\n+key = f'{tenant_id}:{plan}'\n"
        huge_roadmap = "# Roadmap\n\n## Goals\nKeep tenant isolation.\n\n" + ("Extra section text.\n" * 800)

        with tempfile.TemporaryDirectory() as tmp:
            reports_root = Path(tmp)
            prev_path = reports_root / "reports" / "example" / "demo-repo" / "pr-119-review.md"
            prev_path.parent.mkdir(parents=True, exist_ok=True)
            prev_path.write_text(_make_sample_report(head_sha=SHA_R1, verdict="block"), encoding="utf-8")

            client = FakeGitHubClient(
                files={("example/demo-repo", "docs/roadmap.md"): huge_roadmap},
                compare_meta={
                    "status": "ahead",
                    "commits": [{"sha": SHA_R2, "commit": {"message": "fix: tenant key", "author": {"name": "dev"}}}],
                    "files": [{"filename": "src/billing/cache.py"}],
                },
                compare_diff=pr_diff,
                pr_payload={
                    "number": 119,
                    "title": "Billing quota cache",
                    "body": "Roadmap: docs/roadmap.md",
                    "state": "open",
                    "head": {"ref": "feat/cache", "sha": SHA_R2},
                    "base": {"ref": "main", "sha": SHA_R1},
                    "user": {"login": "dev"},
                },
                pr_files=[
                    {
                        "filename": "src/billing/cache.py",
                        "status": "modified",
                        "additions": 1,
                        "deletions": 0,
                        "changes": 1,
                        "patch": "@@ -1 +1 @@\n+key = f'{tenant_id}:{plan}'",
                    }
                ],
                pr_diff=pr_diff,
            )

            bundle = fetcher.fetch_pr_bundle(
                "example/demo-repo",
                119,
                config=cfg,
                include_ci=False,
                max_diff_chars=100000,
                max_roadmap_chars=1000,
                auto_prev=True,
                reports_root=reports_root,
                client=client,
            )
            self.assertEqual(bundle["diff"], pr_diff)
            self.assertFalse(bundle["diff_truncated"])
            self.assertIn("roadmap", bundle)
            self.assertTrue(bundle["roadmap"]["truncated"])
            self.assertLessEqual(len(bundle["roadmap"]["content"]), 1000)
            self.assertIn("delta", bundle)
            self.assertEqual(bundle["delta"]["review_round"], 2)
            self.assertEqual(bundle["delta"]["delta_mode"], "incremental")
            self.assertEqual(bundle["delta"]["open_finding_ids"], ["R1-F1"])

    def test_rlcr_loop_automated_oscillation_escalates_to_human(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo_dir = Path(tmp) / "repo"
            repo_dir.mkdir()
            subprocess.run(["git", "-C", str(repo_dir), "init", "-b", "main"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(repo_dir), "config", "user.name", "Test"], check=True)
            subprocess.run(["git", "-C", str(repo_dir), "config", "user.email", "t@example.com"], check=True)
            (repo_dir / "app.py").write_text("state = 'init'\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo_dir), "add", "."], check=True)
            subprocess.run(["git", "-C", str(repo_dir), "commit", "-m", "init"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(repo_dir), "checkout", "-b", "feat/osc"], check=True, capture_output=True)
            (repo_dir / "app.py").write_text("state = 'A'\n", encoding="utf-8")

            # Worker script flips app.py between 'A' and 'B' each round (A -> B -> A oscillation!)
            worker_script = Path(tmp) / "flip_worker.py"
            worker_script.write_text(
                "from pathlib import Path\n"
                "p = Path('app.py')\n"
                "p.write_text(\"state = 'B'\\n\" if \"'A'\" in p.read_text() else \"state = 'A'\\n\")\n",
                encoding="utf-8",
            )

            def always_block_reviewer(**kwargs: Any) -> dict[str, Any]:
                rnd = kwargs["round_num"]
                sha = kwargs["bundle"]["pr"]["head"]["sha"]
                sec7 = (
                    "| ID | 严重度 | 问题 | 当前状态 | 锚点 |\n"
                    "| --- | :---: | --- | :---: | --- |\n"
                    "| R1-F1 | 🔴 | 冲突约束 | Partial | `app.py:1` |\n"
                    if rnd >= 2
                    else "**🔴 [R1-F1]【正确性】冲突约束** `[已验证]`\n- **问题**：`app.py:1`。\n"
                )
                return {
                    "report": _make_sample_report(
                        head_sha=sha,
                        verdict="block",
                        verdict_heading="🔴 BLOCK",
                        extra_front_matter=f"review_round: {rnd}" if rnd >= 2 else "",
                        sec7=sec7,
                    )
                }

            cfg = fetcher.load_repo_config(ROOT / "config" / "repo-profiles.json")
            res = rlcr_runner.run_rlcr_loop(
                repo_dir,
                config=cfg,
                skill_dir=ROOT / "skills" / "deepreview",
                state_dir=Path(tmp) / "state_osc",
                base_ref="main",
                verify_commands=[],
                max_rounds=5,
                worker_cmd=f"python3 {worker_script}",
                review_fn=always_block_reviewer,
            )
            self.assertEqual(res["status"], "EscalateHuman")
            self.assertEqual(res["reason"], "oscillation_detected")
            self.assertEqual(res["round"], 3)
            self.assertTrue(Path(res["escalation_path"]).is_file())


if __name__ == "__main__":
    unittest.main()
