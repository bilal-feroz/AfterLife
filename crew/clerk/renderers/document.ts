// A report as a few plain blocks, written out as Markdown or as one
// self-contained HTML page. A renderer that builds a ReportDocument gets both
// from the same words, with every text escaped on the page.

import { escapeHtml } from "../text.ts";

/** A paragraph or a list item; `lead` is shown in bold just before `text`. */
export type Line = { kind: "p" | "li"; text: string; lead?: string };

export type Section = { title: string; lines: Line[] };

/** `notice`, when set, opens the report on a line of its own, before the intro. */
export type ReportDocument = { title: string; notice?: string; intro: string; sections: Section[] };

export function p(text: string, lead?: string): Line {
  return lead === undefined ? { kind: "p", text } : { kind: "p", text, lead };
}

export function li(text: string, lead?: string): Line {
  return lead === undefined ? { kind: "li", text } : { kind: "li", text, lead };
}

/** The lines in blocks: each paragraph alone, list items that follow each other together. */
export function blocksOf(lines: readonly Line[]): Line[][] {
  const blocks: Line[][] = [];
  for (const line of lines) {
    const last = blocks.at(-1);
    if (last !== undefined && line.kind === "li" && last.at(0)?.kind === "li") {
      last.push(line);
    } else {
      blocks.push([line]);
    }
  }
  return blocks;
}

function markdownLine(line: Line): string {
  const text = line.lead === undefined ? line.text : `**${line.lead}**${line.text}`;
  return line.kind === "li" ? `- ${text}` : text;
}

function markdownSection(section: Section): string {
  const blocks = blocksOf(section.lines).map((block) => block.map(markdownLine).join("\n"));
  return [`## ${section.title}`, ...blocks].join("\n\n");
}

/** The document as Markdown: the title, the notice in bold, the intro, then each section with its heading. */
export function renderMarkdown(doc: ReportDocument): string {
  const notice = doc.notice === undefined ? [] : [`**${doc.notice}**`];
  const parts = [`# ${doc.title}`, ...notice, doc.intro, ...doc.sections.map(markdownSection)];
  return `${parts.join("\n\n")}\n`;
}

function htmlInline(line: Line): string {
  const text = escapeHtml(line.text);
  return line.lead === undefined ? text : `<strong>${escapeHtml(line.lead)}</strong>${text}`;
}

function htmlBlock(block: readonly Line[]): string {
  if (block.at(0)?.kind === "li") {
    const items = block.map((line) => `<li>${htmlInline(line)}</li>`);
    return ["<ul>", ...items, "</ul>"].join("\n");
  }
  return block.map((line) => `<p>${htmlInline(line)}</p>`).join("\n");
}

function htmlSection(section: Section): string {
  const blocks = blocksOf(section.lines).map(htmlBlock);
  return ["<section>", `<h2>${escapeHtml(section.title)}</h2>`, ...blocks, "</section>"].join("\n");
}

/**
 * The document as one self-contained HTML page: no scripts, links, images or
 * fonts from anywhere, only `css` inline. Every text is escaped; `css` is the
 * renderer's own and is not.
 */
export function renderPage(doc: ReportDocument, css: string): string {
  const title = escapeHtml(doc.title);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    `<style>${css}</style>`,
    "</head>",
    "<body>",
    "<main>",
    `<h1>${title}</h1>`,
    ...(doc.notice === undefined ? [] : [`<p class="notice"><strong>${escapeHtml(doc.notice)}</strong></p>`]),
    `<p class="intro">${escapeHtml(doc.intro)}</p>`,
    ...doc.sections.map(htmlSection),
    "</main>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
