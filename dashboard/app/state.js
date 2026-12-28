/* DeepReview Dashboard — Application State, Persistence & Render Scheduler */

import {
  DEFAULT_REPO,
  DEFAULT_REVIEW_SOURCES,
  isValidRepoName,
  mergeRepoOptions,
  PROFILE_PRESETS,
  prSignature,
  resolveProfile,
  STORAGE_KEYS,
} from "../core.js";
import { store } from "./dom.js";

export const state = {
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

let renderFn = () => {};
let renderQueued = false;

export function registerRenderer(fn) {
  renderFn = fn;
}

export function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderFn();
  });
}

export function openModal(modal) {
  state.modal = modal;
  scheduleRender();
}

export function closeModal() {
  state.modal = null;
  scheduleRender();
}

export function scopedKey(suffix) {
  return `deepreview.v1.${state.user?.login || "anon"}.${suffix}`;
}

export function loadUserState() {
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

export function saveUserState() {
  if (state.mode !== "live") return;
  store.set(scopedKey("prefs"), state.prefs);
  store.set(scopedKey("board"), state.board);
}

export function getProfile(repo) {
  return resolveProfile(repo, state.prefs.customProfiles, state.prefs.defaultPreset);
}

export function getMergedRepoOptions(searchResults = []) {
  return mergeRepoOptions({
    currentRepo: state.prefs.defaultRepo,
    recentRepos: state.prefs.recentRepos,
    pinnedRepos: state.board.pins.map((p) => p.repo),
    userRepos: state.userRepos,
    searchResults,
  });
}

export function cursorPin() {
  return state.board.pins.find((p) => p.key === state.cursor) || null;
}

export function cursorPR() {
  const pin = cursorPin();
  return pin ? state.data.get(pin.key) || null : null;
}

export function hasUnreadChange(pin) {
  const pr = state.data.get(pin.key);
  return Boolean(pr && pin.seen && pin.seen !== prSignature(pr));
}
