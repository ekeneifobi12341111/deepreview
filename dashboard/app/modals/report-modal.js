/* DeepReview Dashboard — Full AI Review Report & English Comments Modal */

import { renderLocalMarkdown, REVIEW_VERDICTS, ROADMAP_STATUSES, sanitizeMarkdownHtml } from "../../core.js";
import { triggerCommentAction } from "../actions.js";
import { el } from "../dom.js";
import { copyText } from "../feedback.js";
import { renderMermaidBlocks } from "../mermaid.js";
import { closeModal, openModal, scheduleRender, state } from "../state.js";
import { api } from "../sync.js";

export async function openReportModal(pr, info, initialTab = "report") {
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

export function renderReportModal(m) {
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

  const roadmapMeta =
    review.roadmap?.status && review.roadmap.status !== "n/a" ? ROADMAP_STATUSES[review.roadmap.status] : null;

  return el("div", { class: "modal-panel modal-wide" }, [
    el("div", { class: "modal-head" }, [
      el("div", { class: "chip-list" }, [
        el("h2", { text: `${m.pr.repo}#${m.pr.number} · AI Review 报告` }),
        el("span", { class: `verdict-pill tone-${verdictMeta.tone}`, text: verdictMeta.text }),
        review.reviewRound >= 2
          ? el("span", { class: "meta-pill round-pill", text: `Round ${review.reviewRound}` })
          : null,
        roadmapMeta
          ? el("span", {
              class: `meta-pill tone-${roadmapMeta.tone}`,
              title: `锚点: ${review.roadmap.ref || "-"}`,
              text: roadmapMeta.text,
            })
          : null,
        review.isDualModel
          ? el("span", {
              class: "meta-pill dual-model-pill",
              title: `双模型交叉复核: ${review.reviewerModels.join(" + ")}`,
              text: "双模型复核",
            })
          : null,
      ]),
      el("button", { class: "btn btn-sm", text: "关闭 (Esc)", onClick: closeModal }),
    ]),
    bodyEl,
  ]);
}
