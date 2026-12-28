/* DeepReview Dashboard — Markdown HTML Sanitization & Local Fallback Renderer */

/**
 * Sanitize rendered Markdown HTML (belt-and-braces after GitHub /markdown API)
 * and unwrap Mermaid code blocks into `<pre class="mermaid-src">`.
 */
export function sanitizeMarkdownHtml(html, DOMParserCtor = globalThis.DOMParser) {
  if (!DOMParserCtor) return [];
  const doc = new DOMParserCtor().parseFromString(html, "text/html");
  doc.querySelectorAll("script, style, iframe, object, embed, form, link, meta, base").forEach((n) => n.remove());

  for (const pre of doc.querySelectorAll('pre[lang="mermaid"], pre code.language-mermaid')) {
    const target = pre.tagName === "CODE" ? pre.parentElement : pre;
    const block = doc.createElement("pre");
    block.className = "mermaid-src";
    block.textContent = pre.textContent;
    (target.closest('section[data-type="mermaid"]') || target).replaceWith(block);
  }

  for (const node of doc.body.querySelectorAll("*")) {
    for (const attr of [...node.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || name === "style") {
        node.removeAttribute(attr.name);
      } else if (
        ["href", "src", "xlink:href", "action", "formaction"].includes(name) &&
        !/^(https?:|#)/i.test(attr.value.trim())
      ) {
        node.removeAttribute(attr.name);
      }
    }
    if (node.tagName === "A" && /^https?:/i.test(node.getAttribute("href") || "")) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener");
    }
  }
  return [...doc.body.childNodes];
}

/**
 * Lightweight safe Markdown-to-HTML renderer used for Demo Mode or when GitHub
 * `/markdown` API is unavailable. All raw HTML is escaped before formatting.
 */
export function renderLocalMarkdown(md) {
  const esc = (s) =>
    String(s)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");

  const inline = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  const lines = String(md || "").split(/\r?\n/);
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^```(\w*)\s*$/);
    if (fence) {
      const lang = fence[1].toLowerCase();
      const buf = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      i += 1;
      if (lang === "mermaid") {
        out.push(`<pre class="mermaid-src">${esc(buf.join("\n"))}</pre>`);
      } else {
        out.push(`<pre><code>${esc(buf.join("\n"))}</code></pre>`);
      }
      continue;
    }

    if (/^---+\s*$/.test(line)) {
      out.push("<hr>");
      i += 1;
      continue;
    }

    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      const lvl = heading[1].length;
      out.push(`<h${lvl}>${inline(heading[2])}</h${lvl}>`);
      i += 1;
      continue;
    }

    if (line.startsWith("> ")) {
      const q = [];
      while (i < lines.length && lines[i].startsWith("> ")) {
        q.push(inline(lines[i].slice(2)));
        i += 1;
      }
      out.push(`<blockquote>${q.join("<br>")}</blockquote>`);
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const splitRow = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      out.push(
        "<table><thead><tr>" +
          headers.map((h) => `<th>${inline(h)}</th>`).join("") +
          "</tr></thead><tbody>" +
          rows.map((r) => "<tr>" + r.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>").join("") +
          "</tbody></table>"
      );
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(`<li>${inline(lines[i].replace(/^\s*[-*]\s+/, ""))}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(```|#{1,3}\s|> |---|\s*[-*]\s)/.test(lines[i])
    ) {
      para.push(inline(lines[i]));
      i += 1;
    }
    out.push(`<p>${para.join("<br>")}</p>`);
  }
  return out.join("\n");
}
