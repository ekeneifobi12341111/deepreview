"""Local Git workspace safety guard, snapshot capture, and PR-compatible bundle builder."""

from __future__ import annotations

import hashlib
import re
import subprocess
from pathlib import Path
from typing import Any

from pr_data.config import classify_backbone_tier, infer_domains, resolve_repo_profile
from pr_data.delta import DEFAULT_MAX_DELTA_CHARS, parse_previous_report
from pr_data.diff import smart_truncate_diff
from pr_data.roadmap import DEFAULT_MAX_ROADMAP_CHARS, resolve_roadmap_context

PROTECTED_BRANCHES = {"main", "master"}


def _git(repo_dir: Path, args: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        ["git", "-C", str(repo_dir), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    if check and proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {proc.stderr.strip() or proc.stdout.strip()}")
    return proc


def get_current_branch(repo_dir: Path) -> str:
    proc = _git(repo_dir, ["rev-parse", "--abbrev-ref", "HEAD"])
    return proc.stdout.strip()


def check_safe_branch(repo_dir: Path, *, allow_main: bool = False) -> str:
    """Enforce Section 7 #3 safety rule: require a dedicated branch unless --allow-main."""
    branch = get_current_branch(repo_dir)
    if not allow_main and branch in PROTECTED_BRANCHES:
        raise RuntimeError(
            f"Refusing to run RLCR Loop directly on protected branch '{branch}'. "
            "Switch to a feature branch first (or pass --allow-main to override)."
        )
    return branch


def compute_diff_hash(diff_text: str) -> str:
    """Compute canonical SHA-256 hash of a unified diff for oscillation detection."""
    # Strip volatile git index header lines (`index abc..def 100644`) so identical content hashes identically.
    normalized_lines = [
        ln for ln in (diff_text or "").replace("\r\n", "\n").splitlines() if not ln.startswith("index ")
    ]
    return hashlib.sha256("\n".join(normalized_lines).encode("utf-8")).hexdigest()


def _parse_numstat_files(repo_dir: Path, diff_range: list[str], backbone_cfg: dict[str, list[str]]) -> list[dict[str, Any]]:
    status_proc = _git(repo_dir, ["diff", "--name-status", *diff_range], check=False)
    status_map: dict[str, str] = {}
    code_to_status = {"A": "added", "M": "modified", "D": "removed", "R": "renamed"}
    for line in status_proc.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) >= 2:
            code = parts[0][:1]
            fname = parts[-1]
            status_map[fname] = code_to_status.get(code, "modified")

    num_proc = _git(repo_dir, ["diff", "--numstat", *diff_range], check=False)
    files: list[dict[str, Any]] = []
    for line in num_proc.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        add_s, del_s, fname = parts[0], parts[1], parts[-1]
        adds = int(add_s) if add_s.isdigit() else 0
        dels = int(del_s) if del_s.isdigit() else 0
        files.append(
            {
                "filename": fname,
                "status": status_map.get(fname, "modified"),
                "additions": adds,
                "deletions": dels,
                "changes": adds + dels,
                "backbone_tier": classify_backbone_tier(fname, backbone_cfg),
            }
        )
    return files


def capture_workspace_snapshot(
    repo_dir: Path,
    *,
    base_ref: str = "main",
    profile: dict[str, Any],
) -> dict[str, Any]:
    """Capture non-destructive git snapshot (HEAD + optional stash tree) and full diff vs base_ref."""
    branch = get_current_branch(repo_dir)
    head_sha = _git(repo_dir, ["rev-parse", "HEAD"]).stdout.strip()
    base_sha_proc = _git(repo_dir, ["rev-parse", base_ref], check=False)
    base_sha = base_sha_proc.stdout.strip() if base_sha_proc.returncode == 0 else head_sha

    # `git stash create` produces a commit object for dirty worktree WITHOUT modifying working tree or stash list.
    stash_proc = _git(repo_dir, ["stash", "create"], check=False)
    stash_ref = stash_proc.stdout.strip() if stash_proc.returncode == 0 else ""
    snapshot_ref = stash_ref or head_sha

    merge_base_proc = _git(repo_dir, ["merge-base", base_ref, "HEAD"], check=False)
    merge_base = merge_base_proc.stdout.strip() if merge_base_proc.returncode == 0 else base_sha

    diff_range = [merge_base]
    diff_raw = _git(repo_dir, ["diff", *diff_range], check=False).stdout
    backbone_cfg = profile.get("backbone_files", {})
    files = _parse_numstat_files(repo_dir, diff_range, backbone_cfg)

    return {
        "branch": branch,
        "head_sha": head_sha,
        "base_ref": base_ref,
        "base_sha": base_sha,
        "merge_base": merge_base,
        "stash_ref": stash_ref,
        "snapshot_ref": snapshot_ref,
        "diff_raw": diff_raw,
        "diff_hash": compute_diff_hash(diff_raw),
        "files": files,
    }


def compute_incremental_local_diff(
    repo_dir: Path,
    prev_snapshot_ref: str,
    curr_snapshot_ref: str,
) -> tuple[str, list[str]]:
    """Compute incremental unified diff between two local round snapshots."""
    if not prev_snapshot_ref or not curr_snapshot_ref or prev_snapshot_ref == curr_snapshot_ref:
        return "", []
    diff_proc = _git(repo_dir, ["diff", prev_snapshot_ref, curr_snapshot_ref], check=False)
    if diff_proc.returncode != 0:
        return "", []
    names_proc = _git(repo_dir, ["diff", "--name-only", prev_snapshot_ref, curr_snapshot_ref], check=False)
    changed = [ln.strip() for ln in names_proc.stdout.splitlines() if ln.strip()]
    return diff_proc.stdout, changed


def _infer_repo_slug(repo_dir: Path, explicit_repo: str | None = None) -> str:
    if explicit_repo:
        return explicit_repo
    proc = _git(repo_dir, ["remote", "get-url", "origin"], check=False)
    url = proc.stdout.strip()
    m = re.search(r"github\.com[:/]([\w.-]+/[\w.-]+?)(?:\.git)?$", url)
    if m:
        return m.group(1)
    return f"local/{repo_dir.resolve().name}"


def build_local_bundle(
    repo_dir: Path,
    *,
    config: dict[str, Any],
    snapshot: dict[str, Any],
    repo: str | None = None,
    pr_number: int = 0,
    title: str = "",
    body: str = "",
    roadmap_refs: list[str] | None = None,
    max_diff_chars: int = 100000,
    max_roadmap_chars: int | None = None,
    max_delta_chars: int = DEFAULT_MAX_DELTA_CHARS,
    prev_report_text: str | None = None,
    prev_report_path: str | None = None,
    prev_snapshot_ref: str | None = None,
) -> dict[str, Any]:
    """Assemble a PR-compatible DeepReview bundle directly from a local Git workspace."""
    repo_slug = _infer_repo_slug(repo_dir, repo)
    profile = resolve_repo_profile(config, repo_slug)
    files = snapshot["files"]
    domains = infer_domains([f["filename"] for f in files], profile.get("domains", []))
    profile["resolved_domains"] = domains

    diff_text, diff_truncated, omitted_files = smart_truncate_diff(
        snapshot["diff_raw"], files, max_diff_chars
    )

    # Resolve local roadmap anchors: CLI explicit refs OR local files matching profile roadmap_paths
    effective_roadmaps: list[str] = []
    if roadmap_refs:
        for ref in roadmap_refs:
            p = Path(ref)
            if not p.is_absolute() and (repo_dir / p).is_file():
                effective_roadmaps.append(str(repo_dir / p))
            else:
                effective_roadmaps.append(ref)
    else:
        for entry in profile.get("roadmap_paths", []):
            rel = entry.get("path") if isinstance(entry, dict) else entry
            if isinstance(rel, str) and (repo_dir / rel).is_file():
                effective_roadmaps.append(str(repo_dir / rel))
                break

    roadmap_data = resolve_roadmap_context(
        client=None,
        repo=repo_slug,
        pr_title=title or f"Local branch {snapshot['branch']}",
        pr_body=body,
        head_sha=snapshot["head_sha"],
        base_ref=snapshot["base_ref"],
        changed_files=[f["filename"] for f in files],
        profile=profile,
        cli_roadmaps=effective_roadmaps,
        max_chars=max_roadmap_chars or int(profile.get("max_roadmap_chars") or DEFAULT_MAX_ROADMAP_CHARS),
    )

    delta_data: dict[str, Any] | None = None
    if prev_report_text:
        prev = parse_previous_report(prev_report_text, report_path=prev_report_path)
        next_round = prev["review_round"] + 1
        inc_raw, inc_files = compute_incremental_local_diff(
            repo_dir,
            prev_snapshot_ref or prev["head_sha"],
            snapshot["snapshot_ref"],
        )
        if inc_raw:
            inc_file_meta = [
                {
                    "filename": fn,
                    "backbone_tier": next(
                        (pf.get("backbone_tier", "standard") for pf in files if pf["filename"] == fn),
                        "standard",
                    ),
                }
                for fn in inc_files
            ]
            inc_diff, inc_trunc, _ = smart_truncate_diff(inc_raw, inc_file_meta, max_delta_chars)
            delta_mode = "incremental"
            fallback_reason = None
        else:
            inc_diff, inc_trunc = "", False
            delta_mode = "rebased_fallback" if snapshot["head_sha"] != prev["head_sha"] else "same_commit"
            fallback_reason = "local_snapshot_unavailable" if delta_mode == "rebased_fallback" else None

        delta_data = {
            "review_round": next_round,
            "prev_head_sha": prev["head_sha"],
            "prev_verdict": prev["verdict"],
            "prev_reviewed_at": prev["reviewed_at"],
            "prev_report_path": prev["report_path"],
            "delta_mode": delta_mode,
            "fallback_reason": fallback_reason,
            "roadmap_changed": bool(
                roadmap_data
                and prev.get("roadmap_hash")
                and roadmap_data["roadmap_hash"] != prev["roadmap_hash"]
            ),
            "commits_since_prev": [],
            "files_changed_since_prev": inc_files,
            "incremental_diff": inc_diff,
            "incremental_diff_truncated": inc_trunc,
            "prev_findings": prev["findings_info"]["findings"],
            "open_finding_ids": prev["findings_info"]["open_ids"],
            "closed_finding_ids": prev["findings_info"]["closed_ids"],
            "next_finding_prefix": f"R{next_round}-F",
            "new_issue_comments": [],
            "new_review_comments": [],
            "new_reviews": [],
        }

    additions = sum(f["additions"] for f in files)
    deletions = sum(f["deletions"] for f in files)
    bundle: dict[str, Any] = {
        "repo": repo_slug,
        "pr_number": pr_number,
        "profile": profile,
        "pr": {
            "number": pr_number,
            "title": title or f"Local RLCR review on branch {snapshot['branch']}",
            "body": body,
            "state": "open",
            "draft": False,
            "html_url": "",
            "user": "local-worker",
            "labels": [],
            "additions": additions,
            "deletions": deletions,
            "changed_files": len(files),
            "head": {"ref": snapshot["branch"], "sha": snapshot["head_sha"]},
            "base": {"ref": snapshot["base_ref"], "sha": snapshot["base_sha"]},
        },
        "files": files,
        "tier_summary": {
            tier: [f["filename"] for f in files if f["backbone_tier"] == tier]
            for tier in ("tier1", "tier2", "tier3")
        },
        "diff": diff_text,
        "diff_truncated": diff_truncated,
        "diff_omitted_files": omitted_files,
        "issue_comments": [],
        "review_comments": [],
        "reviews": [],
        "checks": [],
        "ci_summary": {"status": "passed", "state": "passed", "to_look_at": [], "likely_unrelated": []},
    }
    if roadmap_data is not None:
        bundle["roadmap"] = roadmap_data
    if delta_data is not None:
        bundle["delta"] = delta_data
    return bundle
