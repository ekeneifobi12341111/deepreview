/* DeepReview Dashboard — Theme Resolution, Sync & Selector */

import { STORAGE_KEYS, THEMES } from "../core.js";
import { el } from "./dom.js";
import { scheduleRender, state } from "./state.js";

const darkMedia = window.matchMedia?.("(prefers-color-scheme: dark)");

export function resolveTheme(pref) {
  if (pref === "system") return darkMedia?.matches ? "dark" : "light";
  return THEMES.some((t) => t.id === pref) ? pref : "light";
}

export function applyTheme(pref = state.themePref, persist = false) {
  state.themePref = pref;
  document.documentElement.dataset.theme = resolveTheme(pref);
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEYS.theme, pref);
    } catch {
      /* ignore */
    }
  }
}

export function initThemeListeners() {
  darkMedia?.addEventListener?.("change", () => {
    if (state.themePref === "system") applyTheme("system", false);
  });

  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEYS.theme && event.newValue) {
      applyTheme(event.newValue, false);
      scheduleRender();
    }
  });
}

export function renderThemeSelect() {
  return el(
    "select",
    {
      id: "theme-selector",
      class: "theme-select",
      "aria-label": "切换主题",
      onChange: (e) => {
        applyTheme(e.target.value, true);
        scheduleRender();
      },
    },
    THEMES.map((t) =>
      el("option", { value: t.id, text: t.label, selected: t.id === state.themePref })
    )
  );
}
