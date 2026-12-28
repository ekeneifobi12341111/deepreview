/* DeepReview Dashboard — Authentication & Demo Mode Entry */

import { DEFAULT_REVIEW_SOURCES, STORAGE_KEYS } from "../core.js";
import { createDemoBundle } from "../demo.js";
import { pushToast } from "./feedback.js";
import { loadUserState, scheduleRender, state } from "./state.js";
import { api, ensureUserReposLoaded, refreshAll, startPolling, stopPolling } from "./sync.js";

export async function signInWithToken(token, remember) {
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

export function enterDemoMode() {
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

export function signOut(reason = "") {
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
