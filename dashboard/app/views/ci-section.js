/* DeepReview Dashboard — CI Jobs & Flaky Attribution Section */

import { el } from "../dom.js";
import { state } from "../state.js";

export function renderCiSection(pr, split, profile) {
  const ci = pr.ci;
  const baseline = state.baselines.get(`${pr.repo}@${pr.base}`);
  const ciLabel = profile.ciPrefix
    ? `CI 检查（Buildkite · ${profile.mainPipeline || "all"}）`
    : "CI 检查（GitHub Actions / 通用）";

  const renderJobItem = (entry, isFlaky) => {
    const check = entry.check || entry;
    const ev = entry.evidence;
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
        isFlaky
          ? el("span", { class: "status-badge tone-warn", text: "疑似无关" })
          : check.state === "fail"
            ? el("span", { class: "status-badge tone-bad", text: "需排查" })
            : el("span", { class: "status-badge tone-running", text: "运行中" }),
      ]),
    ]);
  };

  return el("section", { class: "section-card" }, [
    el("div", { class: "section-head" }, [
      el("h3", { class: "section-title", text: ciLabel }),
      el("span", {
        class: "muted small mono",
        text: `pass ${ci.pass} · fail ${ci.fail} · run ${ci.pending}${baseline ? ` · base基线 ${baseline.total} commits` : ""}`,
      }),
    ]),
    split.own.length
      ? el("div", { class: "job-group" }, [
          el("div", { class: "job-group-label", text: `需要排查的失败 (${split.own.length})` }),
          el("div", { class: "job-list" }, split.own.map((e) => renderJobItem(e, false))),
        ])
      : null,
    split.shared.length
      ? el("div", { class: "job-group" }, [
          el("div", { class: "job-group-label", text: `疑似无关 / Flaky 失败 (${split.shared.length})` }),
          el("div", { class: "job-list" }, split.shared.map((e) => renderJobItem(e, true))),
        ])
      : null,
    ci.running.length
      ? el("div", { class: "job-group" }, [
          el("div", { class: "job-group-label", text: `正在运行 (${ci.running.length})` }),
          el("div", { class: "job-list" }, ci.running.map((chk) => renderJobItem(chk, false))),
        ])
      : null,
    !split.own.length && !split.shared.length && !ci.running.length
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
  ]);
}
