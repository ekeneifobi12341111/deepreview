#!/usr/bin/env python3
"""Validate and publish a DeepReview report into reports/<owner>/<repo>/pr-<N>-review.md.

Usage:
    python3 publish_report.py /tmp/pr-101-review.md
    python3 publish_report.py /tmp/pr-101-review.md --commit --push
    python3 publish_report.py reports/example/demo-repo/pr-101-review.md --commit --dry-run
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

from validate_report import parse_front_matter, validate_report_text


def resolve_destination(repo_root: Path, repo: str, pr_number: str, flat: bool = False) -> Path:
    if flat:
        return repo_root / "reports" / f"pr-{pr_number}-review.md"
    owner, name = repo.split("/", 1)
    return repo_root / "reports" / owner / name / f"pr-{pr_number}-review.md"


def build_commit_message(meta: dict[str, str]) -> str:
    """Format canonical git commit message, including round and prev_head_sha for delta rounds."""
    short_sha = meta["head_sha"][:8]
    verdict = meta["verdict"]
    round_raw = meta.get("review_round", "")
    prev_sha = meta.get("prev_head_sha", "")
    try:
        round_num = int(round_raw) if round_raw else 1
    except ValueError:
        round_num = 1

    if round_num >= 2 or prev_sha:
        msg = f"review({meta['repo']}#{meta['pr']}): r{round_num} {verdict} @ {short_sha}"
        if prev_sha:
            msg += f" (from {prev_sha[:8]})"
        return msg
    return f"review({meta['repo']}#{meta['pr']}): {verdict} @ {short_sha}"


def run_git(repo_root: Path, args: list[str], dry_run: bool = False) -> None:
    cmd = ["git", "-C", str(repo_root), *args]
    if dry_run:
        print(f"[dry-run] {' '.join(cmd)}")
        return
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {proc.stderr.strip() or proc.stdout.strip()}")
    if proc.stdout.strip():
        print(proc.stdout.strip())


def publish_report(
    source: Path,
    *,
    repo_root: Path,
    flat: bool = False,
    commit: bool = False,
    push: bool = False,
    strict: bool = False,
    dry_run: bool = False,
    prev_report: Path | None = None,
) -> Path:
    if not source.is_file():
        raise FileNotFoundError(f"Report file not found: {source}")

    text = source.read_text(encoding="utf-8")
    raw_meta, _ = parse_front_matter(text)

    prev_text: str | None = None
    if prev_report is not None:
        if not prev_report.is_file():
            raise FileNotFoundError(f"Previous report not found: {prev_report}")
        prev_text = prev_report.read_text(encoding="utf-8")
    elif raw_meta.get("repo") and raw_meta.get("pr") and raw_meta.get("prev_head_sha"):
        candidate = resolve_destination(repo_root, raw_meta["repo"], raw_meta["pr"], flat=flat)
        if candidate.is_file() and candidate.resolve() != source.resolve():
            cand_text = candidate.read_text(encoding="utf-8")
            cand_meta, _ = parse_front_matter(cand_text)
            if cand_meta.get("head_sha", "").lower() == raw_meta["prev_head_sha"].lower():
                prev_text = cand_text

    validation = validate_report_text(text, str(source), prev_report_text=prev_text)
    if not validation["ok"] or (strict and validation["warnings"]):
        details = "\n".join(
            [f"  ERROR: {e}" for e in validation["errors"]]
            + [f"  WARN:  {w}" for w in validation["warnings"]]
        )
        raise ValueError(f"Report validation failed:\n{details}")

    meta = validation["meta"]
    dest = resolve_destination(repo_root, meta["repo"], meta["pr"], flat=flat)

    if source.resolve() != dest.resolve():
        if dry_run:
            print(f"[dry-run] copy {source} -> {dest}")
        else:
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, dest)
            print(f"Published report to {dest}")
    else:
        print(f"Report already in canonical path: {dest}")

    if commit or push:
        rel = dest.relative_to(repo_root)
        run_git(repo_root, ["add", str(rel)], dry_run=dry_run)
        msg = build_commit_message(meta)
        # Only commit if staged diff is non-empty (unless dry-run)
        if dry_run:
            run_git(repo_root, ["commit", "-m", msg], dry_run=True)
        else:
            diff_check = subprocess.run(
                ["git", "-C", str(repo_root), "diff", "--cached", "--quiet"],
                check=False,
            )
            if diff_check.returncode == 0:
                print("No changes to commit (report unchanged).")
            else:
                run_git(repo_root, ["commit", "-m", msg], dry_run=False)
        if push:
            run_git(repo_root, ["push"], dry_run=dry_run)

    return dest


def main(argv: list[str] | None = None) -> int:
    default_root = Path(__file__).resolve().parents[3]
    parser = argparse.ArgumentParser(description="Validate and publish a DeepReview report.")
    parser.add_argument("report", type=Path, help="Path to generated Markdown review report")
    parser.add_argument("--repo-root", type=Path, default=default_root, help="DeepReview repo root")
    parser.add_argument("--prev-report", type=Path, default=None, help="Optional previous-round report for validation")
    parser.add_argument("--flat", action="store_true", help="Write to reports/pr-<N>-review.md instead of nested")
    parser.add_argument("--commit", action="store_true", help="Stage and commit the report in git")
    parser.add_argument("--push", action="store_true", help="Push commit after committing (implies --commit)")
    parser.add_argument("--strict", action="store_true", help="Fail if validator emits warnings")
    parser.add_argument("--dry-run", action="store_true", help="Preview copy and git commands without writing")
    args = parser.parse_args(argv)

    try:
        publish_report(
            args.report,
            repo_root=args.repo_root,
            flat=args.flat,
            commit=args.commit or args.push,
            push=args.push,
            strict=args.strict,
            dry_run=args.dry_run,
            prev_report=args.prev_report,
        )
        return 0
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
