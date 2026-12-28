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
import fnmatch
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

API_ROOT = "https://api.github.com"
API_VERSION = "2022-11-28"

LOCKFILE_PATTERNS = (
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
    "poetry.lock",
    "Cargo.lock",
    "go.sum",
    "Gemfile.lock",
    "composer.lock",
    "*.min.js",
    "*.min.css",
)

STATUS_MAP = {
    "success": "pass",
    "failure": "fail",
    "error": "fail",
    "pending": "pending",
    "expected": "pending",
}

CHECK_OK_CONCLUSIONS = {"success", "neutral", "skipped"}


def parse_pr_target(target: str, repo_arg: str | None = None) -> tuple[str, int]:
    """Parse PR URL, `owner/repo#123`, or bare PR number with `--repo`."""
    raw = target.strip()
    url_match = re.search(r"github\.com/([\w.-]+/[\w.-]+)/pull/(\d+)", raw)
    if url_match:
        return url_match.group(1), int(url_match.group(2))

    ref_match = re.match(r"^([\w.-]+/[\w.-]+)#(\d+)$", raw)
    if ref_match:
        return ref_match.group(1), int(ref_match.group(2))

    num_match = re.match(r"^#?(\d+)$", raw)
    if num_match:
        if not repo_arg or not re.match(r"^[\w.-]+/[\w.-]+$", repo_arg):
            raise ValueError("Bare PR number requires --repo owner/repo")
        return repo_arg, int(num_match.group(1))

    raise ValueError(
        f"Invalid PR reference '{target}'. Expected URL, owner/repo#123, or PR number with --repo."
    )


def load_repo_config(config_path: Path | None) -> dict[str, Any]:
    if config_path and config_path.is_file():
        return json.loads(config_path.read_text(encoding="utf-8"))
    default_path = Path(__file__).resolve().parents[3] / "config" / "repo-profiles.json"
    if default_path.is_file():
        return json.loads(default_path.read_text(encoding="utf-8"))
    return {
        "default_profile": "buildkite-default",
        "presets": {
            "buildkite-default": {
                "ci_system": "buildkite",
                "ci_prefix": "buildkite/",
                "main_pipeline": "ci",
                "ci_commands": {
                    "run": "/ci run",
                    "retry": "/ci retry",
                    "cancel": "/ci cancel",
                    "stale": "/ci run --allow-stale",
                },
                "quick_labels": ["ready", "verified"],
                "merge_method": "squash",
            }
        },
        "repositories": {},
        "default_backbone_files": {"tier1": [], "tier2": [], "tier3": []},
    }


def resolve_repo_profile(config: dict[str, Any], repo: str) -> dict[str, Any]:
    presets = config.get("presets", {})
    default_name = config.get("default_profile", "buildkite-default")
    repo_cfg = config.get("repositories", {}).get(repo, {})
    base_name = repo_cfg.get("extends", default_name)
    profile = dict(presets.get(base_name, {}))
    profile.update({k: v for k, v in repo_cfg.items() if k != "extends"})
    profile.setdefault("domains", [])
    profile.setdefault("backbone_files", config.get("default_backbone_files", {}))
    return profile


def match_glob(path: str, pattern: str) -> bool:
    """Match a POSIX relative file path against glob patterns including `**`."""
    norm_path = path.lstrip("/")
    norm_pat = pattern.lstrip("/")
    if fnmatch.fnmatch(norm_path, norm_pat):
        return True
    if "**/" in norm_pat:
        stripped = norm_pat.replace("**/", "")
        if fnmatch.fnmatch(norm_path, stripped):
            return True
    if norm_pat.endswith("/**"):
        prefix = norm_pat[:-3]
        if norm_path == prefix or norm_path.startswith(prefix + "/"):
            return True
    return False


def classify_backbone_tier(path: str, backbone_files: dict[str, list[str]]) -> str:
    for tier in ("tier1", "tier2", "tier3"):
        for pattern in backbone_files.get(tier, []):
            if match_glob(path, pattern):
                return tier
    return "standard"


def infer_domains(paths: list[str], configured_domains: list[str]) -> list[str]:
    """Combine configured repo domains with lightweight path heuristics."""
    domains = list(dict.fromkeys(configured_domains))
    lower_paths = [p.lower() for p in paths]

    if not domains:
        if any(
            any(tok in p for tok in ("cuda", "rocm", "triton", "aiter", "kernel", "fused_moe", "attention/"))
            for p in lower_paths
        ):
            domains.append("systems-ml-infra")
        if any(
            p.endswith((".tsx", ".jsx", ".vue", ".svelte", ".css", ".scss", ".html"))
            or any(tok in p for tok in ("frontend/", "web/", "dashboard/", "components/"))
            for p in lower_paths
        ):
            domains.append("frontend-web")
        if any(
            any(tok in p for tok in ("api/", "server/", "backend/", "migrations/", "auth/", "routes/", "controllers/"))
            for p in lower_paths
        ):
            domains.append("backend-api")

    return domains or ["general"]


def normalize_check(raw: dict[str, Any], source_kind: str) -> dict[str, Any]:
    """Normalize GitHub StatusContext and CheckRun into a unified Buildkite-aware shape.

    Buildkite contexts look like `buildkite/<pipeline>[/pr]/<job>`. Dropping the
    `/pr` segment aligns PR job keys with base-branch job keys for flaky detection.
    """
    if source_kind == "status":
        name = raw.get("context") or ""
        state = STATUS_MAP.get((raw.get("state") or "").lower(), "pending")
        desc = raw.get("description") or ""
        url = raw.get("target_url") or ""
        at = raw.get("updated_at") or raw.get("created_at") or ""
    else:
        name = raw.get("name") or ""
        status = (raw.get("status") or "").lower()
        conclusion = (raw.get("conclusion") or "").lower()
        done = status == "completed"
        if not done:
            state = "pending"
        elif conclusion == "success":
            state = "pass"
        elif conclusion in CHECK_OK_CONCLUSIONS:
            state = "skip"
        else:
            state = "fail"
        desc = conclusion if done else status
        url = raw.get("details_url") or raw.get("html_url") or ""
        at = raw.get("completed_at") or raw.get("started_at") or ""

    check: dict[str, Any] = {
        "name": name,
        "state": state,
        "desc": desc,
        "url": url,
        "at": at,
        "kind": source_kind,
        "is_build": False,
        "pipeline": None,
        "job": name,
        "job_key": name,
        "label": name,
    }

    bk_match = re.match(r"^buildkite/([^/]+)(?:/(.*))?$", name)
    if bk_match:
        pipeline = bk_match.group(1)
        job = re.sub(r"^pr(?:/|$)", "", bk_match.group(2) or "")
        check["pipeline"] = pipeline
        check["job"] = job
        check["is_build"] = not bool(job)
        check["job_key"] = f"{pipeline}/{job}"
        check["label"] = f"{pipeline} build" if check["is_build"] else job

    return check


def deduplicate_checks(checks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_name: dict[str, dict[str, Any]] = {}
    for item in checks:
        name = item.get("name")
        if not name:
            continue
        prev = by_name.get(name)
        if prev is None or (item.get("at") or "") >= (prev.get("at") or ""):
            by_name[name] = item
    return list(by_name.values())


def is_ci_check(check: dict[str, Any], profile: dict[str, Any]) -> bool:
    prefix = profile.get("ci_prefix")
    if not prefix:
        return True
    if not check["name"].startswith(prefix):
        return False
    main_pipeline = profile.get("main_pipeline")
    return not main_pipeline or check.get("pipeline") == main_pipeline


def is_aux_check(check: dict[str, Any], profile: dict[str, Any]) -> bool:
    prefix = profile.get("ci_prefix")
    return bool(prefix) and check["name"].startswith(prefix) and not is_ci_check(check, profile)


def summarize_ci(
    checks: list[dict[str, Any]],
    profile: dict[str, Any],
    base_baseline: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Classify checks into gating CI, auxiliary pipelines, and flaky vs unique failures."""
    builds: list[dict[str, Any]] = []
    failed: list[dict[str, Any]] = []
    running: list[dict[str, Any]] = []
    aux: list[dict[str, Any]] = []
    other_failed: list[dict[str, Any]] = []
    other_running: list[dict[str, Any]] = []
    passed_count = 0
    other_passed = 0

    for chk in checks:
        if is_aux_check(chk, profile):
            aux.append(chk)
            continue
        if not is_ci_check(chk, profile):
            if chk["state"] == "pass":
                other_passed += 1
            elif chk["state"] == "fail":
                other_failed.append(chk)
            elif chk["state"] == "pending":
                other_running.append(chk)
            continue

        if chk["is_build"]:
            builds.append(chk)
        elif chk["state"] == "fail":
            failed.append(chk)
        elif chk["state"] == "pending":
            running.append(chk)
        elif chk["state"] == "pass":
            passed_count += 1

    any_ci = bool(builds or passed_count or failed or running)
    if not any_ci:
        ci_state = "not-started"
    elif running or any(b["state"] == "pending" for b in builds):
        ci_state = "running"
    elif failed or any(b["state"] == "fail" for b in builds):
        ci_state = "failed"
    else:
        ci_state = "passed"

    base_counts = (base_baseline or {}).get("job_failure_counts", {})
    base_total = (base_baseline or {}).get("commits_with_ci", 0)
    to_look_at: list[dict[str, Any]] = []
    likely_unrelated: list[dict[str, Any]] = []

    for chk in sorted(failed, key=lambda c: c["label"]):
        base_fails = base_counts.get(chk["job_key"], 0)
        entry = {
            "name": chk["name"],
            "label": chk["label"],
            "job_key": chk["job_key"],
            "url": chk["url"],
            "base_failures": base_fails,
            "base_total": base_total,
            "evidence": f"{base_fails}/{base_total} on base" if base_fails else None,
        }
        if base_fails > 0:
            likely_unrelated.append(entry)
        else:
            to_look_at.append(entry)

    overall_status = ci_state
    if ci_state == "failed":
        if to_look_at:
            overall_status = "failed-to-look-at"
        elif likely_unrelated:
            overall_status = "failed-likely-unrelated"
        else:
            overall_status = "failed-to-look-at"

    return {
        "state": ci_state,
        "status": overall_status,
        "passed": passed_count,
        "failed_count": len(failed),
        "running_count": len(running),
        "builds": builds,
        "to_look_at": to_look_at,
        "likely_unrelated": likely_unrelated,
        "running": sorted(running, key=lambda c: c["label"]),
        "aux": aux,
        "other": {
            "passed": other_passed,
            "failed": other_failed,
            "running": other_running,
        },
        "baseline": base_baseline,
    }


def is_lock_or_generated(filename: str) -> bool:
    base = Path(filename).name
    return any(fnmatch.fnmatch(base, pat) or fnmatch.fnmatch(filename, pat) for pat in LOCKFILE_PATTERNS)


def smart_truncate_diff(
    diff_text: str,
    files: list[dict[str, Any]],
    max_chars: int,
) -> tuple[str, bool, list[str]]:
    """Truncate large unified diffs while preserving Tier 1/2 files ahead of lockfiles."""
    if len(diff_text) <= max_chars:
        return diff_text, False, []

    tier_rank = {"tier1": 0, "tier2": 1, "standard": 2, "tier3": 3}
    tier_by_file = {f["filename"]: f.get("backbone_tier", "standard") for f in files}

    sections = re.split(r"(?=^diff --git )", diff_text, flags=re.MULTILINE)
    chunks: list[tuple[int, int, str, str]] = []
    for idx, section in enumerate(sections):
        if not section.strip():
            continue
        m = re.match(r"^diff --git a/(.+?) b/(.+?)$", section.splitlines()[0])
        fname = m.group(2) if m else f"unknown-{idx}"
        rank = 99 if is_lock_or_generated(fname) else tier_rank.get(tier_by_file.get(fname, "standard"), 2)
        chunks.append((rank, idx, fname, section))

    chunks.sort(key=lambda item: (item[0], item[1]))

    kept: list[tuple[int, str]] = []
    omitted: list[str] = []
    used = 0
    for rank, idx, fname, section in chunks:
        if rank == 99 and used + len(section) > max_chars:
            omitted.append(fname)
            continue
        if used + len(section) <= max_chars:
            kept.append((idx, section))
            used += len(section)
        else:
            remaining = max_chars - used
            if remaining > 1200 and rank <= 1:
                kept.append((idx, section[:remaining] + f"\n... [truncated {fname}] ...\n"))
                used = max_chars
            omitted.append(fname)

    kept.sort(key=lambda item: item[0])
    result = "".join(sec for _, sec in kept)
    if omitted:
        result += (
            f"\n\n# [DeepReview diff truncated at {max_chars} chars; "
            f"omitted/partial files ({len(omitted)}): {', '.join(omitted[:25])}]\n"
        )
    return result, True, omitted


class GitHubClient:
    """Thin GitHub API wrapper preferring `gh` CLI when available."""

    def __init__(self, token: str | None = None, force_rest: bool = False):
        self.token = token or os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
        self.use_gh = (not force_rest) and self._gh_authenticated()

    @staticmethod
    def _gh_authenticated() -> bool:
        if not shutil.which("gh"):
            return False
        proc = subprocess.run(
            ["gh", "auth", "status"],
            capture_output=True,
            text=True,
            check=False,
        )
        return proc.returncode == 0

    def get_json(self, endpoint: str, paginate: bool = False) -> Any:
        if self.use_gh:
            cmd = ["gh", "api", endpoint]
            if paginate:
                cmd.append("--paginate")
            proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
            if proc.returncode != 0:
                raise RuntimeError(f"gh api {endpoint} failed: {proc.stderr.strip()}")
            text = proc.stdout.strip()
            if not text:
                return []
            if paginate:
                # gh api --paginate may emit concatenated JSON arrays
                dec = json.JSONDecoder()
                pos = 0
                merged: list[Any] = []
                while pos < len(text):
                    while pos < len(text) and text[pos].isspace():
                        pos += 1
                    if pos >= len(text):
                        break
                    obj, pos = dec.raw_decode(text, pos)
                    if isinstance(obj, list):
                        merged.extend(obj)
                    else:
                        return obj
                return merged
            return json.loads(text)

        return self._rest_request(endpoint, accept="application/vnd.github+json", paginate=paginate)

    def get_text(self, endpoint: str, accept: str = "application/vnd.github.v3.diff") -> str:
        if self.use_gh:
            cmd = ["gh", "api", endpoint, "-H", f"Accept: {accept}"]
            proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
            if proc.returncode != 0:
                raise RuntimeError(f"gh api {endpoint} failed: {proc.stderr.strip()}")
            return proc.stdout

        return self._rest_request(endpoint, accept=accept, raw=True)

    def _rest_request(
        self,
        endpoint: str,
        accept: str,
        raw: bool = False,
        paginate: bool = False,
    ) -> Any:
        url = endpoint if endpoint.startswith("http") else f"{API_ROOT}/{endpoint.lstrip('/')}"
        headers = {
            "Accept": accept,
            "X-GitHub-Api-Version": API_VERSION,
            "User-Agent": "DeepReview/1.0",
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"

        results: list[Any] = []
        pages = 0
        while url and pages < 10:
            pages += 1
            req = urllib.request.Request(url, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    body = resp.read().decode("utf-8", errors="replace")
                    if raw:
                        return body
                    data = json.loads(body) if body else None
                    if not paginate or not isinstance(data, list):
                        return data
                    results.extend(data)
                    link = resp.headers.get("Link", "")
                    next_match = re.search(r'<([^>]+)>;\s*rel="next"', link)
                    url = next_match.group(1) if next_match else ""
            except urllib.error.HTTPError as exc:
                detail = exc.read().decode("utf-8", errors="replace")[:400]
                raise RuntimeError(f"GitHub API {exc.code} on {endpoint}: {detail}") from exc
        return results


def fetch_commit_checks(client: GitHubClient, repo: str, sha: str) -> list[dict[str, Any]]:
    checks: list[dict[str, Any]] = []
    try:
        cr_resp = client.get_json(f"repos/{repo}/commits/{sha}/check-runs?per_page=100")
        for item in cr_resp.get("check_runs", []) if isinstance(cr_resp, dict) else []:
            checks.append(normalize_check(item, "check_run"))
    except Exception:
        pass

    try:
        st_resp = client.get_json(f"repos/{repo}/commits/{sha}/status?per_page=100")
        for item in st_resp.get("statuses", []) if isinstance(st_resp, dict) else []:
            checks.append(normalize_check(item, "status"))
    except Exception:
        pass

    return deduplicate_checks(checks)


def fetch_base_baseline(
    client: GitHubClient,
    repo: str,
    base_ref: str,
    profile: dict[str, Any],
    commit_limit: int = 15,
) -> dict[str, Any]:
    """Scan recent base-branch commits to compute N/M flaky failure baseline."""
    encoded_ref = urllib.parse.quote(base_ref, safe="")
    commits = client.get_json(f"repos/{repo}/commits?sha={encoded_ref}&per_page={commit_limit}")
    if not isinstance(commits, list):
        commits = []

    counts: dict[str, int] = {}
    commits_with_ci = 0
    scanned: list[str] = []

    for commit in commits[:commit_limit]:
        sha = commit.get("sha")
        if not sha:
            continue
        scanned.append(sha[:8])
        checks = [c for c in fetch_commit_checks(client, repo, sha) if is_ci_check(c, profile)]
        jobs = [c for c in checks if not c["is_build"]]
        if not jobs:
            continue
        failed_keys = [c["job_key"] for c in jobs if c["state"] == "fail"]
        finished = not any(c["state"] == "pending" for c in checks)
        if not finished and not failed_keys:
            continue
        commits_with_ci += 1
        for key in set(failed_keys):
            counts[key] = counts.get(key, 0) + 1

    return {
        "base_ref": base_ref,
        "commits_scanned": len(scanned),
        "commits_with_ci": commits_with_ci,
        "job_failure_counts": counts,
    }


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


if __name__ == "__main__":
    raise SystemExit(main())
