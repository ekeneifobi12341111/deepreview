/* DeepReview Dashboard — Top Navigation Bar & Split Pane Divider */

import { signOut } from "../auth.js";
import { openAddPrModal, openRepoPicker } from "../board.js";
import { BOARD_MAX, BOARD_MIN, el, RATE_FLOOR } from "../dom.js";
import { openModal, saveUserState, state } from "../state.js";
import { refreshAll } from "../sync.js";
import { renderThemeSelect } from "../theme.js";

export function renderTopbar() {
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
        onClick: openAddPrModal,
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

export function renderSplitDivider() {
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
