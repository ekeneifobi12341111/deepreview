/* DeepReview Dashboard — Keyboard Shortcuts */

import { triggerUpdateBranch } from "./actions.js";
import { getFilteredPins, openAddPrModal, openRepoPicker, selectPin } from "./board.js";
import { openReportModal } from "./modals/report-modal.js";
import { closeModal, cursorPR, openModal, state } from "./state.js";
import { findReviewForPR, refreshAll } from "./sync.js";

export function initKeyboardShortcuts() {
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && state.modal) {
      e.preventDefault();
      closeModal();
      return;
    }
    if (state.mode === "auth" || state.modal) return;
    const tag = document.activeElement?.tagName;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(tag) || e.metaKey || e.ctrlKey || e.altKey) return;

    const visible = getFilteredPins();
    const idx = visible.findIndex((p) => p.key === state.cursor);
    const pr = cursorPR();

    if (e.key === "j" && visible.length) {
      e.preventDefault();
      selectPin(visible[Math.min(visible.length - 1, idx + 1)].key);
    } else if (e.key === "k" && visible.length) {
      e.preventDefault();
      selectPin(visible[Math.max(0, idx - 1)].key);
    } else if (e.key === "i" && pr) {
      const info = findReviewForPR(pr);
      if (info.status === "ready") {
        e.preventDefault();
        openReportModal(pr, info, "report");
      }
    } else if (e.key === "o") {
      e.preventDefault();
      openRepoPicker();
    } else if (e.key === "a") {
      e.preventDefault();
      openAddPrModal();
    } else if (e.key === "r") {
      e.preventDefault();
      refreshAll({ force: true });
    } else if (e.key === "u" && pr) {
      e.preventDefault();
      triggerUpdateBranch(pr, false);
    } else if (e.key === "v" && pr) {
      e.preventDefault();
      openModal({ type: "approve", pr });
    } else if (e.key === "m" && pr) {
      e.preventDefault();
      openModal({ type: "merge", pr });
    } else if (e.key === "l" && pr) {
      e.preventDefault();
      openModal({ type: "labels", pr });
    } else if (e.key === "g") {
      e.preventDefault();
      openModal({ type: "group-edit", mode: "create" });
    } else if (e.key === "?") {
      e.preventDefault();
      openModal({ type: "shortcuts" });
    }
  });
}
