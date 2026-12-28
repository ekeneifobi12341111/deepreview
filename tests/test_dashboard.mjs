import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildRerunCommand,
  checkReviewStaleness,
  classifyPR,
  isValidRepoName,
  mergeRepoOptions,
  normalizeChecks,
  parseDeltaCounts,
  parseRefs,
  parseReview,
  parseReviewerModels,
  parseReviewSourcesText,
  PROFILE_PRESETS,
  renderLocalMarkdown,
  resolveProfile,
  resolveSourceForRepo,
  selectCiChecks,
  splitFailures,
  summarizeCi,
} from "../dashboard/core.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sampleReportPath = path.resolve(__dirname, "../reports/example/demo-repo/pr-101-review.md");

test("parseRefs handles PR URLs, owner/repo#N, bare numbers, and rejects search text", () => {
  assert.deepEqual(
    parseRefs("https://github.com/vllm-project/vllm/pull/52921, example/demo#101 #7", "org/default"),
    [
      { repo: "vllm-project/vllm", number: 52921 },
      { repo: "example/demo", number: 101 },
      { repo: "org/default", number: 7 },
    ]
  );
  assert.equal(parseRefs("@alex-chen webhook"), null);
  assert.equal(parseRefs(""), null);
});

test("Buildkite /pr/ check normalization aligns PR jobs with base-branch baseline", () => {
  const profile = PROFILE_PRESETS["buildkite-default"];
  const checks = normalizeChecks([
    { __typename: "StatusContext", context: "buildkite/ci/pr", state: "FAILURE", createdAt: "2026-12-28T10:00:00Z" },
    { __typename: "StatusContext", context: "buildkite/ci/pr/flaky-e2e", state: "FAILURE", createdAt: "2026-12-28T10:01:00Z" },
    { __typename: "StatusContext", context: "buildkite/ci/pr/unit-core", state: "SUCCESS", createdAt: "2026-12-28T10:01:00Z" },
    { __typename: "StatusContext", context: "buildkite/amd-extra/pr/gpu", state: "FAILURE", createdAt: "2026-12-28T10:01:00Z" },
  ]);

  const ci = summarizeCi(checks, profile);
  assert.equal(ci.state, "failed");
  assert.equal(ci.failed.length, 1);
  assert.equal(ci.failed[0].jobKey, "ci/flaky-e2e");
  assert.equal(ci.aux.length, 1);

  const prA = { key: "org/r#1", repo: "org/r", number: 1, state: "OPEN", base: "main", ci };
  const prB = { key: "org/r#2", repo: "org/r", number: 2, state: "OPEN", base: "main", ci };
  const baselines = new Map([["org/r@main", { total: 20, counts: new Map([["ci/flaky-e2e", 3]]) }]]);
  const split = splitFailures(prA, [prA, prB], baselines);

  assert.equal(split.own.length, 0);
  assert.equal(split.shared.length, 1);
  assert.equal(split.shared[0].evidence.base, 3);
  assert.equal(split.shared[0].evidence.others.length, 1);

  const cls = classifyPR(prA, split, profile);
  assert.equal(cls.code, "ci-failed-flaky");
  assert.equal(cls.action.id, "ci-retry");
});

test("classifyPR maps all maintainer workflow states to exact buttons", () => {
  const bk = PROFILE_PRESETS["buildkite-default"];

  const behindPr = {
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    base: "main",
    behind: 3,
    canUpdate: true,
    ci: { state: "none", failed: [], running: [], pass: 0 },
  };
  assert.equal(classifyPR(behindPr, { own: [], shared: [] }, bk).action.id, "update-and-run");

  const readyPr = {
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    base: "main",
    behind: 0,
    reviewDecision: "APPROVED",
    ci: { state: "passed", failed: [], running: [], pass: 5 },
  };
  const readyCls = classifyPR(readyPr, { own: [], shared: [] }, bk);
  assert.equal(readyCls.label, "Ready to merge");
  assert.equal(readyCls.action.id, "merge");

  const conflictPr = { ...readyPr, mergeable: "CONFLICTING" };
  assert.equal(classifyPR(conflictPr, { own: [], shared: [] }, bk).label, "Merge conflicts");
});

test("parseReview extracts Front Matter, verdict, §1 summary, §9 English comments, §10 summary, and detects staleness", () => {
  const raw = fs.readFileSync(sampleReportPath, "utf-8");
  const parsed = parseReview(raw);

  assert.equal(parsed.meta.pr, "101");
  assert.equal(parsed.meta.repo, "example/demo-repo");
  assert.equal(parsed.verdict, "needs-work");
  assert.ok(parsed.summary.includes("Webhook"));
  assert.equal(parsed.englishComments.length, 3);
  assert.equal(parsed.englishComments[0].anchor, "src/api/webhook_worker.py:74-96");
  assert.ok(parsed.overallEnglishSummary.includes("webhook retry queue"));

  const fresh = checkReviewStaleness(parsed, "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b");
  assert.equal(fresh.status, "fresh");
  const stale = checkReviewStaleness(parsed, "0000000000000000000000000000000000000000");
  assert.equal(stale.status, "stale");
});

test("parseReview falls back to §8 verdict when Front Matter is absent", () => {
  const legacy = "# PR #9\n\n## 1. 总结\n\n简短总结。\n\n## 8. 结论 (Verdict)\n\n🔴 BLOCK — 存在空指针。\n";
  const parsed = parseReview(legacy);
  assert.equal(parsed.verdict, "block");
  assert.equal(checkReviewStaleness(parsed, "abc123").status, "unknown");
});

test("resolveSourceForRepo supports wildcard multi-repo templates and single-repo sources", () => {
  const sources = parseReviewSourcesText(`
    DeepReview | ekeneifobi12341111/deepreview | reports/{owner}/{repo}/pr-{number}-review.md | *
    vLLM ROCm | shen-shanshan/vllm-dev-skills | skills/vllm-rocm-pr-review/outputs/pr-{number}-review.md | vllm-project/vllm
  `);
  assert.equal(sources.length, 2);

  const wild = resolveSourceForRepo(sources[0], "example/demo-repo");
  assert.equal(wild.dir, "reports/example/demo-repo");
  assert.ok(wild.fileRegex.test("pr-101-review.md"));

  assert.equal(resolveSourceForRepo(sources[1], "example/demo-repo"), null);
  const specific = resolveSourceForRepo(sources[1], "vllm-project/vllm");
  assert.equal(specific.dir, "skills/vllm-rocm-pr-review/outputs");
});

test("resolveProfile merges custom overrides cleanly and renderLocalMarkdown escapes XSS while preserving Mermaid", () => {
  const custom = resolveProfile("org/web", { "org/web": { preset: "github-actions" } }, "buildkite-default");
  assert.equal(custom.ciPrefix, null);
  assert.equal(custom.ciCommands, null);

  const html = renderLocalMarkdown('<script>alert(1)</script>\n\n```mermaid\nflowchart TD\n  A --> B\n```');
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('<pre class="mermaid-src">flowchart TD'));
});

test("isValidRepoName and mergeRepoOptions deduplicate and preserve priority order with metadata", () => {
  assert.equal(isValidRepoName("vllm-project/vllm"), true);
  assert.equal(isValidRepoName("invalid-repo"), false);
  assert.equal(isValidRepoName("a/b/c"), false);

  const merged = mergeRepoOptions({
    currentRepo: "Example/Demo-Repo",
    recentRepos: ["vllm-project/vllm", "example/demo-repo"],
    pinnedRepos: ["example/billing-service"],
    userRepos: [
      { fullName: "example/demo-repo", isPrivate: true, description: "Demo desc" },
      { fullName: "org/new-repo", isPrivate: false, description: "New" },
    ],
    searchResults: [{ fullName: "org/new-repo" }, { fullName: "search/hit", description: "Found" }],
  });

  assert.deepEqual(
    merged.map((r) => [r.fullName, r.source]),
    [
      ["example/demo-repo", "current"],
      ["vllm-project/vllm", "recent"],
      ["example/billing-service", "pinned"],
      ["org/new-repo", "account"],
      ["search/hit", "search"],
    ]
  );
  assert.equal(merged[0].isPrivate, true);
  assert.equal(merged[0].description, "Demo desc");
});

test("modular dashboard styles.css @import targets exist and demo bundle loads reports cleanly", async () => {
  const dashboardDir = path.resolve(__dirname, "../dashboard");
  const stylesEntry = fs.readFileSync(path.join(dashboardDir, "styles.css"), "utf-8");
  const imports = [...stylesEntry.matchAll(/@import\s+url\(["']([^"']+)["']\);/g)].map((m) => m[1]);
  assert.ok(imports.length >= 5, "styles.css should import modular stylesheets");
  for (const rel of imports) {
    const full = path.resolve(dashboardDir, rel);
    assert.ok(fs.existsSync(full), `Missing imported stylesheet: ${rel}`);
    assert.ok(fs.readFileSync(full, "utf-8").trim().length > 0, `Empty stylesheet: ${rel}`);
  }

  const { createDemoBundle } = await import("../dashboard/demo.js");
  const bundle = createDemoBundle();
  assert.equal(bundle.pins.length, 6);
  assert.equal(bundle.demoReports.size, 4);
  assert.equal(bundle.demoReports.get("example/demo-repo#101").parsed.verdict, "needs-work");
});

test("summarizeCi auto-falls back to non-Buildkite checks (e.g. GitHub Actions) when no Buildkite checks exist", () => {
  const bk = PROFILE_PRESETS["buildkite-default"];
  const ghPassed = normalizeChecks([
    {
      __typename: "CheckRun",
      name: "validate",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      detailsUrl: "https://github.com/ekeneifobi12341111/deepreview/actions/runs/1",
      startedAt: "2026-12-28T11:51:09Z",
      checkSuite: { app: { slug: "github-actions" } },
    },
  ]);

  const ci = summarizeCi(ghPassed, bk);
  assert.equal(ci.fallback, true);
  assert.equal(ci.state, "passed");
  assert.equal(ci.pass, 1);
  assert.equal(ci.passedChecks.length, 1);
  assert.equal(ci.passedChecks[0].label, "validate");
  assert.equal(selectCiChecks(ghPassed, bk).length, 1);

  const pr = {
    key: "ekeneifobi12341111/deepreview#1",
    repo: "ekeneifobi12341111/deepreview",
    number: 1,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    base: "main",
    behind: 0,
    reviewDecision: null,
    ci,
  };
  const cls = classifyPR(pr, { own: [], shared: [] }, bk);
  assert.equal(cls.code, "needs-review");
  assert.equal(cls.label, "CI passed · needs review");

  // Flaky fallback failure should recommend GitHub Actions rerun instead of /ci retry
  const ghFailed = normalizeChecks([
    {
      __typename: "CheckRun",
      name: "validate",
      status: "COMPLETED",
      conclusion: "FAILURE",
      detailsUrl: "https://github.com/ekeneifobi12341111/deepreview/actions/runs/2",
      startedAt: "2026-12-28T11:52:09Z",
    },
  ]);
  const failedCi = summarizeCi(ghFailed, bk);
  assert.equal(failedCi.fallback, true);
  const failedPr = { ...pr, ci: failedCi };
  const baselines = new Map([["ekeneifobi12341111/deepreview@main", { total: 10, counts: new Map([["validate", 2]]) }]]);
  const split = splitFailures(failedPr, [failedPr], baselines);
  assert.equal(classifyPR(failedPr, split, bk).action.id, "actions-rerun");

  // Explicit strictCiPrefix disables fallback
  const strictCi = summarizeCi(ghPassed, { ...bk, strictCiPrefix: true });
  assert.equal(strictCi.fallback, false);
  assert.equal(strictCi.state, "none");
  assert.equal(strictCi.other.pass, 1);

  // Mixed Buildkite + GitHub Actions keeps Buildkite as gating CI without fallback
  const mixed = normalizeChecks([
    { __typename: "StatusContext", context: "buildkite/ci/pr/unit", state: "SUCCESS", createdAt: "2026-12-28T11:50:00Z" },
    { __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-28T11:51:00Z" },
  ]);
  const mixedCi = summarizeCi(mixed, bk);
  assert.equal(mixedCi.fallback, false);
  assert.equal(mixedCi.pass, 1);
  assert.equal(mixedCi.other.pass, 1);
});

test("parseReview extracts v2 Round, Delta counts, Roadmap anchor, and dual-model provenance with full backward compatibility", async () => {
  assert.deepEqual(parseDeltaCounts("resolved:2,open:1,new:0"), { resolved: 2, open: 1, new: 0 });
  assert.equal(parseDeltaCounts("bad-format"), null);
  assert.deepEqual(parseReviewerModels("anthropic:claude-sonnet-4 + openai:gpt-4.1"), [
    "anthropic:claude-sonnet-4",
    "openai:gpt-4.1",
  ]);

  // Legacy report keeps clean defaults
  const legacyRaw = fs.readFileSync(sampleReportPath, "utf-8");
  const legacyParsed = parseReview(legacyRaw);
  assert.equal(legacyParsed.reviewRound, 1);
  assert.equal(legacyParsed.hasRoundMeta, false);
  assert.equal(legacyParsed.deltaCounts, null);
  assert.equal(legacyParsed.roadmap, null);
  assert.equal(legacyParsed.isDualModel, false);

  // Demo PR #101 showcases v2 Round 2 + Roadmap + Dual-model metadata
  const { createDemoBundle } = await import("../dashboard/demo.js");
  const demo = createDemoBundle();
  const r101 = demo.demoReports.get("example/demo-repo#101").parsed;
  assert.equal(r101.reviewRound, 2);
  assert.equal(r101.deltaMode, "incremental");
  assert.deepEqual(r101.deltaCounts, { resolved: 1, open: 2, new: 0 });
  assert.equal(r101.roadmap.ref, "docs/webhook-reliability-roadmap.md");
  assert.equal(r101.roadmap.status, "partial");
  assert.equal(r101.isDualModel, true);
  assert.equal(r101.reviewerModels.length, 2);

  // buildRerunCommand appends --prev-report (and --roadmap) when an existing report is present
  const pr = { repo: "example/demo-repo", number: 101 };
  const initialCmd = buildRerunCommand(pr);
  assert.ok(!initialCmd.includes("--prev-report"));

  const rerunCmd = buildRerunCommand(pr, {
    status: "ready",
    path: "reports/example/demo-repo/pr-101-review.md",
    review: r101,
  });
  assert.ok(rerunCmd.includes("--prev-report reports/example/demo-repo/pr-101-review.md"));
  assert.ok(rerunCmd.includes("--roadmap docs/webhook-reliability-roadmap.md"));
});



