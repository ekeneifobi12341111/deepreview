"""Unit tests for DeepReview Python scripts (fetch, validate, publish, CI runner)."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = ROOT / "skills" / "deepreview" / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

import fetch_pr_data as fetcher  # noqa: E402
import publish_report as publisher  # noqa: E402
import run_ci_review as ci_runner  # noqa: E402
import validate_report as validator  # noqa: E402


class TestFetchPrData(unittest.TestCase):
    def test_parse_pr_target_variants(self):
        self.assertEqual(
            fetcher.parse_pr_target("https://github.com/vllm-project/vllm/pull/52921"),
            ("vllm-project/vllm", 52921),
        )
        self.assertEqual(
            fetcher.parse_pr_target("example/demo-repo#101"),
            ("example/demo-repo", 101),
        )
        self.assertEqual(
            fetcher.parse_pr_target("#42", repo_arg="org/service"),
            ("org/service", 42),
        )
        with self.assertRaises(ValueError):
            fetcher.parse_pr_target("42")

    def test_buildkite_normalization_and_flaky_classification(self):
        profile = {
            "ci_prefix": "buildkite/",
            "main_pipeline": "ci",
        }
        checks = [
            fetcher.normalize_check(
                {"context": "buildkite/ci/pr", "state": "failure", "target_url": "https://bk/1"},
                "status",
            ),
            fetcher.normalize_check(
                {"context": "buildkite/ci/pr/unit-auth", "state": "failure", "target_url": "https://bk/2"},
                "status",
            ),
            fetcher.normalize_check(
                {"context": "buildkite/ci/pr/flaky-net", "state": "failure", "target_url": "https://bk/3"},
                "status",
            ),
            fetcher.normalize_check(
                {"context": "buildkite/ci/pr/lint", "state": "success", "target_url": "https://bk/4"},
                "status",
            ),
            fetcher.normalize_check(
                {"context": "buildkite/amd-aux/pr/smoke", "state": "failure", "target_url": "https://bk/5"},
                "status",
            ),
        ]
        # Verify `/pr/` is stripped so job_key matches base branch
        flaky_chk = next(c for c in checks if c["label"] == "flaky-net")
        self.assertEqual(flaky_chk["job_key"], "ci/flaky-net")

        baseline = {
            "commits_with_ci": 20,
            "job_failure_counts": {"ci/flaky-net": 3},
        }
        summary = fetcher.summarize_ci(checks, profile, base_baseline=baseline)
        self.assertEqual(summary["status"], "failed-to-look-at")
        self.assertEqual(len(summary["to_look_at"]), 1)
        self.assertEqual(summary["to_look_at"][0]["label"], "unit-auth")
        self.assertEqual(len(summary["likely_unrelated"]), 1)
        self.assertEqual(summary["likely_unrelated"][0]["evidence"], "3/20 on base")
        self.assertEqual(len(summary["aux"]), 1)

    def test_backbone_tiering_and_smart_diff_truncation(self):
        cfg = fetcher.load_repo_config(ROOT / "config" / "repo-profiles.json")
        profile = fetcher.resolve_repo_profile(cfg, "example/demo-repo")
        tiers = profile["backbone_files"]

        self.assertEqual(fetcher.classify_backbone_tier("src/auth/jwt.py", tiers), "tier1")
        self.assertEqual(fetcher.classify_backbone_tier("src/api/webhooks.py", tiers), "tier2")
        self.assertEqual(fetcher.classify_backbone_tier(".buildkite/pipeline.yml", tiers), "tier3")
        self.assertEqual(fetcher.classify_backbone_tier("README.md", tiers), "standard")

        files = [
            {"filename": "package-lock.json", "backbone_tier": "standard"},
            {"filename": "src/auth/jwt.py", "backbone_tier": "tier1"},
        ]
        diff = (
            "diff --git a/package-lock.json b/package-lock.json\n"
            + ("+junk line\n" * 400)
            + "diff --git a/src/auth/jwt.py b/src/auth/jwt.py\n"
            + "+def verify_token():\n+    return True\n"
        )
        truncated, was_trunc, omitted = fetcher.smart_truncate_diff(diff, files, max_chars=500)
        self.assertTrue(was_trunc)
        self.assertIn("src/auth/jwt.py", truncated)
        self.assertIn("package-lock.json", omitted)

    def test_default_repo_config_resolution_from_pr_data_subpackage(self):
        cfg = fetcher.load_repo_config(None)
        self.assertIn("repositories", cfg)
        self.assertIn("example/demo-repo", cfg["repositories"])
        self.assertIn("vllm-project/vllm", cfg["repositories"])
        self.assertEqual(fetcher.resolve_repo_profile(cfg, "ekeneifobi12341111/deepreview")["ci_system"], "github-actions")

    def test_github_actions_fallback_under_buildkite_preset(self):
        bk_profile = {"ci_prefix": "buildkite/", "main_pipeline": "ci"}
        gh_checks = [
            fetcher.normalize_check(
                {"name": "validate", "status": "completed", "conclusion": "success", "html_url": "https://gh/1"},
                "check_run",
            )
        ]
        summary = fetcher.summarize_ci(gh_checks, bk_profile)
        self.assertTrue(summary["fallback"])
        self.assertEqual(summary["state"], "passed")
        self.assertEqual(summary["status"], "passed")
        self.assertEqual(summary["passed"], 1)
        self.assertEqual(len(fetcher.select_ci_checks(gh_checks, bk_profile)), 1)

        strict_summary = fetcher.summarize_ci(gh_checks, {**bk_profile, "strict_ci_prefix": True})
        self.assertFalse(strict_summary["fallback"])
        self.assertEqual(strict_summary["state"], "not-started")
        self.assertEqual(strict_summary["other"]["passed"], 1)



class TestValidateAndPublish(unittest.TestCase):
    def test_sample_report_passes_strict_validation(self):
        sample = ROOT / "reports" / "example" / "demo-repo" / "pr-101-review.md"
        res = validator.validate_report_text(sample.read_text(encoding="utf-8"), str(sample))
        self.assertTrue(res["ok"], f"Errors: {res['errors']}")
        self.assertEqual(res["warnings"], [])
        self.assertEqual(res["meta"]["verdict"], "needs-work")

    def test_verdict_mismatch_and_word_count_caught(self):
        sample = (ROOT / "reports" / "example" / "demo-repo" / "pr-101-review.md").read_text(encoding="utf-8")
        broken = sample.replace("verdict: needs-work", "verdict: lgtm")
        res = validator.validate_report_text(broken)
        self.assertFalse(res["ok"])
        self.assertTrue(any("Verdict mismatch" in e for e in res["errors"]))

        long_summary = " ".join(["word"] * 120)
        broken_len = sample.replace("Thanks for introducing", long_summary)
        res2 = validator.validate_report_text(broken_len)
        self.assertFalse(res2["ok"])
        self.assertTrue(any("exceeds 100 words" in e for e in res2["errors"]))

    def test_internal_rule_code_leak_warns(self):
        sample = (ROOT / "reports" / "example" / "demo-repo" / "pr-101-review.md").read_text(encoding="utf-8")
        leaked = sample + "\n违反了 规则 A1。\n"
        res = validator.validate_report_text(leaked)
        self.assertTrue(any("internal rule code" in w for w in res["warnings"]))

    def test_publish_report_to_temp_repo(self):
        sample = ROOT / "reports" / "example" / "demo-repo" / "pr-101-review.md"
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            dest = publisher.publish_report(sample, repo_root=tmp_root, commit=False, push=False)
            expected = tmp_root / "reports" / "example" / "demo-repo" / "pr-101-review.md"
            self.assertEqual(dest, expected)
            self.assertTrue(expected.is_file())


class TestCiRunner(unittest.TestCase):
    def test_prompt_composition_and_front_matter_enforcement(self):
        skill_dir = ROOT / "skills" / "deepreview"
        ctx = ci_runner.load_skill_context(skill_dir, ["backend-api"])
        self.assertIn("DeepReview", ctx)
        self.assertIn("通用代码审查规则库", ctx)
        self.assertIn("backend-api", ctx)

        bundle = {
            "repo": "example/demo-repo",
            "pr_number": 202,
            "profile": {"resolved_domains": ["backend-api"]},
            "pr": {
                "number": 202,
                "title": "Test PR",
                "head": {"ref": "feat/x", "sha": "1234567890abcdef1234567890abcdef12345678"},
                "base": {"ref": "main", "sha": "abcdef1234567890abcdef1234567890abcdef12"},
            },
            "files": [{"filename": "src/api/a.py", "status": "modified", "additions": 5, "deletions": 1, "backbone_tier": "tier2"}],
            "ci_summary": {"status": "passed"},
            "diff": "diff --git a/src/api/a.py b/src/api/a.py\n+x = 1\n",
        }
        prompt = ci_runner.build_user_prompt(bundle, "2026-12-28T11:00:00Z")
        self.assertIn("1234567890abcdef1234567890abcdef12345678", prompt)

        wrapped_raw = "```markdown\n# PR #202: Test\n\n## 8. 结论 (Verdict)\n\n✅ LGTM\n```"
        fixed = ci_runner.ensure_canonical_front_matter(wrapped_raw, bundle, "2026-12-28T11:00:00Z")
        meta, _ = validator.parse_front_matter(fixed)
        self.assertEqual(meta["pr"], "202")
        self.assertEqual(meta["repo"], "example/demo-repo")
        self.assertEqual(meta["head_sha"], "1234567890abcdef1234567890abcdef12345678")
        self.assertEqual(meta["verdict"], "lgtm")

        with tempfile.TemporaryDirectory() as tmp:
            bundle_path = Path(tmp) / "bundle.json"
            out_prompt = Path(tmp) / "prompt.md"
            bundle_path.write_text(json.dumps(bundle), encoding="utf-8")
            rc = ci_runner.main([str(bundle_path), "--output", str(Path(tmp) / "out.md"), "--dry-run-prompt", str(out_prompt)])
            self.assertEqual(rc, 0)
            self.assertTrue(out_prompt.is_file())


if __name__ == "__main__":
    unittest.main()
