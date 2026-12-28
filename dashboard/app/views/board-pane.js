/* DeepReview Dashboard — Left Board Pane, Groups & PR Rows */

import { ago, checkReviewStaleness, classifyPR, REVIEW_VERDICTS, shortRef, splitFailures } from "../../core.js";
import { dispatchPrimaryAction } from "../actions.js";
import { deleteGroup, getFilteredPins, movePin, selectPin } from "../board.js";
import { el } from "../dom.js";
import { getProfile, hasUnreadChange, openModal, saveUserState, scheduleRender, state } from "../state.js";
import { findReviewForPR } from "../sync.js";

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
                text: `${verdictMeta.short}${reviewInfo.review?.reviewRound >= 2 ? ` · R${reviewInfo.review.reviewRound}` : ""}${stale?.status === "stale" ? " · 旧" : ""}`,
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

export function renderBoardPane() {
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
