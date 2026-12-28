/* DeepReview Dashboard — Modal Dispatcher */

import { el } from "../dom.js";
import { closeModal, state } from "../state.js";
import { renderAddPrModal } from "./add-pr-modal.js";
import {
  renderApproveModal,
  renderGroupEditModal,
  renderLabelsModal,
  renderMergeModal,
  renderShortcutsModal,
} from "./pr-action-modals.js";
import { renderRepoPickerModal } from "./repo-picker-modal.js";
import { renderReportModal } from "./report-modal.js";
import { renderSettingsModal } from "./settings-modal.js";

const MODAL_RENDERERS = {
  report: renderReportModal,
  "repo-picker": renderRepoPickerModal,
  "add-pr": renderAddPrModal,
  approve: renderApproveModal,
  merge: renderMergeModal,
  labels: renderLabelsModal,
  "group-edit": renderGroupEditModal,
  settings: renderSettingsModal,
  shortcuts: renderShortcutsModal,
};

export function renderModal() {
  if (!state.modal) return null;
  const renderer = MODAL_RENDERERS[state.modal.type];
  if (!renderer) return null;

  const backdrop = el("div", {
    class: "modal-backdrop",
    onClick: (e) => {
      if (e.target === backdrop) closeModal();
    },
  });
  backdrop.append(renderer(state.modal));
  return backdrop;
}
