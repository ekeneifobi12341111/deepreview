#!/usr/bin/env python3
"""Fetch complete GitHub PR context, Buildkite/Actions CI baseline, and risk tiers.

Zero third-party dependencies (Python 3 stdlib only). Automatically uses `gh` CLI
when authenticated, or falls back to GitHub REST API with `--token` / `GITHUB_TOKEN`.

Examples:
    python3 fetch_pr_data.py https://github.com/vllm-project/vllm/pull/52921 --include-ci --compare-base
    python3 fetch_pr_data.py owner/repo#123 --include-ci --output /tmp/pr_123.json
    python3 fetch_pr_data.py 123 --repo owner/repo --include-ci
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from pr_data.ci import (  # noqa: E402
    CHECK_OK_CONCLUSIONS,
    STATUS_MAP,
    deduplicate_checks,
    is_aux_check,
    is_ci_check,
    normalize_check,
    select_ci_checks,
    summarize_ci,
)
from pr_data.config import (  # noqa: E402
    classify_backbone_tier,
    infer_domains,
    load_repo_config,
    match_glob,
    parse_pr_target,
    resolve_repo_profile,
)
from pr_data.diff import (  # noqa: E402
    LOCKFILE_PATTERNS,
    is_lock_or_generated,
    smart_truncate_diff,
)
from pr_data.github_client import (  # noqa: E402
    API_ROOT,
    API_VERSION,
    GitHubClient,
    fetch_base_baseline,
    fetch_commit_checks,
)


def fetch_pr_bundle(
    repo: str,
    pr_number: int,
    *,
    config: dict[str, Any],
    token: str | None = None,
    include_ci: bool = True,
    compare_base: bool = False,
    base_commits: int = 15,
    max_diff_chars: int = 100000,
    force_rest: bool = False,
) -> dict[str, Any]:
    client = GitHubClient(token=token, force_rest=force_rest)
    profile = resolve_repo_profile(config, repo)

    pr = client.get_json(f"repos/{repo}/pulls/{pr_number}")
    files_raw = client.get_json(f"repos/{repo}/pulls/{pr_number}/files?per_page=100", paginate=True)
    issue_comments = client.get_json(
        f"repos/{repo}/issues/{pr_number}/comments?per_page=100", paginate=True
    )
    review_comments = client.get_json(
        f"repos/{repo}/pulls/{pr_number}/comments?per_page=100", paginate=True
    )
    reviews = client.get_json(f"repos/{repo}/pulls/{pr_number}/reviews?per_page=100", paginate=True)
    diff_raw = client.get_text(f"repos/{repo}/pulls/{pr_number}", accept="application/vnd.github.v3.diff")

    backbone_cfg = profile.get("backbone_files", {})
    files = []
    for item in files_raw if isinstance(files_raw, list) else []:
        fname = item.get("filename", "")
        files.append(
            {
                "filename": fname,
                "status": item.get("status"),
                "additions": item.get("additions", 0),
                "deletions": item.get("deletions", 0),
                "changes": item.get("changes", 0),
                "backbone_tier": classify_backbone_tier(fname, backbone_cfg),
                "patch": item.get("patch", ""),
            }
        )

    domains = infer_domains([f["filename"] for f in files], profile.get("domains", []))
    profile["resolved_domains"] = domains

    diff_text, diff_truncated, omitted_files = smart_truncate_diff(diff_raw, files, max_diff_chars)

    checks: list[dict[str, Any]] = []
    ci_summary: dict[str, Any] | None = None
    head_sha = (pr.get("head") or {}).get("sha")
    base_ref = (pr.get("base") or {}).get("ref", "main")

    if include_ci and head_sha:
        checks = fetch_commit_checks(client, repo, head_sha)
        baseline = None
        if compare_base:
            baseline = fetch_base_baseline(client, repo, base_ref, profile, commit_limit=base_commits)
        ci_summary = summarize_ci(checks, profile, base_baseline=baseline)

    return {
        "repo": repo,
        "pr_number": pr_number,
        "profile": profile,
        "pr": {
            "number": pr.get("number"),
            "title": pr.get("title"),
            "body": pr.get("body") or "",
            "state": pr.get("state"),
            "draft": pr.get("draft", False),
            "html_url": pr.get("html_url"),
            "created_at": pr.get("created_at"),
            "updated_at": pr.get("updated_at"),
            "user": (pr.get("user") or {}).get("login"),
            "labels": [lb.get("name") for lb in pr.get("labels", []) if isinstance(lb, dict)],
            "additions": pr.get("additions", 0),
            "deletions": pr.get("deletions", 0),
            "changed_files": pr.get("changed_files", len(files)),
            "mergeable": pr.get("mergeable"),
            "mergeable_state": pr.get("mergeable_state"),
            "head": {
                "ref": (pr.get("head") or {}).get("ref"),
                "sha": head_sha,
            },
            "base": {
                "ref": base_ref,
                "sha": (pr.get("base") or {}).get("sha"),
            },
        },
        "files": files,
        "tier_summary": {
            tier: [f["filename"] for f in files if f["backbone_tier"] == tier]
            for tier in ("tier1", "tier2", "tier3")
        },
        "diff": diff_text,
        "diff_truncated": diff_truncated,
        "diff_omitted_files": omitted_files,
        "issue_comments": [
            {
                "id": c.get("id"),
                "user": (c.get("user") or {}).get("login"),
                "created_at": c.get("created_at"),
                "body": c.get("body") or "",
            }
            for c in (issue_comments if isinstance(issue_comments, list) else [])
        ],
        "review_comments": [
            {
                "id": c.get("id"),
                "user": (c.get("user") or {}).get("login"),
                "path": c.get("path"),
                "line": c.get("line") or c.get("original_line"),
                "created_at": c.get("created_at"),
                "body": c.get("body") or "",
            }
            for c in (review_comments if isinstance(review_comments, list) else [])
        ],
        "reviews": [
            {
                "id": r.get("id"),
                "user": (r.get("user") or {}).get("login"),
                "state": r.get("state"),
                "submitted_at": r.get("submitted_at"),
                "body": r.get("body") or "",
            }
            for r in (reviews if isinstance(reviews, list) else [])
        ],
        "checks": checks,
        "ci_summary": ci_summary,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Fetch GitHub PR diff, comments, risk tiers, and Buildkite/Actions CI baseline."
    )
    parser.add_argument("target", help="PR URL, owner/repo#123, or PR number (with --repo)")
    parser.add_argument("--repo", help="Target repository (owner/repo) when target is a bare PR number")
    parser.add_argument("--token", help="GitHub token (optional if gh CLI or GITHUB_TOKEN is set)")
    parser.add_argument("--config", type=Path, default=None, help="Path to repo-profiles.json")
    parser.add_argument("--output", type=Path, default=None, help="Output JSON path")
    parser.add_argument("--max-diff-chars", type=int, default=100000, help="Max diff size in chars")
    parser.add_argument("--include-ci", action="store_true", help="Fetch CI checks for PR head commit")
    parser.add_argument(
        "--compare-base",
        action="store_true",
        help="Scan recent base-branch commits to classify flaky/unrelated CI failures",
    )
    parser.add_argument("--base-commits", type=int, default=15, help="Number of base commits to scan")
    parser.add_argument("--force-rest", action="store_true", help="Bypass gh CLI and call GitHub REST directly")
    args = parser.parse_args(argv)

    try:
        repo, pr_number = parse_pr_target(args.target, args.repo)
        config = load_repo_config(args.config)
        data = fetch_pr_bundle(
            repo,
            pr_number,
            config=config,
            token=args.token,
            include_ci=args.include_ci,
            compare_base=args.compare_base,
            base_commits=args.base_commits,
            max_diff_chars=args.max_diff_chars,
            force_rest=args.force_rest,
        )
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    safe_repo = repo.replace("/", "_")
    out_path = args.output or Path(f"/tmp/deepreview_{safe_repo}_pr_{pr_number}.json")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    pr_meta = data["pr"]
    ci = data.get("ci_summary")
    ci_line = ""
    if ci:
        ci_line = (
            f" | CI: {ci['status']} "
            f"(to_look_at={len(ci['to_look_at'])}, likely_unrelated={len(ci['likely_unrelated'])}, "
            f"running={ci['running_count']}, pass={ci['passed']})"
        )
    print(f"OK {repo}#{pr_number}: {pr_meta['title']}")
    print(
        f"   head={str(pr_meta['head']['sha'])[:12]} | +{pr_meta['additions']} -{pr_meta['deletions']} "
        f"({len(data['files'])} files) | domains={','.join(data['profile']['resolved_domains'])}{ci_line}"
    )
    print(f"   Saved to: {out_path}")
    return 0


__all__ = [
    "API_ROOT",
    "API_VERSION",
    "CHECK_OK_CONCLUSIONS",
    "GitHubClient",
    "LOCKFILE_PATTERNS",
    "STATUS_MAP",
    "classify_backbone_tier",
    "deduplicate_checks",
    "fetch_base_baseline",
    "fetch_commit_checks",
    "fetch_pr_bundle",
    "infer_domains",
    "is_aux_check",
    "is_ci_check",
    "is_lock_or_generated",
    "load_repo_config",
    "main",
    "match_glob",
    "normalize_check",
    "parse_pr_target",
    "resolve_repo_profile",
    "select_ci_checks",
    "smart_truncate_diff",
    "summarize_ci",
]

if __name__ == "__main__":
    raise SystemExit(main())
