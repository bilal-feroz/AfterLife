import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { blocksOf, li, p, renderMarkdown, renderPage, type ReportDocument } from "./document.ts";

const DOC: ReportDocument = {
  title: "Report <night>",
  intro: "Intro & more.",
  sections: [
    {
      title: "First",
      lines: [p("One."), li(" two", "A"), li(" three"), p("Four.", "Lead: "), li("five")],
    },
    { title: "Second <b>", lines: [p("Six.")] },
  ],
};

describe("the report document", () => {
  it("groups list items that follow each other, and keeps each paragraph alone", () => {
    assert.deepEqual(
      blocksOf(DOC.sections[0]?.lines ?? []).map((block) => block.map((line) => line.kind)),
      [["p"], ["li", "li"], ["p"], ["li"]],
    );
  });

  it("writes Markdown with a heading per section and bold leads", () => {
    assert.equal(
      renderMarkdown(DOC),
      [
        "# Report <night>",
        "",
        "Intro & more.",
        "",
        "## First",
        "",
        "One.",
        "",
        "- **A** two",
        "-  three",
        "",
        "**Lead: **Four.",
        "",
        "- five",
        "",
        "## Second <b>",
        "",
        "Six.",
        "",
      ].join("\n"),
    );
  });

  it("writes one self-contained page with every text escaped", () => {
    const html = renderPage(DOC, "body { color: black; }");
    assert.ok(html.startsWith("<!doctype html>\n"));
    assert.ok(html.includes("<title>Report &lt;night&gt;</title>"));
    assert.ok(html.includes("<h1>Report &lt;night&gt;</h1>"));
    assert.ok(html.includes('<p class="intro">Intro &amp; more.</p>'));
    assert.ok(html.includes("<ul>\n<li><strong>A</strong> two</li>\n<li> three</li>\n</ul>"));
    assert.ok(html.includes("<p><strong>Lead: </strong>Four.</p>"));
    assert.ok(html.includes("<h2>Second &lt;b&gt;</h2>"));
    assert.ok(html.includes("<style>body { color: black; }</style>"));
    assert.doesNotMatch(html, /<b>|<night>/);
  });
});
