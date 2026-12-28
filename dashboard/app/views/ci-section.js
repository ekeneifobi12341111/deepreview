/* DeepReview Dashboard — CI Jobs & Flaky Attribution Section */

import { triggerCommentAction } from "../actions.js";
import { setRepoPreset } from "../board.js";
import { el } from "../dom.js";
import { state } from "../state.js";

function renderJobItem(pr, entry, isFlaky) {
  const check = entry.check || entry;
  const ev = entry.evidence;
  const badge = isFlaky
    ? el("span", { class: "status-badge tone-warn", text: "疑似无关" })
    : check.state === "fail"
      ? el("span", { class: "status-badge tone-bad", text: "需排查" })
      : check.state === "pass"
        ? el("span", { class: "status-badge tone-good", text: "通过" })
        : el("span", { class: "status-badge tone-running", text: "运行中" });

  return el("div", { class: "job-item" }, [
    check.url
      ? el("a", { class: "job-name", href: check.url, target: "_blank", rel: "noopener", text: check.label })
      : el("span", { class: "job-name", text: check.label }),
    el("div", { class: "job-evidence" }, [
      ev?.base
        ? el("span", { class: "evidence-pill base-hit", text: `${ev.base}/${ev.baseTotal} on ${pr.base}` })
        : null,
      ev?.others?.length
        ? el("span", {
            class: "evidence-pill",
            text: `also ${ev.others.map((o) => `#${o.number}`).join(" ")}`,
          })
        : null,
      badge,
    ]),
  ]);
}

function renderPassedJobs(pr, passedChecks) {
  if (!passedChecks?.length) return null;
  const listEl = el(
    "div",
    { class: "job-list" },
    passedChecks.map((chk) => renderJobItem(pr, chk, false))
  );
  if (passedChecks.length <= 6) {
    return el("div", { class: "job-group" }, [
      el("div", { class: "job-group-label", text: `已通过 (${passedChecks.length})` }),
      listEl,
    ]);
  }
  return el("details", { class: "job-passed-details" }, [
    el("summary", { class: "job-group-label", text: `已通过 (${passedChecks.length}) — 点击展开` }),
    listEl,
  ]);
}

export function renderCiSection(pr, split, profile) {
  const ci = pr.ci;
  const baseline = state.baselines.get(`${pr.repo}@${pr.base}`);
  const ciLabel = ci.fallback
    ? "CI 检查（自动识别：GitHub Actions / 通用）"
    : profile.ciPrefix
      ? `CI 检查（Buildkite · ${profile.mainPipeline || "all"}）`
      : "CI 检查（GitHub Actions / 通用）";

  const passedChecks = ci.passedChecks || [];
  const otherTotal = (ci.other?.pass || 0) + (ci.other?.failed?.length || 0) + (ci.other?.running?.length || 0);

  return el("section", { class: "section-card" }, [
    el("div", { class: "section-head" }, [
      el("h3", { class: "section-title", text: ciLabel }),
      el("span", {
        class: "muted small mono",
        text: `pass ${ci.pass} · fail ${ci.fail} · run ${ci.pending}${baseline ? ` · base基线 ${baseline.total} commits` : ""}`,
      }),
    ]),
    ci.fallback
      ? el("div", { class: "ci-fallback-note" }, [
          el("span", {
            text: "当前默认预设为 Buildkite，但该 PR 未检测到 buildkite/ 检查，已自动切换展示其他 CI 检查。",
          }),
          el("div", { class: "chip-list" }, [
            el("button", {
              id: "btn-pin-github-actions",
              class: "btn btn-xs btn-primary",
              text: "固定为 GitHub Actions",
              onClick: () => setRepoPreset(pr.repo, "github-actions"),
            }),
            profile.ciCommands?.run && pr.state === "OPEN"
              ? el("button", {
                  class: "btn btn-xs btn-ghost",
                  text: `仍发送 ${profile.ciCommands.run}`,
                  onClick: () => triggerCommentAction(pr, profile.ciCommands.run, profile.ciCommands.run),
                })
              : null,
          ]),
        ])
      : null,
    split.own.length
      ? el("div", { class: "job-group" }, [
          el("div", { class: "job-group-label", text: `需要排查的失败 (${split.own.length})` }),
          el("div", { class: "job-list" }, split.own.map((e) => renderJobItem(pr, e, false))),
        ])
      : null,
    split.shared.length
      ? el("div", { class: "job-group" }, [
          el("div", { class: "job-group-label", text: `疑似无关 / Flaky 失败 (${split.shared.length})` }),
          el("div", { class: "job-list" }, split.shared.map((e) => renderJobItem(pr, e, true))),
        ])
      : null,
    ci.running.length
      ? el("div", { class: "job-group" }, [
          el("div", { class: "job-group-label", text: `正在运行 (${ci.running.length})` }),
          el("div", { class: "job-list" }, ci.running.map((chk) => renderJobItem(pr, chk, false))),
        ])
      : null,
    renderPassedJobs(pr, passedChecks),
    !split.own.length && !split.shared.length && !ci.running.length && !passedChecks.length
      ? el("div", {
          class: "muted small",
          text: ci.state === "passed" ? `全部 ${ci.pass} 个主门禁 CI 任务均已通过。` : "当前提交尚未开始跑 CI。",
        })
      : null,
    ci.aux.length
      ? el("div", { class: "muted small", style: "margin-top: 10px" }, [
          el("span", {
            text: `辅助 Buildkite 流水线（非阻塞）：${ci.aux.map((a) => `${a.label}(${a.state})`).join("，")}`,
          }),
        ])
      : null,
    !ci.fallback && otherTotal > 0
      ? el("div", { class: "muted small", style: "margin-top: 8px" }, [
          el("span", {
            text: `其他检查（GitHub Actions 等）：pass ${ci.other.pass} · fail ${ci.other.failed.length} · run ${ci.other.running.length}`,
          }),
        ])
      : null,
  ]);
}
