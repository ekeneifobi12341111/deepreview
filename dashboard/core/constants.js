/* DeepReview Dashboard — Shared Constants & General Utilities */

export const STORAGE_KEYS = {
  token: "deepreview.githubToken",
  sessionToken: "deepreview.sessionToken",
  theme: "deepreview.theme",
};

export const THEMES = [
  { id: "system", label: "跟随系统 (System)" },
  { id: "light", label: "浅色默认 (Light)" },
  { id: "light-high-contrast", label: "浅色高对比 (Light HC)" },
  { id: "light-colorblind", label: "浅色色盲友好 (Protanopia)" },
  { id: "light-tritanopia", label: "浅色色盲友好 (Tritanopia)" },
  { id: "dark", label: "深色默认 (Dark)" },
  { id: "dark-dimmed", label: "柔和深色 (Dark Dimmed)" },
  { id: "dark-high-contrast", label: "深色高对比 (Dark HC)" },
  { id: "dark-colorblind", label: "深色色盲友好 (Protanopia)" },
  { id: "dark-tritanopia", label: "深色色盲友好 (Tritanopia)" },
];

export const REVIEW_VERDICTS = {
  block: { text: "🔴 BLOCK", short: "BLOCK", tone: "bad" },
  "needs-work": { text: "⚠️ NEEDS WORK", short: "NEEDS WORK", tone: "warn" },
  lgtm: { text: "✅ LGTM", short: "LGTM", tone: "good" },
};

export const ROADMAP_STATUSES = {
  aligned: { text: "Roadmap 已对齐", short: "对齐", tone: "good" },
  partial: { text: "Roadmap 部分对齐", short: "部分对齐", tone: "warn" },
  drifted: { text: "Roadmap 存在偏离", short: "偏离", tone: "bad" },
  "n/a": { text: "Roadmap N/A", short: "N/A", tone: "neutral" },
};

export const PROFILE_PRESETS = {
  "buildkite-default": {
    ciSystem: "buildkite",
    ciPrefix: "buildkite/",
    mainPipeline: "ci",
    ciCommands: {
      run: "/ci run",
      retry: "/ci retry",
      cancel: "/ci cancel",
      stale: "/ci run --allow-stale",
    },
    quickLabels: ["ready", "verified", "needs-review"],
    mergeMethod: "squash",
  },
  "github-actions": {
    ciSystem: "github-actions",
    ciPrefix: null,
    mainPipeline: null,
    ciCommands: null,
    quickLabels: ["ready", "approved", "bug"],
    mergeMethod: "squash",
  },
};

export const DEFAULT_REPO = "ekeneifobi12341111/deepreview";

export const DEFAULT_REVIEW_SOURCES = [
  {
    label: "DeepReview",
    repo: "ekeneifobi12341111/deepreview",
    path: "reports/{owner}/{repo}/pr-{number}-review.md",
    prRepo: "*",
  },
];

export const STATUS_STATES = {
  SUCCESS: "pass",
  FAILURE: "fail",
  ERROR: "fail",
  PENDING: "pending",
  EXPECTED: "pending",
};

export function safeUrl(url) {
  return /^https?:\/\//i.test(url || "") ? url : null;
}

export function pinKey(repo, number) {
  return `${repo}#${number}`;
}

export function shortRef(repo, number, defaultRepo) {
  return repo === defaultRepo ? `#${number}` : `${repo}#${number}`;
}

export function ago(value, now = Date.now()) {
  if (!value) return "";
  const seconds = Math.max(0, (now - new Date(value).getTime()) / 1000);
  if (Number.isNaN(seconds)) return "";
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}
