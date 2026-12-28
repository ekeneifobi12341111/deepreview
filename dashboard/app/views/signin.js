/* DeepReview Dashboard — Sign-in & Demo Entry View */

import { enterDemoMode, signInWithToken } from "../auth.js";
import { el } from "../dom.js";
import { state } from "../state.js";
import { renderThemeSelect } from "../theme.js";

export function renderSignIn() {
  let tokenVal = state.token;
  let rememberVal = state.remember;

  const form = el(
    "form",
    {
      onSubmit: (e) => {
        e.preventDefault();
        signInWithToken(tokenVal, rememberVal);
      },
    },
    [
      state.authError ? el("div", { class: "error-banner", text: state.authError }) : null,
      el("div", { class: "field" }, [
        el("label", { for: "gh-token-input", text: "GitHub Personal Access Token (Classic)" }),
        el("input", {
          id: "gh-token-input",
          class: "input mono",
          type: "password",
          placeholder: "ghp_xxxxxxxxxxxxxxxxxxxx",
          autocomplete: "off",
          value: tokenVal,
          onInput: (e) => {
            tokenVal = e.target.value;
          },
        }),
      ]),
      el("label", { class: "checkbox-row" }, [
        el("input", {
          id: "remember-token-checkbox",
          type: "checkbox",
          checked: rememberVal,
          onChange: (e) => {
            rememberVal = e.target.checked;
          },
        }),
        el("span", { text: "关闭标签页后保留 Token（存入本地 localStorage；不勾选仅存于本次会话）" }),
      ]),
      el("div", { class: "signin-actions" }, [
        el("button", {
          id: "btn-signin",
          type: "submit",
          class: "btn btn-primary",
          disabled: state.authLoading,
          text: state.authLoading ? "验证 Token 中…" : "连接 GitHub 看板",
        }),
        el("button", {
          id: "btn-demo-mode",
          type: "button",
          class: "btn",
          text: "体验演示模式 (Demo)",
          onClick: enterDemoMode,
        }),
      ]),
    ]
  );

  return el("div", { class: "signin-shell" }, [
    el("main", { class: "signin-card" }, [
      el("div", { class: "signin-header" }, [
        el("div", { class: "brand-mark" }, [
          el("span", { class: "brand-badge", text: "DR" }),
          el("h1", { text: "DeepReview" }),
        ]),
        renderThemeSelect(),
      ]),
      el("p", {
        class: "signin-lead",
        text: "纯静态 AI-Native GitHub PR Review 看板：零后端部署，浏览器直连 GitHub API，将待评审 PR、Buildkite Flaky 归因与 AI 评审报告汇聚一屏。",
      }),
      el("div", { class: "signin-features" }, [
        el("div", { class: "signin-feature" }, [
          el("strong", { text: "Buildkite / CI Flaky 归因" }),
          el("span", { text: "扫描 Base 最近 30 次提交与同板 PR，区分真故障与 Flaky。" }),
        ]),
        el("div", { class: "signin-feature" }, [
          el("strong", { text: "AI 报告 + 过期检测" }),
          el("span", { text: "比对 head_sha 自动识别新提交，支持 Mermaid 与英文评论一键复制。" }),
        ]),
        el("div", { class: "signin-feature" }, [
          el("strong", { text: "一站式 Maintainer 操作" }),
          el("span", { text: "Update branch、/ci run、/ci retry、Approve、Merge 均带 3 秒撤销或确认。" }),
        ]),
        el("div", { class: "signin-feature" }, [
          el("strong", { text: "10 套 GitHub 外观主题" }),
          el("span", { text: "浅色 / 深色 / 柔和深色 / 高对比 / 色盲友好，多标签页自动同步。" }),
        ]),
      ]),
      form,
      el("div", { class: "signin-footnote" }, [
        el("span", {
          text: "安全说明：Token 仅保存在你的浏览器中并直接请求 api.github.com，不会经过任何第三方服务器。公开仓库只需 public_repo 权限，私有仓库需 repo 权限。",
        }),
      ]),
    ]),
  ]);
}
