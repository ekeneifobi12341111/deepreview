"""Zero-dependency GitHub API client (`gh` CLI + REST fallback) and CI baseline fetcher."""

from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from .ci import deduplicate_checks, normalize_check, select_ci_checks

API_ROOT = "https://api.github.com"
API_VERSION = "2022-11-28"


class GitHubAPIError(RuntimeError):
    """GitHub API error carrying optional HTTP status code."""

    def __init__(self, message: str, status_code: int | None = None):
        super().__init__(message)
        self.status_code = status_code


def _extract_gh_http_status(stderr: str) -> int | None:
    match = re.search(r"\bHTTP\s+(\d{3})\b", stderr or "")
    if match:
        return int(match.group(1))
    if "404" in (stderr or "") and "Not Found" in (stderr or ""):
        return 404
    return None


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
                stderr = proc.stderr.strip()
                raise GitHubAPIError(
                    f"gh api {endpoint} failed: {stderr}",
                    status_code=_extract_gh_http_status(stderr),
                )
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
                stderr = proc.stderr.strip()
                raise GitHubAPIError(
                    f"gh api {endpoint} failed: {stderr}",
                    status_code=_extract_gh_http_status(stderr),
                )
            return proc.stdout

        return self._rest_request(endpoint, accept=accept, raw=True)

    def get_file_content(
        self,
        repo: str,
        path: str,
        ref: str | None = None,
    ) -> dict[str, Any] | None:
        """Fetch a single repository file via GitHub Contents API. Returns None on 404."""
        clean_path = "/".join(urllib.parse.quote(seg, safe="") for seg in path.lstrip("/").split("/") if seg)
        endpoint = f"repos/{repo}/contents/{clean_path}"
        if ref:
            endpoint += f"?ref={urllib.parse.quote(ref, safe='')}"
        try:
            payload = self.get_json(endpoint)
        except GitHubAPIError as exc:
            if exc.status_code == 404:
                return None
            raise
        if not isinstance(payload, dict) or payload.get("type") not in (None, "file"):
            return None
        encoding = payload.get("encoding", "")
        raw_content = payload.get("content", "")
        if encoding == "base64" and isinstance(raw_content, str):
            text = base64.b64decode(raw_content).decode("utf-8", errors="replace")
        elif isinstance(raw_content, str):
            text = raw_content
        else:
            text = ""
        return {
            "path": payload.get("path") or path.lstrip("/"),
            "sha": payload.get("sha") or "",
            "html_url": payload.get("html_url") or "",
            "ref": ref or "",
            "content": text,
        }

    def get_issue(self, repo: str, issue_number: int) -> dict[str, Any] | None:
        """Fetch a GitHub issue (e.g. RFC / Design Spec issue). Returns None on 404."""
        try:
            payload = self.get_json(f"repos/{repo}/issues/{issue_number}")
        except GitHubAPIError as exc:
            if exc.status_code == 404:
                return None
            raise
        if not isinstance(payload, dict):
            return None
        return {
            "number": payload.get("number", issue_number),
            "title": payload.get("title") or "",
            "body": payload.get("body") or "",
            "state": payload.get("state") or "",
            "html_url": payload.get("html_url") or "",
            "updated_at": payload.get("updated_at") or "",
        }

    def compare_commits(self, repo: str, base_sha: str, head_sha: str) -> dict[str, Any]:
        """Call GitHub Compare API for metadata, commit list, and changed files."""
        b = urllib.parse.quote(base_sha, safe="")
        h = urllib.parse.quote(head_sha, safe="")
        data = self.get_json(f"repos/{repo}/compare/{b}...{h}")
        return data if isinstance(data, dict) else {}

    def compare_commits_diff(self, repo: str, base_sha: str, head_sha: str) -> str:
        """Call GitHub Compare API for the unified diff between two commits."""
        b = urllib.parse.quote(base_sha, safe="")
        h = urllib.parse.quote(head_sha, safe="")
        return self.get_text(f"repos/{repo}/compare/{b}...{h}", accept="application/vnd.github.v3.diff")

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
                raise GitHubAPIError(
                    f"GitHub API {exc.code} on {endpoint}: {detail}",
                    status_code=exc.code,
                ) from exc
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
        checks = select_ci_checks(fetch_commit_checks(client, repo, sha), profile)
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
