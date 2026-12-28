/* DeepReview Dashboard — PR Action, Group & Keyboard Shortcut Modals */

import { createGroup, renameGroup } from "../board.js";
import { el, LABELS_TTL_MS } from "../dom.js";
import { pushToast } from "../feedback.js";
import { closeModal, getProfile, scheduleRender, state } from "../state.js";
import { api, refreshPin } from "../sync.js";

export function renderApproveModal(m) {
  let body = "";
  return el("div", { class: "modal-panel" }, [
    el("div", { class: "modal-head" }, [
      el("h2", { text: `Approve ${m.pr.repo}#${m.pr.number}` }),
      el("button", { class: "btn btn-sm", text: "取消", onClick: closeModal }),
    ]),
    el("div", { class: "modal-body" }, [
      el("p", { class: "muted small", style: "margin-top:0", text: m.pr.title }),
      el("div", { class: "field" }, [
        el("label", { text: "评审附言（可选）" }),
        el("textarea", {
          class: "textarea",
          rows: 4,
          placeholder: "LGTM!",
          onInput: (e) => {
            body = e.target.value;
          },
        }),
      ]),
    ]),
    el("div", { class: "modal-foot" }, [
      el("button", { class: "btn", text: "取消", onClick: closeModal }),
      el("button", {
        class: "btn btn-primary",
        text: "确认 Approve",
        onClick: async () => {
          try {
            if (state.mode === "demo") {
              m.pr.reviewDecision = "APPROVED";
              m.pr.reviews.push({ login: state.user.login, state: "APPROVED" });
              pushToast(`演示模式已 Approve #${m.pr.number}`, "info");
            } else {
              await api.approvePR(m.pr.repo, m.pr.number, body.trim());
              pushToast(`已 Approve ${m.pr.repo}#${m.pr.number}`, "info");
              const pin = state.board.pins.find((p) => p.key === m.pr.key);
              if (pin) refreshPin(pin, { force: true });
            }
            closeModal();
          } catch (err) {
            pushToast(`Approve 失败：${err.message}`, "error");
          }
        },
      }),
    ]),
  ]);
}

export function renderMergeModal(m) {
  const profile = getProfile(m.pr.repo);
  let method = profile.mergeMethod || "squash";
  let title = `${m.pr.title} (#${m.pr.number})`;
  return el("div", { class: "modal-panel" }, [
    el("div", { class: "modal-head" }, [
      el("h2", { text: `Merge ${m.pr.repo}#${m.pr.number}` }),
      el("button", { class: "btn btn-sm", text: "取消", onClick: closeModal }),
    ]),
    el("div", { class: "modal-body" }, [
      el("div", { class: "field" }, [
        el("label", { text: "合并方式" }),
        el(
          "select",
          {
            class: "select",
            onChange: (e) => {
              method = e.target.value;
            },
          },
          ["squash", "merge", "rebase"].map((opt) =>
            el("option", { value: opt, text: opt.toUpperCase(), selected: opt === method })
          )
        ),
      ]),
      el("div", { class: "field" }, [
        el("label", { text: "Commit 标题（Squash / Merge）" }),
        el("input", {
          class: "input",
          value: title,
          onInput: (e) => {
            title = e.target.value;
          },
        }),
      ]),
      el("p", {
        class: "muted small",
        text: `将校验 head_sha = ${m.pr.headOid.slice(0, 8)}，若期间有新提交 GitHub 会自动拒绝合并。`,
      }),
    ]),
    el("div", { class: "modal-foot" }, [
      el("button", { class: "btn", text: "取消", onClick: closeModal }),
      el("button", {
        class: "btn btn-primary",
        text: "确认 Merge",
        onClick: async () => {
          try {
            if (state.mode === "demo") {
              m.pr.state = "MERGED";
              pushToast(`演示模式已合入 #${m.pr.number} (${method})`, "info");
            } else {
              await api.mergePR(m.pr.repo, m.pr.number, {
                sha: m.pr.headOid,
                mergeMethod: method,
                commitTitle: method === "rebase" ? "" : title.trim(),
              });
              pushToast(`已成功合入 ${m.pr.repo}#${m.pr.number}`, "info");
              const pin = state.board.pins.find((p) => p.key === m.pr.key);
              if (pin) refreshPin(pin, { force: true });
            }
            closeModal();
          } catch (err) {
            pushToast(`合入失败：${err.message}`, "error");
          }
        },
      }),
    ]),
  ]);
}

export function renderLabelsModal(m) {
  const profile = getProfile(m.pr.repo);
  const cachedLabels = state.labels.get(m.pr.repo);
  if (state.mode === "live" && (!cachedLabels || Date.now() - cachedLabels.at > LABELS_TTL_MS)) {
    api
      .loadLabels(m.pr.repo)
      .then((items) => {
        state.labels.set(m.pr.repo, { at: Date.now(), items });
        scheduleRender();
      })
      .catch(() => {});
  }
  const existingNames = new Set(m.pr.labels.map((l) => l.name));
  const allItems = cachedLabels?.items || profile.quickLabels.map((n) => ({ name: n, color: "0b69b5" }));

  const toggleLabel = async (lb) => {
    const has = existingNames.has(lb.name);
    try {
      if (state.mode === "demo") {
        m.pr.labels = has ? m.pr.labels.filter((x) => x.name !== lb.name) : [...m.pr.labels, lb];
        scheduleRender();
        return;
      }
      if (has) await api.removeLabel(m.pr.repo, m.pr.number, lb.name);
      else await api.addLabels(m.pr.repo, m.pr.number, [lb.name]);
      const pin = state.board.pins.find((p) => p.key === m.pr.key);
      if (pin) await refreshPin(pin, { force: true });
    } catch (err) {
      pushToast(`标签操作失败：${err.message}`, "error");
    }
  };

  return el("div", { class: "modal-panel" }, [
    el("div", { class: "modal-head" }, [
      el("h2", { text: `管理标签 · #${m.pr.number}` }),
      el("button", { class: "btn btn-sm", text: "完成", onClick: closeModal }),
    ]),
    el("div", { class: "modal-body" }, [
      el(
        "div",
        { class: "chip-list" },
        allItems.map((lb) => {
          const active = existingNames.has(lb.name);
          return el(
            "button",
            {
              class: `btn btn-sm${active ? " btn-primary" : ""}`,
              onClick: () => toggleLabel(lb),
            },
            [
              el("span", { class: "label-dot", style: `background: #${lb.color || "69786e"}` }),
              el("span", { text: `${active ? "✓ " : ""}${lb.name}` }),
            ]
          );
        })
      ),
    ]),
  ]);
}

export function renderGroupEditModal(m) {
  let val = m.group?.name || "";
  return el("div", { class: "modal-panel" }, [
    el("div", { class: "modal-head" }, [
      el("h2", { text: m.mode === "rename" ? "重命名分组" : "新建 PR 分组" }),
      el("button", { class: "btn btn-sm", text: "取消", onClick: closeModal }),
    ]),
    el("div", { class: "modal-body" }, [
      el("div", { class: "field" }, [
        el("label", { text: "分组名称" }),
        el("input", {
          class: "input",
          value: val,
          placeholder: "例如：P0 阻塞修复 / 本周发版",
          autofocus: true,
          onInput: (e) => {
            val = e.target.value;
          },
        }),
      ]),
    ]),
    el("div", { class: "modal-foot" }, [
      el("button", { class: "btn", text: "取消", onClick: closeModal }),
      el("button", {
        class: "btn btn-primary",
        text: "保存",
        onClick: () => {
          if (m.mode === "rename") renameGroup(m.group.id, val);
          else createGroup(val);
          closeModal();
        },
      }),
    ]),
  ]);
}

export function renderShortcutsModal() {
  const list = [
    ["j / k", "选中下一个 / 上一个 PR"],
    ["i", "打开完整 AI Review 报告"],
    ["o", "切换默认仓库"],
    ["a", "打开「添加 PR」弹窗"],
    ["r", "立即刷新所有 PR 与 AI 索引"],
    ["u", "Update branch（3 秒可撤销）"],
    ["v", "Approve 当前 PR"],
    ["m", "Merge 当前 PR"],
    ["l", "编辑当前 PR 标签"],
    ["g", "新建分组"],
    ["Esc", "关闭弹窗"],
  ];
  return el("div", { class: "modal-panel" }, [
    el("div", { class: "modal-head" }, [
      el("h2", { text: "键盘快捷键" }),
      el("button", { class: "btn btn-sm", text: "关闭", onClick: closeModal }),
    ]),
    el("div", { class: "modal-body" }, [
      el(
        "div",
        { class: "shortcut-grid" },
        list.map(([key, desc]) =>
          el("div", { class: "shortcut-row" }, [el("span", { text: desc }), el("kbd", { text: key })])
        )
      ),
    ]),
  ]);
}
