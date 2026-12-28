/* DeepReview Dashboard — CI Check Normalization, Flaky Attribution & PR Classification */

import { safeUrl, STATUS_STATES } from "./constants.js";

const CHECK_OK = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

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
        appSlug: node.checkSuite?.app?.slug || null,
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

/**
 * Select gating CI checks for a commit. When a prefix preset (e.g. Buildkite) matches
 * zero checks on the commit but other checks exist (e.g. GitHub Actions), fall back to
 * those checks unless `profile.strictCiPrefix` is explicitly enabled.
 */
export function selectCiChecks(checks, profile) {
  const list = checks || [];
  if (!profile?.ciPrefix) return list;
  const hasPrefix = list.some((chk) => chk.name.startsWith(profile.ciPrefix));
  if (hasPrefix || profile.strictCiPrefix) {
    return list.filter((chk) => isCiCheck(chk, profile));
  }
  return list;
}

export function summarizeCi(checks, profile) {
  const ci = {
    state: "none",
    fallback: false,
    pass: 0,
    fail: 0,
    pending: 0,
    builds: [],
    passedChecks: [],
    failed: [],
    running: [],
    aux: [],
    other: { pass: 0, passedChecks: [], failed: [], running: [] },
  };

  for (const check of checks || []) {
    if (isAuxCheck(check, profile)) {
      ci.aux.push(check);
      continue;
    }
    if (!isCiCheck(check, profile)) {
      if (check.state === "pass") {
        ci.other.pass += 1;
        ci.other.passedChecks.push(check);
      } else if (check.state === "fail") {
        ci.other.failed.push(check);
      } else if (check.state === "pending") {
        ci.other.running.push(check);
      }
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
      ci.passedChecks.push(check);
    }
  }

  const hasPrefixChecks = ci.builds.length + ci.pass + ci.fail + ci.pending + ci.aux.length > 0;
  const hasOtherChecks = ci.other.pass + ci.other.failed.length + ci.other.running.length > 0;
  if (profile?.ciPrefix && !hasPrefixChecks && hasOtherChecks && !profile.strictCiPrefix) {
    ci.fallback = true;
    ci.pass = ci.other.pass;
    ci.passedChecks = ci.other.passedChecks;
    ci.failed = ci.other.failed;
    ci.fail = ci.failed.length;
    ci.running = ci.other.running;
    ci.pending = ci.running.length;
    ci.other = { pass: 0, passedChecks: [], failed: [], running: [] };
  }

  const any = ci.builds.length + ci.pass + ci.fail + ci.pending > 0;
  if (!any) ci.state = "none";
  else if (ci.pending || ci.builds.some((b) => b.state === "pending")) ci.state = "running";
  else if (ci.fail || ci.builds.some((b) => b.state === "fail")) ci.state = "failed";
  else ci.state = "passed";

  ci.passedChecks.sort((a, b) => a.label.localeCompare(b.label));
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
    const useBuildkiteCmds = hasCommands && !ci.fallback;
    return {
      code: "ci-failed-flaky",
      label: `${count} ${count === 1 ? "failure" : "failures"}, likely unrelated`,
      tone: "warn",
      detail: `所有失败 Job 均在 ${pr.base} 分支或其他 PR 中出现过，疑似 Flaky，可直接重试。`,
      action: useBuildkiteCmds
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
