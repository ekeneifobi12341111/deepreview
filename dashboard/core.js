/* DeepReview Dashboard — Pure Core Logic (browser + Node.js testable ES module barrel) */

export {
  ago,
  DEFAULT_REPO,
  DEFAULT_REVIEW_SOURCES,
  pinKey,
  PROFILE_PRESETS,
  REVIEW_VERDICTS,
  safeUrl,
  shortRef,
  STATUS_STATES,
  STORAGE_KEYS,
  THEMES,
} from "./core/constants.js";
export { isValidRepoName, mergeRepoOptions, parseRefs, resolveProfile } from "./core/repos.js";
export {
  buildFailureIndex,
  classifyPR,
  isAuxCheck,
  isCiCheck,
  normalizeChecks,
  prSignature,
  selectCiChecks,
  splitFailures,
  summarizeCi,
} from "./core/ci.js";
export {
  checkReviewStaleness,
  cleanReviewSource,
  formatReviewSourcesText,
  markdownPlainText,
  parseReview,
  parseReviewSourcesText,
  resolveSourceForRepo,
} from "./core/reviews.js";
export { renderLocalMarkdown, sanitizeMarkdownHtml } from "./core/markdown.js";
