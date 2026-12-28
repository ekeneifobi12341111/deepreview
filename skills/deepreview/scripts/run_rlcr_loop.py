#!/usr/bin/env python3
"""Local Heterogeneous RLCR Loop Orchestrator (Worker <-> Reviewer convergence state machine).

Zero third-party dependencies (Python 3 stdlib only). Drives local iterative
development with strict Worker/Reviewer context isolation, Roadmap anchor alignment,
Delta tracking across rounds, Ground Truth verification gating, and deterministic
anti-oscillation / stagnation / anti-gaming circuit breakers.

Examples:
    # Single-step review on current feature branch (for interactive Claude Code / Antigravity Worker)
    python3 skills/deepreview/scripts/run_rlcr_loop.py \\
      --repo-dir . --base-ref main --roadmap docs/roadmap.md \\
      --verify-cmd "python3 -m unittest discover -s tests" \\
      --reviewer-provider openai --single-step

    # Automated closed loop with an external Worker command
    python3 skills/deepreview/scripts/run_rlcr_loop.py \\
      --repo-dir . --base-ref main --roadmap docs/roadmap.md \\
      --verify-cmd "pytest" --reviewer-provider openai \\
      --worker-cmd "claude -p 'Fix findings in {ticket}'" --max-rounds 3
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from pr_data.config import load_repo_config, resolve_repo_profile  # noqa: E402
from rlcr import (  # noqa: E402
    build_escalation_summary,
    build_local_bundle,
    build_repair_ticket,
    capture_workspace_snapshot,
    check_safe_branch,
    compute_diff_hash,
    compute_incremental_local_diff,
    detect_anti_gaming_signals,
    evaluate_convergence_gate,
    run_ground_truth_checks,
    run_rlcr_loop,
)


def main(argv: list[str] | None = None) -> int:
    skill_dir = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(
        description="Run Local Heterogeneous RLCR Loop (Ground Truth -> Delta Review -> Convergence Gates)."
    )
    parser.add_argument("--repo-dir", type=Path, default=Path.cwd(), help="Local Git repository directory")
    parser.add_argument("--base-ref", default="main", help="Base Git ref for full diff (default: main)")
    parser.add_argument("--repo", default=None, help="Optional owner/repo slug override")
    parser.add_argument("--pr-number", type=int, default=0, help="Optional PR number if PR already exists")
    parser.add_argument("--title", default="", help="Optional PR/change title for roadmap relevance matching")
    parser.add_argument("--body", default="", help="Optional PR/change description")
    parser.add_argument("--config", type=Path, default=None, help="Path to repo-profiles.json")
    parser.add_argument(
        "--roadmap",
        action="append",
        default=None,
        help="Optional Roadmap/Spec anchor file path (repeatable)",
    )
    parser.add_argument(
        "--verify-cmd",
        action="append",
        default=None,
        help="Ground-truth verification command (tests/lint/typecheck); repeatable (overrides profile)",
    )
    parser.add_argument(
        "--reviewer-provider",
        choices=("anthropic", "openai", "gemini"),
        default=None,
        help="Heterogeneous Reviewer LLM provider (defaults to profile rlcr.reviewer_provider or 'openai')",
    )
    parser.add_argument("--reviewer-model", default=None, help="Override Reviewer LLM model")
    parser.add_argument("--reviewer-base-url", default=None, help="Custom Reviewer API base URL")
    parser.add_argument("--reviewer-api-key", default=None, help="Reviewer API key (defaults to provider env var)")
    parser.add_argument(
        "--critic-provider",
        choices=("none", "anthropic", "openai", "gemini"),
        default="none",
        help="Optional second-stage Critic provider",
    )
    parser.add_argument("--critic-model", default=None, help="Optional Critic model override")
    parser.add_argument("--critic-policy", choices=("auto", "always", "never"), default="auto")
    parser.add_argument("--max-rounds", type=int, default=None, help="Max RLCR rounds before EscalateHuman (default 3)")
    parser.add_argument(
        "--needs-work-policy",
        choices=("pragmatic", "strict"),
        default=None,
        help="pragmatic (default): converge on needs-work; strict: allow 1 extra fix pass for warnings",
    )
    parser.add_argument(
        "--worker-cmd",
        default=None,
        help="Optional shell command invoked to fix findings ({ticket} / {ticket_json} placeholders supported)",
    )
    parser.add_argument(
        "--single-step",
        action="store_true",
        help="Run a single review/check round and emit a repair ticket for an interactive Worker Agent",
    )
    parser.add_argument(
        "--state-dir",
        type=Path,
        default=None,
        help="Directory to persist RLCR loop state, round reports, and repair tickets",
    )
    parser.add_argument("--output", type=Path, default=None, help="Optional output path for final converged report")
    parser.add_argument("--allow-main", action="store_true", help="Allow running directly on main/master branch")
    parser.add_argument(
        "--strict-anti-gaming",
        action="store_true",
        help="Immediately escalate on high-severity anti-gaming diff signals",
    )
    parser.add_argument("--json", action="store_true", help="Print structured JSON result summary")
    args = parser.parse_args(argv)

    repo_dir = args.repo_dir.resolve()
    config = load_repo_config(args.config)
    profile = resolve_repo_profile(config, args.repo or f"local/{repo_dir.name}")
    rlcr_cfg = profile.get("rlcr") or {}

    state_dir = args.state_dir or (repo_dir / ".deepreview-rlcr")
    reviewer_provider = args.reviewer_provider or rlcr_cfg.get("reviewer_provider") or "openai"
    reviewer_model = args.reviewer_model or rlcr_cfg.get("reviewer_model")
    max_rounds = args.max_rounds if args.max_rounds is not None else int(rlcr_cfg.get("max_rounds") or 3)
    needs_work_policy = args.needs_work_policy or rlcr_cfg.get("needs_work_policy") or "pragmatic"

    try:
        result = run_rlcr_loop(
            repo_dir,
            config=config,
            skill_dir=skill_dir,
            state_dir=state_dir,
            base_ref=args.base_ref,
            repo=args.repo,
            pr_number=args.pr_number,
            title=args.title,
            body=args.body,
            roadmap_refs=args.roadmap,
            verify_commands=args.verify_cmd,
            reviewer_provider=reviewer_provider,
            reviewer_model=reviewer_model,
            reviewer_api_key=args.reviewer_api_key,
            reviewer_base_url=args.reviewer_base_url,
            critic_provider=args.critic_provider,
            critic_model=args.critic_model,
            critic_policy=args.critic_policy,
            max_rounds=max_rounds,
            needs_work_policy=needs_work_policy,
            worker_cmd=args.worker_cmd,
            single_step=args.single_step,
            allow_main=args.allow_main,
            strict_anti_gaming=args.strict_anti_gaming,
            output_report=args.output,
        )
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"[RLCR] status={result['status']} | round={result.get('round')} | reason={result.get('reason', '-')}")
        if result.get("detail"):
            print(f"       {result['detail']}")
        if result.get("final_report"):
            print(f"       Final report: {result['final_report']}")
        if result.get("ticket_path"):
            print(f"       Repair ticket: {result['ticket_path']}")
        if result.get("escalation_path"):
            print(f"       Escalation summary: {result['escalation_path']}")

    return 0 if result["status"] in ("Converged", "ContinueWorker", "WaitingWorkerGroundTruth") else 2


__all__ = [
    "build_escalation_summary",
    "build_local_bundle",
    "build_repair_ticket",
    "capture_workspace_snapshot",
    "check_safe_branch",
    "compute_diff_hash",
    "compute_incremental_local_diff",
    "detect_anti_gaming_signals",
    "evaluate_convergence_gate",
    "main",
    "run_ground_truth_checks",
    "run_rlcr_loop",
]

if __name__ == "__main__":
    raise SystemExit(main())
