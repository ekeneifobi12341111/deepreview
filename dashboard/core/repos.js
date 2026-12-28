/* DeepReview Dashboard — PR Reference, Repository & Profile Helpers */

import { DEFAULT_REPO, PROFILE_PRESETS } from "./constants.js";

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
