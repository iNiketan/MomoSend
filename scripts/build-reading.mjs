#!/usr/bin/env node
// Builds the HTML reading versions of the course docs from their Markdown sources.
// Usage: node scripts/build-reading.mjs
// Needs pandoc on PATH. The generated HTML inlines reading.css and reading.js.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..");

const pages = [
  {
    src: "PLAN.md",
    out: "index.html",
    kind: "course",
    title: "MomoSend learning and building course",
    kicker: "MomoSend · Learning course",
    description:
      "A hands-on course that teaches system design by building a peer-to-peer messenger with a self-hosted fallback server, load balancing, and production practices.",
    tracker: true,
  },
  {
    src: "docs/system-design-primer.md",
    out: "primer.html",
    kind: "primer",
    title: "System design primer · MomoSend",
    kicker: "MomoSend · Reference primer",
    description:
      "A from-scratch primer on system design, load balancing, databases, caching, queues, failure, and observability, written for the MomoSend project.",
    tracker: false,
  },
];

const css = readFileSync(path.join(scriptDir, "reading.css"), "utf8");
const js = readFileSync(path.join(scriptDir, "reading.js"), "utf8");

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
}

function runPandoc(srcPath) {
  try {
    return execFileSync(
      "pandoc",
      ["--from=gfm", "--to=html5", "--wrap=none", srcPath],
      { encoding: "utf8" }
    );
  } catch (err) {
    if (err && err.code === "ENOENT") {
      console.error("pandoc is required to build the reading pages: https://pandoc.org/installing.html");
      process.exit(1);
    }
    throw err;
  }
}

function buildToc(headings) {
  const groups = [];
  for (const heading of headings) {
    if (heading.level === 2 || groups.length === 0) {
      groups.push({ heading, children: [] });
    } else {
      groups[groups.length - 1].children.push(heading);
    }
  }

  const items = groups
    .map((group) => {
      const top = `<a class="toc-link toc-h2" href="#${group.heading.id}">${group.heading.text}</a>`;
      if (!group.children.length) return `<li>${top}</li>`;
      const children = group.children
        .map(
          (child) =>
            `<li><a class="toc-link toc-h3" href="#${child.id}">${child.text}</a></li>`
        )
        .join("");
      return `<li>${top}<ul class="toc-sublist">${children}</ul></li>`;
    })
    .join("");

  return `<ul class="toc-list">${items}</ul>`;
}

const trackerHtml = `<div class="tracker">
        <p class="tracker-title">Your progress</p>
        <p class="tracker-count">0 of 0 tasks done</p>
        <div class="tracker-bar" role="progressbar" aria-label="Course tasks completed" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0"><span class="tracker-bar-fill"></span></div>
        <button class="tracker-reset" type="button">Reset progress</button>
      </div>`;

function transformBody(raw, page) {
  let body = raw;

  // Point Markdown cross-links at the HTML pages.
  body = body.replace(
    /<a href="docs\/system-design-primer\.md">docs\/system-design-primer\.md<\/a>/g,
    '<a href="primer.html">System design primer</a>'
  );
  body = body.replace(/href="docs\/system-design-primer\.md"/g, 'href="primer.html"');
  body = body.replace(/href="PLAN\.md"/g, 'href="index.html"');

  // Section rules before headings are redundant with the heading border.
  body = body.replace(/<hr\s*\/?>\s*(?=<h2)/g, "");

  // Make wide tables scroll on narrow screens.
  body = body.replace(/<table>/g, '<div class="table-wrap"><table>');
  body = body.replace(/<\/table>/g, "</table></div>");

  // Turn task checkboxes into saved, interactive progress items.
  const seen = new Map();
  body = body.replace(
    /<li><label><input type="checkbox" \/>([\s\S]*?)<\/label><\/li>/g,
    (match, inner) => {
      const text = inner
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .trim();
      const base = createHash("sha1").update(text).digest("hex").slice(0, 10);
      const count = seen.get(base) || 0;
      seen.set(base, count + 1);
      const id = count === 0 ? base : `${base}-${count}`;
      return `<li class="task"><label><input type="checkbox" data-task="${id}" /><span class="task-text">${inner}</span></label></li>`;
    }
  );

  // Collect headings for the contents list.
  const headings = [];
  const headingPattern = /<h([23]) id="([^"]+)">([\s\S]*?)<\/h\1>/g;
  let match;
  while ((match = headingPattern.exec(body)) !== null) {
    const plain = decodeEntities(match[3].replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim();
    headings.push({
      level: Number(match[1]),
      id: match[2],
      text: escapeHtml(plain),
    });
  }

  // Kicker label above the title.
  body = body.replace(/<h1/, `<p class="kicker">${escapeHtml(page.kicker)}</p>\n<h1`);

  return { body, headings };
}

function renderPage(page, body, headings) {
  const other =
    page.kind === "course"
      ? { href: "primer.html", label: "Next: System design primer →" }
      : { href: "index.html", label: "← Back to the course" };
  const toc = buildToc(headings);
  const tracker = page.tracker ? trackerHtml : "";
  const mobileSummary = page.tracker ? "Contents &amp; progress" : "Contents";
  const isCourse = page.kind === "course";

  const headThemeScript = `(function(){try{var t=localStorage.getItem("momosend-theme");if(t!=="dark"&&t!=="light"){t=window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";}document.documentElement.dataset.theme=t;}catch(e){document.documentElement.dataset.theme="light";}})();`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(page.title)}</title>
  <meta name="description" content="${escapeHtml(page.description)}" />
  <meta name="color-scheme" content="light dark" />
  <script>${headThemeScript}</script>
  <style>
${css}
  </style>
</head>
<body data-page="${page.kind}">
  <a class="skip-link" href="#content">Skip to content</a>
  <div class="reading-progress" aria-hidden="true"><div class="reading-progress-fill" id="reading-progress-fill"></div></div>

  <header class="topbar">
    <a class="brand" href="index.html" aria-label="MomoSend home">
      <span class="brand-mark" aria-hidden="true">M</span>
      <span class="brand-text">MomoSend</span>
    </a>
    <nav class="topnav" aria-label="Primary">
      <a href="index.html"${isCourse ? ' class="is-active" aria-current="page"' : ""}>Course</a>
      <a href="primer.html"${!isCourse ? ' class="is-active" aria-current="page"' : ""}>Primer</a>
      <a href="https://github.com/iNiketan/MomoSend" rel="noopener">GitHub</a>
      <button class="icon-btn" id="theme-toggle" type="button" aria-label="Switch color theme" title="Switch color theme">
        <svg class="icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>
        <svg class="icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
      </button>
    </nav>
  </header>

  <div class="layout">
    <aside class="sidebar" aria-label="On this page">
      <p class="sidebar-label">On this page</p>
      ${toc}
      ${tracker}
    </aside>

    <main class="content" id="content">
      <div class="mobile-bar">
        <details class="mobile-toc">
          <summary>${mobileSummary}</summary>
          <div class="toc-wrap">${toc}</div>
          ${tracker}
        </details>
      </div>

      <article class="prose">
${body}
      </article>

      <footer class="page-footer">
        <p>Built from <code>${page.src}</code> with <code>scripts/build-reading.mjs</code>.</p>
        <a href="${other.href}">${other.label}</a>
      </footer>
    </main>
  </div>

  <script>
${js}
  </script>
</body>
</html>
`;
}

for (const page of pages) {
  const srcPath = path.join(root, page.src);
  const outPath = path.join(root, page.out);
  const fragment = runPandoc(srcPath);
  const { body, headings } = transformBody(fragment, page);
  const html = renderPage(page, body, headings);
  writeFileSync(outPath, html, "utf8");
  const taskCount = (fragment.match(/<input type="checkbox" \/>/g) || []).length;
  console.log(`${page.out}  <-  ${page.src}  (${headings.length} headings, ${taskCount} tasks)`);
}
