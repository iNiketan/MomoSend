#!/usr/bin/env node
// Builds the HTML reading versions of the course docs from their Markdown sources.
// Usage: node scripts/build-reading.mjs
// Needs pandoc on PATH. The generated HTML inlines reading.css and reading.js.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..");

const lessonSpecs = [
  {
    num: 0,
    slug: "m0",
    src: "docs/lessons/m0-foundations.md",
    name: "How systems are designed, and project setup",
    blurb:
      "Lesson M0: requirements, back-of-envelope estimates, envelopes, ADRs, and the project skeleton for MomoSend.",
  },
  {
    num: 1,
    slug: "m1",
    src: "docs/lessons/m1-mailbox.md",
    name: "One server and the mailbox",
    blurb:
      "Lesson M1: HTTP request flow, SQLite schema, at-least-once delivery, idempotency, cursors, and the offline delivery test.",
  },
  {
    num: 2,
    slug: "m2",
    src: "docs/lessons/m2-p2p.md",
    name: "Direct P2P and the server's role",
    blurb:
      "Lesson M2: NAT, STUN, TURN, WebRTC signaling, the client connection manager, and fallback triggers.",
  },
  {
    num: 3,
    slug: "m3",
    src: "docs/lessons/m3-reliability.md",
    name: "Reliable messaging",
    blurb:
      "Lesson M3: message state machines, acknowledgement layers, deduplication, ordering, backoff with jitter, and read receipts.",
  },
  {
    num: 4,
    slug: "m4",
    src: "docs/lessons/m4-encryption.md",
    name: "End-to-end encryption and trust",
    blurb:
      "Lesson M4: AEAD, key exchange, safety numbers, man-in-the-middle attacks, forward secrecy, and metadata.",
  },
  {
    num: 5,
    slug: "m5",
    src: "docs/lessons/m5-presence.md",
    name: "Presence and live signals",
    blurb:
      "Lesson M5: durable facts versus ephemeral hints, heartbeats, typing indicators, reconnect storms, and unread counts.",
  },
  {
    num: 6,
    slug: "m6",
    src: "docs/lessons/m6-load-balancing.md",
    name: "Load balancing and the realtime tier",
    blurb:
      "Lesson M6: layer 4 and layer 7 load balancing, algorithms, health checks, WebSockets behind a balancer, Redis fan-out, graceful shutdown, and load testing.",
  },
  {
    num: 7,
    slug: "m7",
    src: "docs/lessons/m7-data-at-scale.md",
    name: "The data layer at scale",
    blurb:
      "Lesson M7: query plans, indexes, connection pools, replication, sharding, caching, queues, and consistency choices.",
  },
  {
    num: 8,
    slug: "m8",
    src: "docs/lessons/m8-production.md",
    name: "Production readiness",
    blurb:
      "Lesson M8: authentication, authorization, rate limits, retention, observability, SLOs, rolling deploys, backups, and chaos testing.",
  },
  {
    num: 9,
    slug: "m9",
    src: "docs/lessons/m9-stretch.md",
    name: "Stretch frontiers",
    blurb:
      "Lesson M9: a map of group chats, encrypted attachments, push notifications, multi-device, TURN, federation, and geo distribution.",
  },
];

const lessonFor = (num) => lessonSpecs.find((lesson) => lesson.num === num);

const pages = [
  {
    src: "PLAN.md",
    out: "index.html",
    kind: "course",
    nav: "course",
    title: "MomoSend learning and building course",
    kicker: "MomoSend · Learning course",
    description:
      "A hands-on course that teaches system design by building a peer-to-peer messenger with a self-hosted fallback server, load balancing, and production practices.",
    tracker: { label: "Your progress", unit: "tasks", aria: "Course tasks completed" },
  },
  {
    src: "docs/system-design-primer.md",
    out: "primer.html",
    kind: "primer",
    nav: "primer",
    title: "System design primer · MomoSend",
    kicker: "MomoSend · Reference primer",
    description:
      "A from-scratch primer on system design, load balancing, databases, caching, queues, failure, and observability, written for the MomoSend project.",
    tracker: null,
  },
  ...lessonSpecs.map((lesson) => ({
    src: lesson.src,
    out: `lessons/${lesson.slug}.html`,
    kind: "lesson",
    nav: "lessons",
    lessonNum: lesson.num,
    title: `M${lesson.num} lesson: ${lesson.name} · MomoSend`,
    kicker: `MomoSend · Lesson M${lesson.num}`,
    description: lesson.blurb,
    tracker: { label: "Lesson check", unit: "checks", aria: "Lesson checks completed" },
  })),
];

// Previous and next links for the footer of each page.
for (const page of pages) {
  if (page.kind === "course") {
    page.next = { to: "lessons/m0.html", label: "Start with M0 lesson →" };
  } else if (page.kind === "primer") {
    page.prev = { to: "index.html", label: "← Course" };
    page.next = { to: "lessons/m0.html", label: "M0 lesson →" };
  } else if (page.kind === "lesson") {
    const prevLesson = lessonFor(page.lessonNum - 1);
    const nextLesson = lessonFor(page.lessonNum + 1);
    page.prev = prevLesson
      ? { to: `lessons/${prevLesson.slug}.html`, label: `← M${prevLesson.num} lesson` }
      : { to: "index.html", label: "← Course" };
    page.next = nextLesson
      ? { to: `lessons/${nextLesson.slug}.html`, label: `M${nextLesson.num} lesson →` }
      : { to: "index.html", label: "Back to course →" };
  }
}

// Map every Markdown source to its generated page so links between docs work in HTML.
const linkMap = new Map(pages.map((page) => [path.join(root, page.src), page.out]));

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

function relLink(fromOut, toOut, hash = "") {
  const rel = path.posix.relative(path.posix.dirname(fromOut), toOut);
  return rel + hash;
}

const CALLOUT_LABELS = {
  key: "Key idea",
  warn: "Watch out",
  try: "Try it",
  answer: "Answer guide",
  lab: "Design lab",
  note: "Note",
};

// Minimal inline formatting for text inside visual blocks (flow steps and cards).
function inlineFmt(text) {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

// Visual blocks in the lesson Markdown:
//   ::: key / warn / try / answer / lab / note   -> a callout box (Markdown allowed inside)
//   ::: flow                                     -> numbered step cards, lines like "1. Title | Description"
//   ::: cards                                    -> card grid, lines like "Title | Description"
function preprocessMarkdown(markdown, page) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const match = lines[i].match(/^:::\s*([a-z-]+)\s*$/);
    if (!match) {
      out.push(lines[i]);
      i++;
      continue;
    }

    const kind = match[1];
    const buf = [];
    i++;
    while (i < lines.length && !/^:::\s*$/.test(lines[i])) {
      buf.push(lines[i]);
      i++;
    }
    if (i >= lines.length) {
      throw new Error(`Unclosed "::: ${kind}" block in ${page.src}`);
    }
    i++; // skip closing :::

    if (CALLOUT_LABELS[kind]) {
      out.push(
        `<div class="callout ${kind}" role="note">`,
        "",
        `<p class="callout-label">${CALLOUT_LABELS[kind]}</p>`,
        "",
        ...buf,
        "",
        "</div>",
        ""
      );
      continue;
    }

    if (kind === "flow") {
      const items = buf
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const cleaned = line.replace(/^\d+[.)]\s*/, "");
          const [title, ...rest] = cleaned.split("|").map((part) => part.trim());
          return { title, desc: rest.join(" | ") };
        });
      const html =
        '<ol class="flow">' +
        items
          .map(
            (item) =>
              `<li><span class="flow-title">${inlineFmt(item.title)}</span>${
                item.desc ? `<span class="flow-desc">${inlineFmt(item.desc)}</span>` : ""
              }</li>`
          )
          .join("") +
        "</ol>";
      out.push(html, "");
      continue;
    }

    if (kind === "cards") {
      const items = buf
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [title, ...rest] = line.split("|").map((part) => part.trim());
          return { title, text: rest.join(" | ") };
        });
      const html =
        '<div class="card-grid">' +
        items
          .map(
            (item) =>
              `<div class="card"><h4 class="card-title">${inlineFmt(item.title)}</h4>${
                item.text ? `<p class="card-text">${inlineFmt(item.text)}</p>` : ""
              }</div>`
          )
          .join("") +
        "</div>";
      out.push(html, "");
      continue;
    }

    throw new Error(`Unknown visual block "::: ${kind}" in ${page.src}`);
  }

  return out.join("\n");
}

function runPandoc(markdown) {
  try {
    return execFileSync(
      "pandoc",
      ["--from=gfm", "--to=html5", "--wrap=none"],
      { encoding: "utf8", input: markdown, maxBuffer: 32 * 1024 * 1024 }
    );
  } catch (err) {
    if (err && err.code === "ENOENT") {
      console.error(
        "pandoc is required to build the reading pages: https://pandoc.org/installing.html"
      );
      process.exit(1);
    }
    throw err;
  }
}

// Inline a local SVG as a theme-aware figure. IDs inside the SVG are prefixed so
// several diagrams on one page never collide.
function inlineDiagram(src, alt, page, index) {
  const abs = path.resolve(path.dirname(path.join(root, page.src)), src);
  let svg = readFileSync(abs, "utf8");
  svg = svg.replace(/<\?xml[^>]*\?>\s*/, "").replace(/<!--[\s\S]*?-->\s*/g, "").trim();

  const prefix = `dg-${path.basename(src, ".svg")}-${index}`;
  svg = svg.replace(/\bid="([^"]+)"/g, (match, id) => `id="${prefix}-${id}"`);
  svg = svg.replace(/url\(#([^)]+)\)/g, (match, id) => `url(#${prefix}-${id})`);

  let minWidth = 620;
  const viewBox = svg.match(/viewBox="([^"]+)"/);
  if (viewBox) {
    const parts = viewBox[1].trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts[2] > 0) {
      minWidth = Math.max(520, Math.min(720, Math.round(parts[2] * 0.86)));
    }
  }

  const altText = decodeEntities(alt);
  svg = svg.replace(/<svg\b/, `<svg role="img" aria-label="${escapeHtml(altText)}"`);
  return `<figure class="diagram" style="--dg-min:${minWidth}px"><div class="diagram-scroll">${svg}</div><figcaption>${escapeHtml(altText)}</figcaption></figure>`;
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

function trackerHtml(tracker) {
  return `<div class="tracker" data-unit="${escapeHtml(tracker.unit)}">
        <p class="tracker-title">${escapeHtml(tracker.label)}</p>
        <p class="tracker-count">0 of 0 ${escapeHtml(tracker.unit)} done</p>
        <div class="tracker-bar" role="progressbar" aria-label="${escapeHtml(tracker.aria)}" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0"><span class="tracker-bar-fill"></span></div>
        <button class="tracker-reset" type="button">Reset progress</button>
      </div>`;
}

function transformBody(raw, page) {
  let body = raw;

  // Keep the friendly link text for the primer link in the course intro.
  body = body.replace(
    /<a href="docs\/system-design-primer\.md">docs\/system-design-primer\.md<\/a>/g,
    '<a href="docs/system-design-primer.md">System design primer</a>'
  );

  // Rewrite links to Markdown sources so they point at the matching HTML page.
  body = body.replace(/href="([^"]+)"/g, (match, href) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href) || !href.includes(".md")) {
      return match;
    }
    const [filePart, hash] = href.split("#");
    if (!filePart.endsWith(".md")) return match;
    const abs = path.resolve(path.dirname(path.join(root, page.src)), filePart);
    const target = linkMap.get(abs);
    if (!target) return match;
    return `href="${relLink(page.out, target)}${hash ? `#${hash}` : ""}"`;
  });

  // Inline SVG figures referenced from Markdown as ![Caption](figures/name.svg).
  let diagramIndex = 0;
  body = body.replace(/<p><img src="([^"]+\.svg)" alt="([^"]*)" \/><\/p>/g, (match, src, alt) => {
    diagramIndex++;
    return inlineDiagram(src, alt, page, diagramIndex);
  });
  body = body.replace(/<img src="([^"]+\.svg)" alt="([^"]*)" \/>/g, (match, src, alt) => {
    diagramIndex++;
    return inlineDiagram(src, alt, page, diagramIndex);
  });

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
  const toc = buildToc(headings);
  const tracker = page.tracker ? trackerHtml(page.tracker) : "";
  const mobileSummary = page.tracker ? "Contents &amp; progress" : "Contents";

  const homeHref = relLink(page.out, "index.html");
  const lessonsHref = relLink(page.out, "index.html", "#lessons");
  const primerHref = relLink(page.out, "primer.html");

  const navLink = (key, href, label) =>
    `<a href="${href}"${page.nav === key ? ' class="is-active" aria-current="page"' : ""}>${label}</a>`;

  const footerParts = [];
  if (page.prev) {
    footerParts.push(`<a href="${relLink(page.out, page.prev.to)}">${escapeHtml(page.prev.label)}</a>`);
  }
  if (page.next) {
    footerParts.push(`<a href="${relLink(page.out, page.next.to)}">${escapeHtml(page.next.label)}</a>`);
  }
  const footerLinks = `<div class="footer-links">${footerParts.join('<span class="footer-sep" aria-hidden="true">·</span>')}</div>`;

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
    <a class="brand" href="${homeHref}" aria-label="MomoSend home">
      <span class="brand-mark" aria-hidden="true">M</span>
      <span class="brand-text">MomoSend</span>
    </a>
    <nav class="topnav" aria-label="Primary">
      ${navLink("course", homeHref, "Course")}
      ${navLink("lessons", lessonsHref, "Lessons")}
      ${navLink("primer", primerHref, "Primer")}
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
        ${footerLinks}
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
  const markdown = readFileSync(srcPath, "utf8");
  const fragment = runPandoc(preprocessMarkdown(markdown, page));
  const { body, headings } = transformBody(fragment, page);
  const html = renderPage(page, body, headings);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, html, "utf8");
  const taskCount = (fragment.match(/<input type="checkbox" \/>/g) || []).length;
  const unit = page.tracker ? page.tracker.unit : "tasks";
  console.log(
    `${page.out}  <-  ${page.src}  (${headings.length} headings, ${taskCount} ${unit})`
  );
}
