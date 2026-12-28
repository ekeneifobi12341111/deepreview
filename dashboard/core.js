/* DeepReview Dashboard — Pure Core Logic (browser + Node.js testable ES module) */

export const STORAGE_KEYS = {
  token: "deepreview.githubToken",
  sessionToken: "deepreview.sessionToken",
  theme: "deepreview.theme",
};

export const THEMES = [
  { id: "system", label: "跟随系统 (System)" },
  { id: "light", label: "浅色默认 (Light)" },
  { id: "light-high-contrast", label: "浅色高对比 (Light HC)" },
  { id: "light-colorblind", label: "浅色色盲友好 (Protanopia)" },
  { id: "light-tritanopia", label: "浅色色盲友好 (Tritanopia)" },
  { id: "dark", label: "深色默认 (Dark)" },
  { id: "dark-dimmed", label: "柔和深色 (Dark Dimmed)" },
  { id: "dark-high-contrast", label: "深色高对比 (Dark HC)" },
  { id: "dark-colorblind", label: "深色色盲友好 (Protanopia)" },
  { id: "dark-tritanopia", label: "深色色盲友好 (Tritanopia)" },
];

export const REVIEW_VERDICTS = {
  block: { text: "🔴 BLOCK", short: "BLOCK", tone: "bad" },
  "needs-work": { text: "⚠️ NEEDS WORK", short: "NEEDS WORK", tone: "warn" },
  lgtm: { text: "✅ LGTM", short: "LGTM", tone: "good" },
};

export const PROFILE_PRESETS = {
  "buildkite-default": {
    ciSystem: "buildkite",
    ciPrefix: "buildkite/",
    mainPipeline: "ci",
    ciCommands: {
      run: "/ci run",
      retry: "/ci retry",
      cancel: "/ci cancel",
      stale: "/ci run --allow-stale",
    },
    quickLabels: ["ready", "verified", "needs-review"],
    mergeMethod: "squash",
  },
  "github-actions": {
    ciSystem: "github-actions",
    ciPrefix: null,
    mainPipeline: null,
    ciCommands: null,
    quickLabels: ["ready", "approved", "bug"],
    mergeMethod: "squash",
  },
};

export const DEFAULT_REPO = "ekeneifobi12341111/deepreview";

export const DEFAULT_REVIEW_SOURCES = [
  {
    label: "DeepReview",
    repo: "ekeneifobi12341111/deepreview",
    path: "reports/{owner}/{repo}/pr-{number}-review.md",
    prRepo: "*",
  },
];

export const STATUS_STATES = {
  SUCCESS: "pass",
  FAILURE: "fail",
  ERROR: "fail",
  PENDING: "pending",
  EXPECTED: "pending",
};

const CHECK_OK = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

export function safeUrl(url) {
  return /^https?:\/\//i.test(url || "") ? url : null;
}

export function pinKey(repo, number) {
  return `${repo}#${number}`;
}

export function shortRef(repo, number, defaultRepo) {
  return repo === defaultRepo ? `#${number}` : `${repo}#${number}`;
}

export function ago(value, now = Date.now()) {
  if (!value) return "";
  const seconds = Math.max(0, (now - new Date(value).getTime()) / 1000);
  if (Number.isNaN(seconds)) return "";
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

/**
 * Parse "123", "#123", "owner/repo#123", or full GitHub PR URLs.
 * Returns null if the string is a free-text search rather than explicit PR refs.
 */
export function parseRefs(raw, defaultRepo = DEFAULT_REPO) {
  const tokens = String(raw || "").trim().split(/[\s,]+/).filter(Boolean);
  if (!tokens.length) return null;
  const refs = [];
  for (const token of tokens) {
    let match;
    if ((match = token.match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i))) {
      refs.push({ repo: match[1], number: Number(match[2]) });
    } else if ((match = token.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/))) {
      refs.push({ repo: match[1], number: Number(match[2]) });
    } else if ((match = token.match(/^#?(\d+)$/))) {
      refs.push({ repo: defaultRepo, number: Number(match[1]) });
    } else {
      return null;
    }
  }
  return refs.length ? refs : null;
}

export function isValidRepoName(raw) {
  return /^[\w.-]+\/[\w.-]+$/.test(String(raw || "").trim());
}

/**
 * Merge and deduplicate candidate repositories for the repo switcher / settings picker.
 * Priority: current default -> recent / pinned -> user accessible repos -> search results.
 */
export function mergeRepoOptions({
  currentRepo = "",
  recentRepos = [],
  pinnedRepos = [],
  userRepos = [],
  searchResults = [],
} = {}) {
  const metadata = new Map();
  for (const item of [...(userRepos || []), ...(searchResults || [])]) {
    if (!item?.fullName) continue;
    const key = item.fullName.toLowerCase();
    if (!metadata.has(key)) metadata.set(key, item);
  }

  const out = [];
  const seen = new Set();
  const add = (fullName, source, extra = null) => {
    const clean = String(fullName || "").trim();
    if (!isValidRepoName(clean)) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const meta = extra || metadata.get(key) || {};
    out.push({
      fullName: meta.fullName || clean,
      source,
      isPrivate: Boolean(meta.isPrivate),
      description: meta.description || "",
      pushedAt: meta.pushedAt || "",
    });
  };

  if (currentRepo) add(currentRepo, "current");
  for (const r of recentRepos || []) add(r, "recent");
  for (const r of pinnedRepos || []) add(r, "pinned");
  for (const r of userRepos || []) add(r.fullName, "account", r);
  for (const r of searchResults || []) add(r.fullName, "search", r);
  return out;
}

/**
 * Resolve effective CI profile for a repository, merging default preset + user overrides.
 */
export function resolveProfile(repo, customProfiles = {}, defaultPreset = "buildkite-default") {
  const fallback = PROFILE_PRESETS[defaultPreset] || PROFILE_PRESETS["buildkite-default"];
  const override = customProfiles && customProfiles[repo];
  if (!override) return fallback;
  const base = override.preset && PROFILE_PRESETS[override.preset] ? PROFILE_PRESETS[override.preset] : fallback;
  let ciCommands;
  if (override.ciCommands === null) {
    ciCommands = null;
  } else if (override.ciCommands && typeof override.ciCommands === "object") {
    ciCommands = { ...(base.ciCommands || {}), ...override.ciCommands };
  } else {
    ciCommands = base.ciCommands ? { ...base.ciCommands } : null;
  }
  return {
    ...base,
    ...override,
    ciCommands,
  };
}

/**
 * Normalize GitHub GraphQL StatusContext & CheckRun nodes into a uniform list.
 * Drops the `/pr` segment from `buildkite/<pipeline>/pr/<job>` so PR jobs match
 * base-branch job keys for flaky-failure correlation.
 */
export function normalizeChecks(nodes) {
  const byName = new Map();
  for (const node of nodes || []) {
    if (!node) continue;
    let check;
    if (node.__typename === "StatusContext") {
      check = {
        name: node.context,
        state: STATUS_STATES[node.state] || "pending",
        desc: node.description || "",
        url: safeUrl(node.targetUrl),
        at: node.createdAt || "",
        kind: "status",
      };
    } else if (node.__typename === "CheckRun") {
      const done = node.status === "COMPLETED";
      check = {
        name: node.name,
        state: !done
          ? "pending"
          : node.conclusion === "SUCCESS"
            ? "pass"
            : CHECK_OK.has(node.conclusion)
              ? "skip"
              : "fail",
        desc: (done ? node.conclusion : node.status || "").toLowerCase().replace(/_/g, " "),
        url: safeUrl(node.detailsUrl),
        at: node.startedAt || "",
        kind: "check_run",
      };
    } else {
      continue;
    }

    const bk = check.name.match(/^buildkite\/([^/]+)(?:\/(.*))?$/);
    if (bk) {
      check.pipeline = bk[1];
      check.job = (bk[2] || "").replace(/^pr(\/|$)/, "");
      check.isBuild = !check.job;
      check.jobKey = `${check.pipeline}/${check.job}`;
      check.label = check.isBuild ? `${check.pipeline} build` : check.job;
    } else {
      check.pipeline = null;
      check.job = check.name;
      check.isBuild = false;
      check.jobKey = check.name;
      check.label = check.name;
    }

    const prev = byName.get(check.name);
    if (!prev || (check.at || "") >= (prev.at || "")) {
      byName.set(check.name, check);
    }
  }
  return [...byName.values()];
}

export function isCiCheck(check, profile) {
  if (!profile?.ciPrefix) return true;
  if (!check.name.startsWith(profile.ciPrefix)) return false;
  return !profile.mainPipeline || check.pipeline === profile.mainPipeline;
}

export function isAuxCheck(check, profile) {
  return Boolean(profile?.ciPrefix) && check.name.startsWith(profile.ciPrefix) && !isCiCheck(check, profile);
}

export function summarizeCi(checks, profile) {
  const ci = {
    state: "none",
    pass: 0,
    fail: 0,
    pending: 0,
    builds: [],
    failed: [],
    running: [],
    aux: [],
    other: { pass: 0, failed: [], running: [] },
  };

  for (const check of checks || []) {
    if (isAuxCheck(check, profile)) {
      ci.aux.push(check);
      continue;
    }
    if (!isCiCheck(check, profile)) {
      if (check.state === "pass") ci.other.pass += 1;
      else if (check.state === "fail") ci.other.failed.push(check);
      else if (check.state === "pending") ci.other.running.push(check);
      continue;
    }

    if (check.isBuild) {
      ci.builds.push(check);
    } else if (check.state === "fail") {
      ci.fail += 1;
      ci.failed.push(check);
    } else if (check.state === "pending") {
      ci.pending += 1;
      ci.running.push(check);
    } else if (check.state === "pass") {
      ci.pass += 1;
    }
  }

  const any = ci.builds.length + ci.pass + ci.fail + ci.pending > 0;
  if (!any) ci.state = "none";
  else if (ci.pending || ci.builds.some((b) => b.state === "pending")) ci.state = "running";
  else if (ci.fail || ci.builds.some((b) => b.state === "fail")) ci.state = "failed";
  else ci.state = "passed";

  ci.failed.sort((a, b) => a.label.localeCompare(b.label));
  ci.running.sort((a, b) => a.label.localeCompare(b.label));
  return ci;
}

/**
 * Cross-reference failing jobs against base-branch recent commits (N/M on base)
 * and other open PRs pinned on the board (also #123 #456).
 */
export function buildFailureIndex(prsIterable) {
  const index = new Map();
  for (const pr of prsIterable || []) {
    if (!pr || pr.state !== "OPEN") continue;
    for (const check of pr.ci?.failed || []) {
      if (!index.has(check.jobKey)) index.set(check.jobKey, []);
      index.get(check.jobKey).push(pr);
    }
  }
  return index;
}

export function splitFailures(pr, allPRs, baselines) {
  const index = allPRs instanceof Map && allPRs.values ? buildFailureIndex(allPRs.values()) : buildFailureIndex(allPRs);
  const baseline = baselines?.get(`${pr.repo}@${pr.base}`);
  const own = [];
  const shared = [];

  for (const check of pr.ci?.failed || []) {
    const others = (index.get(check.jobKey) || []).filter(
      (other) => other.key !== pr.key && other.repo === pr.repo
    );
    const baseHits = baseline?.counts?.get(check.jobKey) || 0;
    const baseTotal = baseline?.total || 0;
    const evidence = { base: baseHits, baseTotal, others };
    if (baseHits > 0 || others.length > 0) {
      shared.push({ check, evidence });
    } else {
      own.push({ check, evidence });
    }
  }

  return { own, shared, baselineReady: Boolean(baseline) };
}

/**
 * One-line PR status + recommended next-step button matching the Maintainer workflow.
 */
export function classifyPR(pr, split, profile) {
  if (!pr) {
    return { code: "loading", label: "加载中…", tone: "neutral", detail: "正在获取 PR 状态", action: null };
  }
  if (pr.state === "MERGED") {
    return { code: "merged", label: "Merged", tone: "merged", detail: "该 PR 已合入目标分支。", action: null };
  }
  if (pr.state === "CLOSED") {
    return { code: "closed", label: "Closed", tone: "neutral", detail: "该 PR 已关闭。", action: null };
  }
  if (pr.isDraft) {
    return { code: "draft", label: "Draft", tone: "neutral", detail: "草稿 PR，等待作者标记为 Ready for review。", action: null };
  }
  if (pr.mergeable === "CONFLICTING" || pr.mergeState === "DIRTY") {
    return {
      code: "conflicts",
      label: "Merge conflicts",
      tone: "bad",
      detail: "存在合并冲突，需要作者先解决冲突并推送新提交。",
      action: null,
    };
  }

  const hasCommands = Boolean(profile?.ciCommands);
  const ci = pr.ci || { state: "none", failed: [], running: [], pass: 0 };

  if (ci.state === "none") {
    const isBehind = typeof pr.behind === "number" && pr.behind > 0;
    const canSync = isBehind && pr.canUpdate;
    return {
      code: "ci-not-started",
      label: "CI not started",
      tone: "warn",
      detail: isBehind
        ? `最新提交尚未触发 CI，且落后 ${pr.base} 分支 ${pr.behind} 个提交。`
        : "最新提交尚未触发 CI。",
      action: hasCommands
        ? canSync
          ? { id: "update-and-run", label: "Update branch & run CI", style: "btn-primary" }
          : { id: "ci-run", label: "Run CI", style: "btn-primary" }
        : canSync
          ? { id: "update-branch", label: "Update branch", style: "" }
          : null,
    };
  }

  if (ci.state === "running") {
    const failNote = ci.failed.length ? ` · 已有 ${ci.failed.length} 项失败` : "";
    return {
      code: "ci-running",
      label: `CI running (${ci.running.length})${failNote}`,
      tone: "running",
      detail: `${ci.running.length} 个 CI 任务正在运行，${ci.pass} 个已通过。`,
      action: null,
    };
  }

  if (ci.state === "failed") {
    const ownCount = split?.own?.length ?? ci.failed.length;
    const sharedCount = split?.shared?.length ?? 0;
    if (ownCount > 0) {
      return {
        code: "ci-failed-own",
        label: `${ownCount} ${ownCount === 1 ? "failure" : "failures"} to look at`,
        tone: "bad",
        detail: sharedCount
          ? `${ownCount} 个失败未在基线或其他 PR 中出现（需排查）；另有 ${sharedCount} 个疑似 Flaky。`
          : `${ownCount} 个失败未在 ${pr.base} 基线或其他 PR 中出现，建议检查日志。`,
        action: null,
      };
    }
    const count = sharedCount || ci.failed.length || 1;
    return {
      code: "ci-failed-flaky",
      label: `${count} ${count === 1 ? "failure" : "failures"}, likely unrelated`,
      tone: "warn",
      detail: `所有失败 Job 均在 ${pr.base} 分支或其他 PR 中出现过，疑似 Flaky，可直接重试。`,
      action: hasCommands
        ? { id: "ci-retry", label: "Retry failed jobs", style: "btn-warn" }
        : { id: "actions-rerun", label: "Retry failed jobs", style: "btn-warn" },
    };
  }

  if (pr.reviewDecision === "APPROVED") {
    return {
      code: "ready-to-merge",
      label: "Ready to merge",
      tone: "good",
      detail: `CI 全绿且已获得 Approve，可以直接合入 ${pr.base}。`,
      action: { id: "merge", label: "Merge…", style: "btn-primary" },
    };
  }

  if (pr.reviewDecision === "CHANGES_REQUESTED") {
    return {
      code: "changes-requested",
      label: "Changes requested",
      tone: "warn",
      detail: "CI 已通过，但评审者要求修改（Changes requested）。",
      action: null,
    };
  }

  return {
    code: "needs-review",
    label: "CI passed · needs review",
    tone: "good",
    detail: "CI 全部通过，等待人工 Review 或 Approve。",
    action: null,
  };
}

export function prSignature(pr) {
  return [pr.state, pr.headOid, pr.ci?.state, pr.ci?.fail, pr.reviewDecision].join("|");
}

/* ── AI Review Report Sources & Parsing ────────────────────────────────── */

export function cleanReviewSource(raw) {
  if (!raw || typeof raw.label !== "string" || !raw.label.trim()) return null;
  if (!/^[\w.-]+\/[\w.-]+$/.test(raw.repo || "")) return null;
  const prRepo = (raw.prRepo || "").trim();
  if (prRepo !== "*" && !/^[\w.-]+\/[\w.-]+$/.test(prRepo)) return null;
  const path = typeof raw.path === "string" ? raw.path.trim().replace(/^\/+/, "") : "";
  const filePart = path.slice(path.lastIndexOf("/") + 1);
  if (!filePart.includes("{number}")) return null;
  return { label: raw.label.trim(), repo: raw.repo.trim(), path, prRepo };
}

export function formatReviewSourcesText(sources) {
  return (sources || [])
    .map((s) => `${s.label} | ${s.repo} | ${s.path} | ${s.prRepo}`)
    .join("\n");
}

export function parseReviewSourcesText(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split("|").map((p) => p.trim());
    if (parts.length < 4) continue;
    const cleaned = cleanReviewSource({
      label: parts[0],
      repo: parts[1],
      path: parts[2],
      prRepo: parts[3],
    });
    if (cleaned) out.push(cleaned);
  }
  return out;
}

/**
 * Resolve a configured report source against a specific PR repository (`owner/repo`).
 * Supports `{owner}`, `{repo}`, and `{number}` placeholders.
 */
export function resolveSourceForRepo(source, prRepo) {
  if (!source || !prRepo) return null;
  if (source.prRepo !== "*" && source.prRepo !== prRepo) return null;
  const [owner, repo] = prRepo.split("/");
  const expanded = source.path.replaceAll("{owner}", owner).replaceAll("{repo}", repo);
  const slash = expanded.lastIndexOf("/");
  const dir = slash >= 0 ? expanded.slice(0, slash) : "";
  const fileTemplate = slash >= 0 ? expanded.slice(slash + 1) : expanded;
  const [before, after] = fileTemplate
    .split("{number}")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const fileRegex = new RegExp(`^${before}(\\d+)${after}$`);
  return {
    source,
    dir,
    fileRegex,
    indexKey: `${source.repo}:${dir}:${fileTemplate}`,
  };
}

export function markdownPlainText(markdown) {
  return String(markdown || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`|^\s*[>#-]+|\|/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parse DeepReview Markdown report: YAML Front Matter, verdict (with §8 fallback),
 * §1 summary, §9 copyable English inline comments, and §10 overall English summary.
 */
export function parseReview(text) {
  const meta = {};
  let body = String(text || "").replace(/^\uFEFF/, "");
  const front = body.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (front) {
    for (const line of front[1].split(/\r?\n/)) {
      const match = line.match(/^([\w-]+):\s*(.*?)\s*$/);
      if (match) meta[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
    }
    body = body.slice(front[0].length);
  }

  const lines = body.split(/\r?\n/);
  const section = (headingRe) => {
    const start = lines.findIndex((line) => /^##\s/.test(line) && headingRe.test(line));
    if (start < 0) return "";
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((line) => /^##\s/.test(line));
    return (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
  };

  let verdict = REVIEW_VERDICTS[meta.verdict] ? meta.verdict : null;
  if (!verdict) {
    const said = section(/结论|Verdict/i)
      .match(/BLOCK|NEEDS[ -]WORK|LGTM/i)?.[0]
      ?.toUpperCase()
      .replace(" ", "-");
    verdict = { BLOCK: "block", "NEEDS-WORK": "needs-work", LGTM: "lgtm" }[said] || null;
  }

  const summaryRaw = markdownPlainText(section(/^##\s+1\./));
  const summary = summaryRaw.length > 520 ? `${summaryRaw.slice(0, 520)}…` : summaryRaw;

  // Parse §9 copy-paste English comments
  const sec9 = section(/^##\s+9\./);
  const englishComments = [];
  const commentRegex = /\*\*(C\d+)\*\*\s+`([^`]+)`(?:\s*[—–-]\s*([^\n]+))?\r?\n+```(?:text)?\r?\n([\s\S]*?)```/g;
  let cMatch;
  while ((cMatch = commentRegex.exec(sec9)) !== null) {
    englishComments.push({
      id: cMatch[1],
      anchor: cMatch[2],
      severity: (cMatch[3] || "").trim(),
      body: cMatch[4].trim(),
    });
  }

  // Parse §10 overall English summary
  const sec10 = section(/^##\s+10\./);
  const s10Match = sec10.match(/```(?:text)?\r?\n([\s\S]*?)```/);
  const overallEnglishSummary = s10Match ? s10Match[1].trim() : markdownPlainText(sec10);

  return {
    meta,
    body,
    verdict,
    title: lines.find((line) => /^#\s/.test(line))?.replace(/^#\s+/, "") || "",
    summary,
    englishComments,
    overallEnglishSummary,
  };
}

export function checkReviewStaleness(review, prHeadOid) {
  const reviewSha = review?.meta?.head_sha || "";
  if (!reviewSha || !prHeadOid) {
    return { status: "unknown", reviewSha, prSha: prHeadOid || "" };
  }
  const same = reviewSha.toLowerCase() === prHeadOid.toLowerCase();
  return {
    status: same ? "fresh" : "stale",
    reviewSha,
    prSha: prHeadOid,
  };
}

/**
 * Sanitize rendered Markdown HTML (belt-and-braces after GitHub /markdown API)
 * and unwrap Mermaid code blocks into `<pre class="mermaid-src">`.
 */
export function sanitizeMarkdownHtml(html, DOMParserCtor = globalThis.DOMParser) {
  if (!DOMParserCtor) return [];
  const doc = new DOMParserCtor().parseFromString(html, "text/html");
  doc.querySelectorAll("script, style, iframe, object, embed, form, link, meta, base").forEach((n) => n.remove());

  for (const pre of doc.querySelectorAll('pre[lang="mermaid"], pre code.language-mermaid')) {
    const target = pre.tagName === "CODE" ? pre.parentElement : pre;
    const block = doc.createElement("pre");
    block.className = "mermaid-src";
    block.textContent = pre.textContent;
    (target.closest('section[data-type="mermaid"]') || target).replaceWith(block);
  }

  for (const node of doc.body.querySelectorAll("*")) {
    for (const attr of [...node.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || name === "style") {
        node.removeAttribute(attr.name);
      } else if (
        ["href", "src", "xlink:href", "action", "formaction"].includes(name) &&
        !/^(https?:|#)/i.test(attr.value.trim())
      ) {
        node.removeAttribute(attr.name);
      }
    }
    if (node.tagName === "A" && /^https?:/i.test(node.getAttribute("href") || "")) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener");
    }
  }
  return [...doc.body.childNodes];
}

/**
 * Lightweight safe Markdown-to-HTML renderer used for Demo Mode or when GitHub
 * `/markdown` API is unavailable. All raw HTML is escaped before formatting.
 */
export function renderLocalMarkdown(md) {
  const esc = (s) =>
    String(s)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");

  const inline = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  const lines = String(md || "").split(/\r?\n/);
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^```(\w*)\s*$/);
    if (fence) {
      const lang = fence[1].toLowerCase();
      const buf = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      i += 1;
      if (lang === "mermaid") {
        out.push(`<pre class="mermaid-src">${esc(buf.join("\n"))}</pre>`);
      } else {
        out.push(`<pre><code>${esc(buf.join("\n"))}</code></pre>`);
      }
      continue;
    }

    if (/^---+\s*$/.test(line)) {
      out.push("<hr>");
      i += 1;
      continue;
    }

    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      const lvl = heading[1].length;
      out.push(`<h${lvl}>${inline(heading[2])}</h${lvl}>`);
      i += 1;
      continue;
    }

    if (line.startsWith("> ")) {
      const q = [];
      while (i < lines.length && lines[i].startsWith("> ")) {
        q.push(inline(lines[i].slice(2)));
        i += 1;
      }
      out.push(`<blockquote>${q.join("<br>")}</blockquote>`);
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const splitRow = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      out.push(
        "<table><thead><tr>" +
          headers.map((h) => `<th>${inline(h)}</th>`).join("") +
          "</tr></thead><tbody>" +
          rows.map((r) => "<tr>" + r.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>").join("") +
          "</tbody></table>"
      );
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(`<li>${inline(lines[i].replace(/^\s*[-*]\s+/, ""))}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(```|#{1,3}\s|> |---|\s*[-*]\s)/.test(lines[i])
    ) {
      para.push(inline(lines[i]));
      i += 1;
    }
    out.push(`<p>${para.join("<br>")}</p>`);
  }
  return out.join("\n");
}
