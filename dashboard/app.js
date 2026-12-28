/* DeepReview PR Dashboard — Application Entrypoint & Root Renderer */

import { signInWithToken, signOut } from "./app/auth.js";
import { el } from "./app/dom.js";
import { renderToasts } from "./app/feedback.js";
import { renderModal } from "./app/modals/index.js";
import { initKeyboardShortcuts } from "./app/shortcuts.js";
import { registerRenderer, state } from "./app/state.js";
import { setUnauthorizedHandler } from "./app/sync.js";
import { applyTheme, initThemeListeners } from "./app/theme.js";
import { renderBoardPane } from "./app/views/board-pane.js";
import { renderDetailPane } from "./app/views/detail-pane.js";
import { renderSignIn } from "./app/views/signin.js";
import { renderSplitDivider, renderTopbar } from "./app/views/topbar.js";

const PRESERVE_FOCUS_IDS = new Set(["board-filter-input", "repo-picker-input"]);

function render() {
  const root = document.getElementById("app");
  if (!root) return;
  const active = document.activeElement;
  const restoreId = active && PRESERVE_FOCUS_IDS.has(active.id) ? active.id : null;
  const selStart = restoreId ? active.selectionStart : null;
  const selEnd = restoreId ? active.selectionEnd : null;

  root.replaceChildren();

  if (state.mode === "auth") {
    root.append(renderSignIn());
  } else {
    root.append(renderTopbar());
    root.append(el("div", { class: "workspace" }, [renderBoardPane(), renderSplitDivider(), renderDetailPane()]));
  }

  const modal = renderModal();
  if (modal) root.append(modal);
  const toasts = renderToasts();
  if (toasts) root.append(toasts);

  if (restoreId) {
    const nextInput = document.getElementById(restoreId);
    if (nextInput) {
      nextInput.focus();
      if (selStart !== null && selEnd !== null) {
        nextInput.setSelectionRange(selStart, selEnd);
      }
    }
  }
}

setUnauthorizedHandler(signOut);
registerRenderer(render);
initThemeListeners();
initKeyboardShortcuts();

applyTheme(state.themePref, false);
if (state.token) {
  signInWithToken(state.token, state.remember);
} else {
  render();
}
