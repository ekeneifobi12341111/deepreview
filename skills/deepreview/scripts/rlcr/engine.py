"""Module 3 (Mode A): Local Heterogeneous RLCR Loop State Machine Orchestrator.

Strictly isolates Worker Agent context from the stateless read-only Reviewer Agent:
- Worker only receives structured verified repair tickets (open findings + ground truth errors + roadmap).
- Reviewer only receives objective inputs (roadmap anchor + local full/delta diff + previous open findings + ground truth summary).
"""

from __future__ import annotations

import datetime as dt
import json
import os
import subprocess
from pathlib import Path
from typing import Any, Callable

from pr_data.delta import CLOSED_FINDING_STATUSES, extract_section, parse_section7_findings
from run_ci_review import extract_verdict_from_report, generate_review_report
from validate_report import validate_report_text

from .gates import (
    detect_anti_gaming_signals,
    evaluate_convergence_gate,
    run_ground_truth_checks,
)
from .git_ops import (
    build_local_bundle,
    capture_workspace_snapshot,
    check_safe_branch,
    compute_incremental_local_diff,
)


def build_repair_ticket(
    *,
    round_num: int,
    verdict: str,
    findings: list[dict[str, Any]],
    ground_truth: dict[str, Any] | None = None,
    roadmap: dict[str, Any] | None = None,
    anti_gaming_signals: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Generate a strictly-isolated repair ticket for the Worker Agent."""
    open_findings = [
        f for f in findings if f.get("status", "Open") not in CLOSED_FINDING_STATUSES
    ]
    lines = [
        f"# DeepReview RLCR Repair Ticket — Round {round_num}",
        "",
        f"- **Current Verdict**: `{verdict}`",
        f"- **Open Findings to Address**: `{len(open_findings)}`",
    ]
    if roadmap:
        lines.append(
            f"- **Roadmap Anchor**: `{roadmap.get('roadmap_ref')}` (`{roadmap.get('roadmap_hash')}`)"
        )

    if ground_truth and not ground_truth.get("passed", True):
        lines.extend(
            [
                "",
                "## Ground Truth Verification Failed (Fix Before Re-Review)",
                "```text",
                ground_truth.get("summary") or "Verification command failed.",
                "```",
            ]
        )

    if open_findings:
        lines.extend(["", "## Verified Open Findings"])
        for f in open_findings:
            anchors = ", ".join(f"`{a}`" for a in f.get("file_anchors") or []) or "N/A"
            lines.append(
                f"- **{f['id']}** ({f.get('severity_emoji', '')} `{f.get('severity')}` · `{f.get('status')}`): "
                f"{f.get('title') or '(untitled)'} — Anchors: {anchors}"
            )
            if f.get("trigger_summary"):
                lines.append(f"  - Trigger / Detail: {f['trigger_summary']}")

    if anti_gaming_signals:
        lines.extend(["", "## Anti-Gaming Warnings (Do NOT weaken tests or types)"])
        for s in anti_gaming_signals:
            lines.append(f"- `{s['kind']}` @ `{s['file']}`: {s['detail']}")

    return {
        "round": round_num,
        "verdict": verdict,
        "open_findings": open_findings,
        "ground_truth_passed": (ground_truth or {}).get("passed", True),
        "roadmap_ref": (roadmap or {}).get("roadmap_ref"),
        "markdown": "\n".join(lines) + "\n",
    }


def build_escalation_summary(
    *,
    reason: str,
    detail: str,
    history: list[dict[str, Any]],
    latest_findings: list[dict[str, Any]],
) -> str:
    """Bundle divergence reason, round trajectory, and rollback snapshot refs for human decision."""
    lines = [
        "# DeepReview RLCR Loop — Escalated to Human",
        "",
        f"- **Escalation Reason**: `{reason}`",
        f"- **Detail**: {detail}",
        "",
        "## Round Trajectory & Rollback Snapshots",
        "",
        "| Round | Verdict | Open 🔴 | Unresolved 🔴 | Diff Hash | Snapshot Ref (Rollback) |",
        "| :---: | :---: | :---: | :---: | :---: | --- |",
    ]
    for h in history:
        lines.append(
            f"| {h['round']} | `{h['verdict']}` | {h['blocker_count']} | "
            f"{len(h.get('unresolved_blocker_ids') or [])} | `{str(h.get('diff_hash', ''))[:10]}` | "
            f"`{h.get('snapshot_ref', '')[:12]}` |"
        )

    open_findings = [
        f for f in latest_findings if f.get("status", "Open") not in CLOSED_FINDING_STATUSES
    ]
    if open_findings:
        lines.extend(["", "## Remaining Open Findings"])
        for f in open_findings:
            lines.append(
                f"- **{f['id']}** ({f.get('severity_emoji', '')} `{f.get('status')}`): {f.get('title')}"
            )
    return "\n".join(lines) + "\n"


def _invoke_worker_cmd(
    repo_dir: Path,
    worker_cmd: str,
    ticket_md_path: Path,
    ticket_json_path: Path,
    round_num: int,
) -> int:
    cmd = worker_cmd.replace("{ticket}", str(ticket_md_path)).replace(
        "{ticket_json}", str(ticket_json_path)
    )
    env = dict(os.environ)
    env["DEEPREVIEW_TICKET_PATH"] = str(ticket_md_path)
    env["DEEPREVIEW_TICKET_JSON"] = str(ticket_json_path)
    env["DEEPREVIEW_ROUND"] = str(round_num)
    proc = subprocess.run(cmd, cwd=str(repo_dir), shell=True, env=env, check=False)
    return proc.returncode


def run_rlcr_loop(
    repo_dir: Path,
    *,
    config: dict[str, Any],
    skill_dir: Path,
    state_dir: Path,
    base_ref: str = "main",
    repo: str | None = None,
    pr_number: int = 0,
    title: str = "",
    body: str = "",
    roadmap_refs: list[str] | None = None,
    verify_commands: list[str] | None = None,
    reviewer_provider: str = "openai",
    reviewer_model: str | None = None,
    reviewer_api_key: str | None = None,
    reviewer_base_url: str | None = None,
    critic_provider: str = "none",
    critic_model: str | None = None,
    critic_policy: str = "auto",
    max_rounds: int = 3,
    needs_work_policy: str = "pragmatic",
    worker_cmd: str | None = None,
    single_step: bool = False,
    allow_main: bool = False,
    strict_anti_gaming: bool = False,
    output_report: Path | None = None,
    ground_truth_fn: Callable[[Path, list[str]], dict[str, Any]] = run_ground_truth_checks,
    review_fn: Callable[..., dict[str, Any]] | None = None,
    snapshot_fn: Callable[..., dict[str, Any]] = capture_workspace_snapshot,
    incremental_diff_fn: Callable[[Path, str, str], tuple[str, list[str]]] = compute_incremental_local_diff,
) -> dict[str, Any]:
    """Execute the Local Heterogeneous RLCR Loop state machine."""
    branch = check_safe_branch(repo_dir, allow_main=allow_main)
    state_dir.mkdir(parents=True, exist_ok=True)
    state_file = state_dir / "state.json"

    if state_file.is_file():
        loop_state = json.loads(state_file.read_text(encoding="utf-8"))
    else:
        loop_state = {
            "branch": branch,
            "base_ref": base_ref,
            "status": "running",
            "history": [],
            "needs_work_rounds_used": 0,
            "ground_truth_failures": 0,
            "reviewer_calls": 0,
        }

    def save_state() -> None:
        state_file.write_text(json.dumps(loop_state, ensure_ascii=False, indent=2), encoding="utf-8")

    # Resolve repo profile defaults
    from pr_data.config import resolve_repo_profile

    from .git_ops import _infer_repo_slug

    repo_slug = _infer_repo_slug(repo_dir, repo)
    profile = resolve_repo_profile(config, repo_slug)
    rlcr_defaults = profile.get("rlcr") or {}
    effective_verify = (
        list(verify_commands) if verify_commands is not None else list(rlcr_defaults.get("verify_commands") or [])
    )

    max_iterations = 1 if single_step else max(1, max_rounds * 3)
    iterations = 0

    while iterations < max_iterations:
        iterations += 1
        history: list[dict[str, Any]] = loop_state["history"]
        next_round = len(history) + 1

        # 1. Capture workspace snapshot (with rollback stash_ref)
        snapshot = snapshot_fn(repo_dir, base_ref=base_ref, profile=profile)

        # 2. Gate 1: Ground Truth Pre-Gate (NEVER call Reviewer API when tests fail!)
        gt = ground_truth_fn(repo_dir, effective_verify)
        if not gt.get("passed", False):
            loop_state["ground_truth_failures"] = int(loop_state.get("ground_truth_failures", 0)) + 1
            ticket = build_repair_ticket(
                round_num=next_round,
                verdict="ground-truth-failed",
                findings=[],
                ground_truth=gt,
            )
            ticket_md = state_dir / f"round-{next_round}-gt-ticket.md"
            ticket_json = state_dir / f"round-{next_round}-gt-ticket.json"
            ticket_md.write_text(ticket["markdown"], encoding="utf-8")
            ticket_json.write_text(json.dumps(ticket, ensure_ascii=False, indent=2), encoding="utf-8")

            if not worker_cmd or single_step:
                loop_state["status"] = "waiting_worker_ground_truth"
                loop_state["latest_ticket"] = str(ticket_md)
                save_state()
                return {
                    "status": "WaitingWorkerGroundTruth",
                    "round": next_round,
                    "reviewer_calls": loop_state["reviewer_calls"],
                    "ground_truth": gt,
                    "ticket_path": str(ticket_md),
                    "state_path": str(state_file),
                }

            rc = _invoke_worker_cmd(repo_dir, worker_cmd, ticket_md, ticket_json, next_round)
            if rc != 0 or loop_state["ground_truth_failures"] >= max_rounds * 2:
                esc_md = build_escalation_summary(
                    reason="ground_truth_unfixable",
                    detail=f"Ground truth checks failed repeatedly (worker exit={rc}).\n\n{gt.get('summary', '')}",
                    history=history,
                    latest_findings=[],
                )
                esc_path = state_dir / "escalation-summary.md"
                esc_path.write_text(esc_md, encoding="utf-8")
                loop_state["status"] = "escalated"
                loop_state["escalation_reason"] = "ground_truth_unfixable"
                save_state()
                return {
                    "status": "EscalateHuman",
                    "reason": "ground_truth_unfixable",
                    "round": next_round,
                    "reviewer_calls": loop_state["reviewer_calls"],
                    "escalation_path": str(esc_path),
                    "state_path": str(state_file),
                }
            continue

        # 3. Build local PR-compatible bundle (Roadmap + Delta from previous round)
        prev_report_path: str | None = None
        prev_report_text: str | None = None
        prev_snapshot_ref: str | None = None
        if history:
            prev_entry = history[-1]
            prev_report_path = prev_entry.get("report_path")
            if prev_report_path and Path(prev_report_path).is_file():
                prev_report_text = Path(prev_report_path).read_text(encoding="utf-8")
            prev_snapshot_ref = prev_entry.get("snapshot_ref")

        bundle = build_local_bundle(
            repo_dir,
            config=config,
            snapshot=snapshot,
            repo=repo_slug,
            pr_number=pr_number,
            title=title,
            body=body,
            roadmap_refs=roadmap_refs,
            prev_report_text=prev_report_text,
            prev_report_path=prev_report_path,
            prev_snapshot_ref=prev_snapshot_ref,
        )

        # Gate 5: Anti-gaming scan on incremental diff (for round >= 2)
        inc_diff = ""
        if history and prev_snapshot_ref:
            inc_diff, _ = incremental_diff_fn(repo_dir, prev_snapshot_ref, snapshot["snapshot_ref"])
        anti_gaming = detect_anti_gaming_signals(
            inc_diff,
            roadmap_refs=(bundle.get("roadmap") or {}).get("refs") or roadmap_refs,
        )

        # 4. Call stateless read-only Heterogeneous Reviewer
        reviewed_at = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        loop_state["reviewer_calls"] = int(loop_state.get("reviewer_calls", 0)) + 1

        if review_fn is not None:
            review_res = review_fn(
                bundle=bundle,
                reviewed_at=reviewed_at,
                ground_truth_summary=gt.get("summary"),
                anti_gaming_signals=anti_gaming,
                round_num=next_round,
            )
        else:
            review_res = generate_review_report(
                bundle,
                skill_dir=skill_dir,
                reviewed_at=reviewed_at,
                provider=reviewer_provider,
                model=reviewer_model,
                api_key=reviewer_api_key,
                base_url=reviewer_base_url,
                skill_name="deepreview-rlcr",
                critic_provider=critic_provider,
                critic_model=critic_model,
                critic_policy=critic_policy,
                ground_truth_summary=gt.get("summary"),
                anti_gaming_signals=anti_gaming,
            )

        report_text = review_res["report"]
        round_report_path = state_dir / f"round-{next_round}-report.md"
        round_report_path.write_text(report_text, encoding="utf-8")

        validation = validate_report_text(
            report_text,
            str(round_report_path),
            prev_report_text=prev_report_text,
        )
        verdict = validation["meta"].get("verdict") or extract_verdict_from_report(report_text)
        sec7 = extract_section(report_text, 7)
        findings_info = parse_section7_findings(sec7, default_round=next_round)
        curr_findings = findings_info["findings"]

        # 5. Evaluate Convergence & Safety Gates (Gates 2-5)
        gate_decision = evaluate_convergence_gate(
            round_num=next_round,
            max_rounds=max_rounds,
            verdict=verdict,
            needs_work_policy=needs_work_policy,
            needs_work_rounds_used=int(loop_state.get("needs_work_rounds_used", 0)),
            curr_diff_hash=snapshot["diff_hash"],
            curr_findings=curr_findings,
            history=history,
            anti_gaming_signals=anti_gaming,
            strict_anti_gaming=strict_anti_gaming,
        )

        round_record = {
            "round": next_round,
            "head_sha": snapshot["head_sha"],
            "snapshot_ref": snapshot["snapshot_ref"],
            "diff_hash": snapshot["diff_hash"],
            "verdict": verdict,
            "validation_ok": validation["ok"],
            "report_path": str(round_report_path),
            "open_blocker_ids": gate_decision["open_blocker_ids"],
            "unresolved_blocker_ids": gate_decision["unresolved_blocker_ids"],
            "blocker_count": gate_decision["blocker_count"],
            "anti_gaming_count": len(anti_gaming),
            "decision": gate_decision["decision"],
            "reason": gate_decision["reason"],
        }
        history.append(round_record)
        if verdict == "needs-work" and gate_decision["decision"] == "ContinueWorker":
            loop_state["needs_work_rounds_used"] = int(loop_state.get("needs_work_rounds_used", 0)) + 1

        decision = gate_decision["decision"]
        if decision == "Converged":
            final_path = output_report or (state_dir / "final-report.md")
            final_path.parent.mkdir(parents=True, exist_ok=True)
            final_path.write_text(report_text, encoding="utf-8")
            loop_state["status"] = "converged"
            loop_state["final_report"] = str(final_path)
            save_state()
            return {
                "status": "Converged",
                "reason": gate_decision["reason"],
                "detail": gate_decision["detail"],
                "round": next_round,
                "verdict": verdict,
                "reviewer_calls": loop_state["reviewer_calls"],
                "final_report": str(final_path),
                "history": history,
                "state_path": str(state_file),
            }

        if decision == "EscalateHuman":
            esc_md = build_escalation_summary(
                reason=gate_decision["reason"],
                detail=gate_decision["detail"],
                history=history,
                latest_findings=curr_findings,
            )
            esc_path = state_dir / "escalation-summary.md"
            esc_path.write_text(esc_md, encoding="utf-8")
            loop_state["status"] = "escalated"
            loop_state["escalation_reason"] = gate_decision["reason"]
            loop_state["escalation_path"] = str(esc_path)
            save_state()
            return {
                "status": "EscalateHuman",
                "reason": gate_decision["reason"],
                "detail": gate_decision["detail"],
                "round": next_round,
                "verdict": verdict,
                "reviewer_calls": loop_state["reviewer_calls"],
                "escalation_path": str(esc_path),
                "history": history,
                "state_path": str(state_file),
            }

        # ContinueWorker: build isolated repair ticket
        ticket = build_repair_ticket(
            round_num=next_round,
            verdict=verdict,
            findings=curr_findings,
            ground_truth=gt,
            roadmap=bundle.get("roadmap"),
            anti_gaming_signals=anti_gaming,
        )
        ticket_md = state_dir / f"round-{next_round}-ticket.md"
        ticket_json = state_dir / f"round-{next_round}-ticket.json"
        ticket_md.write_text(ticket["markdown"], encoding="utf-8")
        ticket_json.write_text(json.dumps(ticket, ensure_ascii=False, indent=2), encoding="utf-8")
        loop_state["latest_ticket"] = str(ticket_md)

        if not worker_cmd or single_step:
            loop_state["status"] = "waiting_worker"
            save_state()
            return {
                "status": "ContinueWorker",
                "reason": gate_decision["reason"],
                "detail": gate_decision["detail"],
                "round": next_round,
                "verdict": verdict,
                "reviewer_calls": loop_state["reviewer_calls"],
                "ticket_path": str(ticket_md),
                "report_path": str(round_report_path),
                "history": history,
                "state_path": str(state_file),
            }

        save_state()
        rc = _invoke_worker_cmd(repo_dir, worker_cmd, ticket_md, ticket_json, next_round)
        if rc != 0:
            esc_md = build_escalation_summary(
                reason="worker_command_failed",
                detail=f"Worker command exited with code {rc} after Round {next_round}.",
                history=history,
                latest_findings=curr_findings,
            )
            esc_path = state_dir / "escalation-summary.md"
            esc_path.write_text(esc_md, encoding="utf-8")
            loop_state["status"] = "escalated"
            loop_state["escalation_reason"] = "worker_command_failed"
            save_state()
            return {
                "status": "EscalateHuman",
                "reason": "worker_command_failed",
                "round": next_round,
                "reviewer_calls": loop_state["reviewer_calls"],
                "escalation_path": str(esc_path),
                "history": history,
                "state_path": str(state_file),
            }

    save_state()
    return {
        "status": "EscalateHuman",
        "reason": "iteration_cap_reached",
        "round": len(loop_state["history"]),
        "reviewer_calls": loop_state["reviewer_calls"],
        "history": loop_state["history"],
        "state_path": str(state_file),
    }
