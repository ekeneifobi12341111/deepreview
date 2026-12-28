/* DeepReview Dashboard — Maintainer Actions (with 3-Second Undo Bar) */

import { shortRef } from "../core.js";
import { pushToast, scheduleDeferredAction } from "./feedback.js";
import { getProfile, openModal, scheduleRender, state } from "./state.js";
import { api, refreshPin } from "./sync.js";

export function triggerCommentAction(pr, body, label) {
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

export function triggerUpdateBranch(pr, thenRunCi = false) {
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

export function triggerActionsRerun(pr) {
  if (!pr || pr.state !== "OPEN") return;
  scheduleDeferredAction(`${shortRef(pr.repo, pr.number, state.prefs.defaultRepo)} · Rerun failed Actions`, async () => {
    if (state.mode === "demo") {
      pr.ci = { ...pr.ci, state: "running", failed: [], fail: 0, running: [{ label: "github-actions/retry", state: "pending" }], pending: 1 };
      pushToast("演示模式已重试失败的 GitHub Actions Jobs", "info");
      scheduleRender();
      return;
    }
    const count = await api.rerunFailedActionsWorkflows(pr.repo, pr.headOid);
    pushToast(
      count
        ? `已重试 ${count} 个失败的 Actions Workflow`
        : "未找到可重试的失败 Actions Workflow（若尚未触发过运行，需新提交或 Update branch 触发）",
      count ? "info" : "warn"
    );
    const pin = state.board.pins.find((p) => p.key === pr.key);
    if (pin) setTimeout(() => refreshPin(pin, { force: true }), 2000);
  });
}

export function triggerActionsRerunAll(pr) {
  if (!pr || pr.state !== "OPEN") return;
  scheduleDeferredAction(`${shortRef(pr.repo, pr.number, state.prefs.defaultRepo)} · Re-run Actions`, async () => {
    if (state.mode === "demo") {
      pr.ci = {
        ...pr.ci,
        state: "running",
        failed: [],
        fail: 0,
        running: [{ label: "github-actions/validate", state: "pending" }],
        pending: 1,
      };
      pushToast("演示模式已重新运行 GitHub Actions Workflows", "info");
      scheduleRender();
      return;
    }
    const count = await api.rerunActionsWorkflows(pr.repo, pr.headOid);
    pushToast(
      count
        ? `已触发重新运行 ${count} 个 Actions Workflow`
        : "未找到该提交对应的 Actions 运行记录（GitHub Actions 需新提交或 Update branch 触发）",
      count ? "info" : "warn"
    );
    const pin = state.board.pins.find((p) => p.key === pr.key);
    if (pin) setTimeout(() => refreshPin(pin, { force: true }), 2000);
  });
}

export function dispatchPrimaryAction(pr, actionId) {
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
  } else if (actionId === "actions-rerun-all") {
    triggerActionsRerunAll(pr);
  } else if (actionId === "merge") {
    openModal({ type: "merge", pr });
  }
}
