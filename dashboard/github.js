/* DeepReview Dashboard — GitHub GraphQL & REST API Client */

import { normalizeChecks, safeUrl, selectCiChecks, summarizeCi } from "./core.js";

const API_ROOT = "https://api.github.com";
const API_VERSION = "2022-11-28";

const CONTEXT_FIELDS = `
  __typename
  ... on StatusContext { context state description targetUrl createdAt }
  ... on CheckRun { name status conclusion detailsUrl startedAt checkSuite { app { slug } } }
`;

const PR_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $baseRef: String!, $headRef: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $baseRef) { compare(headRef: $headRef) { aheadBy behindBy } }
    pullRequest(number: $number) {
      id number title url state isDraft updatedAt
      author { login }
      baseRefName headRefOid
      mergeable mergeStateStatus reviewDecision
      viewerCanUpdateBranch
      autoMergeRequest { enabledAt }
      additions deletions changedFiles
      labels(first: 40) { nodes { name color } }
      latestOpinionatedReviews(first: 20) { nodes { state author { login } } }
      comments(last: 6) { nodes { author { login } bodyText createdAt url } }
      commits(last: 1) { nodes { commit {
        oid committedDate
        statusCheckRollup { state contexts(first: 100) {
          totalCount
          statusContextCountsByState { state count }
          checkRunCountsByState { state count }
          pageInfo { hasNextPage endCursor }
          nodes { ${CONTEXT_FIELDS} }
        } }
      } } }
    }
  }
}`;

const CONTEXTS_QUERY = `
query($owner: String!, $name: String!, $oid: GitObjectID!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) { ... on Commit { statusCheckRollup { contexts(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { ${CONTEXT_FIELDS} }
    } } } }
  }
}`;

const BASE_HISTORY_QUERY = `
query($owner: String!, $name: String!, $ref: String!, $count: Int!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) { target { ... on Commit { history(first: $count) {
      nodes { oid statusCheckRollup { state } }
    } } } }
  }
}`;

const SEARCH_QUERY = `
query($query: String!) {
  search(type: ISSUE, first: 30, query: $query) {
    issueCount
    nodes { ... on PullRequest {
      number title isDraft updatedAt url
      author { login }
      reviewDecision
      repository { nameWithOwner }
      labels(first: 8) { nodes { name color } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    } }
  }
}`;

function encodePath(path) {
  return String(path || "").split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

export class GitHubApi {
  constructor({ getToken, onUnauthorized, onRateUpdate }) {
    this.getToken = getToken;
    this.onUnauthorized = onUnauthorized;
    this.onRateUpdate = onRateUpdate;
  }

  headers(extra = {}) {
    return {
      Authorization: `Bearer ${this.getToken()}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": API_VERSION,
      ...extra,
    };
  }

  async rest(method, path, body = null, { raw = false } = {}) {
    const extra = {};
    if (raw) extra.Accept = "application/vnd.github.raw+json";
    if (body) extra["Content-Type"] = "application/json";

    const response = await fetch(`${API_ROOT}${path}`, {
      method,
      headers: this.headers(extra),
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401) {
      this.onUnauthorized?.("GitHub 拒绝了当前 Token，请重新登录。");
      throw new Error("Unauthorized (401)");
    }
    const text = await response.text();
    if (raw && response.ok) return text;

    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* plain text error */
    }
    if (!response.ok) {
      throw new Error(json?.message || `${response.status} ${response.statusText}`);
    }
    return json;
  }

  async gql(query, variables = {}, { strict = false } = {}) {
    const response = await fetch(`${API_ROOT}/graphql`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ query, variables }),
    });
    const remaining = response.headers.get("x-ratelimit-remaining");
    if (remaining !== null) {
      this.onRateUpdate?.({
        remaining: Number(remaining),
        limit: Number(response.headers.get("x-ratelimit-limit")),
        reset: Number(response.headers.get("x-ratelimit-reset")) * 1000,
      });
    }
    if (response.status === 401) {
      this.onUnauthorized?.("GitHub 拒绝了当前 Token，请重新登录。");
      throw new Error("Unauthorized (401)");
    }
    const json = await response.json().catch(() => null);
    if (!response.ok || !json?.data || (strict && json.errors?.length)) {
      throw new Error(json?.errors?.[0]?.message || json?.message || `${response.status} ${response.statusText}`);
    }
    return json.data;
  }

  async verifyUser() {
    return this.rest("GET", "/user");
  }

  async fetchContexts(owner, name, oid, cursor = null) {
    const nodes = [];
    for (let page = 0; page < 15; page += 1) {
      const data = await this.gql(CONTEXTS_QUERY, { owner, name, oid, cursor });
      const contexts = data.repository?.object?.statusCheckRollup?.contexts;
      if (!contexts) break;
      nodes.push(...contexts.nodes);
      if (!contexts.pageInfo.hasNextPage) break;
      cursor = contexts.pageInfo.endCursor;
    }
    return nodes;
  }

  async fetchPR(pin, profile, prev = null, { force = false } = {}) {
    const [owner, name] = pin.repo.split("/");
    const headRef = `refs/pull/${pin.number}/head`;
    const load = async (base) =>
      (await this.gql(PR_QUERY, { owner, name, number: pin.number, baseRef: `refs/heads/${base}`, headRef }))
        .repository;

    let base = prev?.base || "main";
    let repoData = await load(base);
    if (repoData?.pullRequest && repoData.pullRequest.baseRefName !== base) {
      base = repoData.pullRequest.baseRefName;
      repoData = await load(base);
    }
    const pr = repoData?.pullRequest;
    if (!pr) throw new Error("找不到该 PR，或当前 Token 没有读取权限。");

    const commit = pr.commits.nodes[0]?.commit;
    const contexts = commit?.statusCheckRollup?.contexts;
    const fingerprint = JSON.stringify([
      commit?.oid,
      contexts?.totalCount,
      contexts?.statusContextCountsByState,
      contexts?.checkRunCountsByState,
      contexts?.nodes.map((node) => node?.state || node?.conclusion || node?.status),
    ]);

    let checks;
    if (!contexts) {
      checks = [];
    } else if (!contexts.pageInfo.hasNextPage) {
      checks = normalizeChecks(contexts.nodes);
    } else if (!force && prev?.fingerprint === fingerprint) {
      checks = prev.checks;
    } else {
      const restNodes = await this.fetchContexts(owner, name, commit.oid, contexts.pageInfo.endCursor);
      checks = normalizeChecks(contexts.nodes.concat(restNodes));
    }

    return {
      key: pin.key,
      repo: pin.repo,
      number: pr.number,
      id: pr.id,
      title: pr.title,
      url: safeUrl(pr.url),
      state: pr.state,
      isDraft: pr.isDraft,
      updatedAt: pr.updatedAt,
      author: pr.author?.login || "ghost",
      base,
      headOid: pr.headRefOid,
      headDate: commit?.committedDate,
      mergeable: pr.mergeable,
      mergeState: pr.mergeStateStatus,
      reviewDecision: pr.reviewDecision,
      canUpdate: pr.viewerCanUpdateBranch,
      autoMerge: Boolean(pr.autoMergeRequest),
      additions: pr.additions,
      deletions: pr.deletions,
      files: pr.changedFiles,
      labels: pr.labels.nodes,
      reviews: pr.latestOpinionatedReviews.nodes.map((r) => ({
        login: r.author?.login || "ghost",
        state: r.state,
      })),
      comments: pr.comments.nodes.map((c) => ({
        login: c.author?.login || "ghost",
        text: c.bodyText.slice(0, 700),
        at: c.createdAt,
        url: safeUrl(c.url),
      })),
      behind: repoData.ref?.compare?.behindBy ?? null,
      checks,
      fingerprint,
      ci: summarizeCi(checks, profile),
    };
  }

  async fetchBaseline(repo, base, profile, commitFailuresCache, count = 30) {
    const [owner, name] = repo.split("/");
    const data = await this.gql(BASE_HISTORY_QUERY, { owner, name, ref: `refs/heads/${base}`, count });
    const commits = data.repository?.ref?.target?.history?.nodes || [];
    const withChecks = commits.filter((c) => c.statusCheckRollup);

    const inspect = async (commit) => {
      const cacheKey = `${repo}@${commit.oid}`;
      const cached = commitFailuresCache.get(cacheKey);
      if (cached) return cached;
      const checks = selectCiChecks(normalizeChecks(await this.fetchContexts(owner, name, commit.oid)), profile);
      const jobs = checks.filter((chk) => !chk.isBuild);
      const result = {
        finished: jobs.length > 0 && !checks.some((chk) => chk.state === "pending"),
        failed: [...new Set(jobs.filter((chk) => chk.state === "fail").map((chk) => chk.jobKey))],
      };
      if (result.finished) commitFailuresCache.set(cacheKey, result);
      return result;
    };

    const counts = new Map();
    let total = 0;
    for (let i = 0; i < withChecks.length; i += 4) {
      const batch = await Promise.all(withChecks.slice(i, i + 4).map(inspect));
      for (const res of batch) {
        if (!res.finished && !res.failed.length) continue;
        total += 1;
        for (const jobKey of res.failed) {
          counts.set(jobKey, (counts.get(jobKey) || 0) + 1);
        }
      }
    }
    return { at: Date.now(), total, counts };
  }

  async searchPRs(query) {
    const data = await this.gql(SEARCH_QUERY, { query });
    return (data.search?.nodes || []).filter((n) => n && n.number);
  }

  async listAccessibleRepos() {
    const batch = await this.rest(
      "GET",
      "/user/repos?sort=pushed&direction=desc&per_page=100&affiliation=owner,collaborator,organization_member"
    );
    return (Array.isArray(batch) ? batch : []).map((r) => ({
      fullName: r.full_name,
      isPrivate: Boolean(r.private),
      description: r.description || "",
      pushedAt: r.pushed_at || "",
      defaultBranch: r.default_branch || "main",
    }));
  }

  async searchRepos(query) {
    const q = encodeURIComponent(String(query || "").trim());
    if (!q) return [];
    const data = await this.rest("GET", `/search/repositories?q=${q}&per_page=15`);
    return (data?.items || []).map((r) => ({
      fullName: r.full_name,
      isPrivate: Boolean(r.private),
      description: r.description || "",
      pushedAt: r.pushed_at || "",
      defaultBranch: r.default_branch || "main",
    }));
  }

  async loadLabels(repo) {
    const items = [];
    for (let page = 1; page <= 4; page += 1) {
      const batch = await this.rest("GET", `/repos/${repo}/labels?per_page=100&page=${page}`);
      items.push(...batch.map((lb) => ({ name: lb.name, color: lb.color })));
      if (batch.length < 100) break;
    }
    return items;
  }

  async listReviewDirectory(reportRepo, dirPath) {
    const suffix = dirPath ? `/${encodePath(dirPath)}` : "";
    const listing = await this.rest("GET", `/repos/${reportRepo}/contents${suffix}`);
    if (!Array.isArray(listing)) throw new Error(`${dirPath || "/"} 不是目录`);
    return listing;
  }

  async fetchRawFile(reportRepo, filePath) {
    return this.rest("GET", `/repos/${reportRepo}/contents/${encodePath(filePath)}`, null, { raw: true });
  }

  async renderMarkdown(text, contextRepo) {
    return this.rest("POST", "/markdown", { text, mode: "gfm", context: contextRepo }, { raw: true });
  }

  /* ── Maintainer Write Actions ── */
  async postComment(repo, number, body) {
    return this.rest("POST", `/repos/${repo}/issues/${number}/comments`, { body });
  }

  async updateBranch(repo, number, expectedHeadSha) {
    return this.rest("PUT", `/repos/${repo}/pulls/${number}/update-branch`, {
      expected_head_sha: expectedHeadSha,
    });
  }

  async approvePR(repo, number, body = "") {
    return this.rest("POST", `/repos/${repo}/pulls/${number}/reviews`, {
      event: "APPROVE",
      ...(body ? { body } : {}),
    });
  }

  async mergePR(repo, number, { sha, mergeMethod = "squash", commitTitle = "" }) {
    return this.rest("PUT", `/repos/${repo}/pulls/${number}/merge`, {
      sha,
      merge_method: mergeMethod,
      ...(commitTitle ? { commit_title: commitTitle } : {}),
    });
  }

  async addLabels(repo, number, labels) {
    return this.rest("POST", `/repos/${repo}/issues/${number}/labels`, { labels });
  }

  async removeLabel(repo, number, label) {
    return this.rest("DELETE", `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`);
  }

  async rerunFailedActionsWorkflows(repo, headSha) {
    const runs = await this.rest("GET", `/repos/${repo}/actions/runs?head_sha=${headSha}&per_page=20`);
    const failedRuns = (runs?.workflow_runs || []).filter(
      (r) => r.status === "completed" && !["success", "neutral", "skipped", null].includes(r.conclusion)
    );
    for (const run of failedRuns) {
      await this.rest("POST", `/repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`);
    }
    return failedRuns.length;
  }

  async rerunActionsWorkflows(repo, headSha) {
    const runs = await this.rest("GET", `/repos/${repo}/actions/runs?head_sha=${headSha}&per_page=20`);
    const completedRuns = (runs?.workflow_runs || []).filter((r) => r.status === "completed");
    for (const run of completedRuns) {
      await this.rest("POST", `/repos/${repo}/actions/runs/${run.id}/rerun`);
    }
    return completedRuns.length;
  }
}
