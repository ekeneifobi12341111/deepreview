"""Modular helpers for DeepReview's `fetch_pr_data.py` CLI."""

from .ci import (
    CHECK_OK_CONCLUSIONS,
    STATUS_MAP,
    deduplicate_checks,
    is_aux_check,
    is_ci_check,
    normalize_check,
    select_ci_checks,
    summarize_ci,
)
from .config import (
    classify_backbone_tier,
    infer_domains,
    load_repo_config,
    match_glob,
    parse_pr_target,
    resolve_repo_profile,
)
from .diff import LOCKFILE_PATTERNS, is_lock_or_generated, smart_truncate_diff
from .github_client import (
    API_ROOT,
    API_VERSION,
    GitHubClient,
    fetch_base_baseline,
    fetch_commit_checks,
)

__all__ = [
    "API_ROOT",
    "API_VERSION",
    "CHECK_OK_CONCLUSIONS",
    "GitHubClient",
    "LOCKFILE_PATTERNS",
    "STATUS_MAP",
    "classify_backbone_tier",
    "deduplicate_checks",
    "fetch_base_baseline",
    "fetch_commit_checks",
    "infer_domains",
    "is_aux_check",
    "is_ci_check",
    "is_lock_or_generated",
    "load_repo_config",
    "match_glob",
    "normalize_check",
    "parse_pr_target",
    "resolve_repo_profile",
    "select_ci_checks",
    "smart_truncate_diff",
    "summarize_ci",
]
