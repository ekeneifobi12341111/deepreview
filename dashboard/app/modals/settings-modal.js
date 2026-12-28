/* DeepReview Dashboard — Settings & Backup Import/Export Modal */

import {
  DEFAULT_REPO,
  DEFAULT_REVIEW_SOURCES,
  formatReviewSourcesText,
  isValidRepoName,
  parseReviewSourcesText,
} from "../../core.js";
import { openRepoPicker } from "../board.js";
import { el } from "../dom.js";
import { pushToast } from "../feedback.js";
import { closeModal, getMergedRepoOptions, openModal, saveUserState, scheduleRender, state } from "../state.js";
import { ensureUserReposLoaded, recomputeAllPRsCi, refreshAll, refreshReviewIndexes } from "../sync.js";

export function renderSettingsModal(m) {
  ensureUserReposLoaded(false);
  m.draft ||= {
    defaultRepo: state.prefs.defaultRepo,
    interval: state.prefs.interval,
    defaultPreset: state.prefs.defaultPreset,
    followingText: state.prefs.following.join(", "),
    sourcesText: formatReviewSourcesText(state.prefs.reviewSources),
    profilesJson: JSON.stringify(state.prefs.customProfiles || {}, null, 2),
  };
  const draft = m.draft;
  const repoOptions = getMergedRepoOptions();
  const quickRepos = repoOptions.slice(0, 6);

  const exportBoard = () => {
    const blob = new Blob(
      [JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), prefs: state.prefs, board: state.board }, null, 2)],
      { type: "application/json" }
    );
    const url = URL.createObjectURL(blob);
    const a = el("a", { href: url, download: `deepreview-board-${new Date().toISOString().slice(0, 10)}.json` });
    a.click();
    URL.revokeObjectURL(url);
    pushToast("已导出看板备份 JSON", "info");
  };

  const importInput = el("input", {
    type: "file",
    accept: "application/json",
    style: "display:none",
    onChange: async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (parsed.board?.groups && parsed.board?.pins) state.board = parsed.board;
        if (parsed.prefs) state.prefs = { ...state.prefs, ...parsed.prefs };
        saveUserState();
        closeModal();
        refreshAll({ force: true });
        pushToast("已成功导入看板配置", "info");
      } catch (err) {
        pushToast(`导入失败：${err.message}`, "error");
      }
    },
  });

  return el("div", { class: "modal-panel modal-wide" }, [
    el("div", { class: "modal-head" }, [
      el("h2", { text: "看板与 AI 报告源设置" }),
      el("button", { class: "btn btn-sm", text: "取消", onClick: closeModal }),
    ]),
    el("div", { class: "modal-body" }, [
      el("div", { class: "field" }, [
        el("label", { for: "settings-default-repo", text: "默认目标仓库 (owner/repo)" }),
        el("div", { class: "repo-combo-row" }, [
          el("input", {
            id: "settings-default-repo",
            class: "input mono",
            list: "settings-repo-datalist",
            value: draft.defaultRepo,
            placeholder: "选择或输入 owner/repo",
            onInput: (e) => {
              draft.defaultRepo = e.target.value.trim();
            },
          }),
          el(
            "datalist",
            { id: "settings-repo-datalist" },
            repoOptions.map((r) => el("option", { value: r.fullName }))
          ),
          el("button", {
            id: "btn-settings-pick-repo",
            type: "button",
            class: "btn btn-sm",
            text: "点选仓库…",
            onClick: () =>
              openRepoPicker({
                title: "选择默认目标仓库",
                currentValue: draft.defaultRepo,
                onSelect: (picked) => {
                  draft.defaultRepo = picked;
                  openModal(m);
                },
              }),
          }),
        ]),
        quickRepos.length
          ? el(
              "div",
              { class: "chip-list", style: "margin-top: 6px" },
              quickRepos.map((r) =>
                el("button", {
                  type: "button",
                  class: `btn btn-xs${r.fullName.toLowerCase() === draft.defaultRepo.toLowerCase() ? " btn-primary" : ""}`,
                  text: r.fullName,
                  onClick: () => {
                    draft.defaultRepo = r.fullName;
                    scheduleRender();
                  },
                })
              )
            )
          : null,
      ]),
      el("div", { style: "display: grid; grid-template-columns: 1fr 1fr; gap: 12px" }, [
        el("div", { class: "field" }, [
          el("label", { text: "默认 CI 工作流预设" }),
          el(
            "select",
            {
              class: "select",
              onChange: (e) => {
                draft.defaultPreset = e.target.value;
              },
            },
            [
              el("option", { value: "buildkite-default", text: "Buildkite (/ci run, /ci retry)", selected: draft.defaultPreset === "buildkite-default" }),
              el("option", { value: "github-actions", text: "GitHub Actions / 通用", selected: draft.defaultPreset === "github-actions" }),
            ]
          ),
        ]),
        el("div", { class: "field" }, [
          el("label", { text: "轮询刷新间隔（后台标签页自动放慢 5 倍）" }),
          el(
            "select",
            {
              class: "select",
              onChange: (e) => {
                draft.interval = Number(e.target.value);
              },
            },
            [30, 60, 120, 300].map((s) =>
              el("option", { value: String(s), text: `${s} 秒`, selected: draft.interval === s })
            )
          ),
        ]),
      ]),
      el("div", { class: "field" }, [
        el("label", { text: "AI Review 报告来源（每行一条，顺序即优先级：Label | owner/repo | path | prRepo）" }),
        el("textarea", {
          class: "textarea",
          rows: 4,
          value: draft.sourcesText,
          onInput: (e) => {
            draft.sourcesText = e.target.value;
          },
        }),
        el("span", {
          class: "muted small",
          text: "支持 {owner}、{repo}、{number} 占位符及 prRepo 填 * 通配所有仓库，例如：DeepReview | ekeneifobi12341111/deepreview | reports/{owner}/{repo}/pr-{number}-review.md | *",
        }),
      ]),
      el("div", { class: "field" }, [
        el("label", { text: "关注作者列表（逗号分隔 GitHub 用户名）" }),
        el("input", {
          class: "input mono",
          value: draft.followingText,
          onInput: (e) => {
            draft.followingText = e.target.value;
          },
        }),
      ]),
      el("div", { class: "field" }, [
        el("label", { text: "按仓库覆盖 CI Profile（高级 JSON，可选）" }),
        el("textarea", {
          class: "textarea",
          rows: 5,
          value: draft.profilesJson,
          onInput: (e) => {
            draft.profilesJson = e.target.value;
          },
        }),
      ]),
      el("div", { class: "chip-list" }, [
        el("button", { class: "btn btn-sm", text: "导出看板备份 (.json)", onClick: exportBoard }),
        el("button", { class: "btn btn-sm", text: "导入看板备份", onClick: () => importInput.click() }),
        importInput,
      ]),
    ]),
    el("div", { class: "modal-foot" }, [
      el("button", { class: "btn", text: "取消", onClick: closeModal }),
      el("button", {
        class: "btn btn-primary",
        text: "保存设置",
        onClick: () => {
          let customProfiles = {};
          try {
            customProfiles = draft.profilesJson.trim() ? JSON.parse(draft.profilesJson) : {};
          } catch (err) {
            return pushToast(`CI Profile JSON 格式有误：${err.message}`, "error");
          }
          const nextRepo = (draft.defaultRepo || DEFAULT_REPO).trim();
          if (!isValidRepoName(nextRepo)) {
            return pushToast("默认目标仓库格式应为 owner/repo", "error");
          }
          const parsedSources = parseReviewSourcesText(draft.sourcesText);
          const nextRecent = [
            nextRepo,
            ...(state.prefs.recentRepos || []).filter((r) => r.toLowerCase() !== nextRepo.toLowerCase()),
          ].slice(0, 12);
          state.prefs = {
            ...state.prefs,
            defaultRepo: nextRepo,
            recentRepos: nextRecent,
            interval: draft.interval,
            defaultPreset: draft.defaultPreset,
            following: draft.followingText
              .split(/[\s,]+/)
              .map((s) => s.replace(/^@/, "").trim())
              .filter(Boolean),
            reviewSources: parsedSources.length ? parsedSources : DEFAULT_REVIEW_SOURCES,
            customProfiles,
          };
          saveUserState();
          closeModal();
          recomputeAllPRsCi();
          refreshReviewIndexes(true);
          pushToast("设置已保存，CI 状态已按新预设更新", "info");
        },
      }),
    ]),
  ]);
}
