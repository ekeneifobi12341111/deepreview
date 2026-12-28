/* DeepReview Dashboard — Add / Search PR Modal */

import { ago, parseRefs, pinKey } from "../../core.js";
import { openRepoPicker, pinPRs, setDefaultRepo } from "../board.js";
import { el } from "../dom.js";
import { pushToast } from "../feedback.js";
import { closeModal, getMergedRepoOptions, openModal, scheduleRender, state } from "../state.js";
import { api } from "../sync.js";

const ADD_PR_TABS = [
  { id: "review-requested", label: "等我 Review" },
  { id: "following", label: "关注作者" },
  { id: "mine", label: "我提交的" },
  { id: "recent", label: "最近 Open" },
];

export function renderAddPrModal(m) {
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

  return el("div", { class: "modal-panel" }, [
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
        ADD_PR_TABS.map((tb) =>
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
  ]);
}
