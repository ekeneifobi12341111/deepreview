"""Module 1: Roadmap / Design Spec anchor resolution, fingerprinting, and budget trimming.

Supports a 4-level priority lookup chain:
  1. CLI explicit `--roadmap` targets (local files, GitHub URLs, Issue refs, or repo paths)
  2. PR body explicit directives (`Roadmap:`, `Spec:`, `Design:`, `RFC:`)
  3. Repository profile `roadmap_paths` (with optional path/branch routing)
  4. No-anchor fallback (returns None, preserving existing single-PR behavior)
"""

from __future__ import annotations

import hashlib
import re
from pathlib import Path
from typing import Any

from .config import match_glob
from .github_client import GitHubClient

DEFAULT_MAX_ROADMAP_CHARS = 14000

_DIRECTIVE_RE = re.compile(
    r"^\s*(?:[-*]\s*)?(?:\*\*)?(?:roadmap|spec|design(?:\s+doc)?|rfc)(?:\*\*)?\s*[:：]\s*(.+?)\s*$",
    re.IGNORECASE | re.MULTILINE,
)
_MD_LINK_RE = re.compile(r"\[[^\]]*\]\(([^)\s]+)\)")
_GH_BLOB_RE = re.compile(r"https?://github\.com/([\w.-]+/[\w.-]+)/blob/([^/\s]+)/(.+?)(?:[#?].*)?$")
_GH_ISSUE_RE = re.compile(r"https?://github\.com/([\w.-]+/[\w.-]+)/issues/(\d+)(?:[#?].*)?$")
_ISSUE_REF_RE = re.compile(r"^(?:([\w.-]+/[\w.-]+))?#(\d+)$")
_ISSUE_PREFIX_RE = re.compile(r"^issue:(\d+)$", re.IGNORECASE)

_MUST_KEEP_KEYWORDS = (
    "goal",
    "non-goal",
    "non goal",
    "scope",
    "architecture",
    "invariant",
    "constraint",
    "acceptance",
    "criteria",
    "metric",
    "benchmark",
    "eval",
    "hardware",
    "requirement",
    "contract",
    "目标",
    "非目标",
    "架构",
    "约束",
    "不变量",
    "验收",
    "指标",
    "评测",
    "硬件",
    "契约",
    "原则",
    "设计目标",
)

_ACTIVE_PHASE_KEYWORDS = (
    "in progress",
    "in-progress",
    "current",
    "active",
    "wip",
    "进行中",
    "当前阶段",
    "本阶段",
)

_COMPRESSED_PHASE_KEYWORDS = (
    "completed",
    "done",
    "shipped",
    "finished",
    "future",
    "later",
    "backlog",
    "out of scope",
    "archived",
    "已完成",
    "已上线",
    "后续",
    "远期",
    "规划中",
    "历史阶段",
    "[x]",
    "✅",
)

_STOP_TOKENS = {
    "src",
    "lib",
    "app",
    "pkg",
    "internal",
    "tests",
    "test",
    "spec",
    "docs",
    "doc",
    "index",
    "main",
    "init",
    "utils",
    "helper",
    "common",
    "core",
    "base",
    "the",
    "and",
    "for",
    "with",
    "from",
    "add",
    "fix",
    "update",
    "feat",
    "chore",
    "refactor",
    "py",
    "js",
    "ts",
    "md",
    "json",
    "yml",
    "yaml",
    "sql",
}


def compute_roadmap_hash(text: str) -> str:
    """Return a 12-char SHA-256 fingerprint of normalized roadmap text."""
    normalized = text.replace("\r\n", "\n").strip()
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:12]


def extract_roadmap_refs_from_pr_body(body: str) -> list[str]:
    """Extract Roadmap/Spec/Design/RFC references declared in a PR description."""
    refs: list[str] = []
    seen: set[str] = set()
    if not body:
        return refs

    for match in _DIRECTIVE_RE.finditer(body):
        raw_val = match.group(1).strip()
        if not raw_val or raw_val.lower() in {"n/a", "none", "null", "-"}:
            continue

        # Prefer markdown link targets if present on the directive line.
        link_targets = _MD_LINK_RE.findall(raw_val)
        candidates = link_targets if link_targets else re.split(r"[,;]+", raw_val)

        for cand in candidates:
            token = cand.strip().strip("`\"'<>()")
            if not token:
                continue
            # If the token has trailing prose after whitespace, take the first path/URL/issue token.
            if " " in token:
                token = token.split()[0].strip("`\"'<>(),.;")
            if token and token not in seen:
                seen.add(token)
                refs.append(token)
    return refs


def _tokenize_pr_context(pr_title: str, changed_files: list[str]) -> set[str]:
    tokens: set[str] = set()
    for text in [pr_title, *changed_files]:
        for raw in re.split(r"[^a-zA-Z0-9\u4e00-\u9fff]+", text or ""):
            tok = raw.lower().strip()
            if len(tok) >= 3 and tok not in _STOP_TOKENS:
                tokens.add(tok)
            elif len(tok) >= 2 and any("\u4e00" <= ch <= "\u9fff" for ch in tok):
                tokens.add(tok)
    return tokens


def _split_markdown_sections(text: str) -> list[dict[str, Any]]:
    """Split Markdown text into heading-delimited blocks without splitting fenced code."""
    lines = text.replace("\r\n", "\n").splitlines(keepends=True)
    sections: list[dict[str, Any]] = []
    in_fence = False
    current_title = "(Document Header)"
    current_level = 0
    current_lines: list[str] = []

    def flush() -> None:
        content = "".join(current_lines).strip()
        if content:
            sections.append(
                {
                    "idx": len(sections),
                    "level": current_level,
                    "title": current_title,
                    "content": content,
                }
            )

    for line in lines:
        stripped = line.lstrip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            in_fence = not in_fence
            current_lines.append(line)
            continue

        if not in_fence:
            heading = re.match(r"^(#{1,4})\s+(.+?)\s*#*\s*$", stripped)
            if heading:
                flush()
                current_level = len(heading.group(1))
                current_title = heading.group(2).strip()
                current_lines = [line]
                continue

        current_lines.append(line)

    flush()
    return sections


def _compress_section(section: dict[str, Any]) -> str:
    lines = [ln.strip() for ln in section["content"].splitlines() if ln.strip()]
    if not lines:
        return ""
    heading = lines[0]
    summary = ""
    for ln in lines[1:]:
        if ln.startswith(("```", "|", "---")):
            continue
        summary = ln
        break
    if summary:
        if len(summary) > 160:
            summary = summary[:157] + "..."
        return f"{heading}\n> [compressed] {summary}"
    return f"{heading}\n> [compressed]"


def trim_roadmap_content(
    raw_text: str,
    *,
    pr_title: str = "",
    changed_files: list[str] | None = None,
    max_chars: int = DEFAULT_MAX_ROADMAP_CHARS,
) -> tuple[str, bool, list[str]]:
    """Trim roadmap content to `max_chars` using 3-tier priority retention.

    Tier 1 (must-keep): goals/non-goals, architecture invariants, acceptance criteria,
        active milestone, and sections strongly matching PR files/title.
    Tier 2 (relevance): remaining sections ranked by token overlap with PR files/title.
    Tier 3 (compressed): completed/future phases reduced to heading + one-line summary.
    """
    clean = raw_text.replace("\r\n", "\n").strip()
    if len(clean) <= max_chars:
        return clean, False, []

    tokens = _tokenize_pr_context(pr_title, changed_files or [])
    sections = _split_markdown_sections(clean)
    if not sections:
        return clean[:max_chars], True, ["(body)"]

    tier1: list[dict[str, Any]] = []
    tier2: list[tuple[int, int, dict[str, Any]]] = []
    tier3: list[dict[str, Any]] = []

    for sec in sections:
        title_lower = sec["title"].lower()
        body_lower = sec["content"].lower()
        title_hits = sum(1 for tok in tokens if tok in title_lower)
        body_hits = sum(1 for tok in tokens if tok in body_lower)
        score = title_hits * 3 + min(body_hits, 6)
        sec["score"] = score

        is_must = (
            sec["idx"] == 0
            or any(kw in title_lower for kw in _MUST_KEEP_KEYWORDS)
            or any(kw in title_lower for kw in _ACTIVE_PHASE_KEYWORDS)
            or title_hits >= 1
            or score >= 4
        )
        is_compressed = any(kw in title_lower for kw in _COMPRESSED_PHASE_KEYWORDS) and title_hits == 0 and score < 3

        if is_compressed:
            tier3.append(sec)
        elif is_must:
            tier1.append(sec)
        else:
            tier2.append((-score, sec["idx"], sec))

    tier2.sort(key=lambda item: (item[0], item[1]))

    # Reserve space for truncation footer metadata.
    footer_reserve = min(320, max(120, max_chars // 10))
    budget = max(200, max_chars - footer_reserve)

    kept: list[tuple[int, str]] = []
    omitted: list[str] = []
    used = 0

    def try_add(idx: int, title: str, text: str, allow_slice: bool = False) -> bool:
        nonlocal used
        sep = 2 if kept else 0
        if used + sep + len(text) <= budget:
            kept.append((idx, text))
            used += sep + len(text)
            return True
        if allow_slice:
            remaining = budget - used - sep
            if remaining > 300:
                marker = "\n... [section truncated] ..."
                kept.append((idx, text[: remaining - len(marker)].rstrip() + marker))
                used = budget
                omitted.append(f"{title} (partial)")
                return True
        omitted.append(title)
        return False

    for sec in tier1:
        try_add(sec["idx"], sec["title"], sec["content"], allow_slice=True)

    for _, _, sec in tier2:
        try_add(sec["idx"], sec["title"], sec["content"], allow_slice=False)

    for sec in tier3:
        compressed = _compress_section(sec)
        if not try_add(sec["idx"], sec["title"], compressed, allow_slice=False):
            continue

    kept.sort(key=lambda item: item[0])
    body = "\n\n".join(text for _, text in kept)

    if omitted:
        shown = ", ".join(omitted[:12])
        if len(omitted) > 12:
            shown += f" (+{len(omitted) - 12} more)"
        footer = f"\n\n<!-- DeepReview roadmap truncated at {max_chars} chars; omitted sections: {shown} -->"
        if len(body) + len(footer) > max_chars:
            trim_to = max(0, max_chars - len(footer))
            body = body[:trim_to].rstrip()
        body = body + footer
    elif len(body) > max_chars:
        body = body[:max_chars]

    return body, True, omitted


def _fetch_repo_file_with_fallback(
    client: GitHubClient,
    repo: str,
    path: str,
    refs: list[str | None],
) -> dict[str, Any] | None:
    tried: set[str | None] = set()
    for ref in refs:
        if ref in tried:
            continue
        tried.add(ref)
        res = client.get_file_content(repo, path, ref=ref)
        if res and res.get("content", "").strip():
            return res
    return None


def resolve_single_anchor(
    ref: str,
    *,
    client: GitHubClient | None,
    repo: str,
    head_sha: str | None = None,
    base_ref: str | None = None,
    preferred_ref: str | None = None,
    allow_local: bool = False,
) -> dict[str, Any] | None:
    """Resolve a single roadmap/spec anchor from local file, GitHub file, or Issue."""
    raw = (ref or "").strip()
    if not raw:
        return None

    # 1. Local path (strictly restricted to CLI explicit references)
    if allow_local:
        local_path = Path(raw).expanduser()
        if local_path.is_file():
            content = local_path.read_text(encoding="utf-8", errors="replace")
            return {
                "ref": str(raw),
                "kind": "local_file",
                "content": content,
            }

    if client is None:
        return None

    # 2. GitHub Issue URL
    issue_url = _GH_ISSUE_RE.match(raw)
    if issue_url:
        target_repo, num = issue_url.group(1), int(issue_url.group(2))
        issue = client.get_issue(target_repo, num)
        if issue:
            content = f"# Issue #{issue['number']}: {issue['title']}\n\n{issue['body']}"
            return {
                "ref": f"{target_repo}#{issue['number']}",
                "kind": "github_issue",
                "html_url": issue.get("html_url") or raw,
                "content": content,
            }
        return None

    # 3. GitHub Blob URL
    blob_url = _GH_BLOB_RE.match(raw)
    if blob_url:
        target_repo, blob_ref, file_path = blob_url.group(1), blob_url.group(2), blob_url.group(3)
        fetched = _fetch_repo_file_with_fallback(client, target_repo, file_path, [blob_ref])
        if fetched:
            return {
                "ref": f"{target_repo}:{fetched['path']}@{blob_ref}",
                "kind": "github_file",
                "html_url": fetched.get("html_url") or raw,
                "content": fetched["content"],
            }
        return None

    # 4. Issue shorthand (`#42`, `owner/repo#42`, `issue:42`)
    issue_short = _ISSUE_REF_RE.match(raw)
    if issue_short:
        target_repo = issue_short.group(1) or repo
        num = int(issue_short.group(2))
        issue = client.get_issue(target_repo, num)
        if issue:
            content = f"# Issue #{issue['number']}: {issue['title']}\n\n{issue['body']}"
            return {
                "ref": f"{target_repo}#{issue['number']}",
                "kind": "github_issue",
                "html_url": issue.get("html_url") or "",
                "content": content,
            }
        return None

    issue_pref = _ISSUE_PREFIX_RE.match(raw)
    if issue_pref:
        num = int(issue_pref.group(1))
        issue = client.get_issue(repo, num)
        if issue:
            content = f"# Issue #{issue['number']}: {issue['title']}\n\n{issue['body']}"
            return {
                "ref": f"{repo}#{issue['number']}",
                "kind": "github_issue",
                "html_url": issue.get("html_url") or "",
                "content": content,
            }
        return None

    # 5. Repository-relative file path
    if not raw.startswith(("http://", "https://")):
        ref_order: list[str | None] = []
        if preferred_ref == "base":
            ref_order = [base_ref, head_sha, None]
        elif preferred_ref and preferred_ref != "head":
            ref_order = [preferred_ref, head_sha, base_ref]
        else:
            ref_order = [head_sha, base_ref, None]
        fetched = _fetch_repo_file_with_fallback(client, repo, raw, ref_order)
        if fetched:
            return {
                "ref": fetched["path"],
                "kind": "github_file",
                "html_url": fetched.get("html_url") or "",
                "content": fetched["content"],
            }

    return None


def _expand_profile_roadmap_entries(
    roadmap_paths: list[Any],
    changed_files: list[str],
) -> list[tuple[str, str | None, bool]]:
    """Expand string or route-object `roadmap_paths` entries matched against changed files."""
    candidates: list[tuple[str, str | None, bool]] = []
    for entry in roadmap_paths or []:
        if isinstance(entry, str) and entry.strip():
            candidates.append((entry.strip(), None, False))
        elif isinstance(entry, dict):
            path = str(entry.get("path") or "").strip()
            if not path:
                continue
            patterns = entry.get("match") or []
            if patterns and changed_files:
                if not any(match_glob(f, pat) for f in changed_files for pat in patterns):
                    continue
            pref_ref = entry.get("ref")
            candidates.append((path, str(pref_ref) if pref_ref else None, bool(patterns)))
    return candidates


def resolve_roadmap_context(
    *,
    client: GitHubClient | None,
    repo: str,
    pr_title: str,
    pr_body: str,
    head_sha: str | None,
    base_ref: str | None,
    changed_files: list[str],
    profile: dict[str, Any],
    cli_roadmaps: list[str] | None = None,
    max_chars: int | None = None,
) -> dict[str, Any] | None:
    """Resolve Roadmap/Spec anchor using the 4-level priority chain and trim to budget."""
    budget = max_chars if max_chars is not None else int(profile.get("max_roadmap_chars") or DEFAULT_MAX_ROADMAP_CHARS)
    budget = max(500, budget)

    resolved_docs: list[dict[str, Any]] = []
    source_level = ""

    # Level 1: CLI explicit --roadmap
    cli_refs = [r.strip() for r in (cli_roadmaps or []) if r and r.strip()]
    if cli_refs:
        for ref in cli_refs:
            doc = resolve_single_anchor(
                ref,
                client=client,
                repo=repo,
                head_sha=head_sha,
                base_ref=base_ref,
                allow_local=True,
            )
            if doc:
                resolved_docs.append(doc)
        if resolved_docs:
            source_level = "cli"

    # Level 2: PR body explicit directives
    if not resolved_docs:
        body_refs = extract_roadmap_refs_from_pr_body(pr_body)
        for ref in body_refs:
            doc = resolve_single_anchor(
                ref,
                client=client,
                repo=repo,
                head_sha=head_sha,
                base_ref=base_ref,
                allow_local=False,
            )
            if doc:
                resolved_docs.append(doc)
        if resolved_docs:
            source_level = "pr_body"

    # Level 3: Repository config roadmap_paths
    if not resolved_docs:
        cfg_entries = _expand_profile_roadmap_entries(profile.get("roadmap_paths", []), changed_files)
        has_routed = any(is_routed for _, _, is_routed in cfg_entries)
        for path, pref_ref, is_routed in cfg_entries:
            doc = resolve_single_anchor(
                path,
                client=client,
                repo=repo,
                head_sha=head_sha,
                base_ref=base_ref,
                preferred_ref=pref_ref,
                allow_local=False,
            )
            if doc:
                resolved_docs.append(doc)
                if not has_routed and not is_routed:
                    break
        if resolved_docs:
            source_level = "repo_config"

    # Level 4: No-anchor fallback
    if not resolved_docs:
        return None

    if len(resolved_docs) == 1:
        merged_raw = resolved_docs[0]["content"]
    else:
        merged_raw = "\n\n---\n\n".join(
            f"<!-- Anchor: {doc['ref']} -->\n{doc['content'].strip()}" for doc in resolved_docs
        )

    roadmap_hash = compute_roadmap_hash(merged_raw)
    trimmed, truncated, omitted_sections = trim_roadmap_content(
        merged_raw,
        pr_title=pr_title,
        changed_files=changed_files,
        max_chars=budget,
    )
    refs = [doc["ref"] for doc in resolved_docs]
    return {
        "source_level": source_level,
        "roadmap_ref": ", ".join(refs),
        "refs": refs,
        "roadmap_hash": roadmap_hash,
        "raw_chars": len(merged_raw),
        "max_chars": budget,
        "truncated": truncated,
        "omitted_sections": omitted_sections,
        "content": trimmed,
    }
