/* DeepReview Dashboard — Mermaid Diagram Lazy Renderer */

import { el, MERMAID_URL } from "./dom.js";
import { state } from "./state.js";

let mermaidPromise = null;

export async function renderMermaidBlocks(container) {
  const blocks = [...container.querySelectorAll("pre.mermaid-src")];
  if (!blocks.length) return;
  let mermaid;
  try {
    mermaidPromise ||= import(MERMAID_URL).then((m) => m.default);
    mermaid = await mermaidPromise;
  } catch {
    mermaidPromise = null;
    blocks[0].before(el("div", { class: "muted small", text: "Mermaid CDN 无法加载，以下降级显示图表源码：" }));
    return;
  }
  const isDark = (document.documentElement.dataset.theme || "").startsWith("dark");
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: isDark ? "dark" : "default",
  });
  for (const block of blocks) {
    const id = `dr-mermaid-${++state.seq}`;
    try {
      const { svg } = await mermaid.render(id, block.textContent);
      const fig = el("div", { class: "mermaid-figure" });
      fig.innerHTML = svg;
      block.replaceWith(fig);
    } catch (err) {
      document.getElementById(`d${id}`)?.remove();
      block.after(el("div", { class: "muted small", text: `Mermaid 图渲染失败：${String(err?.message || err).split("\n")[0]}` }));
    }
  }
}
