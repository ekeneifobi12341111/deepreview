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
from pr_data.delta import (  # noqa: E402
    DEFAULT_MAX_DELTA_CHARS,
    build_delta_context,
    discover_previous_report,
    parse_previous_report,
    parse_section7_findings,
)
from pr_data.diff import (  # noqa: E402
    LOCKFILE_PATTERNS,
    is_lock_or_generated,
    smart_truncate_diff,
)
from pr_data.github_client import (  # noqa: E402
    API_ROOT,
    API_VERSION,
    GitHubAPIError,
    GitHubClient,
    fetch_base_baseline,
    fetch_commit_checks,
)
from pr_data.roadmap import (  # noqa: E402
    DEFAULT_MAX_ROADMAP_CHARS,
    compute_roadmap_hash,
    extract_roadmap_refs_from_pr_body,
    resolve_roadmap_context,
    trim_roadmap_content,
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
    roadmap_refs: list[str] | None = None,
    max_roadmap_chars: int | None = None,
    prev_report: Path | None = None,
    auto_prev: bool = False,
    reports_root: Path | None = None,
    max_delta_chars: int = DEFAULT_MAX_DELTA_CHARS,
    client: GitHubClient | None = None,
) -> dict[str, Any]:
    gh = client or GitHubClient(token=token, force_rest=force_rest)
    profile = resolve_repo_profile(config, repo)

    pr = gh.get_json(f"repos/{repo}/pulls/{pr_number}")
    files_raw = gh.get_json(f"repos/{repo}/pulls/{pr_number}/files?per_page=100", paginate=True)
    issue_comments_raw = gh.get_json(
        f"repos/{repo}/issues/{pr_number}/comments?per_page=100", paginate=True
    )
    review_comments_raw = gh.get_json(
        f"repos/{repo}/pulls/{pr_number}/comments?per_page=100", paginate=True
    )
    reviews_raw = gh.get_json(f"repos/{repo}/pulls/{pr_number}/reviews?per_page=100", paginate=True)
    diff_raw = gh.get_text(f"repos/{repo}/pulls/{pr_number}", accept="application/vnd.github.v3.diff")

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
        checks = fetch_commit_checks(gh, repo, head_sha)
        baseline = None
        if compare_base:
            baseline = fetch_base_baseline(gh, repo, base_ref, profile, commit_limit=base_commits)
        ci_summary = summarize_ci(checks, profile, base_baseline=baseline)

    issue_comments = [
        {
            "id": c.get("id"),
            "user": (c.get("user") or {}).get("login"),
            "created_at": c.get("created_at"),
            "body": c.get("body") or "",
        }
        for c in (issue_comments_raw if isinstance(issue_comments_raw, list) else [])
    ]
    review_comments = [
        {
            "id": c.get("id"),
            "user": (c.get("user") or {}).get("login"),
            "path": c.get("path"),
            "line": c.get("line") or c.get("original_line"),
            "created_at": c.get("created_at"),
            "body": c.get("body") or "",
        }
        for c in (review_comments_raw if isinstance(review_comments_raw, list) else [])
    ]
    reviews = [
        {
            "id": r.get("id"),
            "user": (r.get("user") or {}).get("login"),
            "state": r.get("state"),
            "submitted_at": r.get("submitted_at"),
            "body": r.get("body") or "",
        }
        for r in (reviews_raw if isinstance(reviews_raw, list) else [])
    ]

    roadmap_data = resolve_roadmap_context(
        client=gh,
        repo=repo,
        pr_title=pr.get("title") or "",
        pr_body=pr.get("body") or "",
        head_sha=head_sha,
        base_ref=base_ref,
        changed_files=[f["filename"] for f in files],
        profile=profile,
        cli_roadmaps=roadmap_refs,
        max_chars=max_roadmap_chars,
    )

    resolved_prev_path = prev_report
    if resolved_prev_path is None and auto_prev:
        root = reports_root or Path(__file__).resolve().parents[3]
        resolved_prev_path = discover_previous_report(root, repo, pr_number)

    delta_data: dict[str, Any] | None = None
    if resolved_prev_path is not None:
        if not resolved_prev_path.is_file():
            raise FileNotFoundError(f"Previous report not found: {resolved_prev_path}")
        prev_text = resolved_prev_path.read_text(encoding="utf-8")
        delta_data = build_delta_context(
            client=gh,
            repo=repo,
            head_sha=head_sha or "",
            full_diff=diff_raw,
            pr_files=files,
            issue_comments=issue_comments,
            review_comments=review_comments,
            reviews=reviews,
            prev_report_text=prev_text,
            prev_report_path=str(resolved_prev_path),
            roadmap_hash=(roadmap_data or {}).get("roadmap_hash"),
            max_delta_chars=max_delta_chars,
        )

    bundle: dict[str, Any] = {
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
        "issue_comments": issue_comments,
        "review_comments": review_comments,
        "reviews": reviews,
        "checks": checks,
        "ci_summary": ci_summary,
    }
    if roadmap_data is not None:
        bundle["roadmap"] = roadmap_data
    if delta_data is not None:
        bundle["delta"] = delta_data
    return bundle


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Fetch GitHub PR diff, comments, risk tiers, roadmap anchor, delta diff, and CI baseline."
    )
    parser.add_argument("target", help="PR URL, owner/repo#123, or PR number (with --repo)")
    parser.add_argument("--repo", help="Target repository (owner/repo) when target is a bare PR number")
    parser.add_argument("--token", help="GitHub token (optional if gh CLI or GITHUB_TOKEN is set)")
    parser.add_argument("--config", type=Path, default=None, help="Path to repo-profiles.json")
    parser.add_argument("--output", type=Path, default=None, help="Output JSON path")
    parser.add_argument("--max-diff-chars", type=int, default=100000, help="Max diff size in chars")
    parser.add_argument(
        "--roadmap",
        action="append",
        default=None,
        help="Optional Roadmap/Spec anchor (local file, repo path, GitHub URL, or Issue ref); repeatable",
    )
    parser.add_argument(
        "--max-roadmap-chars",
        type=int,
        default=None,
        help=f"Hard char budget for Roadmap anchor (default from profile or {DEFAULT_MAX_ROADMAP_CHARS})",
    )
    parser.add_argument(
        "--prev-report",
        type=Path,
        default=None,
        help="Path to previous round DeepReview report for incremental Delta tracking",
    )
    parser.add_argument(
        "--auto-prev",
        action="store_true",
        help="Auto-discover existing canonical report under reports/<owner>/<repo>/pr-<N>-review.md",
    )
    parser.add_argument(
        "--reports-root",
        type=Path,
        default=None,
        help="Repository root containing reports/ directory (used with --auto-prev)",
    )
    parser.add_argument(
        "--max-delta-chars",
        type=int,
        default=DEFAULT_MAX_DELTA_CHARS,
        help=f"Max incremental delta diff size in chars (default {DEFAULT_MAX_DELTA_CHARS})",
    )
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
            roadmap_refs=args.roadmap,
            max_roadmap_chars=args.max_roadmap_chars,
            prev_report=args.prev_report,
            auto_prev=args.auto_prev,
            reports_root=args.reports_root,
            max_delta_chars=args.max_delta_chars,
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
    roadmap = data.get("roadmap")
    rm_line = (
        f" | roadmap={roadmap['roadmap_ref']} ({roadmap['roadmap_hash']}"
        f"{', truncated' if roadmap['truncated'] else ''})"
        if roadmap
        else ""
    )
    delta = data.get("delta")
    delta_line = (
        f" | delta=r{delta['review_round']}/{delta['delta_mode']} "
        f"(open_prev={len(delta['open_finding_ids'])})"
        if delta
        else ""
    )
    print(f"OK {repo}#{pr_number}: {pr_meta['title']}")
    print(
        f"   head={str(pr_meta['head']['sha'])[:12]} | +{pr_meta['additions']} -{pr_meta['deletions']} "
        f"({len(data['files'])} files) | domains={','.join(data['profile']['resolved_domains'])}"
        f"{ci_line}{rm_line}{delta_line}"
    )
    print(f"   Saved to: {out_path}")
    return 0


__all__ = [
    "API_ROOT",
    "API_VERSION",
    "CHECK_OK_CONCLUSIONS",
    "DEFAULT_MAX_DELTA_CHARS",
    "DEFAULT_MAX_ROADMAP_CHARS",
    "GitHubAPIError",
    "GitHubClient",
    "LOCKFILE_PATTERNS",
    "STATUS_MAP",
    "build_delta_context",
    "classify_backbone_tier",
    "compute_roadmap_hash",
    "deduplicate_checks",
    "discover_previous_report",
    "extract_roadmap_refs_from_pr_body",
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
    "parse_previous_report",
    "parse_section7_findings",
    "resolve_repo_profile",
    "resolve_roadmap_context",
    "select_ci_checks",
    "smart_truncate_diff",
    "summarize_ci",
    "trim_roadmap_content",
]

if __name__ == "__main__":
    raise SystemExit(main())
