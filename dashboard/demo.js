/* DeepReview Dashboard — Interactive Demo Dataset (no GitHub token required) */

import { normalizeChecks, parseReview, PROFILE_PRESETS, prSignature, summarizeCi } from "./core.js";
import { REPORT_101, REPORT_104_STALE, REPORT_108_LGTM, REPORT_119_BLOCK } from "./demo/reports.js";

function makeDemoPR(cfg) {
  const profile = PROFILE_PRESETS["buildkite-default"];
  const checks = normalizeChecks(cfg.rawChecks);
  const ci = summarizeCi(checks, profile);
  return {
    key: `${cfg.repo}#${cfg.number}`,
    repo: cfg.repo,
    number: cfg.number,
    id: `demo_${cfg.number}`,
    title: cfg.title,
    url: `https://github.com/${cfg.repo}/pull/${cfg.number}`,
    state: cfg.state || "OPEN",
    isDraft: Boolean(cfg.isDraft),
    updatedAt: cfg.updatedAt,
    author: cfg.author,
    base: "main",
    headOid: cfg.headOid,
    headDate: cfg.updatedAt,
    mergeable: cfg.mergeable || "MERGEABLE",
    mergeState: cfg.mergeState || "CLEAN",
    reviewDecision: cfg.reviewDecision || null,
    canUpdate: cfg.canUpdate ?? true,
    autoMerge: false,
    additions: cfg.additions,
    deletions: cfg.deletions,
    files: cfg.files,
    labels: cfg.labels || [],
    reviews: cfg.reviews || [],
    comments: cfg.comments || [],
    behind: cfg.behind ?? 0,
    checks,
    fingerprint: cfg.headOid,
    ci,
  };
}

export function createDemoBundle() {
  const now = Date.now();
  const minsAgo = (m) => new Date(now - m * 60 * 1000).toISOString();

  const prs = [
    makeDemoPR({
      repo: "example/demo-repo",
      number: 101,
      title: "Add idempotent webhook retry queue with exponential backoff",
      author: "alex-chen",
      updatedAt: minsAgo(14),
      headOid: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
      additions: 342,
      deletions: 48,
      files: 6,
      behind: 0,
      labels: [
        { name: "backend", color: "0e8a60" },
        { name: "ready", color: "1d76db" },
      ],
      reviews: [{ login: "maya-lin", state: "COMMENTED" }],
      comments: [
        {
          login: "buildkite-bot",
          text: "Build #4821 finished with 1 failed job: integration-flaky-network",
          at: minsAgo(16),
          url: "https://github.com/example/demo-repo/pull/101#issuecomment-1",
        },
      ],
      rawChecks: [
        { __typename: "StatusContext", context: "buildkite/ci/pr", state: "FAILURE", targetUrl: "https://buildkite.com/demo/ci/builds/4821", createdAt: minsAgo(18) },
        { __typename: "StatusContext", context: "buildkite/ci/pr/unit-backend", state: "SUCCESS", targetUrl: "https://buildkite.com/demo/ci/builds/4821#1", createdAt: minsAgo(17) },
        { __typename: "StatusContext", context: "buildkite/ci/pr/lint-and-types", state: "SUCCESS", targetUrl: "https://buildkite.com/demo/ci/builds/4821#2", createdAt: minsAgo(17) },
        { __typename: "StatusContext", context: "buildkite/ci/pr/integration-flaky-network", state: "FAILURE", description: "Timeout talking to sandbox mirror", targetUrl: "https://buildkite.com/demo/ci/builds/4821#3", createdAt: minsAgo(16) },
      ],
    }),
    makeDemoPR({
      repo: "example/demo-repo",
      number: 104,
      title: "Rotate JWT signing keys without invalidating active sessions",
      author: "li-wei",
      updatedAt: minsAgo(9),
      headOid: "e4f281a690bc44123de90517bb22f9814cc1093d",
      additions: 185,
      deletions: 31,
      files: 4,
      behind: 1,
      labels: [{ name: "security", color: "c92a2a" }],
      reviews: [],
      comments: [
        {
          login: "li-wei",
          text: "Pushed fix for missing kid fallback, re-running tests.",
          at: minsAgo(9),
          url: "https://github.com/example/demo-repo/pull/104#issuecomment-2",
        },
      ],
      rawChecks: [
        { __typename: "StatusContext", context: "buildkite/ci/pr", state: "FAILURE", targetUrl: "https://buildkite.com/demo/ci/builds/4824", createdAt: minsAgo(11) },
        { __typename: "StatusContext", context: "buildkite/ci/pr/unit-auth-token", state: "FAILURE", description: "AssertionError: expected 200 got 401", targetUrl: "https://buildkite.com/demo/ci/builds/4824#1", createdAt: minsAgo(10) },
        { __typename: "StatusContext", context: "buildkite/ci/pr/integration-flaky-network", state: "FAILURE", description: "Timeout talking to sandbox mirror", targetUrl: "https://buildkite.com/demo/ci/builds/4824#2", createdAt: minsAgo(10) },
        { __typename: "StatusContext", context: "buildkite/ci/pr/lint-and-types", state: "SUCCESS", targetUrl: "https://buildkite.com/demo/ci/builds/4824#3", createdAt: minsAgo(10) },
      ],
    }),
    makeDemoPR({
      repo: "example/demo-repo",
      number: 108,
      title: "Add structured JSON output mode to CLI status command",
      author: "sara-kim",
      updatedAt: minsAgo(45),
      headOid: "51b8d4209e7a041f8c23b910e6d577ab092f31cc",
      additions: 96,
      deletions: 12,
      files: 3,
      behind: 0,
      reviewDecision: "APPROVED",
      labels: [
        { name: "cli", color: "0b69b5" },
        { name: "ready", color: "1d76db" },
        { name: "verified", color: "167942" },
      ],
      reviews: [{ login: "maintainer-demo", state: "APPROVED" }],
      comments: [],
      rawChecks: [
        { __typename: "StatusContext", context: "buildkite/ci/pr", state: "SUCCESS", targetUrl: "https://buildkite.com/demo/ci/builds/4810", createdAt: minsAgo(50) },
        { __typename: "StatusContext", context: "buildkite/ci/pr/unit-backend", state: "SUCCESS", targetUrl: "https://buildkite.com/demo/ci/builds/4810#1", createdAt: minsAgo(49) },
        { __typename: "StatusContext", context: "buildkite/ci/pr/lint-and-types", state: "SUCCESS", targetUrl: "https://buildkite.com/demo/ci/builds/4810#2", createdAt: minsAgo(49) },
      ],
    }),
    makeDemoPR({
      repo: "example/demo-repo",
      number: 112,
      title: "Support streaming gzip compression for bulk export endpoint",
      author: "alex-chen",
      updatedAt: minsAgo(32),
      headOid: "23cc18ab9f0047a2d11e77401ba99c002e54f811",
      additions: 214,
      deletions: 19,
      files: 5,
      behind: 4,
      labels: [{ name: "performance", color: "a15c07" }],
      reviews: [],
      comments: [],
      rawChecks: [],
    }),
    makeDemoPR({
      repo: "example/demo-repo",
      number: 115,
      title: "Upgrade PostgreSQL connection pooler health-check probes",
      author: "dev-patel",
      updatedAt: minsAgo(4),
      headOid: "89de441023ca771b9f01827cc34e019a55b8f712",
      additions: 128,
      deletions: 64,
      files: 4,
      behind: 0,
      labels: [{ name: "infra", color: "4b5d6b" }],
      reviews: [],
      comments: [
        {
          login: "maintainer-demo",
          text: "/ci run",
          at: minsAgo(5),
          url: "https://github.com/example/demo-repo/pull/115#issuecomment-3",
        },
      ],
      rawChecks: [
        { __typename: "StatusContext", context: "buildkite/ci/pr", state: "PENDING", targetUrl: "https://buildkite.com/demo/ci/builds/4830", createdAt: minsAgo(4) },
        { __typename: "StatusContext", context: "buildkite/ci/pr/lint-and-types", state: "SUCCESS", targetUrl: "https://buildkite.com/demo/ci/builds/4830#1", createdAt: minsAgo(3) },
        { __typename: "StatusContext", context: "buildkite/ci/pr/integration-db-pool", state: "PENDING", targetUrl: "https://buildkite.com/demo/ci/builds/4830#2", createdAt: minsAgo(3) },
      ],
    }),
    makeDemoPR({
      repo: "example/demo-repo",
      number: 119,
      title: "Cache tenant billing quota in in-memory LRU",
      author: "omar-hassan",
      updatedAt: minsAgo(85),
      headOid: "d8a0047c11f2be9014c70319aa42f6610bc3190e",
      additions: 162,
      deletions: 22,
      files: 3,
      behind: 7,
      mergeable: "CONFLICTING",
      mergeState: "DIRTY",
      labels: [{ name: "billing", color: "c92a2a" }],
      reviews: [{ login: "maintainer-demo", state: "CHANGES_REQUESTED" }],
      comments: [],
      rawChecks: [],
    }),
  ];

  const data = new Map(prs.map((pr) => [pr.key, pr]));
  const baselines = new Map([
    [
      "example/demo-repo@main",
      {
        at: now,
        total: 20,
        counts: new Map([["ci/integration-flaky-network", 3]]),
      },
    ],
  ]);

  const demoReports = new Map([
    [
      "example/demo-repo#101",
      {
        sourceLabel: "DeepReview",
        url: "https://github.com/ekeneifobi12341111/deepreview/blob/main/reports/example/demo-repo/pr-101-review.md",
        raw: REPORT_101,
        parsed: parseReview(REPORT_101),
      },
    ],
    [
      "example/demo-repo#104",
      {
        sourceLabel: "DeepReview",
        url: "https://github.com/ekeneifobi12341111/deepreview/blob/main/reports/example/demo-repo/pr-104-review.md",
        raw: REPORT_104_STALE,
        parsed: parseReview(REPORT_104_STALE),
      },
    ],
    [
      "example/demo-repo#108",
      {
        sourceLabel: "DeepReview",
        url: "https://github.com/ekeneifobi12341111/deepreview/blob/main/reports/example/demo-repo/pr-108-review.md",
        raw: REPORT_108_LGTM,
        parsed: parseReview(REPORT_108_LGTM),
      },
    ],
    [
      "example/demo-repo#119",
      {
        sourceLabel: "DeepReview",
        url: "https://github.com/ekeneifobi12341111/deepreview/blob/main/reports/example/demo-repo/pr-119-review.md",
        raw: REPORT_119_BLOCK,
        parsed: parseReview(REPORT_119_BLOCK),
      },
    ],
  ]);

  const groups = [
    { id: "g-p0", name: "P0 紧急处理", collapsed: false },
    { id: "g-review", name: "待人工 Review", collapsed: false },
    { id: "g-ci", name: "CI 观察 / 待合并", collapsed: false },
  ];

  const pins = [
    { key: "example/demo-repo#101", repo: "example/demo-repo", number: 101, group: "g-p0", addedAt: now - 3600000, seen: prSignature(data.get("example/demo-repo#101")) },
    { key: "example/demo-repo#104", repo: "example/demo-repo", number: 104, group: "g-p0", addedAt: now - 3500000, seen: "old-sig-trigger-blue-dot" },
    { key: "example/demo-repo#112", repo: "example/demo-repo", number: 112, group: "g-review", addedAt: now - 3000000, seen: prSignature(data.get("example/demo-repo#112")) },
    { key: "example/demo-repo#119", repo: "example/demo-repo", number: 119, group: "g-review", addedAt: now - 2800000, seen: prSignature(data.get("example/demo-repo#119")) },
    { key: "example/demo-repo#108", repo: "example/demo-repo", number: 108, group: "g-ci", addedAt: now - 2000000, seen: prSignature(data.get("example/demo-repo#108")) },
    { key: "example/demo-repo#115", repo: "example/demo-repo", number: 115, group: "g-ci", addedAt: now - 1000000, seen: "old-sig-trigger-blue-dot" },
  ];

  const labels = [
    { name: "ready", color: "1d76db" },
    { name: "verified", color: "167942" },
    { name: "needs-review", color: "a15c07" },
    { name: "backend", color: "0e8a60" },
    { name: "security", color: "c92a2a" },
    { name: "performance", color: "d97706" },
    { name: "infra", color: "4b5d6b" },
  ];

  const repos = [
    {
      fullName: "example/demo-repo",
      isPrivate: false,
      description: "Core backend API & webhook delivery service (Buildkite CI)",
      pushedAt: minsAgo(9),
      defaultBranch: "main",
    },
    {
      fullName: "vllm-project/vllm",
      isPrivate: false,
      description: "High-throughput and memory-efficient inference engine for LLMs",
      pushedAt: minsAgo(25),
      defaultBranch: "main",
    },
    {
      fullName: "ekeneifobi12341111/deepreview",
      isPrivate: false,
      description: "AI-Native GitHub PR Review workflow, skill & static dashboard",
      pushedAt: minsAgo(4),
      defaultBranch: "main",
    },
    {
      fullName: "example/web-console",
      isPrivate: true,
      description: "Customer administration web dashboard (GitHub Actions)",
      pushedAt: minsAgo(180),
      defaultBranch: "main",
    },
    {
      fullName: "example/billing-service",
      isPrivate: true,
      description: "Multi-tenant quota metering & invoicing microservice",
      pushedAt: minsAgo(360),
      defaultBranch: "main",
    },
  ];

  return {
    user: { login: "maintainer-demo", name: "Demo Maintainer" },
    defaultRepo: "example/demo-repo",
    following: ["alex-chen", "sara-kim"],
    groups,
    pins,
    data,
    baselines,
    demoReports,
    labels,
    repos,
  };
}
