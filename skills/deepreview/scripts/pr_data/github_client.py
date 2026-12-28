"""Zero-dependency GitHub API client (`gh` CLI + REST fallback) and CI baseline fetcher."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from .ci import deduplicate_checks, is_ci_check, normalize_check

API_ROOT = "https://api.github.com"
API_VERSION = "2022-11-28"


class GitHubClient:
    """Thin GitHub API wrapper preferring `gh` CLI when available."""

    def __init__(self, token: str | None = None, force_rest: bool = False):
        self.token = token or os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
        self.use_gh = (not force_rest) and self._gh_authenticated()

    @staticmethod
    def _gh_authenticated() -> bool:
        if not shutil.which("gh"):
            return False
        proc = subprocess.run(
            ["gh", "auth", "status"],
            capture_output=True,
            text=True,
            check=False,
        )
        return proc.returncode == 0

    def get_json(self, endpoint: str, paginate: bool = False) -> Any:
        if self.use_gh:
            cmd = ["gh", "api", endpoint]
            if paginate:
                cmd.append("--paginate")
            proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
            if proc.returncode != 0:
                raise RuntimeError(f"gh api {endpoint} failed: {proc.stderr.strip()}")
            text = proc.stdout.strip()
            if not text:
                return []
            if paginate:
                # gh api --paginate may emit concatenated JSON arrays
                dec = json.JSONDecoder()
                pos = 0
                merged: list[Any] = []
                while pos < len(text):
                    while pos < len(text) and text[pos].isspace():
                        pos += 1
                    if pos >= len(text):
                        break
                    obj, pos = dec.raw_decode(text, pos)
                    if isinstance(obj, list):
                        merged.extend(obj)
                    else:
                        return obj
                return merged
            return json.loads(text)

        return self._rest_request(endpoint, accept="application/vnd.github+json", paginate=paginate)

    def get_text(self, endpoint: str, accept: str = "application/vnd.github.v3.diff") -> str:
        if self.use_gh:
            cmd = ["gh", "api", endpoint, "-H", f"Accept: {accept}"]
            proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
            if proc.returncode != 0:
                raise RuntimeError(f"gh api {endpoint} failed: {proc.stderr.strip()}")
            return proc.stdout

        return self._rest_request(endpoint, accept=accept, raw=True)

    def _rest_request(
        self,
        endpoint: str,
        accept: str,
        raw: bool = False,
        paginate: bool = False,
    ) -> Any:
        url = endpoint if endpoint.startswith("http") else f"{API_ROOT}/{endpoint.lstrip('/')}"
        headers = {
            "Accept": accept,
            "X-GitHub-Api-Version": API_VERSION,
            "User-Agent": "DeepReview/1.0",
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"

        results: list[Any] = []
        pages = 0
        while url and pages < 10:
            pages += 1
            req = urllib.request.Request(url, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    body = resp.read().decode("utf-8", errors="replace")
                    if raw:
                        return body
                    data = json.loads(body) if body else None
                    if not paginate or not isinstance(data, list):
                        return data
                    results.extend(data)
                    link = resp.headers.get("Link", "")
                    next_match = re.search(r'<([^>]+)>;\s*rel="next"', link)
                    url = next_match.group(1) if next_match else ""
            except urllib.error.HTTPError as exc:
                detail = exc.read().decode("utf-8", errors="replace")[:400]
                raise RuntimeError(f"GitHub API {exc.code} on {endpoint}: {detail}") from exc
        return results


def fetch_commit_checks(client: GitHubClient, repo: str, sha: str) -> list[dict[str, Any]]:
    checks: list[dict[str, Any]] = []
    try:
        cr_resp = client.get_json(f"repos/{repo}/commits/{sha}/check-runs?per_page=100")
        for item in cr_resp.get("check_runs", []) if isinstance(cr_resp, dict) else []:
            checks.append(normalize_check(item, "check_run"))
    except Exception:
        pass

    try:
        st_resp = client.get_json(f"repos/{repo}/commits/{sha}/status?per_page=100")
        for item in st_resp.get("statuses", []) if isinstance(st_resp, dict) else []:
            checks.append(normalize_check(item, "status"))
    except Exception:
        pass

    return deduplicate_checks(checks)


def fetch_base_baseline(
    client: GitHubClient,
    repo: str,
    base_ref: str,
    profile: dict[str, Any],
    commit_limit: int = 15,
) -> dict[str, Any]:
    """Scan recent base-branch commits to compute N/M flaky failure baseline."""
    encoded_ref = urllib.parse.quote(base_ref, safe="")
    commits = client.get_json(f"repos/{repo}/commits?sha={encoded_ref}&per_page={commit_limit}")
    if not isinstance(commits, list):
        commits = []

    counts: dict[str, int] = {}
    commits_with_ci = 0
    scanned: list[str] = []

    for commit in commits[:commit_limit]:
        sha = commit.get("sha")
        if not sha:
            continue
        scanned.append(sha[:8])
        checks = [c for c in fetch_commit_checks(client, repo, sha) if is_ci_check(c, profile)]
        jobs = [c for c in checks if not c["is_build"]]
        if not jobs:
            continue
        failed_keys = [c["job_key"] for c in jobs if c["state"] == "fail"]
        finished = not any(c["state"] == "pending" for c in checks)
        if not finished and not failed_keys:
            continue
        commits_with_ci += 1
        for key in set(failed_keys):
            counts[key] = counts.get(key, 0) + 1

    return {
        "base_ref": base_ref,
        "commits_scanned": len(scanned),
        "commits_with_ci": commits_with_ci,
        "job_failure_counts": counts,
    }
