#!/usr/bin/env python3
"""Validate DeepReview Markdown reports against Front Matter & structure contracts.

Usage:
    python3 validate_report.py reports/example/demo-repo/pr-101-review.md
    python3 validate_report.py --dir reports
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from pr_data.delta import (  # noqa: E402
    CLOSED_FINDING_STATUSES,
    FINDING_ID_RE,
    extract_section,
    parse_front_matter,
    parse_previous_report,
    parse_section7_findings,
)

VALID_VERDICTS = {"block", "needs-work", "lgtm"}
VALID_ROADMAP_STATUSES = {"aligned", "partial", "drifted", "n/a"}
VALID_DELTA_MODES = {"initial", "incremental", "rebased_fallback", "same_commit"}
VERDICT_HEADING_MAP = {
    "block": "BLOCK",
    "needs-work": "NEEDS WORK",
    "lgtm": "LGTM",
}
REQUIRED_SECTIONS = [
    (1, r"^##\s+1\.\s+"),
    (2, r"^##\s+2\.\s+"),
    (3, r"^##\s+3\.\s+"),
    (4, r"^##\s+4\.\s+"),
    (5, r"^##\s+5\.\s+"),
    (6, r"^##\s+6\.\s+"),
    (8, r"^##\s+8\.\s+"),
    (9, r"^##\s+9\.\s+"),
    (10, r"^##\s+10\.\s+"),
]
MERMAID_TYPES = (
    "flowchart",
    "graph",
    "sequenceDiagram",
    "stateDiagram",
    "stateDiagram-v2",
    "classDiagram",
    "erDiagram",
    "xychart-beta",
)
INTERNAL_RULE_LEAK_RE = re.compile(
    r"(?:规则\s*[A-H]\d+b?|规则\s*HK\d?|\[[A-H]\d+b?\]|\bRule\s+[A-H]\d+b?\b)",
    re.IGNORECASE,
)


def parse_delta_counts(raw: str) -> dict[str, int] | None:
    """Parse `resolved:2,open:1,new:0` into a validated integer dictionary."""
    if not raw or not raw.strip():
        return None
    parsed: dict[str, int] = {}
    for part in raw.split(","):
        item = part.strip()
        if not item:
            continue
        m = re.match(r"^([a-zA-Z_]+)\s*:\s*(\d+)$", item)
        if not m:
            return None
        parsed[m.group(1).lower()] = int(m.group(2))
    if not {"resolved", "open", "new"}.issubset(parsed.keys()):
        return None
    return parsed


def validate_report_text(
    text: str,
    filename: str = "<memory>",
    *,
    prev_report_text: str | None = None,
) -> dict[str, Any]:
    errors: list[str] = []
    warnings: list[str] = []

    meta, body = parse_front_matter(text)
    review_round = 1
    if not meta:
        errors.append("Missing YAML front matter block (--- ... ---) at top of file.")
    else:
        for req in ("pr", "repo", "head_sha", "verdict", "reviewed_at"):
            if not meta.get(req):
                errors.append(f"Front matter missing required key: '{req}'")

        if meta.get("pr") and not re.match(r"^\d+$", meta["pr"]):
            errors.append(f"Front matter 'pr' must be an integer, got '{meta['pr']}'")

        if meta.get("repo") and not re.match(r"^[\w.-]+/[\w.-]+$", meta["repo"]):
            errors.append(f"Front matter 'repo' must match owner/repo, got '{meta['repo']}'")

        if meta.get("head_sha") and not re.match(r"^[0-9a-fA-F]{40}$", meta["head_sha"]):
            errors.append(
                f"Front matter 'head_sha' must be a full 40-char commit SHA, got '{meta['head_sha']}'"
            )

        verdict = meta.get("verdict", "")
        if verdict and verdict not in VALID_VERDICTS:
            errors.append(f"Front matter 'verdict' must be one of {sorted(VALID_VERDICTS)}, got '{verdict}'")

        if meta.get("reviewed_at") and not re.match(
            r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$",
            meta["reviewed_at"],
        ):
            errors.append(
                f"Front matter 'reviewed_at' must be ISO 8601 UTC timestamp, got '{meta['reviewed_at']}'"
            )

        # Optional Module 1 (Roadmap) Front Matter fields
        if meta.get("roadmap_hash") and not re.match(r"^[0-9a-fA-F]{8,64}$", meta["roadmap_hash"]):
            errors.append(
                f"Front matter 'roadmap_hash' must be an 8-64 char hex digest, got '{meta['roadmap_hash']}'"
            )
        if meta.get("roadmap_status") and meta["roadmap_status"] not in VALID_ROADMAP_STATUSES:
            errors.append(
                f"Front matter 'roadmap_status' must be one of {sorted(VALID_ROADMAP_STATUSES)}, "
                f"got '{meta['roadmap_status']}'"
            )

        # Optional Module 2 (Delta) Front Matter fields
        if meta.get("review_round"):
            if not re.match(r"^\d+$", meta["review_round"]) or int(meta["review_round"]) < 1:
                errors.append(
                    f"Front matter 'review_round' must be an integer >= 1, got '{meta['review_round']}'"
                )
            else:
                review_round = int(meta["review_round"])

        if meta.get("prev_head_sha"):
            if not re.match(r"^[0-9a-fA-F]{40}$", meta["prev_head_sha"]):
                errors.append(
                    f"Front matter 'prev_head_sha' must be a full 40-char commit SHA, got '{meta['prev_head_sha']}'"
                )
            if review_round < 2:
                errors.append(
                    "Front matter 'prev_head_sha' requires 'review_round' >= 2."
                )
            if (
                meta.get("head_sha")
                and meta["prev_head_sha"].lower() == meta["head_sha"].lower()
                and meta.get("delta_mode") != "same_commit"
            ):
                errors.append(
                    "Front matter 'prev_head_sha' must differ from 'head_sha' (unless delta_mode is 'same_commit')."
                )

        if meta.get("delta_mode") and meta["delta_mode"] not in VALID_DELTA_MODES:
            errors.append(
                f"Front matter 'delta_mode' must be one of {sorted(VALID_DELTA_MODES)}, got '{meta['delta_mode']}'"
            )

        if meta.get("delta_counts") and parse_delta_counts(meta["delta_counts"]) is None:
            errors.append(
                "Front matter 'delta_counts' must match 'resolved:<n>,open:<n>,new:<n>', "
                f"got '{meta['delta_counts']}'"
            )

    lines = body.splitlines()
    for sec_num, pattern in REQUIRED_SECTIONS:
        if not any(re.match(pattern, line) for line in lines):
            errors.append(f"Missing required section heading: §{sec_num} (## {sec_num}. ...)")

    sec7 = extract_section(body, 7)
    sec8 = extract_section(body, 8)
    sec9 = extract_section(body, 9)
    sec10 = extract_section(body, 10)

    verdict = meta.get("verdict", "")
    if verdict in ("block", "needs-work") and not sec7:
        errors.append(f"Section §7 (Findings) is required when verdict is '{verdict}'.")

    if sec8 and verdict in VERDICT_HEADING_MAP:
        expected_tok = VERDICT_HEADING_MAP[verdict]
        found_match = re.search(r"\b(BLOCK|NEEDS[ -]WORK|LGTM)\b", sec8, re.IGNORECASE)
        if not found_match:
            errors.append("Section §8 (Verdict) must explicitly contain BLOCK, NEEDS WORK, or LGTM.")
        else:
            normalized = found_match.group(1).upper().replace("-", " ")
            if normalized != expected_tok:
                errors.append(
                    f"Verdict mismatch: front matter says '{verdict}' ({expected_tok}) "
                    f"but §8 says '{normalized}'."
                )

    # Module 2 Delta validation (active only for review_round >= 2 or prev_head_sha present)
    is_delta_report = review_round >= 2 or bool(meta.get("prev_head_sha"))
    sec7_info = parse_section7_findings(sec7, default_round=review_round) if sec7 else None
    if is_delta_report:
        prev_open_ids: list[str] = []
        prev_closed_ids: set[str] = set()
        if prev_report_text:
            prev_parsed = parse_previous_report(prev_report_text)
            prev_open_ids = prev_parsed["findings_info"]["open_ids"]
            prev_closed_ids = set(prev_parsed["findings_info"]["closed_ids"])

        if sec7_info is None or not sec7_info["has_tracking_table"]:
            if prev_open_ids or (meta.get("prev_head_sha") and sec7):
                errors.append(
                    "Round >= 2 delta report must include a §7 tracking table referencing Finding IDs (e.g. R1-F1)."
                )
            elif not prev_report_text and meta.get("prev_head_sha"):
                errors.append(
                    "Section §7 delta tracking table is required when 'prev_head_sha' is set."
                )

        if sec7_info is not None:
            tracked_ids = {r["id"] for r in sec7_info["tracking_rows"]} | set(sec7_info["all_ids"])
            if prev_open_ids:
                missing_ids = [fid for fid in prev_open_ids if fid not in tracked_ids]
                if missing_ids:
                    errors.append(
                        f"Section §7 delta tracking table omitted previous-round open Finding ID(s): {', '.join(missing_ids)}"
                    )
            if prev_closed_ids:
                reused_new = [
                    f["id"]
                    for f in sec7_info["findings"]
                    if f["id"] in prev_closed_ids and f["status"] == "New"
                ]
                if reused_new:
                    errors.append(
                        f"Closed Finding ID(s) must not be reused as New: {', '.join(reused_new)}"
                    )

            # Iron law: unresolved / reopened 🔴 blockers forbid verdict == lgtm
            open_blockers = [
                f["id"]
                for f in sec7_info["findings"]
                if f["severity"] == "block" and f["status"] not in CLOSED_FINDING_STATUSES
            ]
            if open_blockers and verdict == "lgtm":
                errors.append(
                    "Verdict cannot be 'lgtm' while blocking (🔴) finding(s) remain unresolved/reopened: "
                    f"{', '.join(open_blockers)}"
                )

    # Check §10 English overall summary word count (<= 100 words)
    if sec10:
        code_blocks = re.findall(r"```(?:text)?\r?\n([\s\S]*?)```", sec10)
        if not code_blocks:
            warnings.append("Section §10 should wrap the overall English summary in a ```text``` code block.")
            summary_text = sec10
        else:
            summary_text = code_blocks[0].strip()
        word_count = len(re.findall(r"\b[\w'-]+\b", summary_text))
        if word_count == 0:
            errors.append("Section §10 English summary is empty.")
        elif word_count > 100:
            errors.append(f"Section §10 English summary exceeds 100 words ({word_count} words).")
        if re.search(r"[🔴⚠️✅📝]", summary_text):
            warnings.append("Section §10 English summary should not contain severity emojis.")

    # Check §9 inline comments format when verdict is not lgtm
    if sec9 and verdict in ("block", "needs-work"):
        if not re.search(r"`[^`\s]+:\d+(?:-\d+)?`", sec9):
            warnings.append(
                "Section §9 should cite diff right-side file/line anchors like `path/to/file.py:42-48`."
            )

    # Check that internal Finding IDs (R{n}-F{m}) do not leak into external §9 / §10 English comments
    for sec_label, sec_text in (("§9", sec9), ("§10", sec10)):
        if sec_text:
            leaked_fid = FINDING_ID_RE.search(sec_text)
            if leaked_fid:
                warnings.append(
                    f"Internal finding ID '{leaked_fid.group(1)}' leaked into external English section {sec_label}."
                )

    # Check Mermaid diagrams
    mermaid_blocks = re.findall(r"```mermaid\r?\n([\s\S]*?)```", body)
    if not mermaid_blocks:
        warnings.append("Report contains no Mermaid diagram in §3.2.")
    else:
        for idx, block in enumerate(mermaid_blocks, 1):
            first_non_empty = next((ln.strip() for ln in block.splitlines() if ln.strip()), "")
            if not any(first_non_empty.startswith(kind) for kind in MERMAID_TYPES):
                errors.append(
                    f"Mermaid block #{idx} starts with unsupported directive: '{first_non_empty[:40]}'"
                )

    # Check internal rule-code leakage
    leak = INTERNAL_RULE_LEAK_RE.search(body)
    if leak:
        warnings.append(f"Possible internal rule code leaked in report body: '{leak.group(0)}'")

    # Filename convention check when validating a real file
    if filename != "<memory>" and meta.get("pr"):
        expected_name = f"pr-{meta['pr']}-review.md"
        if Path(filename).name != expected_name:
            warnings.append(
                f"Filename '{Path(filename).name}' does not match convention '{expected_name}'."
            )

    return {
        "file": filename,
        "ok": len(errors) == 0,
        "meta": meta,
        "findings": sec7_info["findings"] if sec7_info else [],
        "errors": errors,
        "warnings": warnings,
    }


def collect_targets(paths: list[Path], scan_dir: Path | None) -> list[Path]:
    targets: list[Path] = []
    for p in paths:
        if p.is_file():
            targets.append(p)
        elif p.is_dir():
            targets.extend(sorted(p.rglob("pr-*-review.md")))
    if scan_dir and scan_dir.is_dir():
        targets.extend(sorted(scan_dir.rglob("pr-*-review.md")))
    # Deduplicate while preserving order
    seen: set[Path] = set()
    unique: list[Path] = []
    for item in targets:
        resolved = item.resolve()
        if resolved not in seen:
            seen.add(resolved)
            unique.append(item)
    return unique


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate DeepReview PR report Markdown files.")
    parser.add_argument("paths", nargs="*", type=Path, help="Report file(s) or directory(ies) to validate")
    parser.add_argument("--dir", type=Path, default=None, help="Recursively validate pr-*-review.md under dir")
    parser.add_argument(
        "--prev-report",
        type=Path,
        default=None,
        help="Optional previous-round report to verify Finding ID inheritance in §7",
    )
    parser.add_argument("--strict", action="store_true", help="Treat warnings as errors")
    parser.add_argument("--json", action="store_true", help="Output JSON results")
    args = parser.parse_args(argv)

    targets = collect_targets(args.paths, args.dir)
    if not targets:
        print("No report files found to validate.", file=sys.stderr)
        return 1

    prev_text: str | None = None
    if args.prev_report:
        if not args.prev_report.is_file():
            print(f"Previous report not found: {args.prev_report}", file=sys.stderr)
            return 1
        prev_text = args.prev_report.read_text(encoding="utf-8")

    results = []
    failed = False
    for path in targets:
        text = path.read_text(encoding="utf-8")
        res = validate_report_text(text, str(path), prev_report_text=prev_text)
        if args.strict and res["warnings"]:
            res["ok"] = False
        results.append(res)
        if not res["ok"]:
            failed = True

    if args.json:
        print(json.dumps(results, ensure_ascii=False, indent=2))
    else:
        for res in results:
            status = "PASS" if res["ok"] else "FAIL"
            meta = res["meta"]
            rnd = f" r{meta['review_round']}" if meta.get("review_round") else ""
            summary = f"{meta.get('repo', '?')}#{meta.get('pr', '?')}{rnd} ({meta.get('verdict', '?')})"
            print(f"[{status}] {res['file']} — {summary}")
            for err in res["errors"]:
                print(f"  ERROR: {err}")
            for warn in res["warnings"]:
                print(f"  WARN:  {warn}")

    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
