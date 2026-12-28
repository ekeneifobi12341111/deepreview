"""Buildkite & GitHub Actions check normalization and flaky failure classification."""

from __future__ import annotations

import re
from typing import Any

STATUS_MAP = {
    "success": "pass",
    "failure": "fail",
    "error": "fail",
    "pending": "pending",
    "expected": "pending",
}

CHECK_OK_CONCLUSIONS = {"success", "neutral", "skipped"}


def normalize_check(raw: dict[str, Any], source_kind: str) -> dict[str, Any]:
    """Normalize GitHub StatusContext and CheckRun into a unified Buildkite-aware shape.

    Buildkite contexts look like `buildkite/<pipeline>[/pr]/<job>`. Dropping the
    `/pr` segment aligns PR job keys with base-branch job keys for flaky detection.
    """
    if source_kind == "status":
        name = raw.get("context") or ""
        state = STATUS_MAP.get((raw.get("state") or "").lower(), "pending")
        desc = raw.get("description") or ""
        url = raw.get("target_url") or ""
        at = raw.get("updated_at") or raw.get("created_at") or ""
    else:
        name = raw.get("name") or ""
        status = (raw.get("status") or "").lower()
        conclusion = (raw.get("conclusion") or "").lower()
        done = status == "completed"
        if not done:
            state = "pending"
        elif conclusion == "success":
            state = "pass"
        elif conclusion in CHECK_OK_CONCLUSIONS:
            state = "skip"
        else:
            state = "fail"
        desc = conclusion if done else status
        url = raw.get("details_url") or raw.get("html_url") or ""
        at = raw.get("completed_at") or raw.get("started_at") or ""

    check: dict[str, Any] = {
        "name": name,
        "state": state,
        "desc": desc,
        "url": url,
        "at": at,
        "kind": source_kind,
        "is_build": False,
        "pipeline": None,
        "job": name,
        "job_key": name,
        "label": name,
    }

    bk_match = re.match(r"^buildkite/([^/]+)(?:/(.*))?$", name)
    if bk_match:
        pipeline = bk_match.group(1)
        job = re.sub(r"^pr(?:/|$)", "", bk_match.group(2) or "")
        check["pipeline"] = pipeline
        check["job"] = job
        check["is_build"] = not bool(job)
        check["job_key"] = f"{pipeline}/{job}"
        check["label"] = f"{pipeline} build" if check["is_build"] else job

    return check


def deduplicate_checks(checks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_name: dict[str, dict[str, Any]] = {}
    for item in checks:
        name = item.get("name")
        if not name:
            continue
        prev = by_name.get(name)
        if prev is None or (item.get("at") or "") >= (prev.get("at") or ""):
            by_name[name] = item
    return list(by_name.values())


def is_ci_check(check: dict[str, Any], profile: dict[str, Any]) -> bool:
    prefix = profile.get("ci_prefix")
    if not prefix:
        return True
    if not check["name"].startswith(prefix):
        return False
    main_pipeline = profile.get("main_pipeline")
    return not main_pipeline or check.get("pipeline") == main_pipeline


def is_aux_check(check: dict[str, Any], profile: dict[str, Any]) -> bool:
    prefix = profile.get("ci_prefix")
    return bool(prefix) and check["name"].startswith(prefix) and not is_ci_check(check, profile)


def select_ci_checks(checks: list[dict[str, Any]], profile: dict[str, Any]) -> list[dict[str, Any]]:
    prefix = profile.get("ci_prefix")
    if not prefix:
        return list(checks)
    has_prefix = any(chk["name"].startswith(prefix) for chk in checks)
    if has_prefix or profile.get("strict_ci_prefix"):
        return [chk for chk in checks if is_ci_check(chk, profile)]
    return list(checks)


def summarize_ci(
    checks: list[dict[str, Any]],
    profile: dict[str, Any],
    base_baseline: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Classify checks into gating CI, auxiliary pipelines, and flaky vs unique failures."""
    builds: list[dict[str, Any]] = []
    failed: list[dict[str, Any]] = []
    running: list[dict[str, Any]] = []
    aux: list[dict[str, Any]] = []
    other_failed: list[dict[str, Any]] = []
    other_running: list[dict[str, Any]] = []
    passed_count = 0
    other_passed = 0

    for chk in checks:
        if is_aux_check(chk, profile):
            aux.append(chk)
            continue
        if not is_ci_check(chk, profile):
            if chk["state"] == "pass":
                other_passed += 1
            elif chk["state"] == "fail":
                other_failed.append(chk)
            elif chk["state"] == "pending":
                other_running.append(chk)
            continue

        if chk["is_build"]:
            builds.append(chk)
        elif chk["state"] == "fail":
            failed.append(chk)
        elif chk["state"] == "pending":
            running.append(chk)
        elif chk["state"] == "pass":
            passed_count += 1

    fallback = False
    has_prefix_checks = bool(builds or passed_count or failed or running or aux)
    has_other_checks = bool(other_passed or other_failed or other_running)
    if profile.get("ci_prefix") and not has_prefix_checks and has_other_checks and not profile.get("strict_ci_prefix"):
        fallback = True
        passed_count = other_passed
        failed = other_failed
        running = other_running
        other_passed = 0
        other_failed = []
        other_running = []

    any_ci = bool(builds or passed_count or failed or running)
    if not any_ci:
        ci_state = "not-started"
    elif running or any(b["state"] == "pending" for b in builds):
        ci_state = "running"
    elif failed or any(b["state"] == "fail" for b in builds):
        ci_state = "failed"
    else:
        ci_state = "passed"

    base_counts = (base_baseline or {}).get("job_failure_counts", {})
    base_total = (base_baseline or {}).get("commits_with_ci", 0)
    to_look_at: list[dict[str, Any]] = []
    likely_unrelated: list[dict[str, Any]] = []

    for chk in sorted(failed, key=lambda c: c["label"]):
        base_fails = base_counts.get(chk["job_key"], 0)
        entry = {
            "name": chk["name"],
            "label": chk["label"],
            "job_key": chk["job_key"],
            "url": chk["url"],
            "base_failures": base_fails,
            "base_total": base_total,
            "evidence": f"{base_fails}/{base_total} on base" if base_fails else None,
        }
        if base_fails > 0:
            likely_unrelated.append(entry)
        else:
            to_look_at.append(entry)

    overall_status = ci_state
    if ci_state == "failed":
        if to_look_at:
            overall_status = "failed-to-look-at"
        elif likely_unrelated:
            overall_status = "failed-likely-unrelated"
        else:
            overall_status = "failed-to-look-at"

    return {
        "state": ci_state,
        "status": overall_status,
        "fallback": fallback,
        "passed": passed_count,
        "failed_count": len(failed),
        "running_count": len(running),
        "builds": builds,
        "to_look_at": to_look_at,
        "likely_unrelated": likely_unrelated,
        "running": sorted(running, key=lambda c: c["label"]),
        "aux": aux,
        "other": {
            "passed": other_passed,
            "failed": other_failed,
            "running": other_running,
        },
        "baseline": base_baseline,
    }
