/* DeepReview Dashboard — Board Operations, Repo Switching & Filtering */

import { classifyPR, isValidRepoName, pinKey, prSignature, splitFailures } from "../core.js";
import { pushToast } from "./feedback.js";
import { closeModal, getProfile, openModal, saveUserState, scheduleRender, state } from "./state.js";
import { ensureUserReposLoaded, findReviewForPR, recomputeAllPRsCi, refreshPin, refreshReviewIndexes } from "./sync.js";

export function setRepoPreset(repo, preset) {
  if (!repo || !preset) return;
  const existing = state.prefs.customProfiles?.[repo];
  state.prefs.customProfiles = {
    ...(state.prefs.customProfiles || {}),
    [repo]: { ...(existing && typeof existing === "object" ? existing : {}), preset },
  };
  saveUserState();
  recomputeAllPRsCi();
  pushToast(`已将 ${repo} 的 CI 预设固定为 ${preset}`, "info", null, 3000);
}

export function setDefaultRepo(repo, { silent = false } = {}) {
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

export function openRepoPicker({ title = "选择默认仓库", currentValue = null, onSelect = null } = {}) {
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

export function openAddPrModal() {
  ensureUserReposLoaded(false);
  openModal({
    type: "add-pr",
    tab: "review-requested",
    targetRepo: state.prefs.defaultRepo,
    search: "",
    results: [],
    loading: false,
  });
}

export function selectPin(key) {
  state.cursor = key;
  const pin = state.board.pins.find((p) => p.key === key);
  const pr = state.data.get(key);
  if (pin && pr) {
    pin.seen = prSignature(pr);
    saveUserState();
  }
  scheduleRender();
}

export function pinPRs(refs, groupId = null) {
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

export function unpinPR(key) {
  const idx = state.board.pins.findIndex((p) => p.key === key);
  if (idx < 0) return;
  state.board.pins.splice(idx, 1);
  if (state.cursor === key) {
    state.cursor = state.board.pins[Math.min(idx, state.board.pins.length - 1)]?.key || null;
  }
  saveUserState();
  scheduleRender();
}

export function movePin(dragKey, targetGroupId, beforeKey = null) {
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

export function createGroup(name) {
  const clean = name.trim();
  if (!clean) return;
  state.board.groups.push({ id: `g-${Date.now()}`, name: clean, collapsed: false });
  saveUserState();
  scheduleRender();
}

export function renameGroup(groupId, name) {
  const g = state.board.groups.find((x) => x.id === groupId);
  if (g && name.trim()) {
    g.name = name.trim();
    saveUserState();
    scheduleRender();
  }
}

export function deleteGroup(groupId) {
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

export function toggleFollow(login) {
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

export function getFilteredPins() {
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
