/* DeepReview Dashboard — DOM Helpers, Storage Wrapper & UI Constants */

export const MERMAID_URL = "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
export const BASELINE_TTL_MS = 10 * 60 * 1000;
export const REVIEW_INDEX_TTL_MS = 10 * 60 * 1000;
export const REPOS_TTL_MS = 10 * 60 * 1000;
export const LABELS_TTL_MS = 24 * 60 * 60 * 1000;
export const ACTION_DELAY_MS = 3000;
export const RATE_FLOOR = 150;
export const BOARD_MIN = 300;
export const BOARD_MAX = 780;

export const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* ignore quota errors */
    }
  },
};

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "style") node.style.cssText = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k === "value") node.value = v;
    else if (k === "checked") node.checked = Boolean(v);
    else if (k.startsWith("on")) node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child !== null && child !== undefined && child !== false) node.append(child);
  }
  return node;
}
