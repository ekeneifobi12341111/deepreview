/* DeepReview Dashboard — AI Review Report Sources & Parsing */

import { REVIEW_VERDICTS } from "./constants.js";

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

export function parseDeltaCounts(raw) {
  if (!raw || typeof raw !== "string") return null;
  const out = {};
  for (const part of raw.split(",")) {
    const item = part.trim();
    if (!item) continue;
    const match = item.match(/^([a-zA-Z_]+)\s*:\s*(\d+)$/);
    if (!match) return null;
    out[match[1].toLowerCase()] = Number(match[2]);
  }
  if (
    typeof out.resolved !== "number" ||
    typeof out.open !== "number" ||
    typeof out.new !== "number"
  ) {
    return null;
  }
  return { resolved: out.resolved, open: out.open, new: out.new };
}

export function parseReviewerModels(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split("+")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Parse DeepReview Markdown report: YAML Front Matter (including optional v2
 * Roadmap, Delta, and dual-model fields), verdict (with §8 fallback), §1 summary,
 * §9 copyable English inline comments, and §10 overall English summary.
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

  // Optional v2 Front Matter fields (backward compatible with legacy round-1 reports)
  const parsedRound = /^\d+$/.test(meta.review_round || "") ? Math.max(1, Number(meta.review_round)) : 1;
  const deltaCounts = parseDeltaCounts(meta.delta_counts);
  const roadmap =
    meta.roadmap_ref || meta.roadmap_hash || meta.roadmap_status
      ? {
          ref: meta.roadmap_ref || "",
          hash: meta.roadmap_hash || "",
          status: (meta.roadmap_status || "").toLowerCase(),
        }
      : null;
  const reviewerModels = parseReviewerModels(meta.reviewer_models);

  return {
    meta,
    body,
    verdict,
    title: lines.find((line) => /^#\s/.test(line))?.replace(/^#\s+/, "") || "",
    summary,
    englishComments,
    overallEnglishSummary,
    reviewRound: parsedRound,
    hasRoundMeta: Boolean(meta.review_round),
    prevHeadSha: meta.prev_head_sha || "",
    deltaMode: meta.delta_mode || "",
    deltaCounts,
    roadmap,
    reviewerModels,
    isDualModel: reviewerModels.length >= 2,
  };
}

export function buildRerunCommand(pr, info = null) {
  const base = `python3 skills/deepreview/scripts/fetch_pr_data.py ${pr.repo}#${pr.number} --include-ci --compare-base`;
  if (!info || info.status !== "ready" || !info.review) return base;
  const reportPath = info.path || `reports/${pr.repo}/pr-${pr.number}-review.md`;
  let cmd = `${base} --prev-report ${reportPath}`;
  const roadmapRef = info.review?.roadmap?.ref;
  if (roadmapRef && !/[\s"'`$\\]/.test(roadmapRef) && !roadmapRef.includes(",")) {
    cmd += ` --roadmap ${roadmapRef}`;
  }
  return cmd;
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
