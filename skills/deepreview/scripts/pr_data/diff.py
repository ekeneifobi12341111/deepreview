"""Lockfile detection and priority-aware unified diff truncation."""

from __future__ import annotations

import fnmatch
import re
from pathlib import Path
from typing import Any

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
