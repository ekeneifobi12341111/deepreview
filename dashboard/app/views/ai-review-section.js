/* DeepReview Dashboard — AI Review Report Card Section */

import { ago, checkReviewStaleness, REVIEW_VERDICTS } from "../../core.js";
import { el } from "../dom.js";
import { copyText } from "../feedback.js";
import { openReportModal } from "../modals/report-modal.js";

export function renderAiReviewSection(pr, info) {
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
