/* DeepReview Dashboard — Repository Picker Modal */

import { ago, isValidRepoName } from "../../core.js";
import { el } from "../dom.js";
import { pushToast } from "../feedback.js";
import { closeModal, getMergedRepoOptions, scheduleRender, state } from "../state.js";
import { api, ensureUserReposLoaded } from "../sync.js";

const SOURCE_LABEL_MAP = {
  current: "当前默认",
  recent: "最近使用",
  pinned: "看板中",
  account: "我的仓库",
  search: "GitHub 搜索",
};

export function renderRepoPickerModal(m) {
  const queryRaw = m.query || "";
  const queryLower = queryRaw.trim().toLowerCase();
  const allOptions = getMergedRepoOptions(m.searchResults);
  const filtered = queryLower
    ? allOptions.filter(
        (item) =>
          item.fullName.toLowerCase().includes(queryLower) ||
          (item.description || "").toLowerCase().includes(queryLower)
      )
    : allOptions;

  const exactMatch = filtered.some((item) => item.fullName.toLowerCase() === queryLower);
  const canDirectSelect = isValidRepoName(queryRaw.trim()) && !exactMatch;

  const runRemoteRepoSearch = async () => {
    const q = (m.query || "").trim();
    if (!q) return;
    if (state.mode !== "live") {
      if (isValidRepoName(q)) {
        m.onSelect(q);
      } else {
        pushToast("演示模式已按关键词过滤内置仓库；也可直接输入 owner/repo 选用", "info", null, 2800);
      }
      return;
    }
    m.searching = true;
    scheduleRender();
    try {
      m.searchResults = await api.searchRepos(q);
      if (!m.searchResults.length && isValidRepoName(q)) {
        pushToast(`未在公开搜索中找到 ${q}，可直接点击上方“直接选用”`, "info", null, 3000);
      }
    } catch (err) {
      pushToast(`仓库搜索失败：${err.message}`, "error");
    } finally {
      m.searching = false;
      scheduleRender();
    }
  };

  return el("div", { class: "modal-panel" }, [
    el("div", { class: "modal-head" }, [
      el("h2", { text: m.title || "选择默认仓库" }),
      el("div", { class: "chip-list" }, [
        state.mode === "live"
          ? el("button", {
              class: "btn btn-xs",
              disabled: state.reposLoading,
              text: state.reposLoading ? "拉取中…" : "刷新我的仓库",
              onClick: () => ensureUserReposLoaded(true),
            })
          : null,
        el("button", { class: "btn btn-sm", text: "关闭", onClick: closeModal }),
      ]),
    ]),
    el("div", { class: "modal-body" }, [
      el(
        "form",
        {
          style: "display: flex; gap: 8px",
          onSubmit: (e) => {
            e.preventDefault();
            runRemoteRepoSearch();
          },
        },
        [
          el("input", {
            id: "repo-picker-input",
            class: "input mono",
            type: "search",
            placeholder: "筛选我的仓库，或输入 owner/repo、关键词搜索 GitHub…",
            value: queryRaw,
            autofocus: true,
            onInput: (e) => {
              m.query = e.target.value;
              scheduleRender();
            },
          }),
          el("button", {
            type: "submit",
            class: "btn btn-primary",
            disabled: m.searching,
            text: m.searching ? "搜索中…" : "搜索 GitHub",
          }),
        ]
      ),
      state.reposError
        ? el("div", {
            class: "error-banner",
            style: "margin-top: 10px; margin-bottom: 0",
            text: `拉取账号仓库失败：${state.reposError}（仍可手动输入或搜索任意 owner/repo）`,
          })
        : null,
      el("div", { class: "repo-picker-list" }, [
        canDirectSelect
          ? el(
              "button",
              {
                type: "button",
                class: "repo-option",
                onClick: () => m.onSelect(queryRaw.trim()),
              },
              [
                el("div", { class: "repo-option-main" }, [
                  el("div", { class: "repo-option-head" }, [
                    el("span", { class: "repo-option-name", text: queryRaw.trim() }),
                    el("span", { class: "repo-badge current", text: "直接选用" }),
                  ]),
                  el("div", { class: "repo-option-desc", text: "直接将此仓库设为目标仓库（支持任意公开或有权限的私有仓库）" }),
                ]),
                el("span", { class: "btn btn-xs btn-primary", text: "选择" }),
              ]
            )
          : null,
        state.reposLoading && !filtered.length
          ? el("div", { class: "muted small", style: "padding: 12px 4px", text: "正在拉取你账号可访问的 GitHub 仓库…" })
          : null,
        ...filtered.map((item) => {
          const isCurrent = item.fullName.toLowerCase() === String(m.currentValue || "").toLowerCase();
          return el(
            "button",
            {
              type: "button",
              class: `repo-option${isCurrent ? " active" : ""}`,
              dataset: { repoFullName: item.fullName },
              onClick: () => m.onSelect(item.fullName),
            },
            [
              el("div", { class: "repo-option-main" }, [
                el("div", { class: "repo-option-head" }, [
                  el("span", { class: "repo-option-name", text: item.fullName }),
                  isCurrent
                    ? el("span", { class: "repo-badge current", text: "✓ 当前默认" })
                    : el("span", { class: "repo-badge", text: SOURCE_LABEL_MAP[item.source] || item.source }),
                  item.isPrivate ? el("span", { class: "repo-badge", text: "Private" }) : null,
                ]),
                item.description ? el("div", { class: "repo-option-desc", text: item.description }) : null,
              ]),
              el("span", { class: "muted small mono", text: item.pushedAt ? ago(item.pushedAt) : "" }),
            ]
          );
        }),
        !state.reposLoading && !filtered.length && !canDirectSelect
          ? el("div", {
              class: "muted small",
              style: "padding: 12px 4px",
              text: "未匹配到本地仓库列表，请点击「搜索 GitHub」或输入完整的 owner/repo。",
            })
          : null,
      ]),
    ]),
  ]);
}
