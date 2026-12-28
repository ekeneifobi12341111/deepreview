"""Modular helpers for DeepReview's Local Heterogeneous RLCR Loop (`run_rlcr_loop.py`)."""

from .engine import build_escalation_summary, build_repair_ticket, run_rlcr_loop
from .gates import (
    detect_anti_gaming_signals,
    evaluate_convergence_gate,
    run_ground_truth_checks,
    summarize_round_blockers,
)
from .git_ops import (
    PROTECTED_BRANCHES,
    build_local_bundle,
    capture_workspace_snapshot,
    check_safe_branch,
    compute_diff_hash,
    compute_incremental_local_diff,
    get_current_branch,
)

__all__ = [
    "PROTECTED_BRANCHES",
    "build_escalation_summary",
    "build_local_bundle",
    "build_repair_ticket",
    "capture_workspace_snapshot",
    "check_safe_branch",
    "compute_diff_hash",
    "compute_incremental_local_diff",
    "detect_anti_gaming_signals",
    "evaluate_convergence_gate",
    "get_current_branch",
    "run_ground_truth_checks",
    "run_rlcr_loop",
    "summarize_round_blockers",
]
