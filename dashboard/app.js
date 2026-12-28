/* DeepReview PR Dashboard — Main Interactive Controller */

import {
  ago,
  checkReviewStaleness,
  classifyPR,
  DEFAULT_REPO,
  DEFAULT_REVIEW_SOURCES,
  formatReviewSourcesText,
  isValidRepoName,
  mergeRepoOptions,
  parseRefs,
  parseReview,
  parseReviewSourcesText,
  pinKey,
  PROFILE_PRESETS,
  prSignature,
  renderLocalMarkdown,
  resolveProfile,
  resolveSourceForRepo,
  REVIEW_VERDICTS,
  safeUrl,
  sanitizeMarkdownHtml,
  shortRef,
  splitFailures,
  STORAGE_KEYS,
  THEMES,
} from "./core.js";
import { createDemoBundle } from "./demo.js";
import { GitHubApi } from "./github.js";

const MERMAID_URL = "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
const BASELINE_TTL_MS = 10 * 60 * 1000;
const REVIEW_INDEX_TTL_MS = 10 * 60 * 1000;
const REPOS_TTL_MS = 10 * 60 * 1000;
const LABELS_TTL_MS = 24 * 60 * 60 * 1000;
const ACTION_DELAY_MS = 3000;
const RATE_FLOOR = 150;
const BOARD_MIN = 300;
const BOARD_MAX = 780;

const darkMedia = window.matchMedia?.("(prefers-color-scheme: dark)");

const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* ignore quota errors */
    }
  },
};

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "style") node.style.cssText = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k === "value") node.value = v;
    else if (k === "checked") node.checked = Boolean(v);
    else if (k.startsWith("on")) node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child !== null && child !== undefined && child !== false) node.append(child);
  }
  return node;
}

/* ── Application State ─────────────────────────────────────────────────── */

const state = {
  mode: "auth", // "auth" | "live" | "demo"
  token: localStorage.getItem(STORAGE_KEYS.token) || sessionStorage.getItem(STORAGE_KEYS.sessionToken) || "",
  remember: Boolean(localStorage.getItem(STORAGE_KEYS.token)),
  themePref: localStorage.getItem(STORAGE_KEYS.theme) || "system",
  user: null,
  authLoading: false,
  authError: "",

  board: {
    groups: [
      { id: "g-p0", name: "P0 紧急处理", collapsed: false },
      { id: "g-review", name: "待人工 Review", collapsed: false },
      { id: "g-ci", name: "CI 观察 / 待合并", collapsed: false },
    ],
    pins: [],
  },
  prefs: {
    interval: 60,
    defaultRepo: DEFAULT_REPO,
    recentRepos: [],
    defaultPreset: "buildkite-default",
    boardWidth: 500,
    following: [],
    reviewSources: DEFAULT_REVIEW_SOURCES,
    customProfiles: {},
  },

  data: new Map(), // pinKey -> PR model
  status: new Map(), // pinKey -> {at, loading, error}
  baselines: new Map(), // "repo@base" -> {at, total, counts: Map}
  commitFailures: new Map(),
  labels: new Map(), // repo -> {at, items}
  reviewIndex: new Map(), // indexKey -> {at, files: Map<number, {path, sha, url}>, error}
  reviewDocs: new Map(), // sha -> {status, review, raw, error, renderedHtml}
  demoReports: new Map(), // pinKey -> {sourceLabel, url, raw, parsed}
  userRepos: [],
  reposLoading: false,
  reposLoadedAt: 0,
  reposError: "",

  cursor: null,
  filter: "all",
  query: "",
  modal: null,
  pending: [], // 3s deferred actions
  toasts: [],
  dragPinKey: null,
  rate: { remaining: null, limit: null, reset: null },
  lastSync: 0,
  seq: 0,
};

const api = new GitHubApi({
  getToken: () => state.token,
  onUnauthorized: (msg) => signOut(msg),
  onRateUpdate: (rate) => {
    state.rate = rate;
    scheduleRender();
  },
});

/* ── Theme Handling ────────────────────────────────────────────────────── */

function resolveTheme(pref) {
  if (pref === "system") return darkMedia?.matches ? "dark" : "light";
  return THEMES.some((t) => t.id === pref) ? pref : "light";
}

function applyTheme(pref = state.themePref, persist = false) {
  state.themePref = pref;
  document.documentElement.dataset.theme = resolveTheme(pref);
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEYS.theme, pref);
    } catch {
      /* ignore */
    }
  }
}

darkMedia?.addEventListener?.("change", () => {
  if (state.themePref === "system") applyTheme("system", false);
});

window.addEventListener("storage", (event) => {
  if (event.key === STORAGE_KEYS.theme && event.newValue) {
    applyTheme(event.newValue, false);
    scheduleRender();
  }
});

/* ── Persistence ───────────────────────────────────────────────────────── */

function scopedKey(suffix) {
  return `deepreview.v1.${state.user?.login || "anon"}.${suffix}`;
}

function loadUserState() {
  if (state.mode !== "live") return;
  const savedPrefs = store.get(scopedKey("prefs"), {});
  state.prefs = {
    interval: [30, 60, 120, 300].includes(savedPrefs.interval) ? savedPrefs.interval : 60,
    defaultRepo: savedPrefs.defaultRepo || DEFAULT_REPO,
    recentRepos: Array.isArray(savedPrefs.recentRepos) ? savedPrefs.recentRepos.filter(isValidRepoName) : [],
    defaultPreset: PROFILE_PRESETS[savedPrefs.defaultPreset] ? savedPrefs.defaultPreset : "buildkite-default",
    boardWidth: Number(savedPrefs.boardWidth) || 500,
    following: Array.isArray(savedPrefs.following) ? savedPrefs.following : [],
    reviewSources:
      Array.isArray(savedPrefs.reviewSources) && savedPrefs.reviewSources.length
        ? savedPrefs.reviewSources
        : DEFAULT_REVIEW_SOURCES,
    customProfiles: savedPrefs.customProfiles && typeof savedPrefs.customProfiles === "object" ? savedPrefs.customProfiles : {},
  };

  const savedBoard = store.get(scopedKey("board"), null);
  if (savedBoard && Array.isArray(savedBoard.groups) && Array.isArray(savedBoard.pins)) {
    state.board = savedBoard;
    if (!state.board.groups.length) {
      state.board.groups.push({ id: "g-default", name: "待处理 PR", collapsed: false });
    }
  }
  state.cursor = state.board.pins[0]?.key || null;
}

function saveUserState() {
  if (state.mode !== "live") return;
  store.set(scopedKey("prefs"), state.prefs);
  store.set(scopedKey("board"), state.board);
}

function getMergedRepoOptions(searchResults = []) {
  return mergeRepoOptions({
    currentRepo: state.prefs.defaultRepo,
    recentRepos: state.prefs.recentRepos,
    pinnedRepos: state.board.pins.map((p) => p.repo),
    userRepos: state.userRepos,
    searchResults,
  });
}

async function ensureUserReposLoaded(force = false) {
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

function setDefaultRepo(repo, { silent = false } = {}) {
  const clean = String(repo || "").trim();
  if (!isValidRepoName(clean)) {
    pushToast("仓库格式应为 owner/repo", "warn");
    return false;
  }
  const prev = state.prefs.defaultRepo;
  state.prefs.defaultRepo = clean;
  state.prefs.recentRepos = [clean, ...(state.prefs.recentRepos || []).filter((r) => r.toLowerCase() !== clean.toLowerCase())].slice(0, 12);
  saveUserState();
  if (!silent && prev !== clean) {
    pushToast(`默认仓库已切换为 ${clean}`, "info", null, 2600);
  }
  scheduleRender();
  return true;
}

function openRepoPicker({ title = "选择默认仓库", currentValue = null, onSelect = null } = {}) {
  ensureUserReposLoaded(false);
  openModal({
    type: "repo-picker",
    title,
    currentValue: currentValue || state.prefs.defaultRepo,
    query: "",
    searchResults: [],
    searching: false,
    onSelect:
      onSelect ||
      ((repo) => {
        setDefaultRepo(repo);
        closeModal();
      }),
  });
}

/* ── Toast & 3-Second Undo Queue ───────────────────────────────────────── */

function pushToast(message, kind = "info", action = null, duration = 4200) {
  const id = `t-${++state.seq}`;
  const item = { id, message, kind, action };
  state.toasts.push(item);
  scheduleRender();
  if (duration > 0) {
    setTimeout(() => dismissToast(id), duration);
  }
  return id;
}

function dismissToast(id) {
  const before = state.toasts.length;
  state.toasts = state.toasts.filter((t) => t.id !== id);
  if (state.toasts.length !== before) scheduleRender();
}

function scheduleDeferredAction(label, fn) {
  const id = `act-${++state.seq}`;
  const entry = { id, label, timer: null };
  entry.timer = setTimeout(async () => {
    state.pending = state.pending.filter((p) => p.id !== id);
    scheduleRender();
    try {
      await fn();
    } catch (err) {
      pushToast(`执行失败：${err.message}`, "error", null, 6000);
    }
  }, ACTION_DELAY_MS);
  state.pending.push(entry);
  scheduleRender();
}

function cancelDeferredAction(id) {
  const idx = state.pending.findIndex((p) => p.id === id);
  if (idx < 0) return;
  clearTimeout(state.pending[idx].timer);
  const label = state.pending[idx].label;
  state.pending.splice(idx, 1);
  pushToast(`已撤销：${label}`, "info", null, 2500);
  scheduleRender();
}

async function copyText(text, okMsg = "已复制到剪贴板") {
  try {
    await navigator.clipboard.writeText(text);
    pushToast(okMsg, "info", null, 2200);
  } catch {
    pushToast("复制失败，请手动选中复制", "warn");
  }
}

/* ── Auth & Demo Entry ─────────────────────────────────────────────────── */

async function signInWithToken(token, remember) {
  const clean = token.trim();
  if (!clean) {
    state.authError = "请输入 GitHub Personal Access Token（需勾选 repo 或 public_repo 权限）。";
    scheduleRender();
    return;
  }
  state.authLoading = true;
  state.authError = "";
  state.token = clean;
  state.remember = remember;
  scheduleRender();

  try {
    const user = await api.verifyUser();
    state.user = { login: user.login, name: user.name || user.login };
    state.mode = "live";
    if (remember) {
      localStorage.setItem(STORAGE_KEYS.token, clean);
      sessionStorage.removeItem(STORAGE_KEYS.sessionToken);
    } else {
      sessionStorage.setItem(STORAGE_KEYS.sessionToken, clean);
      localStorage.removeItem(STORAGE_KEYS.token);
    }
    loadUserState();
    startPolling();
    refreshAll({ force: true });
    ensureUserReposLoaded(true);
  } catch (err) {
    state.token = "";
    state.authError = `验证失败：${err.message}`;
  } finally {
    state.authLoading = false;
    scheduleRender();
  }
}

function enterDemoMode() {
  const bundle = createDemoBundle();
  state.mode = "demo";
  state.user = bundle.user;
  state.prefs = {
    ...state.prefs,
    defaultRepo: bundle.defaultRepo,
    recentRepos: [bundle.defaultRepo, "vllm-project/vllm"],
    defaultPreset: "buildkite-default",
    following: bundle.following,
    reviewSources: DEFAULT_REVIEW_SOURCES,
  };
  state.board = { groups: bundle.groups, pins: bundle.pins };
  state.data = bundle.data;
  state.baselines = bundle.baselines;
  state.demoReports = bundle.demoReports;
  state.userRepos = bundle.repos || [];
  state.reposLoadedAt = Date.now();
  state.reposError = "";
  state.labels.set(bundle.defaultRepo, { at: Date.now(), items: bundle.labels });
  state.cursor = bundle.pins[0]?.key || null;
  state.rate = { remaining: 4982, limit: 5000, reset: Date.now() + 3600000 };
  state.lastSync = Date.now();
  state.modal = null;
  scheduleRender();
  pushToast("已进入演示模式：所有看板操作、仓库切换、主题切换与 AI 报告均可直接体验。", "info", null, 4500);
}

function signOut(reason = "") {
  stopPolling();
  state.mode = "auth";
  state.token = "";
  state.user = null;
  state.authError = reason;
  state.modal = null;
  state.data.clear();
  state.status.clear();
  state.baselines.clear();
  state.reviewIndex.clear();
  state.reviewDocs.clear();
  state.demoReports.clear();
  state.userRepos = [];
  state.reposLoadedAt = 0;
  state.reposError = "";
  localStorage.removeItem(STORAGE_KEYS.token);
  sessionStorage.removeItem(STORAGE_KEYS.sessionToken);
  scheduleRender();
}

/* ── Polling & Data Refresh ────────────────────────────────────────────── */

let pollTimer = null;
const baselineInFlight = new Set();
const reviewIndexInFlight = new Set();

function startPolling() {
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

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function getProfile(repo) {
  return resolveProfile(repo, state.prefs.customProfiles, state.prefs.defaultPreset);
}

async function refreshPin(pin, { force = false } = {}) {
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

function maybeRefreshBaseline(repo, base, force = false) {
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

function refreshReviewIndexes(force = false) {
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

async function refreshAll({ force = false } = {}) {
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

/* ── AI Review Lookup & Loading ────────────────────────────────────────── */

function findReviewForPR(pr) {
  if (!pr) return { status: "none" };
  if (state.mode === "demo") {
    const item = state.demoReports.get(pr.key);
    if (!item) return { status: "none" };
    return {
      status: "ready",
      sourceLabel: item.sourceLabel,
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

function ensureReviewLoaded(source, file, { force = false } = {}) {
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

/* ── Board Operations ──────────────────────────────────────────────────── */

function cursorPin() {
  return state.board.pins.find((p) => p.key === state.cursor) || null;
}

function cursorPR() {
  const pin = cursorPin();
  return pin ? state.data.get(pin.key) || null : null;
}

function selectPin(key) {
  state.cursor = key;
  const pin = state.board.pins.find((p) => p.key === key);
  const pr = state.data.get(key);
  if (pin && pr) {
    pin.seen = prSignature(pr);
    saveUserState();
  }
  scheduleRender();
}

function hasUnreadChange(pin) {
  const pr = state.data.get(pin.key);
  return Boolean(pr && pin.seen && pin.seen !== prSignature(pr));
}

function pinPRs(refs, groupId = null) {
  const targetGroup = groupId || state.board.groups[0]?.id || "g-default";
  if (!state.board.groups.some((g) => g.id === targetGroup)) {
    state.board.groups.push({ id: targetGroup, name: "待处理 PR", collapsed: false });
  }
  let added = 0;
  let lastKey = null;
  for (const ref of refs) {
    const key = pinKey(ref.repo, ref.number);
    lastKey = key;
    if (state.board.pins.some((p) => p.key === key)) continue;
    const pin = { key, repo: ref.repo, number: ref.number, group: targetGroup, addedAt: Date.now(), seen: null };
    state.board.pins.unshift(pin);
    added += 1;
    if (state.mode === "live") {
      refreshPin(pin, { force: true });
    } else if (!state.data.has(key)) {
      state.data.set(key, {
        key,
        repo: ref.repo,
        number: ref.number,
        id: `demo_${ref.number}`,
        title: `演示 PR #${ref.number}（新钉入）`,
        url: `https://github.com/${ref.repo}/pull/${ref.number}`,
        state: "OPEN",
        isDraft: false,
        updatedAt: new Date().toISOString(),
        author: state.user.login,
        base: "main",
        headOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        mergeable: "MERGEABLE",
        mergeState: "CLEAN",
        reviewDecision: null,
        canUpdate: true,
        additions: 42,
        deletions: 7,
        files: 2,
        labels: [],
        reviews: [],
        comments: [],
        behind: 0,
        checks: [],
        ci: { state: "none", pass: 0, fail: 0, pending: 0, builds: [], failed: [], running: [], aux: [], other: { pass: 0, failed: [], running: [] } },
      });
    }
  }
  if (lastKey) state.cursor = lastKey;
  saveUserState();
  if (state.mode === "live" && added > 0) refreshReviewIndexes(false);
  pushToast(added ? `已钉入 ${added} 个 PR` : "该 PR 已在看板中", "info", null, 2400);
  scheduleRender();
}

function unpinPR(key) {
  const idx = state.board.pins.findIndex((p) => p.key === key);
  if (idx < 0) return;
  state.board.pins.splice(idx, 1);
  if (state.cursor === key) {
    state.cursor = state.board.pins[Math.min(idx, state.board.pins.length - 1)]?.key || null;
  }
  saveUserState();
  scheduleRender();
}

function movePin(dragKey, targetGroupId, beforeKey = null) {
  const fromIdx = state.board.pins.findIndex((p) => p.key === dragKey);
  if (fromIdx < 0) return;
  const [pin] = state.board.pins.splice(fromIdx, 1);
  pin.group = targetGroupId;
  if (beforeKey) {
    const toIdx = state.board.pins.findIndex((p) => p.key === beforeKey);
    if (toIdx >= 0) state.board.pins.splice(toIdx, 0, pin);
    else state.board.pins.push(pin);
  } else {
    state.board.pins.push(pin);
  }
  saveUserState();
  scheduleRender();
}

function createGroup(name) {
  const clean = name.trim();
  if (!clean) return;
  state.board.groups.push({ id: `g-${Date.now()}`, name: clean, collapsed: false });
  saveUserState();
  scheduleRender();
}

function renameGroup(groupId, name) {
  const g = state.board.groups.find((x) => x.id === groupId);
  if (g && name.trim()) {
    g.name = name.trim();
    saveUserState();
    scheduleRender();
  }
}

function deleteGroup(groupId) {
  if (state.board.groups.length <= 1) {
    pushToast("至少需要保留一个分组", "warn");
    return;
  }
  const fallback = state.board.groups.find((g) => g.id !== groupId);
  for (const pin of state.board.pins) {
    if (pin.group === groupId) pin.group = fallback.id;
  }
  state.board.groups = state.board.groups.filter((g) => g.id !== groupId);
  saveUserState();
  scheduleRender();
}

function toggleFollow(login) {
  if (!login) return;
  if (state.prefs.following.includes(login)) {
    state.prefs.following = state.prefs.following.filter((x) => x !== login);
    pushToast(`已取消关注 @${login}`, "info", null, 2000);
  } else {
    state.prefs.following = [...state.prefs.following, login];
    pushToast(`已关注 @${login}，其 PR 将高亮显示`, "info", null, 2200);
  }
  saveUserState();
  scheduleRender();
}

/* ── Maintainer Actions (with 3-second Undo Bar) ───────────────────────── */

function triggerCommentAction(pr, body, label) {
  if (!pr || pr.state !== "OPEN") return pushToast("仅支持对 Open PR 执行操作", "warn");
  scheduleDeferredAction(`${shortRef(pr.repo, pr.number, state.prefs.defaultRepo)} · ${label}`, async () => {
    if (state.mode === "demo") {
      pr.comments = [
        ...pr.comments,
        { login: state.user.login, text: body, at: new Date().toISOString(), url: pr.url },
      ];
      if (body.startsWith("/ci run") || body.startsWith("/ci retry")) {
        pr.ci = {
          ...pr.ci,
          state: "running",
          failed: [],
          fail: 0,
          running: [{ name: "buildkite/ci/pr/re-triggered", label: "re-triggered", state: "pending", jobKey: "ci/re-triggered" }],
          pending: 1,
        };
      } else if (body.startsWith("/ci cancel")) {
        pr.ci = { ...pr.ci, state: "none", running: [], pending: 0 };
      }
      pushToast(`演示模式已发送评论：${body}`, "info");
      scheduleRender();
      return;
    }
    await api.postComment(pr.repo, pr.number, body);
    pushToast(`已在 ${shortRef(pr.repo, pr.number, state.prefs.defaultRepo)} 发送：${body}`, "info");
    const pin = state.board.pins.find((p) => p.key === pr.key);
    if (pin) setTimeout(() => refreshPin(pin, { force: true }), 1500);
  });
}

function triggerUpdateBranch(pr, thenRunCi = false) {
  if (!pr || pr.state !== "OPEN") return pushToast("仅支持对 Open PR 更新分支", "warn");
  if (!pr.canUpdate) return pushToast("作者未允许 Maintainer 编辑分支，无法直接 Update branch。", "error");
  const profile = getProfile(pr.repo);
  const actionLabel = thenRunCi ? "Update branch & /ci run" : "Update branch";

  scheduleDeferredAction(`${shortRef(pr.repo, pr.number, state.prefs.defaultRepo)} · ${actionLabel}`, async () => {
    if (state.mode === "demo") {
      pr.behind = 0;
      pr.headOid = `u${Date.now().toString(16).padEnd(39, "0").slice(0, 39)}`;
      if (thenRunCi && profile.ciCommands?.run) {
        pr.comments.push({ login: state.user.login, text: profile.ciCommands.run, at: new Date().toISOString(), url: pr.url });
        pr.ci = {
          ...pr.ci,
          state: "running",
          running: [{ name: "buildkite/ci/pr/unit-backend", label: "unit-backend", state: "pending", jobKey: "ci/unit-backend" }],
          pending: 1,
        };
      }
      pushToast(`演示模式：已完成 ${actionLabel}`, "info");
      scheduleRender();
      return;
    }

    const oldOid = pr.headOid;
    await api.updateBranch(pr.repo, pr.number, oldOid);
    pushToast(`已触发分支同步（${shortRef(pr.repo, pr.number, state.prefs.defaultRepo)}）`, "info");
    const pin = state.board.pins.find((p) => p.key === pr.key);
    if (!thenRunCi || !profile.ciCommands?.run) {
      if (pin) setTimeout(() => refreshPin(pin, { force: true }), 2000);
      return;
    }

    // Wait for GitHub to materialize the merge commit before posting `/ci run`
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await new Promise((r) => setTimeout(r, 2000));
      const updated = await api.fetchPR(pin, profile, pr, { force: true });
      state.data.set(pr.key, updated);
      if (updated.headOid !== oldOid) {
        await api.postComment(pr.repo, pr.number, profile.ciCommands.run);
        pushToast(`分支已更新至 ${updated.headOid.slice(0, 7)}，已发送 ${profile.ciCommands.run}`, "info");
        scheduleRender();
        return;
      }
    }
    pushToast("分支已同步，但等待新 Commit 超时，请稍后手动点 Run CI。", "warn");
  });
}

function triggerActionsRerun(pr) {
  if (!pr || pr.state !== "OPEN") return;
  scheduleDeferredAction(`${shortRef(pr.repo, pr.number, state.prefs.defaultRepo)} · Rerun failed Actions`, async () => {
    if (state.mode === "demo") {
      pr.ci = { ...pr.ci, state: "running", failed: [], fail: 0, running: [{ label: "github-actions/retry", state: "pending" }], pending: 1 };
      pushToast("演示模式已重试失败的 GitHub Actions Jobs", "info");
      scheduleRender();
      return;
    }
    const count = await api.rerunFailedActionsWorkflows(pr.repo, pr.headOid);
    pushToast(count ? `已重试 ${count} 个失败的 Actions Workflow` : "未找到可重试的失败 Actions Workflow", "info");
    const pin = state.board.pins.find((p) => p.key === pr.key);
    if (pin) setTimeout(() => refreshPin(pin, { force: true }), 2000);
  });
}

function dispatchPrimaryAction(pr, actionId) {
  const profile = getProfile(pr.repo);
  if (actionId === "ci-run" && profile.ciCommands?.run) {
    triggerCommentAction(pr, profile.ciCommands.run, profile.ciCommands.run);
  } else if (actionId === "ci-retry" && profile.ciCommands?.retry) {
    triggerCommentAction(pr, profile.ciCommands.retry, profile.ciCommands.retry);
  } else if (actionId === "ci-cancel" && profile.ciCommands?.cancel) {
    triggerCommentAction(pr, profile.ciCommands.cancel, profile.ciCommands.cancel);
  } else if (actionId === "update-and-run") {
    triggerUpdateBranch(pr, true);
  } else if (actionId === "update-branch") {
    triggerUpdateBranch(pr, false);
  } else if (actionId === "actions-rerun") {
    triggerActionsRerun(pr);
  } else if (actionId === "merge") {
    openModal({ type: "merge", pr });
  }
}

/* ── Modals ────────────────────────────────────────────────────────────── */

function openModal(modal) {
  state.modal = modal;
  scheduleRender();
}

function closeModal() {
  state.modal = null;
  scheduleRender();
}

/* ── Mermaid Lazy Renderer ─────────────────────────────────────────────── */

let mermaidPromise = null;

async function renderMermaidBlocks(container) {
  const blocks = [...container.querySelectorAll("pre.mermaid-src")];
  if (!blocks.length) return;
  let mermaid;
  try {
    mermaidPromise ||= import(MERMAID_URL).then((m) => m.default);
    mermaid = await mermaidPromise;
  } catch {
    mermaidPromise = null;
    blocks[0].before(el("div", { class: "muted small", text: "Mermaid CDN 无法加载，以下降级显示图表源码：" }));
    return;
  }
  const isDark = (document.documentElement.dataset.theme || "").startsWith("dark");
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: isDark ? "dark" : "default",
  });
  for (const block of blocks) {
    const id = `dr-mermaid-${++state.seq}`;
    try {
      const { svg } = await mermaid.render(id, block.textContent);
      const fig = el("div", { class: "mermaid-figure" });
      fig.innerHTML = svg;
      block.replaceWith(fig);
    } catch (err) {
      document.getElementById(`d${id}`)?.remove();
      block.after(el("div", { class: "muted small", text: `Mermaid 图渲染失败：${String(err?.message || err).split("\n")[0]}` }));
    }
  }
}

/* ── Filtering ─────────────────────────────────────────────────────────── */

function getFilteredPins() {
  const q = state.query.trim().toLowerCase();
  return state.board.pins.filter((pin) => {
    const pr = state.data.get(pin.key);
    if (q) {
      const hay = `${pin.repo}#${pin.number} ${pr?.title || ""} ${pr?.author || ""} ${(pr?.labels || []).map((l) => l.name).join(" ")}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (state.filter === "all") return true;
    const split = pr ? splitFailures(pr, state.data, state.baselines) : null;
    const cls = classifyPR(pr, split, getProfile(pin.repo));
    if (state.filter === "attention") {
      return ["ci-failed-own", "needs-review", "conflicts", "changes-requested"].includes(cls.code);
    }
    if (state.filter === "ready") return cls.code === "ready-to-merge";
    if (state.filter === "ci") return ["ci-running", "ci-failed-flaky", "ci-not-started"].includes(cls.code);
    if (state.filter === "reviewed") return findReviewForPR(pr).status === "ready";
    if (state.filter === "following") return Boolean(pr && state.prefs.following.includes(pr.author));
    return true;
  });
}

/* ── Rendering ─────────────────────────────────────────────────────────── */

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function renderThemeSelect() {
  return el(
    "select",
    {
      id: "theme-selector",
      class: "theme-select",
      "aria-label": "切换主题",
      onChange: (e) => {
        applyTheme(e.target.value, true);
        scheduleRender();
      },
    },
    THEMES.map((t) =>
      el("option", { value: t.id, text: t.label, selected: t.id === state.themePref })
    )
  );
}

function renderSignIn() {
  let tokenVal = state.token;
  let rememberVal = state.remember;

  const form = el(
    "form",
    {
      onSubmit: (e) => {
        e.preventDefault();
        signInWithToken(tokenVal, rememberVal);
      },
    },
    [
      state.authError ? el("div", { class: "error-banner", text: state.authError }) : null,
      el("div", { class: "field" }, [
        el("label", { for: "gh-token-input", text: "GitHub Personal Access Token (Classic)" }),
        el("input", {
          id: "gh-token-input",
          class: "input mono",
          type: "password",
          placeholder: "ghp_xxxxxxxxxxxxxxxxxxxx",
          autocomplete: "off",
          value: tokenVal,
          onInput: (e) => {
            tokenVal = e.target.value;
          },
        }),
      ]),
      el("label", { class: "checkbox-row" }, [
        el("input", {
          id: "remember-token-checkbox",
          type: "checkbox",
          checked: rememberVal,
          onChange: (e) => {
            rememberVal = e.target.checked;
          },
        }),
        el("span", { text: "关闭标签页后保留 Token（存入本地 localStorage；不勾选仅存于本次会话）" }),
      ]),
      el("div", { class: "signin-actions" }, [
        el("button", {
          id: "btn-signin",
          type: "submit",
          class: "btn btn-primary",
          disabled: state.authLoading,
          text: state.authLoading ? "验证 Token 中…" : "连接 GitHub 看板",
        }),
        el("button", {
          id: "btn-demo-mode",
          type: "button",
          class: "btn",
          text: "体验演示模式 (Demo)",
          onClick: enterDemoMode,
        }),
      ]),
    ]
  );

  return el("div", { class: "signin-shell" }, [
    el("main", { class: "signin-card" }, [
      el("div", { class: "signin-header" }, [
        el("div", { class: "brand-mark" }, [
          el("span", { class: "brand-badge", text: "DR" }),
          el("h1", { text: "DeepReview" }),
        ]),
        renderThemeSelect(),
      ]),
      el("p", {
        class: "signin-lead",
        text: "纯静态 AI-Native GitHub PR Review 看板：零后端部署，浏览器直连 GitHub API，将待评审 PR、Buildkite Flaky 归因与 AI 评审报告汇聚一屏。",
      }),
      el("div", { class: "signin-features" }, [
        el("div", { class: "signin-feature" }, [
          el("strong", { text: "Buildkite / CI Flaky 归因" }),
          el("span", { text: "扫描 Base 最近 30 次提交与同板 PR，区分真故障与 Flaky。" }),
        ]),
        el("div", { class: "signin-feature" }, [
          el("strong", { text: "AI 报告 + 过期检测" }),
          el("span", { text: "比对 head_sha 自动识别新提交，支持 Mermaid 与英文评论一键复制。" }),
        ]),
        el("div", { class: "signin-feature" }, [
          el("strong", { text: "一站式 Maintainer 操作" }),
          el("span", { text: "Update branch、/ci run、/ci retry、Approve、Merge 均带 3 秒撤销或确认。" }),
        ]),
        el("div", { class: "signin-feature" }, [
          el("strong", { text: "10 套 GitHub 外观主题" }),
          el("span", { text: "浅色 / 深色 / 柔和深色 / 高对比 / 色盲友好，多标签页自动同步。" }),
        ]),
      ]),
      form,
      el("div", { class: "signin-footnote" }, [
        el("span", {
          text: "安全说明：Token 仅保存在你的浏览器中并直接请求 api.github.com，不会经过任何第三方服务器。公开仓库只需 public_repo 权限，私有仓库需 repo 权限。",
        }),
      ]),
    ]),
  ]);
}

function renderTopbar() {
  const rateLow = state.rate.remaining !== null && state.rate.remaining < RATE_FLOOR;
  return el("header", { class: "topbar" }, [
    el("div", { class: "topbar-left" }, [
      el("div", { class: "brand-mark" }, [
        el("span", { class: "brand-badge", text: "DR" }),
        el("h1", { class: "topbar-title", text: "DeepReview" }),
      ]),
      state.mode === "demo" ? el("span", { class: "demo-chip", text: "DEMO" }) : null,
      el(
        "button",
        {
          id: "btn-repo-switcher",
          class: "repo-switcher-btn",
          title: `当前默认仓库：${state.prefs.defaultRepo}（点击切换，快捷键 o）`,
          onClick: () => openRepoPicker(),
        },
        [
          el("span", { class: "repo-switcher-name", text: state.prefs.defaultRepo }),
          el("span", { class: "repo-switcher-caret", text: "▾" }),
        ]
      ),
      el("button", {
        id: "btn-add-pr",
        class: "btn btn-primary btn-sm",
        text: "+ 添加 PR",
        title: "快捷键 a",
        onClick: () => {
          ensureUserReposLoaded(false);
          openModal({
            type: "add-pr",
            tab: "review-requested",
            targetRepo: state.prefs.defaultRepo,
            search: "",
            results: [],
            loading: false,
          });
        },
      }),
      el("button", {
        id: "btn-refresh-all",
        class: "btn btn-sm",
        text: "刷新",
        title: "立即同步 PR 状态、Base 基线与 AI 报告索引 (快捷键 r)",
        onClick: () => refreshAll({ force: true }),
      }),
    ]),
    el("div", { class: "topbar-right" }, [
      state.rate.remaining !== null
        ? el("span", {
            class: `rate-pill${rateLow ? " low" : ""}`,
            title: "GitHub GraphQL 剩余配额（AI 报告使用独立 REST 配额）",
            text: `API ${state.rate.remaining}/${state.rate.limit || 5000}`,
          })
        : null,
      renderThemeSelect(),
      el("button", {
        id: "btn-shortcuts",
        class: "btn btn-ghost btn-sm",
        text: "?",
        title: "键盘快捷键",
        onClick: () => openModal({ type: "shortcuts" }),
      }),
      el("button", {
        id: "btn-settings",
        class: "btn btn-sm",
        text: "设置",
        onClick: () => openModal({ type: "settings" }),
      }),
      el("span", { class: "user-chip", text: `@${state.user?.login || ""}` }),
      el("button", {
        id: "btn-signout",
        class: "btn btn-ghost btn-sm",
        text: state.mode === "demo" ? "退出演示" : "退出",
        onClick: () => signOut(),
      }),
    ]),
  ]);
}

function renderBoardPane() {
  const allPins = state.board.pins;
  const visiblePins = getFilteredPins();
  const visibleKeys = new Set(visiblePins.map((p) => p.key));

  const counts = {
    all: allPins.length,
    attention: 0,
    ready: 0,
    ci: 0,
    reviewed: 0,
    following: 0,
  };
  for (const pin of allPins) {
    const pr = state.data.get(pin.key);
    const split = pr ? splitFailures(pr, state.data, state.baselines) : null;
    const cls = classifyPR(pr, split, getProfile(pin.repo));
    if (["ci-failed-own", "needs-review", "conflicts", "changes-requested"].includes(cls.code)) counts.attention += 1;
    if (cls.code === "ready-to-merge") counts.ready += 1;
    if (["ci-running", "ci-failed-flaky", "ci-not-started"].includes(cls.code)) counts.ci += 1;
    if (findReviewForPR(pr).status === "ready") counts.reviewed += 1;
    if (pr && state.prefs.following.includes(pr.author)) counts.following += 1;
  }

  const tabs = [
    { id: "all", label: "全部", count: counts.all },
    { id: "attention", label: "需关注", count: counts.attention },
    { id: "ready", label: "待合并", count: counts.ready },
    { id: "ci", label: "CI / Flaky", count: counts.ci },
    { id: "reviewed", label: "有 AI 报告", count: counts.reviewed },
    { id: "following", label: "关注作者", count: counts.following },
  ];

  const groupEls = state.board.groups.map((group) => {
    const groupPins = state.board.pins.filter((p) => p.group === group.id && visibleKeys.has(p.key));
    const block = el("section", {
      class: "group-block",
      dataset: { groupId: group.id },
      onDragover: (e) => {
        if (!state.dragPinKey) return;
        e.preventDefault();
        block.classList.add("drop-target");
      },
      onDragleave: () => block.classList.remove("drop-target"),
      onDrop: (e) => {
        e.preventDefault();
        block.classList.remove("drop-target");
        if (state.dragPinKey) {
          movePin(state.dragPinKey, group.id, null);
          state.dragPinKey = null;
        }
      },
    });

    block.append(
      el("div", { class: "group-header" }, [
        el(
          "button",
          {
            class: "group-title-btn",
            onClick: () => {
              group.collapsed = !group.collapsed;
              saveUserState();
              scheduleRender();
            },
          },
          [
            el("span", { text: group.collapsed ? "▸" : "▾" }),
            el("span", { text: group.name }),
            el("span", { class: "group-count", text: String(groupPins.length) }),
          ]
        ),
        el("div", { class: "group-actions" }, [
          el("button", {
            class: "btn btn-ghost btn-xs",
            text: "重命名",
            onClick: () => openModal({ type: "group-edit", mode: "rename", group }),
          }),
          state.board.groups.length > 1
            ? el("button", {
                class: "btn btn-ghost btn-xs",
                text: "删除",
                onClick: () => deleteGroup(group.id),
              })
            : null,
        ]),
      ])
    );

    if (!group.collapsed) {
      const rows = el("div", { class: "group-rows" });
      if (!groupPins.length) {
        rows.append(el("div", { class: "group-empty", text: "暂无 PR（可直接拖拽 PR 到此分组）" }));
      } else {
        for (const pin of groupPins) {
          rows.append(renderPRRow(pin, group.id));
        }
      }
      block.append(rows);
    }
    return block;
  });

  return el("aside", { class: "board-pane", style: `width: ${state.prefs.boardWidth}px` }, [
    el("div", { class: "board-toolbar" }, [
      el("div", { class: "board-search-row" }, [
        el("input", {
          id: "board-filter-input",
          class: "input board-search",
          type: "search",
          placeholder: "筛选看板 PR（编号 / 标题 / @作者 / 标签）…",
          value: state.query,
          onInput: (e) => {
            state.query = e.target.value;
            scheduleRender();
          },
        }),
        el("button", {
          id: "btn-new-group",
          class: "btn btn-sm",
          text: "+ 分组",
          title: "新建 PR 分组 (快捷键 g)",
          onClick: () => openModal({ type: "group-edit", mode: "create" }),
        }),
      ]),
      el(
        "div",
        { class: "filter-tabs" },
        tabs.map((tab) =>
          el(
            "button",
            {
              class: `filter-tab${state.filter === tab.id ? " active" : ""}`,
              onClick: () => {
                state.filter = tab.id;
                scheduleRender();
              },
            },
            [el("span", { text: tab.label }), el("span", { class: "filter-count", text: String(tab.count) })]
          )
        )
      ),
    ]),
    el("div", { class: "board-scroll" }, groupEls),
  ]);
}

function renderPRRow(pin, groupId) {
  const pr = state.data.get(pin.key);
  const st = state.status.get(pin.key);
  const profile = getProfile(pin.repo);
  const split = pr ? splitFailures(pr, state.data, state.baselines) : null;
  const cls = classifyPR(pr, split, profile);
  const reviewInfo = findReviewForPR(pr);
  const stale = reviewInfo.status === "ready" ? checkReviewStaleness(reviewInfo.review, pr?.headOid) : null;
  const verdictMeta = reviewInfo.review?.verdict ? REVIEW_VERDICTS[reviewInfo.review.verdict] : null;
  const unread = hasUnreadChange(pin);
  const followed = Boolean(pr && state.prefs.following.includes(pr.author));

  const row = el(
    "div",
    {
      class: `pr-row${state.cursor === pin.key ? " selected" : ""}`,
      draggable: true,
      dataset: { pinKey: pin.key },
      onClick: () => selectPin(pin.key),
      onDragstart: (e) => {
        state.dragPinKey = pin.key;
        row.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
      },
      onDragend: () => {
        state.dragPinKey = null;
        row.classList.remove("dragging");
      },
      onDragover: (e) => {
        if (!state.dragPinKey || state.dragPinKey === pin.key) return;
        e.preventDefault();
        e.stopPropagation();
        row.classList.add("drop-before");
      },
      onDragleave: () => row.classList.remove("drop-before"),
      onDrop: (e) => {
        if (!state.dragPinKey || state.dragPinKey === pin.key) return;
        e.preventDefault();
        e.stopPropagation();
        row.classList.remove("drop-before");
        movePin(state.dragPinKey, groupId, pin.key);
        state.dragPinKey = null;
      },
    },
    [
      unread
        ? el("span", { class: "pr-unread-dot", title: "自上次查看后状态有变化" })
        : el("span", { class: "pr-unread-spacer" }),
      el("div", { class: "pr-row-main" }, [
        el("div", { class: "pr-row-top" }, [
          el("span", { class: "pr-ref", text: shortRef(pin.repo, pin.number, state.prefs.defaultRepo) }),
          el("span", { class: "pr-title", text: pr?.title || (st?.error ? `加载失败：${st.error}` : "正在读取 PR…") }),
        ]),
        el("div", { class: "pr-row-sub" }, [
          el("span", { class: `status-badge tone-${cls.tone}`, text: cls.label }),
          verdictMeta
            ? el("span", {
                class: `review-chip tone-${verdictMeta.tone}${stale?.status === "stale" ? " stale" : ""}`,
                title: stale?.status === "stale" ? "AI 报告基于旧提交，PR 已有新代码" : "AI 报告覆盖最新提交",
                text: `${verdictMeta.short}${stale?.status === "stale" ? " · 旧" : ""}`,
              })
            : null,
          pr
            ? el("span", {
                class: `author-tag${followed ? " followed" : ""}`,
                text: `@${pr.author} · ${ago(pr.updatedAt)}`,
              })
            : null,
        ]),
      ]),
      cls.action
        ? el("div", { class: "pr-row-action" }, [
            el("button", {
              class: `btn btn-xs ${cls.action.style || ""}`.trim(),
              text: cls.action.label,
              onClick: (e) => {
                e.stopPropagation();
                selectPin(pin.key);
                dispatchPrimaryAction(pr, cls.action.id);
              },
            }),
          ])
        : null,
    ]
  );

  return row;
}

function renderDetailPane() {
  const pin = cursorPin();
  const pr = cursorPR();
  if (!pin || !pr) {
    return el("main", { class: "detail-pane" }, [
      el("div", { class: "detail-empty" }, [
        el("h2", { text: "选择一个 PR 开始 Review" }),
        el("p", { text: "点击左侧任意 PR 行查看 CI 基线归因、AI Review 报告以及一键 Maintainer 操作。" }),
        el("button", {
          class: "btn btn-primary",
          text: "+ 添加 PR 到看板",
          onClick: () => openModal({ type: "add-pr", tab: "review-requested", search: "", results: [], loading: false }),
        }),
      ]),
    ]);
  }

  const profile = getProfile(pr.repo);
  const split = splitFailures(pr, state.data, state.baselines);
  const cls = classifyPR(pr, split, profile);
  const reviewInfo = findReviewForPR(pr);
  const followed = state.prefs.following.includes(pr.author);

  return el("main", { class: "detail-pane" }, [
    // Header
    el("div", { class: "detail-header" }, [
      el("div", { class: "detail-meta-top" }, [
        el("div", { class: "detail-repo-ref" }, [
          el("a", { href: pr.url, target: "_blank", rel: "noopener", text: `${pr.repo}#${pr.number}` }),
          el("span", { class: `status-badge tone-${cls.tone}`, text: cls.label }),
          el("span", { class: "mono small muted", text: `head ${pr.headOid.slice(0, 8)} → ${pr.base}` }),
        ]),
        el("div", { class: "chip-list" }, [
          el("button", {
            class: "btn btn-xs",
            text: "刷新 PR",
            onClick: () => (state.mode === "live" ? refreshPin(pin, { force: true }) : pushToast("演示模式已刷新", "info", null, 1500)),
          }),
          el("button", {
            class: "btn btn-xs btn-ghost",
            text: "移出看板",
            onClick: () => unpinPR(pin.key),
          }),
        ]),
      ]),
      el("h2", { class: "detail-title", text: pr.title }),
      el("div", { class: "detail-facts" }, [
        el("span", { class: followed ? "author-tag followed" : "", text: `作者 @${pr.author}` }),
        el("button", {
          class: "btn btn-xs btn-ghost",
          text: followed ? "取消关注" : "+ 关注作者",
          onClick: () => toggleFollow(pr.author),
        }),
        el("span", { class: "diff-stat-add", text: `+${pr.additions}` }),
        el("span", { class: "diff-stat-del", text: `-${pr.deletions}` }),
        el("span", { text: `${pr.files} 个文件` }),
        typeof pr.behind === "number" && pr.behind > 0
          ? el("span", { class: "status-badge tone-warn", text: `落后 ${pr.base} ${pr.behind} 次提交` })
          : el("span", { class: "muted", text: `与 ${pr.base} 同步` }),
        el("span", { class: "muted", text: `更新于 ${ago(pr.updatedAt)} 前` }),
      ]),
    ]),

    // Status Banner
    el("div", { class: "status-banner" }, [
      el("div", { class: "status-banner-copy" }, [
        el("strong", { text: cls.label }),
        el("span", { text: cls.detail }),
      ]),
      cls.action
        ? el("button", {
            class: `btn ${cls.action.style || ""}`.trim(),
            text: cls.action.label,
            onClick: () => dispatchPrimaryAction(pr, cls.action.id),
          })
        : null,
    ]),

    // Maintainer Action Bar
    pr.state === "OPEN"
      ? el("div", { class: "action-bar" }, [
          pr.canUpdate
            ? el("button", {
                class: "btn btn-sm",
                text: "Update branch",
                title: "同步 Base 分支 (快捷键 u，3 秒内可撤销)",
                onClick: () => triggerUpdateBranch(pr, false),
              })
            : null,
          profile.ciCommands?.run
            ? el("button", {
                class: "btn btn-sm",
                text: profile.ciCommands.run,
                title: "触发 Buildkite CI（3 秒内可撤销）",
                onClick: () => triggerCommentAction(pr, profile.ciCommands.run, profile.ciCommands.run),
              })
            : null,
          profile.ciCommands?.retry
            ? el("button", {
                class: "btn btn-sm",
                text: profile.ciCommands.retry,
                title: "重试失败 Job（3 秒内可撤销）",
                onClick: () => triggerCommentAction(pr, profile.ciCommands.retry, profile.ciCommands.retry),
              })
            : null,
          profile.ciCommands?.cancel && pr.ci.state === "running"
            ? el("button", {
                class: "btn btn-sm",
                text: profile.ciCommands.cancel,
                onClick: () => triggerCommentAction(pr, profile.ciCommands.cancel, profile.ciCommands.cancel),
              })
            : null,
          !profile.ciCommands && pr.ci.state === "failed"
            ? el("button", {
                class: "btn btn-sm",
                text: "Retry failed Actions",
                onClick: () => triggerActionsRerun(pr),
              })
            : null,
          el("button", {
            class: "btn btn-sm",
            text: "Approve",
            title: "快捷键 v",
            onClick: () => openModal({ type: "approve", pr }),
          }),
          el("button", {
            class: "btn btn-sm",
            text: "Labels",
            title: "快捷键 l",
            onClick: () => openModal({ type: "labels", pr }),
          }),
          el("button", {
            class: "btn btn-sm btn-primary",
            text: "Merge…",
            title: "快捷键 m",
            onClick: () => openModal({ type: "merge", pr }),
          }),
        ])
      : null,

    // AI Review Panel
    renderAiReviewSection(pr, reviewInfo),

    // CI Jobs Panel
    renderCiSection(pr, split, profile),

    // Labels & Reviews Panel
    el("section", { class: "section-card" }, [
      el("div", { class: "section-head" }, [
        el("h3", { class: "section-title", text: "标签与评审状态" }),
        el("button", {
          class: "btn btn-xs",
          text: "编辑标签",
          onClick: () => openModal({ type: "labels", pr }),
        }),
      ]),
      el("div", { class: "chip-list", style: "margin-bottom: 10px" }, [
        ...(pr.labels.length
          ? pr.labels.map((lb) =>
              el("span", { class: "label-pill" }, [
                el("span", { class: "label-dot", style: `background: #${lb.color || "69786e"}` }),
                el("span", { text: lb.name }),
              ])
            )
          : [el("span", { class: "muted small", text: "暂无标签" })]),
      ]),
      el("div", { class: "chip-list" }, [
        ...(pr.reviews.length
          ? pr.reviews.map((r) =>
              el("span", {
                class: `status-badge tone-${r.state === "APPROVED" ? "good" : r.state === "CHANGES_REQUESTED" ? "bad" : "neutral"}`,
                text: `@${r.login}: ${r.state}`,
              })
            )
          : [el("span", { class: "muted small", text: "尚无正式 Review 记录" })]),
      ]),
    ]),

    // Recent Comments
    el("section", { class: "section-card" }, [
      el("div", { class: "section-head" }, [
        el("h3", { class: "section-title", text: "最新评论（含 CI 机器人回复）" }),
      ]),
      pr.comments.length
        ? el(
            "div",
            { class: "comment-list" },
            pr.comments.map((c) =>
              el("div", { class: "comment-item" }, [
                el("div", { class: "comment-head" }, [
                  el("strong", { text: `@${c.login}` }),
                  el("span", { text: `${ago(c.at)} 前` }),
                ]),
                el("div", { class: "comment-body", text: c.text }),
              ])
            )
          )
        : el("div", { class: "muted small", text: "暂无评论记录。" }),
    ]),
  ]);
}

function renderAiReviewSection(pr, info) {
  const skillCmd = `python3 skills/deepreview/scripts/fetch_pr_data.py ${pr.repo}#${pr.number} --include-ci --compare-base`;

  if (info.status === "indexing" || info.status === "loading") {
    return el("section", { class: "section-card ai-review-card" }, [
      el("div", { class: "section-head" }, [el("h3", { class: "section-title", text: "AI Review 报告" })]),
      el("div", { class: "muted small", text: "正在从报告仓库索引并读取 AI Review 报告…" }),
    ]);
  }

  if (info.status === "error") {
    return el("section", { class: "section-card ai-review-card" }, [
      el("div", { class: "section-head" }, [el("h3", { class: "section-title", text: "AI Review 报告" })]),
      el("div", { class: "error-banner", text: `读取报告失败：${info.error}` }),
    ]);
  }

  if (info.status !== "ready" || !info.review) {
    return el("section", { class: "section-card ai-review-card" }, [
      el("div", { class: "section-head" }, [
        el("h3", { class: "section-title", text: "AI Review 报告" }),
        el("span", { class: "status-badge tone-neutral", text: "No AI review yet" }),
      ]),
      el("p", {
        class: "muted small",
        style: "margin: 0 0 10px",
        text: "该 PR 还没有对应的 AI Review 报告。可在本地用 Claude Code / Antigravity 运行 DeepReview Skill，或触发 GitHub Actions 工作流生成并推送到报告仓库：",
      }),
      el("div", { class: "cmd-snippet" }, [
        el("code", { text: skillCmd }),
        el("button", {
          class: "btn btn-xs",
          text: "复制命令",
          onClick: () => copyText(skillCmd, "已复制拉取命令"),
        }),
      ]),
    ]);
  }

  const review = info.review;
  const verdictMeta = REVIEW_VERDICTS[review.verdict] || { text: "未标明结论", tone: "neutral" };
  const staleness = checkReviewStaleness(review, pr.headOid);

  return el("section", { class: "section-card ai-review-card" }, [
    el("div", { class: "section-head" }, [
      el("h3", { class: "section-title" }, [
        el("span", { text: "AI Review 报告" }),
        el("span", { class: "repo-pill", text: info.sourceLabel }),
        review.meta.domain ? el("span", { class: "repo-pill", text: review.meta.domain }) : null,
      ]),
      el("div", { class: "chip-list" }, [
        info.url
          ? el("a", { class: "btn btn-xs", href: info.url, target: "_blank", rel: "noopener", text: "GitHub 原文" })
          : null,
        el("button", {
          id: "btn-view-full-report",
          class: "btn btn-xs btn-primary",
          text: "查看完整报告 (i)",
          onClick: () => openReportModal(pr, info, "report"),
        }),
      ]),
    ]),

    el("div", { class: "ai-verdict-row" }, [
      el("span", { class: `verdict-pill tone-${verdictMeta.tone}`, text: verdictMeta.text }),
      review.meta.reviewed_at
        ? el("span", { class: "muted small", text: `评审于 ${ago(review.meta.reviewed_at)} 前 (${review.meta.reviewed_at.slice(0, 10)})` })
        : null,
      staleness.status === "fresh"
        ? el("span", { class: "fresh-note", text: `✓ 覆盖最新提交 ${staleness.prSha.slice(0, 7)}` })
        : staleness.status === "unknown"
          ? el("span", { class: "muted small", text: "未记录 head_sha（旧版报告格式）" })
          : null,
    ]),

    staleness.status === "stale"
      ? el("div", { class: "stale-alert" }, [
          el("span", {
            text: `PR has new commits since this review（报告基于 ${staleness.reviewSha.slice(0, 7)} → 当前 ${staleness.prSha.slice(0, 7)}）`,
          }),
          el("button", {
            class: "btn btn-xs btn-warn",
            text: "复制重跑命令",
            onClick: () => copyText(skillCmd, "已复制重跑命令"),
          }),
        ])
      : null,

    el("p", { class: "ai-summary-text", text: review.summary || "点击「查看完整报告」阅读详情。" }),

    el("div", { class: "ai-review-footer" }, [
      el("span", {
        class: "muted small",
        text: review.englishComments.length
          ? `含 ${review.englishComments.length} 条可直接粘贴的英文行级评论 (§9) 与总结评论 (§10)`
          : "点击查看完整架构图与审查细节",
      }),
      review.englishComments.length || review.overallEnglishSummary
        ? el("button", {
            id: "btn-open-en-comments",
            class: "btn btn-xs",
            text: "复制英文评论 (§9/§10)",
            onClick: () => openReportModal(pr, info, "comments"),
          })
        : null,
    ]),
  ]);
}

function renderCiSection(pr, split, profile) {
  const ci = pr.ci;
  const baseline = state.baselines.get(`${pr.repo}@${pr.base}`);
  const ciLabel = profile.ciPrefix
    ? `CI 检查（Buildkite · ${profile.mainPipeline || "all"}）`
    : "CI 检查（GitHub Actions / 通用）";

  const renderJobItem = (entry, isFlaky) => {
    const check = entry.check || entry;
    const ev = entry.evidence;
    return el("div", { class: "job-item" }, [
      check.url
        ? el("a", { class: "job-name", href: check.url, target: "_blank", rel: "noopener", text: check.label })
        : el("span", { class: "job-name", text: check.label }),
      el("div", { class: "job-evidence" }, [
        ev?.base
          ? el("span", { class: "evidence-pill base-hit", text: `${ev.base}/${ev.baseTotal} on ${pr.base}` })
          : null,
        ev?.others?.length
          ? el("span", {
              class: "evidence-pill",
              text: `also ${ev.others.map((o) => `#${o.number}`).join(" ")}`,
            })
          : null,
        isFlaky
          ? el("span", { class: "status-badge tone-warn", text: "疑似无关" })
          : check.state === "fail"
            ? el("span", { class: "status-badge tone-bad", text: "需排查" })
            : el("span", { class: "status-badge tone-running", text: "运行中" }),
      ]),
    ]);
  };

  return el("section", { class: "section-card" }, [
    el("div", { class: "section-head" }, [
      el("h3", { class: "section-title", text: ciLabel }),
      el("span", {
        class: "muted small mono",
        text: `pass ${ci.pass} · fail ${ci.fail} · run ${ci.pending}${baseline ? ` · base基线 ${baseline.total} commits` : ""}`,
      }),
    ]),
    split.own.length
      ? el("div", { class: "job-group" }, [
          el("div", { class: "job-group-label", text: `需要排查的失败 (${split.own.length})` }),
          el("div", { class: "job-list" }, split.own.map((e) => renderJobItem(e, false))),
        ])
      : null,
    split.shared.length
      ? el("div", { class: "job-group" }, [
          el("div", { class: "job-group-label", text: `疑似无关 / Flaky 失败 (${split.shared.length})` }),
          el("div", { class: "job-list" }, split.shared.map((e) => renderJobItem(e, true))),
        ])
      : null,
    ci.running.length
      ? el("div", { class: "job-group" }, [
          el("div", { class: "job-group-label", text: `正在运行 (${ci.running.length})` }),
          el("div", { class: "job-list" }, ci.running.map((chk) => renderJobItem(chk, false))),
        ])
      : null,
    !split.own.length && !split.shared.length && !ci.running.length
      ? el("div", {
          class: "muted small",
          text: ci.state === "passed" ? `全部 ${ci.pass} 个主门禁 CI 任务均已通过。` : "当前提交尚未开始跑 CI。",
        })
      : null,
    ci.aux.length
      ? el("div", { class: "muted small", style: "margin-top: 10px" }, [
          el("span", {
            text: `辅助 Buildkite 流水线（非阻塞）：${ci.aux.map((a) => `${a.label}(${a.state})`).join("，")}`,
          }),
        ])
      : null,
  ]);
}

/* ── Full AI Report Modal ──────────────────────────────────────────────── */

async function openReportModal(pr, info, initialTab = "report") {
  const modalState = {
    type: "report",
    pr,
    info,
    tab: initialTab,
    html: null,
    loading: true,
    error: null,
  };
  openModal(modalState);

  if (state.mode === "live") {
    const cachedDoc = state.reviewDocs.get(info.sha);
    if (cachedDoc?.renderedHtml) {
      modalState.html = cachedDoc.renderedHtml;
      modalState.loading = false;
      scheduleRender();
      return;
    }
    try {
      const rendered = await api.renderMarkdown(info.review.body, pr.repo);
      if (cachedDoc) cachedDoc.renderedHtml = rendered;
      modalState.html = rendered;
    } catch {
      modalState.html = renderLocalMarkdown(info.review.body);
    } finally {
      modalState.loading = false;
      scheduleRender();
    }
  } else {
    modalState.html = renderLocalMarkdown(info.review.body);
    modalState.loading = false;
    scheduleRender();
  }
}

function renderModal() {
  if (!state.modal) return null;
  const m = state.modal;

  const backdrop = el("div", {
    class: "modal-backdrop",
    onClick: (e) => {
      if (e.target === backdrop) closeModal();
    },
  });

  if (m.type === "report") {
    const review = m.info.review;
    const verdictMeta = REVIEW_VERDICTS[review.verdict] || { text: "AI Review", tone: "neutral" };
    const bodyEl = el("div", { class: "modal-body" });

    bodyEl.append(
      el("div", { class: "report-tabs" }, [
        el("button", {
          class: `btn btn-sm${m.tab === "report" ? " btn-primary" : ""}`,
          text: "完整中文报告 (Part A & B)",
          onClick: () => {
            m.tab = "report";
            scheduleRender();
          },
        }),
        el("button", {
          class: `btn btn-sm${m.tab === "comments" ? " btn-primary" : ""}`,
          text: `英文评论草稿 (§9: ${review.englishComments.length} 条 + §10)`,
          onClick: () => {
            m.tab = "comments";
            scheduleRender();
          },
        }),
      ])
    );

    if (m.tab === "report") {
      if (m.loading) {
        bodyEl.append(el("div", { class: "muted", text: "正在通过 GitHub /markdown API 渲染报告…" }));
      } else {
        const mdContainer = el("article", { class: "markdown-body" });
        const nodes = sanitizeMarkdownHtml(m.html || "", window.DOMParser);
        for (const n of nodes) mdContainer.append(n);
        bodyEl.append(mdContainer);
        queueMicrotask(() => renderMermaidBlocks(mdContainer));
      }
    } else {
      if (review.overallEnglishSummary) {
        bodyEl.append(
          el("div", { class: "en-comment-card" }, [
            el("div", { class: "en-comment-head" }, [
              el("span", { class: "en-comment-anchor", text: "§10 Overall Review Summary（主评论框）" }),
              el("div", { class: "chip-list" }, [
                el("button", {
                  class: "btn btn-xs btn-primary",
                  text: "复制总结评论",
                  onClick: () => copyText(review.overallEnglishSummary, "已复制 §10 英文总结评论"),
                }),
                el("button", {
                  class: "btn btn-xs",
                  text: "直接发到 PR 评论",
                  title: "3 秒撤销条保护",
                  onClick: () => {
                    closeModal();
                    triggerCommentAction(m.pr, review.overallEnglishSummary, "发送 §10 总结评论");
                  },
                }),
              ]),
            ]),
            el("pre", { class: "en-comment-body", text: review.overallEnglishSummary }),
          ])
        );
      }

      if (review.englishComments.length) {
        for (const c of review.englishComments) {
          bodyEl.append(
            el("div", { class: "en-comment-card" }, [
              el("div", { class: "en-comment-head" }, [
                el("span", { class: "en-comment-anchor", text: `${c.id} · ${c.anchor}` }),
                el("div", { class: "chip-list" }, [
                  c.severity ? el("span", { class: "muted small", text: c.severity }) : null,
                  el("button", {
                    class: "btn btn-xs",
                    text: "复制评论",
                    onClick: () => copyText(c.body, `已复制 ${c.id} (${c.anchor})`),
                  }),
                ]),
              ]),
              el("pre", { class: "en-comment-body", text: c.body }),
            ])
          );
        }
      } else {
        bodyEl.append(el("div", { class: "muted", text: "本报告中未提取到 §9 英文行级评论。" }));
      }
    }

    backdrop.append(
      el("div", { class: "modal-panel modal-wide" }, [
        el("div", { class: "modal-head" }, [
          el("div", { class: "chip-list" }, [
            el("h2", { text: `${m.pr.repo}#${m.pr.number} · AI Review 报告` }),
            el("span", { class: `verdict-pill tone-${verdictMeta.tone}`, text: verdictMeta.text }),
          ]),
          el("button", { class: "btn btn-sm", text: "关闭 (Esc)", onClick: closeModal }),
        ]),
        bodyEl,
      ])
    );
    return backdrop;
  }

  if (m.type === "repo-picker") {
    const queryRaw = m.query || "";
    const queryLower = queryRaw.trim().toLowerCase();
    const allOptions = getMergedRepoOptions(m.searchResults);
    const filtered = queryLower
      ? allOptions.filter(
          (item) =>
            item.fullName.toLowerCase().includes(queryLower) ||
            (item.description || "").toLowerCase().includes(queryLower)
        )
      : allOptions;

    const exactMatch = filtered.some((item) => item.fullName.toLowerCase() === queryLower);
    const canDirectSelect = isValidRepoName(queryRaw.trim()) && !exactMatch;

    const sourceLabelMap = {
      current: "当前默认",
      recent: "最近使用",
      pinned: "看板中",
      account: "我的仓库",
      search: "GitHub 搜索",
    };

    const runRemoteRepoSearch = async () => {
      const q = (m.query || "").trim();
      if (!q) return;
      if (state.mode !== "live") {
        if (isValidRepoName(q)) {
          m.onSelect(q);
        } else {
          pushToast("演示模式已按关键词过滤内置仓库；也可直接输入 owner/repo 选用", "info", null, 2800);
        }
        return;
      }
      m.searching = true;
      scheduleRender();
      try {
        m.searchResults = await api.searchRepos(q);
        if (!m.searchResults.length && isValidRepoName(q)) {
          pushToast(`未在公开搜索中找到 ${q}，可直接点击上方“直接选用”`, "info", null, 3000);
        }
      } catch (err) {
        pushToast(`仓库搜索失败：${err.message}`, "error");
      } finally {
        m.searching = false;
        scheduleRender();
      }
    };

    backdrop.append(
      el("div", { class: "modal-panel" }, [
        el("div", { class: "modal-head" }, [
          el("h2", { text: m.title || "选择默认仓库" }),
          el("div", { class: "chip-list" }, [
            state.mode === "live"
              ? el("button", {
                  class: "btn btn-xs",
                  disabled: state.reposLoading,
                  text: state.reposLoading ? "拉取中…" : "刷新我的仓库",
                  onClick: () => ensureUserReposLoaded(true),
                })
              : null,
            el("button", { class: "btn btn-sm", text: "关闭", onClick: closeModal }),
          ]),
        ]),
        el("div", { class: "modal-body" }, [
          el(
            "form",
            {
              style: "display: flex; gap: 8px",
              onSubmit: (e) => {
                e.preventDefault();
                runRemoteRepoSearch();
              },
            },
            [
              el("input", {
                id: "repo-picker-input",
                class: "input mono",
                type: "search",
                placeholder: "筛选我的仓库，或输入 owner/repo、关键词搜索 GitHub…",
                value: queryRaw,
                autofocus: true,
                onInput: (e) => {
                  m.query = e.target.value;
                  scheduleRender();
                },
              }),
              el("button", {
                type: "submit",
                class: "btn btn-primary",
                disabled: m.searching,
                text: m.searching ? "搜索中…" : "搜索 GitHub",
              }),
            ]
          ),
          state.reposError
            ? el("div", {
                class: "error-banner",
                style: "margin-top: 10px; margin-bottom: 0",
                text: `拉取账号仓库失败：${state.reposError}（仍可手动输入或搜索任意 owner/repo）`,
              })
            : null,
          el("div", { class: "repo-picker-list" }, [
            canDirectSelect
              ? el(
                  "button",
                  {
                    type: "button",
                    class: "repo-option",
                    onClick: () => m.onSelect(queryRaw.trim()),
                  },
                  [
                    el("div", { class: "repo-option-main" }, [
                      el("div", { class: "repo-option-head" }, [
                        el("span", { class: "repo-option-name", text: queryRaw.trim() }),
                        el("span", { class: "repo-badge current", text: "直接选用" }),
                      ]),
                      el("div", { class: "repo-option-desc", text: "直接将此仓库设为目标仓库（支持任意公开或有权限的私有仓库）" }),
                    ]),
                    el("span", { class: "btn btn-xs btn-primary", text: "选择" }),
                  ]
                )
              : null,
            state.reposLoading && !filtered.length
              ? el("div", { class: "muted small", style: "padding: 12px 4px", text: "正在拉取你账号可访问的 GitHub 仓库…" })
              : null,
            ...filtered.map((item) => {
              const isCurrent = item.fullName.toLowerCase() === String(m.currentValue || "").toLowerCase();
              return el(
                "button",
                {
                  type: "button",
                  class: `repo-option${isCurrent ? " active" : ""}`,
                  dataset: { repoFullName: item.fullName },
                  onClick: () => m.onSelect(item.fullName),
                },
                [
                  el("div", { class: "repo-option-main" }, [
                    el("div", { class: "repo-option-head" }, [
                      el("span", { class: "repo-option-name", text: item.fullName }),
                      isCurrent
                        ? el("span", { class: "repo-badge current", text: "✓ 当前默认" })
                        : el("span", { class: "repo-badge", text: sourceLabelMap[item.source] || item.source }),
                      item.isPrivate ? el("span", { class: "repo-badge", text: "Private" }) : null,
                    ]),
                    item.description ? el("div", { class: "repo-option-desc", text: item.description }) : null,
                  ]),
                  el("span", { class: "muted small mono", text: item.pushedAt ? ago(item.pushedAt) : "" }),
                ]
              );
            }),
            !state.reposLoading && !filtered.length && !canDirectSelect
              ? el("div", {
                  class: "muted small",
                  style: "padding: 12px 4px",
                  text: "未匹配到本地仓库列表，请点击「搜索 GitHub」或输入完整的 owner/repo。",
                })
              : null,
          ]),
        ]),
      ])
    );
    return backdrop;
  }

  if (m.type === "add-pr") {
    let inputVal = m.search || "";
    const targetRepo = m.targetRepo || state.prefs.defaultRepo;
    const repoChoices = getMergedRepoOptions();
    if (!repoChoices.some((r) => r.fullName.toLowerCase() === targetRepo.toLowerCase())) {
      repoChoices.unshift({ fullName: targetRepo, source: "current" });
    }

    const runSearch = async () => {
      const parsed = parseRefs(inputVal, targetRepo);
      if (parsed) {
        pinPRs(parsed);
        closeModal();
        return;
      }
      if (state.mode !== "live") {
        pushToast(`演示模式下请输入 PR 编号（如 120，将归属 ${targetRepo}）或粘贴 owner/repo#120`, "info");
        return;
      }
      m.loading = true;
      scheduleRender();
      try {
        const repoPart = `repo:${targetRepo}`;
        let extra = "";
        if (inputVal.startsWith("@")) extra = `author:${inputVal.slice(1)}`;
        else if (inputVal.trim()) extra = inputVal.trim();
        else if (m.tab === "review-requested") extra = `review-requested:${state.user.login}`;
        else if (m.tab === "mine") extra = `author:${state.user.login}`;
        else if (m.tab === "following" && state.prefs.following.length) {
          extra = state.prefs.following.map((u) => `author:${u}`).join(" ");
        }
        m.results = await api.searchPRs(`is:pr is:open ${repoPart} ${extra}`.trim());
      } catch (err) {
        pushToast(`搜索失败：${err.message}`, "error");
      } finally {
        m.loading = false;
        scheduleRender();
      }
    };

    const tabBtns = [
      { id: "review-requested", label: "等我 Review" },
      { id: "following", label: "关注作者" },
      { id: "mine", label: "我提交的" },
      { id: "recent", label: "最近 Open" },
    ];

    backdrop.append(
      el("div", { class: "modal-panel" }, [
        el("div", { class: "modal-head" }, [
          el("h2", { text: "添加 PR 到看板" }),
          el("button", { class: "btn btn-sm", text: "关闭", onClick: closeModal }),
        ]),
        el("div", { class: "modal-body" }, [
          el("div", { class: "add-pr-repo-bar" }, [
            el("label", { for: "add-pr-repo-select", text: "目标仓库" }),
            el(
              "select",
              {
                id: "add-pr-repo-select",
                class: "select",
                onChange: (e) => {
                  m.targetRepo = e.target.value;
                  m.results = [];
                  scheduleRender();
                },
              },
              repoChoices.map((r) =>
                el("option", { value: r.fullName, text: r.fullName, selected: r.fullName === targetRepo })
              )
            ),
            targetRepo !== state.prefs.defaultRepo
              ? el("button", {
                  type: "button",
                  class: "btn btn-xs",
                  text: "设为默认",
                  onClick: () => setDefaultRepo(targetRepo),
                })
              : null,
            el("button", {
              type: "button",
              class: "btn btn-xs",
              text: "搜索仓库…",
              onClick: () =>
                openRepoPicker({
                  title: "选择要添加 PR 的仓库",
                  currentValue: targetRepo,
                  onSelect: (picked) => {
                    m.targetRepo = picked;
                    m.results = [];
                    openModal(m);
                  },
                }),
            }),
          ]),
          el(
            "form",
            {
              style: "display: flex; gap: 8px; margin-bottom: 12px",
              onSubmit: (e) => {
                e.preventDefault();
                m.search = inputVal;
                runSearch();
              },
            },
            [
              el("input", {
                class: "input",
                placeholder: `粘贴 PR 链接 / #123（归属 ${targetRepo}）或输入关键词、@author 搜索…`,
                value: inputVal,
                autofocus: true,
                onInput: (e) => {
                  inputVal = e.target.value;
                  m.search = inputVal;
                },
              }),
              el("button", { type: "submit", class: "btn btn-primary", text: "添加 / 搜索" }),
            ]
          ),
          el(
            "div",
            { class: "filter-tabs" },
            tabBtns.map((tb) =>
              el("button", {
                class: `filter-tab${m.tab === tb.id ? " active" : ""}`,
                text: tb.label,
                onClick: () => {
                  m.tab = tb.id;
                  m.search = "";
                  inputVal = "";
                  runSearch();
                },
              })
            )
          ),
          m.loading
            ? el("div", { class: "muted small", style: "margin-top: 14px", text: "正在查询 GitHub PR…" })
            : el(
                "div",
                { class: "search-list" },
                m.results.length
                  ? m.results.map((item) => {
                      const repo = item.repository.nameWithOwner;
                      const pinned = state.board.pins.some((p) => p.key === pinKey(repo, item.number));
                      return el("div", { class: "search-item" }, [
                        el("div", { class: "search-item-info" }, [
                          el("div", { class: "search-item-title", text: `#${item.number} ${item.title}` }),
                          el("div", {
                            class: "search-item-meta",
                            text: `${repo} · @${item.author?.login || "ghost"} · ${ago(item.updatedAt)} 前`,
                          }),
                        ]),
                        el("button", {
                          class: `btn btn-xs${pinned ? "" : " btn-primary"}`,
                          disabled: pinned,
                          text: pinned ? "已在看板" : "+ 钉入",
                          onClick: () => pinPRs([{ repo, number: item.number }]),
                        }),
                      ]);
                    })
                  : [
                      el("div", {
                        class: "muted small",
                        style: "margin-top: 10px",
                        text: "支持一次粘贴多个 PR URL 或编号（空格/逗号分隔）直接钉入，或点击上方快捷标签检索。",
                      }),
                    ]
              ),
        ]),
      ])
    );
    return backdrop;
  }

  if (m.type === "approve") {
    let body = "";
    backdrop.append(
      el("div", { class: "modal-panel" }, [
        el("div", { class: "modal-head" }, [
          el("h2", { text: `Approve ${m.pr.repo}#${m.pr.number}` }),
          el("button", { class: "btn btn-sm", text: "取消", onClick: closeModal }),
        ]),
        el("div", { class: "modal-body" }, [
          el("p", { class: "muted small", style: "margin-top:0", text: m.pr.title }),
          el("div", { class: "field" }, [
            el("label", { text: "评审附言（可选）" }),
            el("textarea", {
              class: "textarea",
              rows: 4,
              placeholder: "LGTM!",
              onInput: (e) => {
                body = e.target.value;
              },
            }),
          ]),
        ]),
        el("div", { class: "modal-foot" }, [
          el("button", { class: "btn", text: "取消", onClick: closeModal }),
          el("button", {
            class: "btn btn-primary",
            text: "确认 Approve",
            onClick: async () => {
              try {
                if (state.mode === "demo") {
                  m.pr.reviewDecision = "APPROVED";
                  m.pr.reviews.push({ login: state.user.login, state: "APPROVED" });
                  pushToast(`演示模式已 Approve #${m.pr.number}`, "info");
                } else {
                  await api.approvePR(m.pr.repo, m.pr.number, body.trim());
                  pushToast(`已 Approve ${m.pr.repo}#${m.pr.number}`, "info");
                  const pin = state.board.pins.find((p) => p.key === m.pr.key);
                  if (pin) refreshPin(pin, { force: true });
                }
                closeModal();
              } catch (err) {
                pushToast(`Approve 失败：${err.message}`, "error");
              }
            },
          }),
        ]),
      ])
    );
    return backdrop;
  }

  if (m.type === "merge") {
    const profile = getProfile(m.pr.repo);
    let method = profile.mergeMethod || "squash";
    let title = `${m.pr.title} (#${m.pr.number})`;
    backdrop.append(
      el("div", { class: "modal-panel" }, [
        el("div", { class: "modal-head" }, [
          el("h2", { text: `Merge ${m.pr.repo}#${m.pr.number}` }),
          el("button", { class: "btn btn-sm", text: "取消", onClick: closeModal }),
        ]),
        el("div", { class: "modal-body" }, [
          el("div", { class: "field" }, [
            el("label", { text: "合并方式" }),
            el(
              "select",
              {
                class: "select",
                onChange: (e) => {
                  method = e.target.value;
                },
              },
              ["squash", "merge", "rebase"].map((opt) =>
                el("option", { value: opt, text: opt.toUpperCase(), selected: opt === method })
              )
            ),
          ]),
          el("div", { class: "field" }, [
            el("label", { text: "Commit 标题（Squash / Merge）" }),
            el("input", {
              class: "input",
              value: title,
              onInput: (e) => {
                title = e.target.value;
              },
            }),
          ]),
          el("p", {
            class: "muted small",
            text: `将校验 head_sha = ${m.pr.headOid.slice(0, 8)}，若期间有新提交 GitHub 会自动拒绝合并。`,
          }),
        ]),
        el("div", { class: "modal-foot" }, [
          el("button", { class: "btn", text: "取消", onClick: closeModal }),
          el("button", {
            class: "btn btn-primary",
            text: "确认 Merge",
            onClick: async () => {
              try {
                if (state.mode === "demo") {
                  m.pr.state = "MERGED";
                  pushToast(`演示模式已合入 #${m.pr.number} (${method})`, "info");
                } else {
                  await api.mergePR(m.pr.repo, m.pr.number, {
                    sha: m.pr.headOid,
                    mergeMethod: method,
                    commitTitle: method === "rebase" ? "" : title.trim(),
                  });
                  pushToast(`已成功合入 ${m.pr.repo}#${m.pr.number}`, "info");
                  const pin = state.board.pins.find((p) => p.key === m.pr.key);
                  if (pin) refreshPin(pin, { force: true });
                }
                closeModal();
              } catch (err) {
                pushToast(`合入失败：${err.message}`, "error");
              }
            },
          }),
        ]),
      ])
    );
    return backdrop;
  }

  if (m.type === "labels") {
    const profile = getProfile(m.pr.repo);
    const cachedLabels = state.labels.get(m.pr.repo);
    if (state.mode === "live" && (!cachedLabels || Date.now() - cachedLabels.at > LABELS_TTL_MS)) {
      api
        .loadLabels(m.pr.repo)
        .then((items) => {
          state.labels.set(m.pr.repo, { at: Date.now(), items });
          scheduleRender();
        })
        .catch(() => {});
    }
    const existingNames = new Set(m.pr.labels.map((l) => l.name));
    const allItems = cachedLabels?.items || profile.quickLabels.map((n) => ({ name: n, color: "0b69b5" }));

    const toggleLabel = async (lb) => {
      const has = existingNames.has(lb.name);
      try {
        if (state.mode === "demo") {
          m.pr.labels = has ? m.pr.labels.filter((x) => x.name !== lb.name) : [...m.pr.labels, lb];
          scheduleRender();
          return;
        }
        if (has) await api.removeLabel(m.pr.repo, m.pr.number, lb.name);
        else await api.addLabels(m.pr.repo, m.pr.number, [lb.name]);
        const pin = state.board.pins.find((p) => p.key === m.pr.key);
        if (pin) await refreshPin(pin, { force: true });
      } catch (err) {
        pushToast(`标签操作失败：${err.message}`, "error");
      }
    };

    backdrop.append(
      el("div", { class: "modal-panel" }, [
        el("div", { class: "modal-head" }, [
          el("h2", { text: `管理标签 · #${m.pr.number}` }),
          el("button", { class: "btn btn-sm", text: "完成", onClick: closeModal }),
        ]),
        el("div", { class: "modal-body" }, [
          el(
            "div",
            { class: "chip-list" },
            allItems.map((lb) => {
              const active = existingNames.has(lb.name);
              return el(
                "button",
                {
                  class: `btn btn-sm${active ? " btn-primary" : ""}`,
                  onClick: () => toggleLabel(lb),
                },
                [
                  el("span", { class: "label-dot", style: `background: #${lb.color || "69786e"}` }),
                  el("span", { text: `${active ? "✓ " : ""}${lb.name}` }),
                ]
              );
            })
          ),
        ]),
      ])
    );
    return backdrop;
  }

  if (m.type === "group-edit") {
    let val = m.group?.name || "";
    backdrop.append(
      el("div", { class: "modal-panel" }, [
        el("div", { class: "modal-head" }, [
          el("h2", { text: m.mode === "rename" ? "重命名分组" : "新建 PR 分组" }),
          el("button", { class: "btn btn-sm", text: "取消", onClick: closeModal }),
        ]),
        el("div", { class: "modal-body" }, [
          el("div", { class: "field" }, [
            el("label", { text: "分组名称" }),
            el("input", {
              class: "input",
              value: val,
              placeholder: "例如：P0 阻塞修复 / 本周发版",
              autofocus: true,
              onInput: (e) => {
                val = e.target.value;
              },
            }),
          ]),
        ]),
        el("div", { class: "modal-foot" }, [
          el("button", { class: "btn", text: "取消", onClick: closeModal }),
          el("button", {
            class: "btn btn-primary",
            text: "保存",
            onClick: () => {
              if (m.mode === "rename") renameGroup(m.group.id, val);
              else createGroup(val);
              closeModal();
            },
          }),
        ]),
      ])
    );
    return backdrop;
  }

  if (m.type === "settings") {
    ensureUserReposLoaded(false);
    m.draft ||= {
      defaultRepo: state.prefs.defaultRepo,
      interval: state.prefs.interval,
      defaultPreset: state.prefs.defaultPreset,
      followingText: state.prefs.following.join(", "),
      sourcesText: formatReviewSourcesText(state.prefs.reviewSources),
      profilesJson: JSON.stringify(state.prefs.customProfiles || {}, null, 2),
    };
    const draft = m.draft;
    const repoOptions = getMergedRepoOptions();
    const quickRepos = repoOptions.slice(0, 6);

    const exportBoard = () => {
      const blob = new Blob(
        [JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), prefs: state.prefs, board: state.board }, null, 2)],
        { type: "application/json" }
      );
      const url = URL.createObjectURL(blob);
      const a = el("a", { href: url, download: `deepreview-board-${new Date().toISOString().slice(0, 10)}.json` });
      a.click();
      URL.revokeObjectURL(url);
      pushToast("已导出看板备份 JSON", "info");
    };

    const importInput = el("input", {
      type: "file",
      accept: "application/json",
      style: "display:none",
      onChange: async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          const parsed = JSON.parse(await file.text());
          if (parsed.board?.groups && parsed.board?.pins) state.board = parsed.board;
          if (parsed.prefs) state.prefs = { ...state.prefs, ...parsed.prefs };
          saveUserState();
          closeModal();
          refreshAll({ force: true });
          pushToast("已成功导入看板配置", "info");
        } catch (err) {
          pushToast(`导入失败：${err.message}`, "error");
        }
      },
    });

    backdrop.append(
      el("div", { class: "modal-panel modal-wide" }, [
        el("div", { class: "modal-head" }, [
          el("h2", { text: "看板与 AI 报告源设置" }),
          el("button", { class: "btn btn-sm", text: "取消", onClick: closeModal }),
        ]),
        el("div", { class: "modal-body" }, [
          el("div", { class: "field" }, [
            el("label", { for: "settings-default-repo", text: "默认目标仓库 (owner/repo)" }),
            el("div", { class: "repo-combo-row" }, [
              el("input", {
                id: "settings-default-repo",
                class: "input mono",
                list: "settings-repo-datalist",
                value: draft.defaultRepo,
                placeholder: "选择或输入 owner/repo",
                onInput: (e) => {
                  draft.defaultRepo = e.target.value.trim();
                },
              }),
              el(
                "datalist",
                { id: "settings-repo-datalist" },
                repoOptions.map((r) => el("option", { value: r.fullName }))
              ),
              el("button", {
                id: "btn-settings-pick-repo",
                type: "button",
                class: "btn btn-sm",
                text: "点选仓库…",
                onClick: () =>
                  openRepoPicker({
                    title: "选择默认目标仓库",
                    currentValue: draft.defaultRepo,
                    onSelect: (picked) => {
                      draft.defaultRepo = picked;
                      openModal(m);
                    },
                  }),
              }),
            ]),
            quickRepos.length
              ? el(
                  "div",
                  { class: "chip-list", style: "margin-top: 6px" },
                  quickRepos.map((r) =>
                    el("button", {
                      type: "button",
                      class: `btn btn-xs${r.fullName.toLowerCase() === draft.defaultRepo.toLowerCase() ? " btn-primary" : ""}`,
                      text: r.fullName,
                      onClick: () => {
                        draft.defaultRepo = r.fullName;
                        scheduleRender();
                      },
                    })
                  )
                )
              : null,
          ]),
          el("div", { style: "display: grid; grid-template-columns: 1fr 1fr; gap: 12px" }, [
            el("div", { class: "field" }, [
              el("label", { text: "默认 CI 工作流预设" }),
              el(
                "select",
                {
                  class: "select",
                  onChange: (e) => {
                    draft.defaultPreset = e.target.value;
                  },
                },
                [
                  el("option", { value: "buildkite-default", text: "Buildkite (/ci run, /ci retry)", selected: draft.defaultPreset === "buildkite-default" }),
                  el("option", { value: "github-actions", text: "GitHub Actions / 通用", selected: draft.defaultPreset === "github-actions" }),
                ]
              ),
            ]),
            el("div", { class: "field" }, [
              el("label", { text: "轮询刷新间隔（后台标签页自动放慢 5 倍）" }),
              el(
                "select",
                {
                  class: "select",
                  onChange: (e) => {
                    draft.interval = Number(e.target.value);
                  },
                },
                [30, 60, 120, 300].map((s) =>
                  el("option", { value: String(s), text: `${s} 秒`, selected: draft.interval === s })
                )
              ),
            ]),
          ]),
          el("div", { class: "field" }, [
            el("label", { text: "AI Review 报告来源（每行一条，顺序即优先级：Label | owner/repo | path | prRepo）" }),
            el("textarea", {
              class: "textarea",
              rows: 4,
              value: draft.sourcesText,
              onInput: (e) => {
                draft.sourcesText = e.target.value;
              },
            }),
            el("span", {
              class: "muted small",
              text: "支持 {owner}、{repo}、{number} 占位符及 prRepo 填 * 通配所有仓库，例如：DeepReview | ekeneifobi12341111/deepreview | reports/{owner}/{repo}/pr-{number}-review.md | *",
            }),
          ]),
          el("div", { class: "field" }, [
            el("label", { text: "关注作者列表（逗号分隔 GitHub 用户名）" }),
            el("input", {
              class: "input mono",
              value: draft.followingText,
              onInput: (e) => {
                draft.followingText = e.target.value;
              },
            }),
          ]),
          el("div", { class: "field" }, [
            el("label", { text: "按仓库覆盖 CI Profile（高级 JSON，可选）" }),
            el("textarea", {
              class: "textarea",
              rows: 5,
              value: draft.profilesJson,
              onInput: (e) => {
                draft.profilesJson = e.target.value;
              },
            }),
          ]),
          el("div", { class: "chip-list" }, [
            el("button", { class: "btn btn-sm", text: "导出看板备份 (.json)", onClick: exportBoard }),
            el("button", { class: "btn btn-sm", text: "导入看板备份", onClick: () => importInput.click() }),
            importInput,
          ]),
        ]),
        el("div", { class: "modal-foot" }, [
          el("button", { class: "btn", text: "取消", onClick: closeModal }),
          el("button", {
            class: "btn btn-primary",
            text: "保存设置",
            onClick: () => {
              let customProfiles = {};
              try {
                customProfiles = draft.profilesJson.trim() ? JSON.parse(draft.profilesJson) : {};
              } catch (err) {
                return pushToast(`CI Profile JSON 格式有误：${err.message}`, "error");
              }
              const nextRepo = (draft.defaultRepo || DEFAULT_REPO).trim();
              if (!isValidRepoName(nextRepo)) {
                return pushToast("默认目标仓库格式应为 owner/repo", "error");
              }
              const parsedSources = parseReviewSourcesText(draft.sourcesText);
              const nextRecent = [
                nextRepo,
                ...(state.prefs.recentRepos || []).filter((r) => r.toLowerCase() !== nextRepo.toLowerCase()),
              ].slice(0, 12);
              state.prefs = {
                ...state.prefs,
                defaultRepo: nextRepo,
                recentRepos: nextRecent,
                interval: draft.interval,
                defaultPreset: draft.defaultPreset,
                following: draft.followingText
                  .split(/[\s,]+/)
                  .map((s) => s.replace(/^@/, "").trim())
                  .filter(Boolean),
                reviewSources: parsedSources.length ? parsedSources : DEFAULT_REVIEW_SOURCES,
                customProfiles,
              };
              saveUserState();
              closeModal();
              refreshReviewIndexes(true);
              pushToast("设置已保存", "info");
            },
          }),
        ]),
      ])
    );
    return backdrop;
  }

  if (m.type === "shortcuts") {
    const list = [
      ["j / k", "选中下一个 / 上一个 PR"],
      ["i", "打开完整 AI Review 报告"],
      ["o", "切换默认仓库"],
      ["a", "打开「添加 PR」弹窗"],
      ["r", "立即刷新所有 PR 与 AI 索引"],
      ["u", "Update branch（3 秒可撤销）"],
      ["v", "Approve 当前 PR"],
      ["m", "Merge 当前 PR"],
      ["l", "编辑当前 PR 标签"],
      ["g", "新建分组"],
      ["Esc", "关闭弹窗"],
    ];
    backdrop.append(
      el("div", { class: "modal-panel" }, [
        el("div", { class: "modal-head" }, [
          el("h2", { text: "键盘快捷键" }),
          el("button", { class: "btn btn-sm", text: "关闭", onClick: closeModal }),
        ]),
        el("div", { class: "modal-body" }, [
          el(
            "div",
            { class: "shortcut-grid" },
            list.map(([key, desc]) =>
              el("div", { class: "shortcut-row" }, [el("span", { text: desc }), el("kbd", { text: key })])
            )
          ),
        ]),
      ])
    );
    return backdrop;
  }

  return null;
}

function renderToasts() {
  if (!state.pending.length && !state.toasts.length) return null;
  return el("div", { class: "toast-stack" }, [
    ...state.pending.map((p) =>
      el("div", { class: "toast toast-pending" }, [
        el("span", { text: `3 秒后执行：${p.label}` }),
        el("button", {
          class: "btn btn-xs btn-warn",
          text: "撤销 (Undo)",
          onClick: () => cancelDeferredAction(p.id),
        }),
      ])
    ),
    ...state.toasts.map((t) =>
      el("div", { class: `toast toast-${t.kind}` }, [
        el("span", { text: t.message }),
        el("button", { class: "btn btn-ghost btn-xs", text: "×", onClick: () => dismissToast(t.id) }),
      ])
    ),
  ]);
}

function renderSplitDivider() {
  const divider = el("div", {
    class: "split-divider",
    title: "左右拖拽调整列表宽度",
    onMousedown: (e) => {
      e.preventDefault();
      divider.classList.add("dragging");
      const startX = e.clientX;
      const startW = state.prefs.boardWidth;
      const onMove = (ev) => {
        state.prefs.boardWidth = Math.max(BOARD_MIN, Math.min(BOARD_MAX, startW + (ev.clientX - startX)));
        const pane = document.querySelector(".board-pane");
        if (pane) pane.style.width = `${state.prefs.boardWidth}px`;
      };
      const onUp = () => {
        divider.classList.remove("dragging");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        saveUserState();
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
  });
  return divider;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;
  const active = document.activeElement;
  const preserveFocusIds = new Set(["board-filter-input", "repo-picker-input"]);
  const restoreId = active && preserveFocusIds.has(active.id) ? active.id : null;
  const selStart = restoreId ? active.selectionStart : null;
  const selEnd = restoreId ? active.selectionEnd : null;

  root.replaceChildren();

  if (state.mode === "auth") {
    root.append(renderSignIn());
  } else {
    root.append(renderTopbar());
    root.append(el("div", { class: "workspace" }, [renderBoardPane(), renderSplitDivider(), renderDetailPane()]));
  }

  const modal = renderModal();
  if (modal) root.append(modal);
  const toasts = renderToasts();
  if (toasts) root.append(toasts);

  if (restoreId) {
    const nextInput = document.getElementById(restoreId);
    if (nextInput) {
      nextInput.focus();
      if (selStart !== null && selEnd !== null) {
        nextInput.setSelectionRange(selStart, selEnd);
      }
    }
  }
}

/* ── Keyboard Shortcuts ────────────────────────────────────────────────── */

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.modal) {
    e.preventDefault();
    closeModal();
    return;
  }
  if (state.mode === "auth" || state.modal) return;
  const tag = document.activeElement?.tagName;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(tag) || e.metaKey || e.ctrlKey || e.altKey) return;

  const visible = getFilteredPins();
  const idx = visible.findIndex((p) => p.key === state.cursor);
  const pr = cursorPR();

  if (e.key === "j" && visible.length) {
    e.preventDefault();
    selectPin(visible[Math.min(visible.length - 1, idx + 1)].key);
  } else if (e.key === "k" && visible.length) {
    e.preventDefault();
    selectPin(visible[Math.max(0, idx - 1)].key);
  } else if (e.key === "i" && pr) {
    const info = findReviewForPR(pr);
    if (info.status === "ready") {
      e.preventDefault();
      openReportModal(pr, info, "report");
    }
  } else if (e.key === "o") {
    e.preventDefault();
    openRepoPicker();
  } else if (e.key === "a") {
    e.preventDefault();
    ensureUserReposLoaded(false);
    openModal({
      type: "add-pr",
      tab: "review-requested",
      targetRepo: state.prefs.defaultRepo,
      search: "",
      results: [],
      loading: false,
    });
  } else if (e.key === "r") {
    e.preventDefault();
    refreshAll({ force: true });
  } else if (e.key === "u" && pr) {
    e.preventDefault();
    triggerUpdateBranch(pr, false);
  } else if (e.key === "v" && pr) {
    e.preventDefault();
    openModal({ type: "approve", pr });
  } else if (e.key === "m" && pr) {
    e.preventDefault();
    openModal({ type: "merge", pr });
  } else if (e.key === "l" && pr) {
    e.preventDefault();
    openModal({ type: "labels", pr });
  } else if (e.key === "g") {
    e.preventDefault();
    openModal({ type: "group-edit", mode: "create" });
  } else if (e.key === "?") {
    e.preventDefault();
    openModal({ type: "shortcuts" });
  }
});

/* ── Boot ──────────────────────────────────────────────────────────────── */

applyTheme(state.themePref, false);
if (state.token) {
  signInWithToken(state.token, state.remember);
} else {
  render();
}
