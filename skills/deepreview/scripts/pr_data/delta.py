"""Module 2: Incremental multi-round review (Delta tracking & Finding lifecycle).

Parses previous DeepReview reports (`head_sha`, `review_round`, §7 Findings with
immutable `R{round}-F{seq}` IDs), fetches incremental diffs via GitHub Compare API,
gracefully degrades on force-push / rebase (`rebased_fallback`), and filters
post-review discussions.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from .diff import smart_truncate_diff
from .github_client import GitHubAPIError, GitHubClient

DEFAULT_MAX_DELTA_CHARS = 35000

FINDING_ID_RE = re.compile(r"\b(R\d+-F\d+)\b")
FILE_ANCHOR_RE = re.compile(r"`([^`\s]+:\d+(?:-\d+)?)`")

VALID_FINDING_STATUSES = {
    "Open",
    "New",
    "Resolved",
    "Partial",
    "Unresolved",
    "Obsolete",
    "Reopened",
}
CLOSED_FINDING_STATUSES = {"Resolved", "Obsolete"}
OPEN_FINDING_STATUSES = {"Open", "New", "Partial", "Unresolved", "Reopened"}

_STATUS_ALIAS_MAP = {
    "open": "Open",
    "new": "New",
    "新增": "New",
    "新引入": "New",
    "resolved": "Resolved",
    "fixed": "Resolved",
    "已解决": "Resolved",
    "已修复": "Resolved",
    "partial": "Partial",
    "partially fixed": "Partial",
    "部分修复": "Partial",
    "unresolved": "Unresolved",
    "未解决": "Unresolved",
    "未修复": "Unresolved",
    "obsolete": "Obsolete",
    "已失效": "Obsolete",
    "不适用": "Obsolete",
    "reopened": "Reopened",
    "回归": "Reopened",
    "回归重开": "Reopened",
}

_SEVERITY_EMOJI_MAP = {
    "🔴": "block",
    "⚠️": "needs-work",
    "⚠": "needs-work",
    "📝": "note",
}
_EMOJI_FOR_SEVERITY = {
    "block": "🔴",
    "needs-work": "⚠️",
    "note": "📝",
}


def parse_front_matter(text: str) -> tuple[dict[str, str], str]:
    """Parse flat `key: value` YAML front matter block at top of a Markdown report."""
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
    """Extract Markdown content under `## <num>. ...` up to the next `## ` heading."""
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


def normalize_finding_status(raw: str) -> str | None:
    """Normalize English or Chinese lifecycle status tokens to canonical PascalCase."""
    cleaned = re.sub(r"[`*_~🔴⚠️✅📝🟢🟡⚪]", "", raw or "").strip().lower()
    if not cleaned:
        return None
    if cleaned in _STATUS_ALIAS_MAP:
        return _STATUS_ALIAS_MAP[cleaned]
    for token in re.split(r"[\s/()（）,，:;：-]+", cleaned):
        if token in _STATUS_ALIAS_MAP:
            return _STATUS_ALIAS_MAP[token]
    for key, canonical in sorted(_STATUS_ALIAS_MAP.items(), key=lambda kv: -len(kv[0])):
        if key in cleaned:
            return canonical
    return None


def _exact_status_match(raw: str) -> str | None:
    cleaned = re.sub(r"[`*_~🔴⚠️✅📝🟢🟡⚪]", "", raw or "").strip().lower()
    if not cleaned:
        return None
    if cleaned in _STATUS_ALIAS_MAP:
        return _STATUS_ALIAS_MAP[cleaned]
    # Handle paired labels like "Resolved (已修复)" or "Unresolved / 未修复"
    parts = [p.strip() for p in re.split(r"[/()（）,，:;：-]+", cleaned) if p.strip()]
    if parts and all(p in _STATUS_ALIAS_MAP for p in parts):
        return _STATUS_ALIAS_MAP[parts[0]]
    return None


def _detect_severity(text: str) -> str:
    for emoji, sev in _SEVERITY_EMOJI_MAP.items():
        if emoji in text:
            return sev
    lower = text.lower()
    if re.search(r"\bblock(?:ing)?\b|必须修复", lower):
        return "block"
    if re.search(r"\bneeds[- ]work\b|\bwarn(?:ing)?\b|建议修复", lower):
        return "needs-work"
    return "note"


def parse_section7_findings(sec7: str, default_round: int = 1) -> dict[str, Any]:
    """Parse §7 delta tracking table and finding blocks into structured lifecycle entries."""
    lines = (sec7 or "").splitlines()
    by_id: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    tracking_rows: list[dict[str, Any]] = []

    def upsert(fid: str, entry: dict[str, Any]) -> None:
        if fid not in by_id:
            by_id[fid] = dict(entry)
            order.append(fid)
            return
        existing = by_id[fid]
        # Preserve tracking-table status if already recorded; enrich title/severity/anchors/trigger.
        if not existing.get("title") and entry.get("title"):
            existing["title"] = entry["title"]
        if existing.get("severity") == "note" and entry.get("severity") in ("block", "needs-work"):
            existing["severity"] = entry["severity"]
            existing["severity_emoji"] = _EMOJI_FOR_SEVERITY[entry["severity"]]
        if entry.get("file_anchors"):
            merged = list(dict.fromkeys([*existing.get("file_anchors", []), *entry["file_anchors"]]))
            existing["file_anchors"] = merged
        if not existing.get("trigger_summary") and entry.get("trigger_summary"):
            existing["trigger_summary"] = entry["trigger_summary"]
        if entry.get("status_explicit") and not existing.get("status_from_table"):
            existing["status"] = entry["status"]

    # 1. Parse tracking table rows containing `R{n}-F{m}` IDs
    status_col_idx: int | None = None
    for line in lines:
        stripped = line.strip()
        if not (stripped.startswith("|") and stripped.endswith("|")):
            status_col_idx = None
            continue
        cells = [c.strip() for c in stripped.strip("|").split("|")]
        if not cells or all(re.match(r"^:?-{2,}:?$", c) for c in cells if c):
            continue
        id_cell_idx = -1
        fid = ""
        for idx, cell in enumerate(cells):
            m = FINDING_ID_RE.search(cell)
            if m:
                id_cell_idx = idx
                fid = m.group(1)
                break
        if not fid:
            # Check whether this is a table header declaring a Status / 状态 column
            for idx, cell in enumerate(cells):
                low = cell.lower()
                if any(tok in low for tok in ("status", "状态", "state")):
                    status_col_idx = idx
                    break
            continue

        row_text = " ".join(cells)
        severity = _detect_severity(row_text)
        status: str | None = None
        matched_status_idx: int | None = None

        if status_col_idx is not None and status_col_idx < len(cells) and status_col_idx != id_cell_idx:
            status = _exact_status_match(cells[status_col_idx]) or normalize_finding_status(cells[status_col_idx])
            if status:
                matched_status_idx = status_col_idx

        if not status:
            for idx, cell in enumerate(cells):
                if idx == id_cell_idx:
                    continue
                cand = _exact_status_match(cell)
                if cand:
                    status = cand
                    matched_status_idx = idx
                    break

        if not status:
            for idx, cell in enumerate(cells):
                if idx == id_cell_idx or len(cell) > 32:
                    continue
                cand = normalize_finding_status(cell)
                if cand:
                    status = cand
                    matched_status_idx = idx
                    break

        status = status or "Open"
        anchors = FILE_ANCHOR_RE.findall(row_text)
        # Pick the most descriptive non-ID, non-status cell as summary
        summary = ""
        for idx, cell in enumerate(cells):
            if idx == id_cell_idx or idx == matched_status_idx:
                continue
            if cell in {"🔴", "⚠️", "📝", "block", "needs-work", "note"}:
                continue
            summary = re.sub(r"[🔴⚠️📝]", "", cell).strip()
            break

        row_entry = {
            "id": fid,
            "severity": severity,
            "severity_emoji": _EMOJI_FOR_SEVERITY[severity],
            "title": summary,
            "status": status,
            "status_from_table": True,
            "status_explicit": True,
            "file_anchors": list(dict.fromkeys(anchors)),
            "trigger_summary": "",
        }
        tracking_rows.append(row_entry)
        upsert(fid, row_entry)

    # 2. Parse bold finding blocks: `**🔴 [R1-F1]【正确性】标题**` or legacy `**🔴【正确性】标题**`
    finding_header_re = re.compile(r"^\*\*\s*(🔴|⚠️|⚠|📝)\s*(.+?)\*\*(.*)$")
    blocks: list[tuple[str, str, str, list[str]]] = []
    cur_block: tuple[str, str, str, list[str]] | None = None
    for line in lines:
        m = finding_header_re.match(line.strip())
        if m:
            if cur_block is not None:
                blocks.append(cur_block)
            cur_block = (m.group(1), m.group(2).strip(), m.group(3).strip(), [])
        elif cur_block is not None:
            if line.strip().startswith("## "):
                blocks.append(cur_block)
                cur_block = None
            else:
                cur_block[3].append(line)
    if cur_block is not None:
        blocks.append(cur_block)

    used_ids = set(by_id.keys())
    auto_seq = 1
    for emoji, header_text, trailing, body_lines in blocks:
        body_blob = "\n".join(body_lines)
        id_match = FINDING_ID_RE.search(header_text) or FINDING_ID_RE.search(trailing)
        if id_match:
            fid = id_match.group(1)
        else:
            while f"R{default_round}-F{auto_seq}" in used_ids:
                auto_seq += 1
            fid = f"R{default_round}-F{auto_seq}"
            auto_seq += 1
        used_ids.add(fid)

        severity = _SEVERITY_EMOJI_MAP.get(emoji, "note")
        clean_title = re.sub(r"\[?\bR\d+-F\d+\b\]?\s*", "", header_text).strip()
        anchors = FILE_ANCHOR_RE.findall(header_text + "\n" + body_blob)

        trigger = ""
        explicit_status: str | None = None
        for bl in body_lines:
            s = bl.strip()
            if s.startswith(("- **触发条件与影响**", "- **触发条件**")):
                trigger = re.sub(r"^-\s*\*\*[^*]+\*\*\s*[:：]?\s*", "", s).strip()
            elif not trigger and s.startswith("- **问题**"):
                trigger = re.sub(r"^-\s*\*\*[^*]+\*\*\s*[:：]?\s*", "", s).strip()
            elif s.startswith(("- **状态**", "- **生命周期状态**")):
                st_raw = re.sub(r"^-\s*\*\*[^*]+\*\*\s*[:：]?\s*", "", s).strip()
                explicit_status = normalize_finding_status(st_raw)

        upsert(
            fid,
            {
                "id": fid,
                "severity": severity,
                "severity_emoji": _EMOJI_FOR_SEVERITY[severity],
                "title": clean_title,
                "status": explicit_status or "Open",
                "status_from_table": False,
                "status_explicit": explicit_status is not None,
                "file_anchors": list(dict.fromkeys(anchors)),
                "trigger_summary": trigger,
            },
        )

    findings = []
    for fid in order:
        item = dict(by_id[fid])
        item.pop("status_from_table", None)
        item.pop("status_explicit", None)
        findings.append(item)

    open_findings = [f for f in findings if f["status"] not in CLOSED_FINDING_STATUSES]
    closed_findings = [f for f in findings if f["status"] in CLOSED_FINDING_STATUSES]

    return {
        "has_tracking_table": bool(tracking_rows),
        "tracking_rows": [
            {k: v for k, v in r.items() if k not in ("status_from_table", "status_explicit")}
            for r in tracking_rows
        ],
        "findings": findings,
        "open_findings": open_findings,
        "closed_findings": closed_findings,
        "open_ids": [f["id"] for f in open_findings],
        "closed_ids": [f["id"] for f in closed_findings],
        "all_ids": [f["id"] for f in findings],
    }


def compute_delta_counts(findings_info: dict[str, Any], current_round: int) -> dict[str, int]:
    """Compute `{resolved, open, new}` counts from parsed §7 findings."""
    resolved = 0
    open_count = 0
    new_count = 0
    round_prefix = f"R{current_round}-"

    for f in findings_info.get("findings", []):
        st = f.get("status", "Open")
        fid = f.get("id", "")
        if st == "Resolved":
            resolved += 1
        elif st == "Obsolete":
            continue
        elif st == "New" or (current_round >= 2 and fid.startswith(round_prefix)):
            new_count += 1
        else:
            open_count += 1

    return {"resolved": resolved, "open": open_count, "new": new_count}


def format_delta_counts(counts: dict[str, int]) -> str:
    return f"resolved:{counts.get('resolved', 0)},open:{counts.get('open', 0)},new:{counts.get('new', 0)}"


def parse_previous_report(text: str, report_path: str | None = None) -> dict[str, Any]:
    """Extract baseline metadata and structured §7 findings from a previous review report."""
    meta, body = parse_front_matter(text)
    try:
        prev_round = max(1, int(meta.get("review_round", "1")))
    except ValueError:
        prev_round = 1

    sec7 = extract_section(body, 7)
    sec7_info = parse_section7_findings(sec7, default_round=prev_round)

    return {
        "report_path": report_path or "",
        "repo": meta.get("repo", ""),
        "pr": meta.get("pr", ""),
        "head_sha": meta.get("head_sha", ""),
        "review_round": prev_round,
        "verdict": meta.get("verdict", ""),
        "reviewed_at": meta.get("reviewed_at", ""),
        "roadmap_ref": meta.get("roadmap_ref", ""),
        "roadmap_hash": meta.get("roadmap_hash", ""),
        "findings_info": sec7_info,
    }


def discover_previous_report(reports_root: Path, repo: str, pr_number: int) -> Path | None:
    """Locate existing canonical report at `reports/<owner>/<repo>/pr-<N>-review.md`."""
    if "/" in repo:
        owner, name = repo.split("/", 1)
        nested = reports_root / "reports" / owner / name / f"pr-{pr_number}-review.md"
        if nested.is_file():
            return nested
    flat = reports_root / "reports" / f"pr-{pr_number}-review.md"
    if flat.is_file():
        return flat
    return None


def _filter_since(items: list[dict[str, Any]], ts_field: str, since_iso: str) -> list[dict[str, Any]]:
    if not since_iso:
        return list(items)
    return [item for item in items if (item.get(ts_field) or "") > since_iso]


def build_delta_context(
    *,
    client: GitHubClient | None,
    repo: str,
    head_sha: str,
    full_diff: str,
    pr_files: list[dict[str, Any]],
    issue_comments: list[dict[str, Any]],
    review_comments: list[dict[str, Any]],
    reviews: list[dict[str, Any]],
    prev_report_text: str,
    prev_report_path: str | None = None,
    roadmap_hash: str | None = None,
    max_delta_chars: int = DEFAULT_MAX_DELTA_CHARS,
) -> dict[str, Any]:
    """Build incremental delta context between previous report and current PR head."""
    prev = parse_previous_report(prev_report_text, report_path=prev_report_path)
    prev_sha = prev["head_sha"]
    prev_round = prev["review_round"]
    next_round = prev_round + 1
    prev_reviewed_at = prev["reviewed_at"]
    findings_info = prev["findings_info"]

    new_issue_comments = _filter_since(issue_comments, "created_at", prev_reviewed_at)
    new_review_comments = _filter_since(review_comments, "created_at", prev_reviewed_at)
    new_reviews = _filter_since(reviews, "submitted_at", prev_reviewed_at)

    roadmap_changed = bool(
        roadmap_hash and prev.get("roadmap_hash") and roadmap_hash != prev.get("roadmap_hash")
    )

    delta_mode = "incremental"
    fallback_reason: str | None = None
    commits_since_prev: list[dict[str, Any]] = []
    files_changed_since_prev: list[str] = []
    incremental_diff = ""
    incremental_diff_truncated = False

    if not prev_sha or not head_sha:
        delta_mode = "rebased_fallback"
        fallback_reason = "missing_commit_sha"
    elif prev_sha.lower() == head_sha.lower():
        delta_mode = "same_commit"
        fallback_reason = None
    elif client is None:
        delta_mode = "rebased_fallback"
        fallback_reason = "no_github_client"
    else:
        try:
            compare_meta = client.compare_commits(repo, prev_sha, head_sha)
        except GitHubAPIError as exc:
            delta_mode = "rebased_fallback"
            fallback_reason = f"compare_api_error_{exc.status_code or 'unknown'}"
            compare_meta = {}
        except Exception:
            delta_mode = "rebased_fallback"
            fallback_reason = "compare_api_error"
            compare_meta = {}

        if delta_mode == "incremental":
            status = str(compare_meta.get("status") or "").lower()
            if status in ("diverged", "behind"):
                delta_mode = "rebased_fallback"
                fallback_reason = f"compare_status_{status}"
            else:
                raw_commits = compare_meta.get("commits") or []
                for c in raw_commits if isinstance(raw_commits, list) else []:
                    commit_obj = c.get("commit") or {}
                    commits_since_prev.append(
                        {
                            "sha": (c.get("sha") or "")[:12],
                            "message": (commit_obj.get("message") or "").splitlines()[0][:140],
                            "author": (c.get("author") or {}).get("login")
                            or (commit_obj.get("author") or {}).get("name")
                            or "",
                            "date": (commit_obj.get("author") or {}).get("date") or "",
                        }
                    )

                raw_files = compare_meta.get("files") or []
                files_changed_since_prev = [
                    f.get("filename", "") for f in (raw_files if isinstance(raw_files, list) else []) if f.get("filename")
                ]

                if pr_files and len(files_changed_since_prev) > max(len(pr_files) * 2, len(pr_files) + 10):
                    delta_mode = "rebased_fallback"
                    fallback_reason = "delta_files_exceed_pr_files"
                else:
                    try:
                        raw_delta_diff = client.compare_commits_diff(repo, prev_sha, head_sha)
                    except Exception:
                        delta_mode = "rebased_fallback"
                        fallback_reason = "compare_diff_error"
                        raw_delta_diff = ""

                    if delta_mode == "incremental":
                        if full_diff and len(raw_delta_diff) > max(int(len(full_diff) * 1.15) + 500, 1000):
                            delta_mode = "rebased_fallback"
                            fallback_reason = "delta_diff_exceeds_pr_diff"
                            commits_since_prev = []
                            files_changed_since_prev = []
                        else:
                            delta_file_meta = [
                                {
                                    "filename": fn,
                                    "backbone_tier": next(
                                        (pf.get("backbone_tier", "standard") for pf in pr_files if pf.get("filename") == fn),
                                        "standard",
                                    ),
                                }
                                for fn in files_changed_since_prev
                            ]
                            incremental_diff, incremental_diff_truncated, _ = smart_truncate_diff(
                                raw_delta_diff, delta_file_meta, max_delta_chars
                            )

    if delta_mode == "rebased_fallback":
        incremental_diff = ""
        incremental_diff_truncated = False

    return {
        "review_round": next_round,
        "prev_head_sha": prev_sha,
        "prev_verdict": prev["verdict"],
        "prev_reviewed_at": prev_reviewed_at,
        "prev_report_path": prev["report_path"],
        "delta_mode": delta_mode,
        "fallback_reason": fallback_reason,
        "roadmap_changed": roadmap_changed,
        "commits_since_prev": commits_since_prev,
        "files_changed_since_prev": files_changed_since_prev,
        "incremental_diff": incremental_diff,
        "incremental_diff_truncated": incremental_diff_truncated,
        "prev_findings": findings_info["findings"],
        "open_finding_ids": findings_info["open_ids"],
        "closed_finding_ids": findings_info["closed_ids"],
        "next_finding_prefix": f"R{next_round}-F",
        "new_issue_comments": new_issue_comments,
        "new_review_comments": new_review_comments,
        "new_reviews": new_reviews,
    }
