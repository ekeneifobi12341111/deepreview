/* DeepReview Dashboard — GitHub Data Sync, Polling & AI Review Loading */

import { parseReview, prSignature, resolveSourceForRepo, safeUrl, summarizeCi } from "../core.js";
import { GitHubApi } from "../github.js";
import { BASELINE_TTL_MS, RATE_FLOOR, REPOS_TTL_MS, REVIEW_INDEX_TTL_MS } from "./dom.js";
import { pushToast } from "./feedback.js";
import { getProfile, saveUserState, scheduleRender, state } from "./state.js";

let unauthorizedHandler = () => {};

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = fn;
}

export const api = new GitHubApi({
  getToken: () => state.token,
  onUnauthorized: (msg) => unauthorizedHandler(msg),
  onRateUpdate: (rate) => {
    state.rate = rate;
    scheduleRender();
  },
});

let pollTimer = null;
const baselineInFlight = new Set();
const reviewIndexInFlight = new Set();

export async function ensureUserReposLoaded(force = false) {
  if (state.mode !== "live") return;
  if (state.reposLoading) return;
  if (!force && state.reposLoadedAt && Date.now() - state.reposLoadedAt < REPOS_TTL_MS) return;
  state.reposLoading = true;
  state.reposError = "";
  scheduleRender();
  try {
    state.userRepos = await api.listAccessibleRepos();
    state.reposLoadedAt = Date.now();
  } catch (err) {
    state.reposError = err.message;
  } finally {
    state.reposLoading = false;
    scheduleRender();
  }
}

export function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (state.mode !== "live") return;
    if (state.rate.remaining !== null && state.rate.remaining < RATE_FLOOR) return;
    const multiplier = document.hidden ? 5 : 1;
    const dueMs = state.prefs.interval * 1000 * multiplier;
    if (Date.now() - state.lastSync >= dueMs) {
      refreshAll({ force: false });
    }
  }, 15000);
}

export function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

export async function refreshPin(pin, { force = false } = {}) {
  if (state.mode !== "live") return;
  const st = state.status.get(pin.key) || {};
  if (st.loading) return;
  state.status.set(pin.key, { ...st, loading: true, error: null });
  scheduleRender();
  try {
    const prev = state.data.get(pin.key);
    const pr = await api.fetchPR(pin, getProfile(pin.repo), prev, { force });
    state.data.set(pin.key, pr);
    if (!pin.seen) {
      pin.seen = prSignature(pr);
      saveUserState();
    }
    state.status.set(pin.key, { at: Date.now(), loading: false, error: null });
    maybeRefreshBaseline(pr.repo, pr.base, force);
  } catch (err) {
    state.status.set(pin.key, { at: Date.now(), loading: false, error: err.message });
  }
  scheduleRender();
}

export function maybeRefreshBaseline(repo, base, force = false) {
  if (state.mode !== "live") return;
  const key = `${repo}@${base}`;
  if (baselineInFlight.has(key)) return;
  const cached = state.baselines.get(key);
  if (!force && cached && Date.now() - cached.at < BASELINE_TTL_MS) return;
  baselineInFlight.add(key);
  api
    .fetchBaseline(repo, base, getProfile(repo), state.commitFailures, 30)
    .then((res) => state.baselines.set(key, res))
    .catch(() => {})
    .finally(() => {
      baselineInFlight.delete(key);
      scheduleRender();
    });
}

export function refreshReviewIndexes(force = false) {
  if (state.mode !== "live") return;
  const pinnedRepos = [...new Set(state.board.pins.map((p) => p.repo))];
  for (const source of state.prefs.reviewSources) {
    for (const prRepo of pinnedRepos) {
      const resolved = resolveSourceForRepo(source, prRepo);
      if (!resolved) continue;
      if (reviewIndexInFlight.has(resolved.indexKey)) continue;
      const existing = state.reviewIndex.get(resolved.indexKey);
      if (!force && existing && Date.now() - existing.at < REVIEW_INDEX_TTL_MS) continue;

      reviewIndexInFlight.add(resolved.indexKey);
      api
        .listReviewDirectory(source.repo, resolved.dir)
        .then((listing) => {
          const files = new Map();
          for (const item of listing) {
            if (item.type !== "file") continue;
            const m = item.name.match(resolved.fileRegex);
            if (m) {
              files.set(Number(m[1]), {
                path: item.path,
                sha: item.sha,
                url: safeUrl(item.html_url),
              });
            }
          }
          state.reviewIndex.set(resolved.indexKey, { at: Date.now(), files, error: null });
        })
        .catch((err) => {
          state.reviewIndex.set(resolved.indexKey, {
            at: Date.now(),
            files: existing?.files || null,
            error: err.message,
          });
        })
        .finally(() => {
          reviewIndexInFlight.delete(resolved.indexKey);
          scheduleRender();
        });
    }
  }
}

export async function refreshAll({ force = false } = {}) {
  if (state.mode === "demo") {
    state.lastSync = Date.now();
    pushToast("演示模式数据已刷新", "info", null, 1800);
    scheduleRender();
    return;
  }
  state.lastSync = Date.now();
  refreshReviewIndexes(force);
  const queue = [...state.board.pins];
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const pin = queue.shift();
      await refreshPin(pin, { force });
    }
  });
  await Promise.all(workers);
  scheduleRender();
}

export function recomputeAllPRsCi() {
  for (const pr of state.data.values()) {
    if (Array.isArray(pr.checks)) {
      pr.ci = summarizeCi(pr.checks, getProfile(pr.repo));
    }
  }
  state.baselines.clear();
  if (state.mode === "live") {
    const seenBases = new Set();
    for (const pr of state.data.values()) {
      if (pr.state !== "OPEN") continue;
      const baseKey = `${pr.repo}@${pr.base}`;
      if (seenBases.has(baseKey)) continue;
      seenBases.add(baseKey);
      maybeRefreshBaseline(pr.repo, pr.base, true);
    }
  }
  scheduleRender();
}

export function findReviewForPR(pr) {
  if (!pr) return { status: "none" };
  if (state.mode === "demo") {
    const item = state.demoReports.get(pr.key);
    if (!item) return { status: "none" };
    return {
      status: "ready",
      sourceLabel: item.sourceLabel,
      path: `reports/${pr.repo}/pr-${pr.number}-review.md`,
      url: item.url,
      raw: item.raw,
      review: item.parsed,
      sha: pr.key,
    };
  }

  for (const source of state.prefs.reviewSources) {
    const resolved = resolveSourceForRepo(source, pr.repo);
    if (!resolved) continue;
    const idx = state.reviewIndex.get(resolved.indexKey);
    if (!idx) {
      if (reviewIndexInFlight.has(resolved.indexKey)) return { status: "indexing", sourceLabel: source.label };
      continue;
    }
    const file = idx.files?.get(pr.number);
    if (file) {
      const doc = ensureReviewLoaded(source, file);
      return {
        status: doc.status,
        sourceLabel: source.label,
        path: file.path,
        url: file.url,
        sha: file.sha,
        raw: doc.raw,
        review: doc.review,
        error: doc.error,
      };
    }
  }
  return { status: "none" };
}

export function ensureReviewLoaded(source, file, { force = false } = {}) {
  const cached = state.reviewDocs.get(file.sha);
  if (cached && !force && cached.status !== "error") return cached;
  const doc = { status: "loading", review: null, raw: null, error: null, renderedHtml: null };
  state.reviewDocs.set(file.sha, doc);
  api
    .fetchRawFile(source.repo, file.path)
    .then((raw) => {
      doc.status = "ready";
      doc.raw = raw;
      doc.review = parseReview(raw);
    })
    .catch((err) => {
      doc.status = "error";
      doc.error = err.message;
    })
    .finally(() => scheduleRender());
  return doc;
}
