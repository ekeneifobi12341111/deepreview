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

VALID_VERDICTS = {"block", "needs-work", "lgtm"}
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


def parse_front_matter(text: str) -> tuple[dict[str, str], str]:
    clean = text.lstrip("\ufeff")
    match = re.match(r"^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)", clean)
    if not match:
        return {}, clean
    meta: dict[str, str] = {}
    for line in match.group(1).splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        kv = re.match(r"^([\w-]+):\s*(.*?)\s*$", stripped)
        if kv:
            val = kv.group(2)
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1]
            meta[kv.group(1)] = val
    return meta, clean[match.end() :]


def extract_section(body: str, num: int) -> str:
    lines = body.splitlines()
    start = -1
    pat = re.compile(rf"^##\s+{num}\.\s+")
    for idx, line in enumerate(lines):
        if pat.match(line):
            start = idx + 1
            break
    if start < 0:
        return ""
    out: list[str] = []
    for line in lines[start:]:
        if re.match(r"^##\s+", line):
            break
        out.append(line)
    return "\n".join(out).strip()


def validate_report_text(text: str, filename: str = "<memory>") -> dict[str, Any]:
    errors: list[str] = []
    warnings: list[str] = []

    meta, body = parse_front_matter(text)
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
    parser.add_argument("--strict", action="store_true", help="Treat warnings as errors")
    parser.add_argument("--json", action="store_true", help="Output JSON results")
    args = parser.parse_args(argv)

    targets = collect_targets(args.paths, args.dir)
    if not targets:
        print("No report files found to validate.", file=sys.stderr)
        return 1

    results = []
    failed = False
    for path in targets:
        text = path.read_text(encoding="utf-8")
        res = validate_report_text(text, str(path))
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
            summary = f"{meta.get('repo', '?')}#{meta.get('pr', '?')} ({meta.get('verdict', '?')})"
            print(f"[{status}] {res['file']} — {summary}")
            for err in res["errors"]:
                print(f"  ERROR: {err}")
            for warn in res["warnings"]:
                print(f"  WARN:  {warn}")

    return 1 if failed else 0


if __name__ == "__main__":
    import json

    raise SystemExit(main())
