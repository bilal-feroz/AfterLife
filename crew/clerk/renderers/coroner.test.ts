import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatherFacts, SOURCES, type NightFacts } from "../facts.ts";
import { unsupportedNumbers } from "../numbers.ts";
import { FIXTURE_NIGHT, fixtureFacts, writeFixtureNight } from "../testing.ts";
import { headingsOf } from "../voice.ts";
import { CORONER_SECTIONS, coroner, jobAutopsyLine, KEYLESS_NOTICE, KEYLESS_SHORT } from "./coroner.ts";

const fixtures = join(import.meta.dirname, "..", "fixtures");

function snapshot(name: string): string {
  return readFileSync(join(fixtures, name), "utf8").replaceAll("\r\n", "\n");
}

/** The words a reader sees on the page: no style, no tags, entities decoded. */
function pageText(html: string): string {
  return html
    .replace(/<style>[\s\S]*?<\/style>/, " ")
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

/** One section of the Markdown, from its heading to the next. */
function section(markdown: string, title: string): string {
  const start = markdown.indexOf(`## ${title}\n`);
  assert.ok(start !== -1, `no section ${title}`);
  const end = markdown.indexOf("\n## ", start + 1);
  return markdown.slice(start, end === -1 ? undefined : end);
}

function assertNoInventedNumbers(facts: NightFacts, timeZone = "UTC"): void {
  const report = coroner.render(facts, { timeZone });
  const texts: [string, string][] = [
    ["markdown", report.markdown],
    ["short", report.short],
    ["html", pageText(report.html)],
  ];
  for (const [part, text] of texts) {
    assert.deepEqual(unsupportedNumbers(text, facts, timeZone), [], `${part} in ${timeZone}:\n${text}`);
  }
}

/** A night where little happened, so every quiet branch of the report shows. */
function quietNight(): NightFacts {
  return {
    ...fixtureFacts(),
    timeOfDeath: { startedAt: null, endedAt: null, outages: 0, workersDied: 0 },
    resurrection: { resurrected: 0, byClass: { RESUME: 0 }, skipped: 0, failed: 0, deadLettered: 2, moneyProtectedCents: 0 },
    purgatory: [],
    surgery: [
      {
        pr: 13,
        job: "legacy",
        branch: "night/2026-12-18/legacy",
        rounds: 3,
        status: "needs-human",
        reason: "still red after 3 rounds",
        qualityGate: "ERROR",
        ci: "CI failed (test: 1 failing test)",
        rulesFixed: [],
      },
      {
        pr: 14,
        job: "legacy",
        branch: "night/2026-12-18/legacy-2",
        rounds: 1,
        status: "ready-for-human",
        reason: "quality gate OK",
        qualityGate: "OK",
        ci: "CI passed (test, SonarCloud Code Analysis)",
        rulesFixed: [],
      },
      {
        pr: 15,
        job: "naive-omega",
        branch: "night/2026-12-18/naive-omega",
        rounds: 0,
        status: "in-progress",
        reason: null,
        qualityGate: null,
        ci: null,
        rulesFixed: [],
      },
    ],
    autopsy: {
      file: "matrix-latest.json",
      latest: true,
      cells: 1,
      redBefore: [],
      redAfter: null,
      jobs: [
        { job: "afterlife-omega", cells: 1, redBefore: 0, redPoints: [], operated: false, redAfter: null, reason: null },
      ],
      duplicateChargeCents: 0,
      duplicateShipments: 0,
    },
    wentWrong: [],
    bill: { lines: [], totalUsd: 0 },
  };
}

const LEGACY_POINTS = [
  "after-reserve",
  "after-charge-before-ack",
  "after-charge",
  "after-shipment-before-ack",
  "after-shipment",
  "after-email",
  "before-done",
];

/** A keyless night: legacy red but not operated, naive-omega fixed on a stand-in pull request, Tirion free. */
function keylessNight(): NightFacts {
  const naiveRed = ["after-charge-before-ack", "after-shipment-before-ack"];
  return {
    ...fixtureFacts(),
    mode: "keyless",
    surgery: [
      {
        pr: 1,
        job: "naive-omega",
        branch: "night/2026-12-18/naive-omega",
        rounds: 1,
        status: "merged",
        reason: "quality gate OK, crash matrix green and no blocking new issues",
        qualityGate: "OK",
        ci: null,
        rulesFixed: [],
      },
    ],
    autopsy: {
      file: "matrix-2026-12-18.json",
      latest: false,
      cells: 21,
      redBefore: [
        ...LEGACY_POINTS.map((point) => ({ job: "legacy", point })),
        ...naiveRed.map((point) => ({ job: "naive-omega", point })),
      ],
      redAfter: [],
      jobs: [
        {
          job: "legacy",
          cells: 7,
          redBefore: 7,
          redPoints: LEGACY_POINTS,
          operated: false,
          redAfter: null,
          reason: "it is replaced by the AFTERLIFE port, not patched",
        },
        { job: "naive-omega", cells: 7, redBefore: 2, redPoints: naiveRed, operated: true, redAfter: 0, reason: null },
        { job: "afterlife-omega", cells: 7, redBefore: 0, redPoints: [], operated: false, redAfter: null, reason: "it is the reference port" },
      ],
      duplicateChargeCents: 19996,
      duplicateShipments: 1,
    },
    bill: { lines: [{ what: "Tirion, the Surgeon on naive-omega", usd: 0 }], totalUsd: 0 },
  };
}

/** A night whose model calls cost less than a cent each, and more than one together. */
function pennyNight(): NightFacts {
  return {
    ...fixtureFacts(),
    bill: {
      lines: [
        { what: "crew model-call", usd: 0.000049 },
        { what: "clerk voice", usd: 0.0099 },
        { what: "surgeon tirion-finished", usd: 0.004 },
      ],
      totalUsd: 0.013949,
    },
  };
}

/** A night whose sections found nothing at all to report. */
function emptyNight(): NightFacts {
  return {
    ...fixtureFacts(),
    timeOfDeath: { startedAt: null, endedAt: null, outages: null, workersDied: null },
    resurrection: null,
    purgatory: [],
    surgery: [],
    autopsy: null,
  };
}

describe("the coroner style", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-clerk-coroner-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("matches the snapshot for the fixture night", () => {
    assert.equal(coroner.render(fixtureFacts()).markdown, snapshot("coroner.snapshot.md"));
  });

  it("writes a short version with one line per section", () => {
    assert.equal(
      coroner.render(fixtureFacts()).short,
      [
        "Coroner's report, night of 2026-12-18.",
        "2 outages, 1 worker dead.",
        "3 orders resurrected, $99.98 protected.",
        "2 orders need you.",
        "Surgery: #12 merged.",
        "Red cells: 4 before; naive-omega 1 before, 0 after on its branch.",
        "8 things went wrong.",
        "Bill: $0.67.",
      ].join("\n"),
    );
  });

  it("keeps the seven sections in the order of the spec, in the Markdown and on the page", () => {
    const report = coroner.render(fixtureFacts());
    assert.deepEqual(headingsOf(report.markdown), [
      "# Coroner's report: the night of 2026-12-18",
      ...CORONER_SECTIONS.map((title) => `## ${title}`),
    ]);
    assert.deepEqual(CORONER_SECTIONS, [
      "Time of death",
      "Resurrected",
      "Purgatory: needs you",
      "Surgery",
      "Autopsy",
      "What went wrong",
      "The bill",
    ]);
    const places = CORONER_SECTIONS.map((title) => report.html.indexOf(`<h2>${title}</h2>`));
    assert.ok(places.every((place, index) => place > (places[index - 1] ?? 0)), places.join(", "));
  });

  it("prints no number that is not in the facts, whatever the night held", async () => {
    assertNoInventedNumbers(fixtureFacts());
    assertNoInventedNumbers(quietNight());
    assertNoInventedNumbers(emptyNight());
    assertNoInventedNumbers(keylessNight());
    assertNoInventedNumbers(await gatherFacts(FIXTURE_NIGHT, writeFixtureNight(root)));
    assertNoInventedNumbers(await gatherFacts(FIXTURE_NIGHT, writeFixtureNight(join(root, "nothing"), SOURCES)));
    for (const timeZone of ["Asia/Kolkata", "America/New_York", "Asia/Kathmandu"]) {
      assertNoInventedNumbers(fixtureFacts(), timeZone);
      assertNoInventedNumbers(pennyNight(), timeZone);
    }
  });

  it("lists every failure of a night that had one under What went wrong", async () => {
    const facts = await gatherFacts(FIXTURE_NIGHT, writeFixtureNight(root));
    assert.ok(facts.wentWrong.length > 0);
    const wrong = section(coroner.render(facts).markdown, "What went wrong");
    for (const problem of facts.wentWrong) {
      assert.ok(wrong.includes(problem.what), `${problem.what} missing from:\n${wrong}`);
    }
    const one: NightFacts = {
      ...fixtureFacts(),
      wentWrong: [{ source: "events", at: "2026-12-18T04:04:00.000Z", who: "crew", what: "probe timed out" }],
    };
    const single = section(coroner.render(one).markdown, "What went wrong");
    assert.match(single, /- \*\*04:04 UTC crew\*\*: probe timed out/);
    assert.doesNotMatch(single, /Nothing failed/);
  });

  it("says so when nothing went wrong", () => {
    const clean = section(coroner.render(quietNight()).markdown, "What went wrong");
    assert.match(clean, /Nothing failed, timed out or was retried\. Suspicious, but true\./);
  });

  it("says what it does not know when the night's files are missing", async () => {
    const facts = await gatherFacts(FIXTURE_NIGHT, writeFixtureNight(root, SOURCES));
    const report = coroner.render(facts);
    for (const text of [
      "Time of death unknown: the night-shift log could not be read.",
      "The Resurrector left no summary, and the coroner does not guess who came back.",
      "The Coroner's manifest is missing, so nobody knows who is waiting here.",
      "The Gatekeeper's records could not be read, so the surgery log is blank.",
      "No crash matrix was found, so the autopsy is postponed.",
      "No model cost was recorded tonight.",
      "- **coroner**: morning/manifest-2026-12-18.json is missing: no such file",
      "- **night-shift**: runs/night-shift.jsonl is missing: no such file",
    ]) {
      assert.ok(report.markdown.includes(text), `${text} missing from:\n${report.markdown}`);
    }
    assert.equal(
      report.short,
      [
        "Coroner's report, night of 2026-12-18.",
        "Time of death: unknown.",
        "Resurrected: no summary.",
        "Purgatory: no manifest.",
        "Surgery: no records.",
        "Crash matrix: missing.",
        "5 things went wrong.",
        "Bill: $0.00.",
      ].join("\n"),
    );
  });

  it("reports every state of a pull request, a stale matrix and a night with no hours", () => {
    const report = coroner.render(quietNight());
    for (const text of [
      "The night-shift log has no lines for this night, so the hours are unknown.",
      "0 outages; 0 workers died on the table.",
      "0 orders brought back.",
      "Money protected: $0.00 in duplicate charges that never happened.",
      "- **2 recovery jobs** landed on the dead-letter list after failing too often; treat them as quarantined.",
      "- **Pull request #13**: legacy on night/2026-12-18/legacy, 3 quality gate rounds (last round: CI failed (test: 1 failing test), quality gate ERROR), waiting for you: still red after 3 rounds. No SonarQube rule fixed.",
      "- **Pull request #14**: legacy on night/2026-12-18/legacy-2, 1 quality gate round (last round: CI passed (test, SonarCloud Code Analysis), quality gate OK), waiting for a human to merge it. No SonarQube rule fixed.",
      "- **Pull request #15**: naive-omega on night/2026-12-18/naive-omega, 0 quality gate rounds, still under the knife. No SonarQube rule fixed.",
      "1 cell in the crash matrix (from matrix-latest.json: tonight's matrix is missing); red before: 0.",
      "The Gatekeeper did not re-run the matrix, so there is no after picture.",
      "Duplicate charges across the matrix: $0.00; duplicate shipments: 0.",
      "Total: $0.00.",
    ]) {
      assert.ok(report.markdown.includes(text), `${text} missing from:\n${report.markdown}`);
    }
    assert.doesNotMatch(report.markdown, /left alone/);
    assert.equal(
      report.short,
      [
        "Coroner's report, night of 2026-12-18.",
        "0 outages, 0 workers dead.",
        "0 orders resurrected, $0.00 protected.",
        "Nobody needs you.",
        "Surgery: #13 needs you, #14 ready to merge, #15 in progress.",
        "Red cells: 0 before, not re-run.",
        "Nothing went wrong.",
        "Bill: $0.00.",
      ].join("\n"),
    );
  });

  it("says so when nobody waits, nothing was operated on and the Resurrector wrote nothing", () => {
    const report = coroner.render(emptyNight());
    assert.ok(report.markdown.includes("Nobody in purgatory. Enjoy your coffee."));
    assert.ok(report.markdown.includes("No pull requests tonight. The scalpels stayed in the drawer."));
    assert.match(report.short, /^Nobody needs you\.$/m);
    assert.match(report.short, /^No surgery\.$/m);
  });

  it("shows the bill to the cent, and a cost below a cent as under $0.01", () => {
    const report = coroner.render(pennyNight());
    const bill = section(report.markdown, "The bill");
    assert.equal(
      bill,
      [
        "## The bill",
        "",
        "- **crew model-call**: under $0.01",
        "- **clerk voice**: under $0.01",
        "- **surgeon tirion-finished**: under $0.01",
        "",
        "Total: $0.01.",
        "",
      ].join("\n"),
    );
    assert.match(report.short, /^Bill: \$0\.01\.$/m);
    const tiny = coroner.render({ ...pennyNight(), bill: { lines: [{ what: "crew model-call", usd: 0.000049 }], totalUsd: 0.000049 } });
    assert.match(tiny.markdown, /^Total: under \$0\.01\.$/m);
    assert.match(tiny.short, /^Bill: under \$0\.01\.$/m);
    assertNoInventedNumbers(pennyNight());
  });

  it("shows every time in the report's time zone, with the zone's short name", () => {
    const facts = fixtureFacts();
    const report = coroner.render(facts, { timeZone: "Asia/Kolkata" });
    for (const text of [
      "The night opened at 05:25 IST and was pronounced at 12:10 IST.",
      "- **06:46 IST outage-generator**: outage_failed: payments did not answer",
      "- **07:30 IST crew**: resumed: picked up again from step 3 of 6",
      "- **08:42 IST gatekeeper**: measures-unavailable: SonarQube timed out",
    ]) {
      assert.ok(report.markdown.includes(text), `${text} missing from:\n${report.markdown}`);
      assert.ok(report.html.includes(text.replace(/^- \*\*(.+?)\*\*/, "<li><strong>$1</strong>")), text);
    }
    assert.doesNotMatch(report.markdown, /UTC/);
    assert.equal(coroner.render(facts).markdown, coroner.render(facts, { timeZone: "UTC" }).markdown);
    assert.ok(coroner.render(facts).markdown.includes("The night opened at 23:55 UTC and was pronounced at 06:40 UTC."));
  });

  it("opens a keyless night's report by saying so, and marks its pull request as a stand-in", () => {
    const report = coroner.render(keylessNight());
    assert.ok(
      report.markdown.startsWith(`# Coroner's report: the night of 2026-12-18\n\n**${KEYLESS_NOTICE}**\n\nFiled by the Night Clerk`),
      report.markdown,
    );
    assert.equal(
      KEYLESS_NOTICE,
      "A keyless night: Tirion, SonarQube Cloud and GitHub were local stand-ins (crew/keyless.ts); no real pull request was opened.",
    );
    const notice = report.html.indexOf(`<p class="notice"><strong>${KEYLESS_NOTICE}</strong></p>`);
    assert.ok(notice !== -1 && notice < report.html.indexOf('<p class="intro">'), report.html);
    assert.ok(
      section(report.markdown, "Surgery").includes(
        "- **Stand-in pull request #1**: naive-omega on night/2026-12-18/naive-omega, 1 quality gate round (last gate OK), merged. No SonarQube rule fixed.",
      ),
    );
    const bill = section(report.markdown, "The bill");
    assert.ok(bill.includes("- **Tirion, the Surgeon on naive-omega**: $0.00"), bill);
    assert.ok(bill.includes("Total: $0.00."), bill);
    const short = report.short.split("\n");
    assert.equal(short[1], KEYLESS_SHORT);
    assert.ok(short.includes("Surgery: stand-in #1 merged."), report.short);

    for (const mode of [null, "live"] as const) {
      const plain = coroner.render({ ...keylessNight(), mode });
      assert.doesNotMatch(plain.markdown, /keyless|stand-in/i);
      assert.doesNotMatch(plain.html, /class="notice"/);
      assert.doesNotMatch(plain.short, /keyless|stand-in/i);
      assert.ok(plain.markdown.includes("- **Pull request #1**: naive-omega"));
    }
  });

  it("reports the red cells before and after per job, as only the operated job is re-run on its branch", () => {
    const report = coroner.render(keylessNight());
    const autopsy = section(report.markdown, "Autopsy");
    assert.equal(
      autopsy,
      [
        "## Autopsy",
        "",
        "21 cells in the crash matrix; red before: 9.",
        "",
        `- **legacy**: red at 7 (${LEGACY_POINTS.join(", ")}); not operated, because it is replaced by the AFTERLIFE port, not patched.`,
        "- **naive-omega**: red at 2 before (after-charge-before-ack, after-shipment-before-ack); 0 on its branch after the fix.",
        "- **afterlife-omega**: green at 7 crash points.",
        "",
        "Duplicate charges across the matrix: $199.96; duplicate shipments: 1.",
        "",
      ].join("\n"),
    );
    assert.doesNotMatch(report.markdown, /Red after/);
    assert.ok(report.short.split("\n").includes("Red cells: 9 before; naive-omega 2 before, 0 after on its branch."), report.short);

    const waiting = { job: "naive-omega", cells: 7, redBefore: 2, redPoints: [], operated: true, redAfter: null, reason: null };
    assert.deepEqual(jobAutopsyLine(waiting), { kind: "li", lead: "naive-omega", text: ": red at 2 before; not re-run on its branch yet." });
    assert.deepEqual(jobAutopsyLine({ ...waiting, redAfter: 1, redPoints: ["after-email"] }), {
      kind: "li",
      lead: "naive-omega",
      text: ": red at 2 before (after-email); 1 on its branch after the fix.",
    });
    assert.deepEqual(jobAutopsyLine({ ...waiting, operated: false, reason: "another operable job had more red cells." }), {
      kind: "li",
      lead: "naive-omega",
      text: ": red at 2; not operated, because another operable job had more red cells.",
    });
    assert.deepEqual(jobAutopsyLine({ ...waiting, redBefore: 0, cells: 1, operated: false }), {
      kind: "li",
      lead: "naive-omega",
      text: ": green at 1 crash point.",
    });
  });

  it("names a needs-human pull request even when its reason was lost", () => {
    const facts = quietNight();
    const [first] = facts.surgery ?? [];
    assert.ok(first !== undefined);
    const report = coroner.render({ ...facts, surgery: [{ ...first, reason: null }] });
    assert.match(report.markdown, /waiting for you: no reason recorded\./);
  });

  it("writes one self-contained page and escapes every fact on it", () => {
    const hostile: NightFacts = {
      ...fixtureFacts(),
      purgatory: [
        { orderId: '<script>alert("x")</script>', class: "QUARANTINE", evidence: "a & b.", check: "it's <b>bold</b>" },
      ],
    };
    const html = coroner.render(hostile).html;
    assert.ok(html.startsWith("<!doctype html>"));
    assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"));
    assert.ok(html.includes("a &amp; b. To do: it&#39;s &lt;b&gt;bold&lt;/b&gt;."));
    assert.doesNotMatch(html, /<script|<b>/i);
    assert.doesNotMatch(html, /<link|<img|<iframe|\bsrc=|\bhref=|url\(|@import|https?:/i);
  });
});
