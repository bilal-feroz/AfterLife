import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatherFacts, SOURCES, type JobAutopsy, type NightFacts, type UnsweptOrder } from "../facts.ts";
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
        "Red cells: 3 before; naive-omega 1 before, 0 after on its branch; 1 could not run.",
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

  it("names the cells that could not run apart from the red ones, in the Autopsy and the short version", () => {
    const legacyRed = LEGACY_POINTS.filter((point) => point !== "before-done");
    const night = keylessNight();
    const autopsy = night.autopsy;
    assert.ok(autopsy !== null);
    const jobs: JobAutopsy[] = [
      {
        job: "legacy",
        cells: 7,
        redBefore: 6,
        redPoints: legacyRed,
        couldNotRun: [{ point: "before-done", error: "fetch failed" }],
        cellsRan: 6,
        operated: false,
        redAfter: null,
        reason: "it is replaced by the AFTERLIFE port, not patched",
      },
      { job: "naive-omega", cells: 7, redBefore: 2, redPoints: ["after-charge-before-ack", "after-shipment-before-ack"], operated: true, redAfter: 0, reason: null },
      {
        job: "afterlife-omega",
        cells: 7,
        redBefore: 0,
        redPoints: [],
        couldNotRun: [{ point: "after-email", error: "fetch failed" }],
        cellsRan: 6,
        operated: false,
        redAfter: null,
        reason: "it is the reference port",
      },
    ];
    const facts: NightFacts = {
      ...night,
      autopsy: {
        ...autopsy,
        redBefore: autopsy.redBefore.filter((cell) => cell.point !== "before-done"),
        couldNotRun: [
          { job: "afterlife-omega", point: "after-email", error: "fetch failed" },
          { job: "legacy", point: "before-done", error: "fetch failed" },
        ],
        jobs,
      },
    };
    const report = coroner.render(facts);
    assert.equal(
      section(report.markdown, "Autopsy"),
      [
        "## Autopsy",
        "",
        "21 cells in the crash matrix; red before: 8; 2 could not run.",
        "",
        `- **legacy**: red at 6 (${legacyRed.join(", ")}); before-done could not run; not operated, because it is replaced by the AFTERLIFE port, not patched.`,
        "- **naive-omega**: red at 2 before (after-charge-before-ack, after-shipment-before-ack); 0 on its branch after the fix.",
        "- **afterlife-omega**: green at the 6 crash points that ran; after-email could not run.",
        "",
        "Duplicate charges across the matrix: $199.96; duplicate shipments: 1.",
        "",
      ].join("\n"),
    );
    assert.ok(report.short.split("\n").includes("Red cells: 8 before; naive-omega 2 before, 0 after on its branch; 2 could not run."), report.short);
    assertNoInventedNumbers(facts);
    const notRerun: NightFacts = { ...facts, autopsy: { ...facts.autopsy!, jobs: jobs.map((job) => ({ ...job, redAfter: null })) } };
    assert.ok(coroner.render(notRerun).short.split("\n").includes("Red cells: 8 before, not re-run; 2 could not run."));

    const operated = jobs[1];
    assert.ok(operated !== undefined);
    assert.deepEqual(jobAutopsyLine({ ...operated, couldNotRun: [{ point: "after-email", error: "x" }, { point: "before-done", error: "y" }], cellsRan: 5 }), {
      kind: "li",
      lead: "naive-omega",
      text: ": red at 2 before (after-charge-before-ack, after-shipment-before-ack); after-email and before-done could not run; 0 on its branch after the fix.",
    });
    assert.deepEqual(jobAutopsyLine({ job: "cron", cells: 1, redBefore: 0, redPoints: [], couldNotRun: [{ point: "after-email", error: "x" }], cellsRan: 0, operated: false, redAfter: null, reason: null }), {
      kind: "li",
      lead: "cron",
      text: ": no cell ran; after-email could not run.",
    });
    assert.deepEqual(jobAutopsyLine({ job: "cron", cells: 2, redBefore: 0, redPoints: [], couldNotRun: [{ point: "after-email", error: "x" }], cellsRan: 1, operated: false, redAfter: null, reason: null }), {
      kind: "li",
      lead: "cron",
      text: ": green at the 1 crash point that ran; after-email could not run.",
    });
  });

  it("accounts for every outage in Time of death by the order_stuck and double_picked lines, and keeps today's wording without them", () => {
    const base = fixtureFacts();
    const timeOf = (facts: NightFacts): string => section(coroner.render(facts).markdown, "Time of death");
    const live = {
      ...base.timeOfDeath,
      outages: 15,
      workersDied: 15,
      outcomes: { killed: 15, missed: 0, failed: 0, unknown: 0 },
      killedOrders: { stuck: 14, doublePicked: 1 },
    };
    const liveFacts: NightFacts = { ...base, timeOfDeath: live };
    assert.match(
      timeOf(liveFacts),
      /^15 outages: 15 killed a legacy worker mid-job, 14 left an order stuck and 1 order was finished by a second worker; 15 workers died on the table\.$/m,
    );
    assertNoInventedNumbers(liveFacts);
    const stuckOnly = { ...base, timeOfDeath: { ...live, outcomes: { killed: 3, missed: 1, failed: 0, unknown: 0 }, outages: 4, killedOrders: { stuck: 3, doublePicked: 0 } } };
    assert.match(timeOf(stuckOnly), /^4 outages: 3 killed a legacy worker mid-job, 3 left an order stuck, 1 missed \(the order finished first\); /m);
    const twice = { ...base, timeOfDeath: { ...live, outcomes: { killed: 2, missed: 0, failed: 0, unknown: 0 }, outages: 2, killedOrders: { stuck: 0, doublePicked: 2 } } };
    assert.match(timeOf(twice), /^2 outages: 2 killed a legacy worker mid-job, 2 orders were finished by a second worker; /m);
    assert.match(timeOf(base), /^2 outages: 1 killed a legacy worker mid-job, 1 failed; 1 worker died on the table\.$/m, "older logs keep today's wording");
  });

  describe("a stuck order no sweep has judged yet", () => {
    const order: UnsweptOrder = { orderId: "ord_1_001420", stuckAt: "2026-12-20T00:14:17.891Z", point: "after-email", minutesBeforeSweep: 20 };
    const sweepAt = "2026-12-20T00:34:40.641Z";

    /** The fixture night without its dead letter, which Purgatory would list, with these stuck orders, sweep and Purgatory. */
    function nightWith(unswept: UnsweptOrder[] | null, nightSweep: NightFacts["nightSweep"], purgatory: NightFacts["purgatory"] = []): NightFacts {
      const base = fixtureFacts();
      const resurrection = base.resurrection === null ? null : { ...base.resurrection, deadLettered: 0 };
      return { ...base, resurrection, unswept, nightSweep, purgatory };
    }

    it("is named after the money line, with the Coroner's threshold when the night's sweep line carries it", () => {
      const facts = nightWith([order], { at: sweepAt, stuckAfterMs: 1_800_000, stuckAfterMinutes: 30 });
      const resurrected = section(coroner.render(facts, { timeZone: "Asia/Kolkata" }).markdown, "Resurrected");
      assert.equal(
        resurrected,
        [
          "## Resurrected",
          "",
          "3 orders brought back (RESUME 1, SAFE_EXECUTE 2).",
          "",
          "Money protected: $99.98 in duplicate charges that never happened.",
          "",
          "Not swept yet: 1 order the outages left stuck. ord_1_001420, stuck since 05:44 IST, 20 minutes before the night's sweep at 06:04 IST; the Coroner calls an order stuck after 30 minutes, so the next sweep takes it.",
          "",
          "3 orders were left alone, as the manifest ordered.",
          "",
        ].join("\n"),
      );
      assertNoInventedNumbers(facts, "Asia/Kolkata");
    });

    it("guesses no threshold the night's sweep line does not carry, and no sweep time the log does not have", () => {
      const noThreshold = coroner.render(nightWith([order], { at: sweepAt }), { timeZone: "Asia/Kolkata" }).markdown;
      assert.ok(
        noThreshold.includes(
          "Not swept yet: 1 order the outages left stuck. ord_1_001420, stuck since 05:44 IST, 20 minutes before the night's sweep at 06:04 IST; the next sweep looks at it again.",
        ),
        noThreshold,
      );
      assert.doesNotMatch(noThreshold, /calls an order stuck/);
      const { minutesBeforeSweep: _minutes, ...noSweepOrder } = order;
      const noSweep = coroner.render(nightWith([noSweepOrder], null), { timeZone: "Asia/Kolkata" }).markdown;
      assert.ok(noSweep.includes("Not swept yet: 1 order the outages left stuck. ord_1_001420, stuck since 05:44 IST; the next sweep looks at it again."), noSweep);
      // Older than the threshold at the sweep: the threshold does not explain it, so it is not given as the reason.
      const old = coroner.render(nightWith([{ ...order, minutesBeforeSweep: 45 }], { at: sweepAt, stuckAfterMs: 1_800_000, stuckAfterMinutes: 30 })).markdown;
      assert.match(old, /45 minutes before the night's sweep at 00:34 UTC; the next sweep looks at it again\./);
      const late = coroner.render(nightWith([noSweepOrder], { at: "2026-12-20T00:10:00.000Z" })).markdown;
      assert.match(late, /ord_1_001420, stuck since 00:14 UTC, after the night's sweep at 00:10 UTC; the next sweep looks at it again\./);
      const close = coroner.render(nightWith([{ ...order, minutesBeforeSweep: 0 }], { at: sweepAt })).markdown;
      assert.match(close, /less than a minute before the night's sweep/);
    });

    it("lists several orders one line each, as Purgatory lists its orders", () => {
      const second: UnsweptOrder = { orderId: "ord_1_001455", stuckAt: "2026-12-20T00:30:00.000Z", minutesBeforeSweep: 4 };
      const facts = nightWith([order, second], { at: sweepAt, stuckAfterMs: 1_800_000, stuckAfterMinutes: 30 });
      const resurrected = section(coroner.render(facts).markdown, "Resurrected");
      assert.ok(
        resurrected.includes(
          [
            "Not swept yet: 2 orders the outages left stuck.",
            "",
            "- **ord_1_001420**: stuck since 00:14 UTC, 20 minutes before the night's sweep at 00:34 UTC; the Coroner calls an order stuck after 30 minutes, so the next sweep takes it.",
            "- **ord_1_001455**: stuck since 00:30 UTC, 4 minutes before the night's sweep at 00:34 UTC; the Coroner calls an order stuck after 30 minutes, so the next sweep takes it.",
          ].join("\n"),
        ),
        resurrected,
      );
      assertNoInventedNumbers(facts);
    });

    it("turns Purgatory's all-clear and the short version's into a word about the orders still waiting", () => {
      const one = coroner.render(nightWith([order], { at: sweepAt }));
      assert.ok(section(one.markdown, "Purgatory: needs you").includes("Nobody in purgatory, but 1 order is still waiting for its sweep (see Resurrected)."));
      assert.doesNotMatch(one.markdown, /Enjoy your coffee/);
      assert.match(one.short, /^Nobody needs you; 1 order waits for its sweep\.$/m);

      const second: UnsweptOrder = { ...order, orderId: "ord_2" };
      const two = coroner.render(nightWith([order, second], { at: sweepAt }));
      assert.ok(two.markdown.includes("Nobody in purgatory, but 2 orders are still waiting for their sweep (see Resurrected)."));
      assert.match(two.short, /^Nobody needs you; 2 orders wait for their sweep\.$/m);

      const withPurgatory = coroner.render(nightWith([order], { at: sweepAt }, fixtureFacts().purgatory));
      assert.doesNotMatch(section(withPurgatory.markdown, "Purgatory: needs you"), /still waiting|Nobody/);
      assert.match(withPurgatory.short, /^2 orders need you; 1 order waits for its sweep\.$/m);
      assert.match(coroner.render(nightWith([order], null, null)).short, /^Purgatory: no manifest; 1 order waits for its sweep\.$/m);

      for (const unswept of [[], null]) {
        const quiet = coroner.render(nightWith(unswept, null));
        assert.ok(quiet.markdown.includes("Nobody in purgatory. Enjoy your coffee."));
        assert.match(quiet.short, /^Nobody needs you\.$/m);
        assert.doesNotMatch(quiet.markdown, /Not swept yet/);
      }
    });
  });

  it("files the night of 2026-12-20 from its own files as the snapshot says: ord_1_001420 not swept yet, 8 red cells and 2 that could not run", async () => {
    const folder = join(fixtures, "live-shift-2026-12-20");
    const dirs = { morning: join(folder, "morning"), gate: join(folder, "gate"), runs: join(folder, "runs") };
    const facts = await gatherFacts("2026-12-20", dirs, 34 * 60_000);
    const report = coroner.render(facts, { timeZone: "Asia/Kolkata" });
    assert.equal(report.markdown, snapshot("coroner.live-shift.snapshot.md"));
    assert.equal(
      report.short,
      [
        "Coroner's report, night of 2026-12-20.",
        "15 outages, 15 workers dead.",
        "13 orders resurrected, $1537.72 protected.",
        "Nobody needs you; 1 order waits for its sweep.",
        "Surgery: #20 ready to merge.",
        "Red cells: 8 before; naive-omega 2 before, 0 after on its branch; 2 could not run.",
        "3 things went wrong.",
        "Bill: $1.57.",
      ].join("\n"),
    );
    assertNoInventedNumbers(facts, "Asia/Kolkata");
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
