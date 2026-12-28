#!/usr/bin/env python3
"""Headless AI Review runner for GitHub Actions / CLI automation.

Reads a PR JSON bundle produced by `fetch_pr_data.py`, composes the DeepReview
SKILL instructions + universal rules + matched domain rule packs, calls a
configured LLM provider (`anthropic`, `openai`, or `gemini`) over HTTPS using
Python stdlib only, ensures valid YAML Front Matter, validates the output, and
writes the final Markdown report.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from validate_report import parse_front_matter, validate_report_text

DEFAULT_MODELS = {
    "anthropic": "claude-sonnet-4-20250514",
    "openai": "gpt-4.1",
    "gemini": "gemini-2.5-pro",
}


def load_skill_context(skill_dir: Path, domains: list[str]) -> str:
    parts: list[str] = []
    skill_md = skill_dir / "SKILL.md"
    if skill_md.is_file():
        parts.append(skill_md.read_text(encoding="utf-8"))

    universal = skill_dir / "references" / "universal-review-rules.md"
    if universal.is_file():
        parts.append("\n\n---\n\n" + universal.read_text(encoding="utf-8"))

    for domain in domains:
        if domain == "general":
            continue
        domain_file = skill_dir / "references" / "domains" / f"{domain}.md"
        if domain_file.is_file():
            parts.append("\n\n---\n\n" + domain_file.read_text(encoding="utf-8"))

    return "\n".join(parts)


def build_user_prompt(bundle: dict[str, Any], reviewed_at: str) -> str:
    pr = bundle["pr"]
    profile = bundle.get("profile", {})
    domains = profile.get("resolved_domains", ["general"])
    ci_summary = bundle.get("ci_summary") or {}
    ci_status = ci_summary.get("status", "not-started")

    compact_files = [
        {
            "filename": f["filename"],
            "status": f.get("status"),
            "additions": f.get("additions"),
            "deletions": f.get("deletions"),
            "backbone_tier": f.get("backbone_tier"),
        }
        for f in bundle.get("files", [])
    ]

    prompt_payload = {
        "repo": bundle["repo"],
        "pr_number": bundle["pr_number"],
        "reviewed_at": reviewed_at,
        "domains": domains,
        "ci_status": ci_status,
        "pr": pr,
        "tier_summary": bundle.get("tier_summary", {}),
        "files": compact_files,
        "ci_summary": ci_summary,
        "reviews": bundle.get("reviews", [])[-15:],
        "issue_comments": bundle.get("issue_comments", [])[-20:],
        "review_comments": bundle.get("review_comments", [])[-30:],
    }

    return (
        "请严格遵循 DeepReview Skill 规范，基于下面的 PR 元数据、CI 基线和 Diff，"
        "生成一份完整的中文 Review 报告（必须直接以 `---` 开头的 YAML Front Matter 开始，"
        "不要包裹在额外 Markdown 代码块中）。\n\n"
        f"强制 Front Matter 字段值：\n"
        f"- pr: {bundle['pr_number']}\n"
        f"- repo: {bundle['repo']}\n"
        f"- head_sha: {pr['head']['sha']}\n"
        f"- reviewed_at: {reviewed_at}\n"
        f"- skill: deepreview-ci\n"
        f"- domain: {','.join(domains)}\n"
        f"- ci_status: {ci_status}\n\n"
        "### PR 元数据、讨论与 CI 基线 (JSON)\n"
        "```json\n"
        + json.dumps(prompt_payload, ensure_ascii=False, indent=2)
        + "\n```\n\n"
        "### PR Unified Diff\n"
        "```diff\n"
        + (bundle.get("diff") or "")
        + "\n```\n"
    )


def strip_outer_markdown_fence(text: str) -> str:
    cleaned = text.strip()
    match = re.match(r"^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$", cleaned)
    return match.group(1).strip() if match else cleaned


def ensure_canonical_front_matter(
    report_text: str,
    bundle: dict[str, Any],
    reviewed_at: str,
    skill_name: str = "deepreview-ci",
) -> str:
    """Ensure required Front Matter fields match exact PR metadata."""
    cleaned = strip_outer_markdown_fence(report_text)
    meta, body = parse_front_matter(cleaned)

    verdict = meta.get("verdict", "").strip().lower()
    if verdict not in {"block", "needs-work", "lgtm"}:
        verdict_match = re.search(r"\b(BLOCK|NEEDS[ -]WORK|LGTM)\b", body, re.IGNORECASE)
        if verdict_match:
            tok = verdict_match.group(1).upper().replace(" ", "-")
            verdict = {"BLOCK": "block", "NEEDS-WORK": "needs-work", "LGTM": "lgtm"}[tok]
        else:
            verdict = "needs-work"

    domains = bundle.get("profile", {}).get("resolved_domains", ["general"])
    ci_status = (bundle.get("ci_summary") or {}).get("status", "not-started")

    front_lines = [
        "---",
        f"pr: {bundle['pr_number']}",
        f"repo: {bundle['repo']}",
        f"head_sha: {bundle['pr']['head']['sha']}",
        f"verdict: {verdict}",
        f"reviewed_at: {reviewed_at}",
        f"skill: {meta.get('skill') or skill_name}",
        f"domain: {','.join(domains)}",
        f"ci_status: {ci_status}",
        "---",
        "",
    ]
    return "\n".join(front_lines) + body.lstrip("\r\n") + "\n"


def _http_post_json(url: str, payload: dict[str, Any], headers: dict[str, str], timeout: int = 180) -> dict[str, Any]:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", **headers},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:800]
        raise RuntimeError(f"LLM API HTTP {exc.code}: {detail}") from exc


def call_llm(
    provider: str,
    model: str,
    system_prompt: str,
    user_prompt: str,
    *,
    api_key: str,
    base_url: str | None = None,
    max_tokens: int = 8192,
) -> str:
    if provider == "anthropic":
        url = (base_url or "https://api.anthropic.com").rstrip("/") + "/v1/messages"
        resp = _http_post_json(
            url,
            {
                "model": model,
                "max_tokens": max_tokens,
                "system": system_prompt,
                "messages": [{"role": "user", "content": user_prompt}],
            },
            {
                "x-api-key": api_key,
                "anthropic-version": "2023-06-01",
            },
        )
        blocks = resp.get("content", [])
        return "".join(b.get("text", "") for b in blocks if b.get("type") == "text")

    if provider == "openai":
        url = (base_url or "https://api.openai.com/v1").rstrip("/") + "/chat/completions"
        resp = _http_post_json(
            url,
            {
                "model": model,
                "max_tokens": max_tokens,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
            },
            {"Authorization": f"Bearer {api_key}"},
        )
        choices = resp.get("choices", [])
        return choices[0]["message"]["content"] if choices else ""

    if provider == "gemini":
        root = (base_url or "https://generativelanguage.googleapis.com/v1beta").rstrip("/")
        url = f"{root}/models/{model}:generateContent?key={api_key}"
        resp = _http_post_json(
            url,
            {
                "system_instruction": {"parts": [{"text": system_prompt}]},
                "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
                "generationConfig": {"maxOutputTokens": max_tokens},
            },
            {},
        )
        candidates = resp.get("candidates", [])
        if not candidates:
            return ""
        parts = candidates[0].get("content", {}).get("parts", [])
        return "".join(p.get("text", "") for p in parts)

    raise ValueError(f"Unsupported provider '{provider}'. Use anthropic, openai, or gemini.")


def resolve_api_key(provider: str, cli_key: str | None) -> str:
    if cli_key:
        return cli_key
    env_map = {
        "anthropic": ("ANTHROPIC_API_KEY", "LLM_API_KEY"),
        "openai": ("OPENAI_API_KEY", "LLM_API_KEY"),
        "gemini": ("GEMINI_API_KEY", "GOOGLE_API_KEY", "LLM_API_KEY"),
    }
    for env_name in env_map.get(provider, ("LLM_API_KEY",)):
        val = os.environ.get(env_name)
        if val:
            return val
    raise RuntimeError(
        f"Missing API key for provider '{provider}'. Set one of {env_map.get(provider)} or pass --api-key."
    )


def main(argv: list[str] | None = None) -> int:
    skill_dir = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description="Run headless DeepReview LLM generation for CI automation.")
    parser.add_argument("pr_json", type=Path, help="Path to JSON bundle produced by fetch_pr_data.py")
    parser.add_argument("--output", type=Path, required=True, help="Output Markdown report path")
    parser.add_argument("--provider", choices=("anthropic", "openai", "gemini"), default="anthropic")
    parser.add_argument("--model", default=None, help="Override LLM model name")
    parser.add_argument("--base-url", default=os.environ.get("LLM_BASE_URL"), help="Custom API base URL")
    parser.add_argument("--api-key", default=None, help="API key (defaults to provider env var)")
    parser.add_argument("--max-tokens", type=int, default=8192)
    parser.add_argument("--dry-run-prompt", type=Path, default=None, help="Write composed prompt to file and exit")
    args = parser.parse_args(argv)

    bundle = json.loads(args.pr_json.read_text(encoding="utf-8"))
    domains = bundle.get("profile", {}).get("resolved_domains", ["general"])
    reviewed_at = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    system_prompt = load_skill_context(skill_dir, domains)
    user_prompt = build_user_prompt(bundle, reviewed_at)

    if args.dry_run_prompt:
        args.dry_run_prompt.parent.mkdir(parents=True, exist_ok=True)
        args.dry_run_prompt.write_text(
            f"# SYSTEM PROMPT\n\n{system_prompt}\n\n# USER PROMPT\n\n{user_prompt}",
            encoding="utf-8",
        )
        print(f"Wrote dry-run prompt to {args.dry_run_prompt}")
        return 0

    model = args.model or os.environ.get("LLM_MODEL") or DEFAULT_MODELS[args.provider]
    api_key = resolve_api_key(args.provider, args.api_key)

    raw_report = call_llm(
        args.provider,
        model,
        system_prompt,
        user_prompt,
        api_key=api_key,
        base_url=args.base_url,
        max_tokens=args.max_tokens,
    )
    final_report = ensure_canonical_front_matter(raw_report, bundle, reviewed_at)

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(final_report, encoding="utf-8")

    validation = validate_report_text(final_report, str(args.output))
    if not validation["ok"]:
        print("Warning: Generated report has validation errors:", file=sys.stderr)
        for err in validation["errors"]:
            print(f"  ERROR: {err}", file=sys.stderr)
        return 1

    print(f"Generated and validated report: {args.output} ({validation['meta'].get('verdict')})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
