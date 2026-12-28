"""PR target parsing, repo profile resolution, risk tiering, and domain inference."""

from __future__ import annotations

import fnmatch
import json
import re
from pathlib import Path
from typing import Any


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
    default_path = Path(__file__).resolve().parents[4] / "config" / "repo-profiles.json"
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
        "default_max_roadmap_chars": 14000,
        "default_rlcr": {
            "verify_commands": [],
            "reviewer_provider": "openai",
            "reviewer_model": None,
            "critic_provider": "none",
            "critic_model": None,
            "critic_policy": "auto",
            "max_rounds": 3,
            "needs_work_policy": "pragmatic",
        },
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
    profile.setdefault("roadmap_paths", [])
    profile.setdefault("max_roadmap_chars", config.get("default_max_roadmap_chars", 14000))

    default_rlcr = dict(config.get("default_rlcr") or {})
    default_rlcr.setdefault("verify_commands", [])
    default_rlcr.setdefault("reviewer_provider", "openai")
    default_rlcr.setdefault("reviewer_model", None)
    default_rlcr.setdefault("critic_provider", "none")
    default_rlcr.setdefault("critic_model", None)
    default_rlcr.setdefault("critic_policy", "auto")
    default_rlcr.setdefault("max_rounds", 3)
    default_rlcr.setdefault("needs_work_policy", "pragmatic")
    merged_rlcr = dict(default_rlcr)
    if isinstance(repo_cfg.get("rlcr"), dict):
        merged_rlcr.update(repo_cfg["rlcr"])
    profile["rlcr"] = merged_rlcr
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
