/* DeepReview Dashboard — Toasts, 3-Second Undo Queue & Clipboard */

import { ACTION_DELAY_MS, el } from "./dom.js";
import { scheduleRender, state } from "./state.js";

export function pushToast(message, kind = "info", action = null, duration = 4200) {
  const id = `t-${++state.seq}`;
  const item = { id, message, kind, action };
  state.toasts.push(item);
  scheduleRender();
  if (duration > 0) {
    setTimeout(() => dismissToast(id), duration);
  }
  return id;
}

export function dismissToast(id) {
  const before = state.toasts.length;
  state.toasts = state.toasts.filter((t) => t.id !== id);
  if (state.toasts.length !== before) scheduleRender();
}

export function scheduleDeferredAction(label, fn) {
  const id = `act-${++state.seq}`;
  const entry = { id, label, timer: null };
  entry.timer = setTimeout(async () => {
    state.pending = state.pending.filter((p) => p.id !== id);
    scheduleRender();
    try {
      await fn();
    } catch (err) {
      pushToast(`执行失败：${err.message}`, "error", null, 6000);
    }
  }, ACTION_DELAY_MS);
  state.pending.push(entry);
  scheduleRender();
}

export function cancelDeferredAction(id) {
  const idx = state.pending.findIndex((p) => p.id === id);
  if (idx < 0) return;
  clearTimeout(state.pending[idx].timer);
  const label = state.pending[idx].label;
  state.pending.splice(idx, 1);
  pushToast(`已撤销：${label}`, "info", null, 2500);
  scheduleRender();
}

export async function copyText(text, okMsg = "已复制到剪贴板") {
  try {
    await navigator.clipboard.writeText(text);
    pushToast(okMsg, "info", null, 2200);
  } catch {
    pushToast("复制失败，请手动选中复制", "warn");
  }
}

export function renderToasts() {
  if (!state.pending.length && !state.toasts.length) return null;
  return el("div", { class: "toast-stack" }, [
    ...state.pending.map((p) =>
      el("div", { class: "toast toast-pending" }, [
        el("span", { text: `3 秒后执行：${p.label}` }),
        el("button", {
          class: "btn btn-xs btn-warn",
          text: "撤销 (Undo)",
          onClick: () => cancelDeferredAction(p.id),
        }),
      ])
    ),
    ...state.toasts.map((t) =>
      el("div", { class: `toast toast-${t.kind}` }, [
        el("span", { text: t.message }),
        el("button", { class: "btn btn-ghost btn-xs", text: "×", onClick: () => dismissToast(t.id) }),
      ])
    ),
  ]);
}
