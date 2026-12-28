/* DeepReview Dashboard — Right Detail Pane */

import { ago, classifyPR, splitFailures } from "../../core.js";
import {
  dispatchPrimaryAction,
  triggerActionsRerun,
  triggerActionsRerunAll,
  triggerCommentAction,
  triggerUpdateBranch,
} from "../actions.js";
import { openAddPrModal, toggleFollow, unpinPR } from "../board.js";
import { el } from "../dom.js";
import { pushToast } from "../feedback.js";
import { cursorPin, cursorPR, getProfile, openModal, state } from "../state.js";
import { findReviewForPR, refreshPin } from "../sync.js";
import { renderAiReviewSection } from "./ai-review-section.js";
import { renderCiSection } from "./ci-section.js";

export function renderDetailPane() {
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
          onClick: openAddPrModal,
        }),
      ]),
    ]);
  }

  const profile = getProfile(pr.repo);
  const split = splitFailures(pr, state.data, state.baselines);
  const cls = classifyPR(pr, split, profile);
  const reviewInfo = findReviewForPR(pr);
  const followed = state.prefs.following.includes(pr.author);
  const usesActions = !profile.ciCommands || Boolean(pr.ci?.fallback);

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
          !usesActions && profile.ciCommands?.run
            ? el("button", {
                class: "btn btn-sm",
                text: profile.ciCommands.run,
                title: "触发 Buildkite CI（3 秒内可撤销）",
                onClick: () => triggerCommentAction(pr, profile.ciCommands.run, profile.ciCommands.run),
              })
            : null,
          !usesActions && profile.ciCommands?.retry
            ? el("button", {
                class: "btn btn-sm",
                text: profile.ciCommands.retry,
                title: "重试失败 Job（3 秒内可撤销）",
                onClick: () => triggerCommentAction(pr, profile.ciCommands.retry, profile.ciCommands.retry),
              })
            : null,
          !usesActions && profile.ciCommands?.cancel && pr.ci.state === "running"
            ? el("button", {
                class: "btn btn-sm",
                text: profile.ciCommands.cancel,
                onClick: () => triggerCommentAction(pr, profile.ciCommands.cancel, profile.ciCommands.cancel),
              })
            : null,
          usesActions && pr.ci.state === "failed"
            ? el("button", {
                class: "btn btn-sm",
                text: "Retry failed Actions",
                title: "重试失败的 GitHub Actions Jobs（3 秒内可撤销）",
                onClick: () => triggerActionsRerun(pr),
              })
            : null,
          usesActions && (pr.ci.state === "passed" || pr.ci.state === "failed")
            ? el("button", {
                class: "btn btn-sm",
                text: "Re-run Actions",
                title: "重新运行当前提交的 GitHub Actions Workflows（3 秒内可撤销）",
                onClick: () => triggerActionsRerunAll(pr),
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
