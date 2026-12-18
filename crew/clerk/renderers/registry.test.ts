import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeMorningReport } from "../report.ts";
import { FIXTURE_NIGHT, fixtureFacts } from "../testing.ts";
import { coroner } from "./coroner.ts";
import { BUILT_IN_RENDERERS, DEFAULT_STYLE, registerRenderer, rendererFor, rendererNamed, styleNames } from "./registry.ts";
import type { Renderer } from "./renderer.ts";

/** A tiny style that only names the night: enough to tell it from the coroner. */
const fixtureStyle: Renderer = {
  name: "fixture",
  render: (facts) => ({
    markdown: `# Fixture style, night of ${facts.night}\n`,
    html: `<!doctype html><title>${facts.night}</title>`,
    short: `fixture ${facts.night}`,
  }),
};

describe("the style registry", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-clerk-styles-"));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("picks the coroner unless MORNING_REPORT_STYLE names another style", () => {
    assert.equal(DEFAULT_STYLE, "coroner");
    assert.deepEqual(BUILT_IN_RENDERERS, [coroner]);
    assert.equal(rendererFor({}), coroner);
    assert.equal(rendererFor({ MORNING_REPORT_STYLE: "  " }), coroner);
    assert.equal(rendererFor({ MORNING_REPORT_STYLE: " coroner " }), coroner);
    assert.throws(() => rendererFor({ MORNING_REPORT_STYLE: "haiku" }), /unknown MORNING_REPORT_STYLE haiku; known styles: coroner/);
  });

  it("swaps the report's style with one registration, without touching the facts or the report writer", async () => {
    const unregister = registerRenderer(fixtureStyle);
    try {
      assert.deepEqual(styleNames(), ["coroner", "fixture"]);
      const report = await writeMorningReport(FIXTURE_NIGHT, fixtureFacts(), {
        dir,
        env: { MORNING_REPORT_STYLE: "fixture", MORNING_REPORT_VOICE: "off" },
        log: () => {},
      });
      assert.equal(report.style, "fixture");
      assert.equal(readFileSync(report.paths.markdown, "utf8"), "# Fixture style, night of 2026-12-18\n");
      assert.equal(readFileSync(report.paths.html, "utf8"), "<!doctype html><title>2026-12-18</title>");
      assert.equal(report.short, "fixture 2026-12-18");
    } finally {
      unregister();
    }
    assert.throws(() => rendererNamed("fixture"), /unknown MORNING_REPORT_STYLE fixture/);
    assert.deepEqual(styleNames(), ["coroner"]);
  });

  it("refuses a name that is taken or not a plain name", () => {
    assert.throws(() => registerRenderer({ ...fixtureStyle, name: "coroner" }), /already registered/);
    assert.throws(() => registerRenderer({ ...fixtureStyle, name: "Fancy Style" }), /lower-case letters/);
    assert.equal(rendererNamed("coroner"), coroner);
  });

  it("leaves a style registered again after its first removal alone", () => {
    const first = registerRenderer(fixtureStyle);
    first();
    const again: Renderer = { ...fixtureStyle };
    const second = registerRenderer(again);
    first();
    assert.equal(rendererNamed("fixture"), again);
    second();
    assert.deepEqual(styleNames(), ["coroner"]);
  });
});
