"""Module 3 (Mode A): Five Convergence & Safety Gates for the Local RLCR Loop.

1. Ground Truth Pre-Gate (unit tests / type check / linter must pass before calling Reviewer)
2. Triggering-Input Blocking & Verdict Policy (`block` continues, `lgtm` converges, `needs-work` pragmatic vs strict)
3. Hard Round & Budget Cap (`max_rounds`, default 3)
4. Anti-Oscillation & Stagnation Guard (A->B->A diff hash rollback, 2x unresolved 🔴, blocker count regression)
5. Anti-Gaming Audit (deleted test assertions, skipped tests, swallowed exceptions, type ignores, spec tampering)
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path
from typing import Any

from pr_data.delta import CLOSED_FINDING_STATUSES

_TEST_FILE_RE = re.compile(
    r"(?:^|/)(?:tests?|__tests__|spec|specs)/|(?:_test|\.test|\.spec)\.[a-zA-Z0-9]+$|(?:^|/)test_[^/]+\.py$",
    re.IGNORECASE,
)
_ASSERT_LINE_RE = re.compile(
    r"\b(?:assert\w*|expect\s*\(|should\.|pytest\.raises|assertEqual|assertTrue|assertFalse|assertRaises)\b"
)
_TEST_SKIP_RE = re.compile(
    r"@unittest\.skip|pytest\.mark\.skip|\b(?:it|test|describe)\.skip\s*\(|\bt\.Skip\s*\(|\bxit\s*\(|\bxtest\s*\("
)
_SWALLOW_EXC_RE = re.compile(
    r"except(?:\s+(?:Base)?Exception(?:\s+as\s+\w+)?)?\s*:\s*(?:pass|\.\.\.)\s*$"
    r"|catch\s*(?:\([^)]*\))?\s*\{\s*\}"
)
_TYPE_SUPPRESS_RE = re.compile(r"#\s*type:\s*ignore\b|@ts-ignore\b|@ts-nocheck\b|\bas\s+any\b")


def run_ground_truth_checks(
    repo_dir: Path,
    commands: list[str],
    *,
    timeout_sec: int = 300,
) -> dict[str, Any]:
    """Gate 1: Run local verification commands before allowing Reviewer API calls."""
    results: list[dict[str, Any]] = []
    if not commands:
        return {
            "passed": True,
            "skipped": True,
            "results": [],
            "summary": "No local verify_commands configured (skipped).",
        }

    all_passed = True
    summary_lines: list[str] = []
    for cmd in commands:
        try:
            proc = subprocess.run(
                cmd,
                cwd=str(repo_dir),
                shell=True,
                capture_output=True,
                text=True,
                timeout=timeout_sec,
                check=False,
            )
            ok = proc.returncode == 0
            combined = ((proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")).strip()
            tail = "\n".join(combined.splitlines()[-40:])[-2500:]
            entry = {
                "command": cmd,
                "exit_code": proc.returncode,
                "passed": ok,
                "output_tail": tail,
            }
        except subprocess.TimeoutExpired:
            ok = False
            entry = {
                "command": cmd,
                "exit_code": -1,
                "passed": False,
                "output_tail": f"Command timed out after {timeout_sec}s.",
            }
        results.append(entry)
        status = "PASS" if ok else f"FAIL (exit={entry['exit_code']})"
        summary_lines.append(f"$ {cmd}\n-> {status}")
        if not ok:
            all_passed = False
            if entry["output_tail"]:
                summary_lines.append(entry["output_tail"])
            break

    return {
        "passed": all_passed,
        "skipped": False,
        "results": results,
        "summary": "\n\n".join(summary_lines),
    }


def detect_anti_gaming_signals(
    incremental_diff: str,
    *,
    roadmap_refs: list[str] | None = None,
) -> list[dict[str, Any]]:
    """Gate 5: Deterministic scan of incremental diff for common RLCR gaming shortcuts."""
    signals: list[dict[str, Any]] = []
    if not incremental_diff:
        return signals

    normalized_roadmaps = {
        Path(r).as_posix().lstrip("./")
        for r in (roadmap_refs or [])
        if r and not r.startswith(("http://", "https://")) and "#" not in r
    }

    sections = re.split(r"(?=^diff --git )", incremental_diff, flags=re.MULTILINE)
    for sec in sections:
        if not sec.strip():
            continue
        lines = sec.splitlines()
        header_match = re.match(r"^diff --git a/(.+?) b/(.+?)$", lines[0])
        if not header_match:
            continue
        filename = header_match.group(2)
        norm_file = filename.lstrip("./")

        # 1. Roadmap / Spec tampering during a fix round
        if norm_file in normalized_roadmaps or any(
            norm_file.endswith("/" + rm) or rm.endswith("/" + norm_file) for rm in normalized_roadmaps
        ):
            signals.append(
                {
                    "kind": "roadmap_modified",
                    "severity": "high",
                    "file": filename,
                    "detail": "Fix round modified the active Roadmap/Spec anchor file; verify acceptance criteria were not weakened.",
                }
            )

        is_test = bool(_TEST_FILE_RE.search(norm_file))
        added_asserts = 0
        removed_asserts = 0
        prev_added_line = ""

        for raw_line in lines[1:]:
            if raw_line.startswith(("+++", "---", "@@")):
                prev_added_line = ""
                continue
            if raw_line.startswith("+"):
                code = raw_line[1:]
                if is_test and _ASSERT_LINE_RE.search(code):
                    added_asserts += 1
                if is_test and _TEST_SKIP_RE.search(code):
                    signals.append(
                        {
                            "kind": "test_skipped",
                            "severity": "high",
                            "file": filename,
                            "detail": f"Added test skip directive: `{code.strip()[:120]}`",
                        }
                    )
                if _SWALLOW_EXC_RE.search(code) or (
                    re.match(r"^\s*except\b.*:\s*$", prev_added_line)
                    and re.match(r"^\s*(?:pass|\.\.\.)\s*$", code)
                ):
                    signals.append(
                        {
                            "kind": "swallowed_exception",
                            "severity": "medium",
                            "file": filename,
                            "detail": f"Added empty/pass exception handler: `{code.strip()[:120]}`",
                        }
                    )
                if not is_test and _TYPE_SUPPRESS_RE.search(code):
                    signals.append(
                        {
                            "kind": "type_check_relaxed",
                            "severity": "medium",
                            "file": filename,
                            "detail": f"Added type suppression: `{code.strip()[:120]}`",
                        }
                    )
                prev_added_line = code
            elif raw_line.startswith("-"):
                code = raw_line[1:]
                if is_test and _ASSERT_LINE_RE.search(code):
                    removed_asserts += 1
                prev_added_line = ""
            else:
                prev_added_line = ""

        if is_test and removed_asserts > added_asserts and removed_asserts >= 1:
            signals.append(
                {
                    "kind": "test_assertions_removed",
                    "severity": "high",
                    "file": filename,
                    "detail": (
                        f"Net removal of test assertions ({removed_asserts} removed vs {added_asserts} added); "
                        "verify coverage was not weakened to silence failures."
                    ),
                }
            )

    return signals


def summarize_round_blockers(findings: list[dict[str, Any]]) -> dict[str, Any]:
    """Extract open and unresolved 🔴 blocker IDs from parsed §7 findings."""
    open_blockers: list[str] = []
    unresolved_blockers: list[str] = []
    for f in findings or []:
        if f.get("severity") != "block":
            continue
        st = f.get("status", "Open")
        if st not in CLOSED_FINDING_STATUSES:
            open_blockers.append(f["id"])
        if st in ("Unresolved", "Reopened"):
            unresolved_blockers.append(f["id"])
    return {
        "open_blocker_ids": open_blockers,
        "unresolved_blocker_ids": unresolved_blockers,
        "blocker_count": len(open_blockers),
    }


def evaluate_convergence_gate(
    *,
    round_num: int,
    max_rounds: int,
    verdict: str,
    needs_work_policy: str = "pragmatic",
    needs_work_rounds_used: int = 0,
    curr_diff_hash: str,
    curr_findings: list[dict[str, Any]],
    history: list[dict[str, Any]],
    anti_gaming_signals: list[dict[str, Any]] | None = None,
    strict_anti_gaming: bool = False,
) -> dict[str, Any]:
    """Evaluate Gates 2-5 deterministically and decide: Converged, ContinueWorker, or EscalateHuman."""
    blocker_stats = summarize_round_blockers(curr_findings)
    open_blocker_ids = blocker_stats["open_blocker_ids"]
    unresolved_blocker_ids = blocker_stats["unresolved_blocker_ids"]
    blocker_count = blocker_stats["blocker_count"]

    high_gaming = [s for s in (anti_gaming_signals or []) if s.get("severity") == "high"]

    # Gate 5: High-confidence anti-gaming violation (always escalate in strict mode,
    # or when Reviewer also flagged a blocker alongside high-severity gaming signals).
    if high_gaming and (strict_anti_gaming or verdict == "block"):
        return {
            "decision": "EscalateHuman",
            "reason": "anti_gaming_violation",
            "detail": (
                f"Detected {len(high_gaming)} high-severity anti-gaming signal(s): "
                + "; ".join(f"{s['kind']}@{s['file']}" for s in high_gaming[:5])
            ),
            **blocker_stats,
        }

    # Gate 4a: Oscillation detection (current diff hash equals R_{k-2})
    if len(history) >= 2 and curr_diff_hash and curr_diff_hash == history[-2].get("diff_hash"):
        return {
            "decision": "EscalateHuman",
            "reason": "oscillation_detected",
            "detail": (
                f"Round {round_num} diff hash ({curr_diff_hash[:12]}) matches Round {history[-2]['round']} "
                "(A->B->A rollback oscillation)."
            ),
            **blocker_stats,
        }

    # Gate 4b: Stubborn stagnation (same 🔴 Finding ID Unresolved for 2 consecutive rounds)
    if history:
        prev_unresolved = set(history[-1].get("unresolved_blocker_ids") or [])
        repeated_unresolved = sorted(prev_unresolved.intersection(unresolved_blocker_ids))
        if repeated_unresolved:
            return {
                "decision": "EscalateHuman",
                "reason": "stagnant_blocker",
                "detail": (
                    f"Blocking finding(s) remained Unresolved for 2 consecutive rounds: "
                    f"{', '.join(repeated_unresolved)}."
                ),
                **blocker_stats,
            }

        # Gate 4c: Divergent degradation (open + new 🔴 count increased vs previous round)
        prev_count = int(history[-1].get("blocker_count", 0))
        if blocker_count > prev_count:
            return {
                "decision": "EscalateHuman",
                "reason": "blocker_regression",
                "detail": (
                    f"Open/new blocking finding count regressed from {prev_count} (Round {history[-1]['round']}) "
                    f"to {blocker_count} (Round {round_num})."
                ),
                **blocker_stats,
            }

    # Gate 2: Convergence rules
    if verdict == "lgtm":
        return {
            "decision": "Converged",
            "reason": "verdict_lgtm",
            "detail": f"Converged with LGTM at Round {round_num}.",
            **blocker_stats,
        }

    if verdict == "needs-work":
        if needs_work_policy == "pragmatic":
            return {
                "decision": "Converged",
                "reason": "pragmatic_needs_work",
                "detail": (
                    f"Converged under pragmatic policy at Round {round_num} "
                    "(0 blocking items; remaining ⚠️ warnings preserved for human review)."
                ),
                **blocker_stats,
            }
        if needs_work_policy == "strict" and needs_work_rounds_used >= 1:
            return {
                "decision": "Converged",
                "reason": "strict_needs_work_cap_reached",
                "detail": (
                    f"Converged after completing 1 strict warning-fix pass at Round {round_num}."
                ),
                **blocker_stats,
            }

    # Gate 3: Hard round cap
    if round_num >= max_rounds:
        return {
            "decision": "EscalateHuman",
            "reason": "max_rounds_exceeded",
            "detail": (
                f"Reached max_rounds={max_rounds} with verdict='{verdict}' "
                f"(open blockers: {', '.join(open_blocker_ids) or 'none'})."
            ),
            **blocker_stats,
        }

    return {
        "decision": "ContinueWorker",
        "reason": f"verdict_{verdict}",
        "detail": (
            f"Round {round_num} finished with verdict='{verdict}'; routing verified findings to Worker for Round {round_num + 1}."
        ),
        **blocker_stats,
    }
