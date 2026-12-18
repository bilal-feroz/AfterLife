import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  reachableEvidence,
  unreachableEvidence,
  type Charge,
  type Evidence,
  type Message,
  type OrderEvent,
  type Reservation,
  type Shipment,
} from "./evidence.ts";
import {
  buildManifest,
  countByClass,
  manifestPaths,
  renderManifestMarkdown,
  requireNight,
  summarizeEvidence,
  tableCell,
  writeManifest,
  type ManifestEntry,
} from "./manifest.ts";

const NIGHT = "2026-12-18";
const AT = "2026-12-18T03:00:00.000Z";

const CHARGE: Charge = {
  id: "ch_1",
  amount_cents: 4999,
  customer: "cus_ada",
  metadata: { order_id: "ord_1" },
  status: "succeeded",
  created_at: "2026-12-18T01:00:00.000Z",
};

const LEGACY_CHARGE: Charge = {
  ...CHARGE,
  id: "ch_legacy",
  metadata: {},
  created_at: "2026-12-18T01:30:00.000Z",
};

const RESERVATION: Reservation = {
  id: "res_1",
  order_id: "ord_1",
  sku: "SKU-LAMP",
  quantity: 1,
  status: "reserved",
  created_at: "2026-12-18T00:59:00.000Z",
  released_at: null,
};

const SHIPMENT: Shipment = {
  id: "shp_1",
  order_id: "ord_1",
  address: "12 St James's Square, London",
  status: "created",
  created_at: "2026-12-18T01:01:00.000Z",
  cancelled_at: null,
};

const MESSAGE: Message = { id: "msg_1", to: "cus_ada@example.com", order_id: "ord_1", subject: "s", body: "b", sent_at: AT };

const EVENTS: OrderEvent[] = [
  { id: 3, orderId: "ord_1", at: AT, actor: "legacy-retry-stuck", event: "requeued", detail: '{"stuck_since":"x"}' },
  { id: 4, orderId: "ord_1", at: AT, actor: "legacy-worker", event: "picked", detail: null },
];

const EVIDENCE: Evidence = {
  orderId: "ord_1",
  gatheredAt: AT,
  keyTtlMs: 86_400_000,
  payments: reachableEvidence("payments", [CHARGE]),
  paymentsSearch: reachableEvidence("paymentsSearch", []),
  untaggedCharges: reachableEvidence("untaggedCharges", [LEGACY_CHARGE]),
  inventory: reachableEvidence("inventory", [RESERVATION]),
  shipping: reachableEvidence("shipping", [SHIPMENT]),
  mail: unreachableEvidence("mail", "fetch failed (ECONNREFUSED)"),
  auditLog: reachableEvidence("auditLog", EVENTS),
};

function entry(orderId: string, changes: Partial<ManifestEntry> = {}): ManifestEntry {
  return {
    orderId,
    class: "RESUME",
    reasons: ["the consistent list API confirms exactly one charge for the order"],
    confirmedSteps: { reserve: ["res_1"], charge: ["ch_1"] },
    evidence: summarizeEvidence({ ...EVIDENCE, orderId }),
    explanation: `Order ${orderId} was charged once. It resumes after the charge.`,
    ...changes,
  };
}

describe("summarizeEvidence", () => {
  it("lists every source in a fixed order with one line per record", () => {
    const summary = summarizeEvidence(EVIDENCE);
    assert.deepEqual(
      summary.map((source) => source.system),
      ["payments", "paymentsSearch", "untaggedCharges", "inventory", "shipping", "mail", "auditLog"],
    );
    assert.deepEqual(summary[0], {
      system: "payments",
      source: EVIDENCE.payments.source,
      reachable: true,
      consistent: true,
      records: ["ch_1 succeeded $49.99 from cus_ada, for ord_1, at 2026-12-18T01:00:00.000Z"],
    });
    assert.equal(summary[1]?.consistent, false);
    assert.deepEqual(summary[2]?.records, ["ch_legacy succeeded $49.99 from cus_ada, untagged, at 2026-12-18T01:30:00.000Z"]);
    assert.deepEqual(summary[3]?.records, ["res_1 reserved 1 x SKU-LAMP"]);
    assert.deepEqual(summary[4]?.records, ["shp_1 created to 12 St James's Square, London"]);
    assert.deepEqual(summary[5], {
      system: "mail",
      source: EVIDENCE.mail.source,
      reachable: false,
      consistent: true,
      records: [],
      error: "fetch failed (ECONNREFUSED)",
    });
    assert.deepEqual(summary[6]?.records, [
      `#3 legacy-retry-stuck requeued at ${AT}: {"stuck_since":"x"}`,
      `#4 legacy-worker picked at ${AT}`,
    ]);
  });

  it("describes a sent message", () => {
    const summary = summarizeEvidence({ ...EVIDENCE, mail: reachableEvidence("mail", [MESSAGE]) });
    assert.deepEqual(summary[5]?.records, [`msg_1 to cus_ada@example.com at ${AT}`]);
  });
});

describe("buildManifest", () => {
  it("keeps the entries in order and counts every class", () => {
    const entries = [entry("ord_1"), entry("ord_2", { class: "QUARANTINE" }), entry("ord_3", { class: "QUARANTINE" })];
    const manifest = buildManifest(NIGHT, entries, AT);
    assert.equal(manifest.night, NIGHT);
    assert.equal(manifest.generatedAt, AT);
    assert.deepEqual(
      manifest.entries.map((item) => item.orderId),
      ["ord_1", "ord_2", "ord_3"],
    );
    assert.deepEqual(manifest.counts, { RESUME: 1, SAFE_EXECUTE: 0, WAIT_RECHECK: 0, RECONCILE: 0, QUARANTINE: 2 });
    assert.notEqual(manifest.entries, entries, "the manifest holds its own list");
  });

  it("counts zero of every class for no entries", () => {
    assert.deepEqual(countByClass([]), { RESUME: 0, SAFE_EXECUTE: 0, WAIT_RECHECK: 0, RECONCILE: 0, QUARANTINE: 0 });
  });

  it("refuses a night that is not YYYY-MM-DD, since it names files", () => {
    assert.throws(() => buildManifest("18-12-2026", [], AT), /night must be YYYY-MM-DD, got 18-12-2026/);
    assert.throws(() => requireNight("../../etc"), RangeError);
    assert.throws(() => manifestPaths("morning", "2026-12-18/x"), RangeError);
    assert.equal(requireNight(NIGHT), NIGHT);
  });
});

describe("renderManifestMarkdown", () => {
  it("summarises the night, tabulates every order and details each one", () => {
    const manifest = buildManifest(
      NIGHT,
      [
        entry("ord_1"),
        entry("ord_2", {
          class: "QUARANTINE",
          reasons: ["untagged charge ch_legacy may be this order's charge"],
          confirmedSteps: {},
          explanation: "Ambiguous | needs\na human.",
        }),
      ],
      AT,
    );
    const markdown = renderManifestMarkdown(manifest);
    const lines = markdown.split("\n");

    assert.equal(lines[0], `# Recovery Manifest: night of ${NIGHT}`);
    assert.ok(
      lines.includes(
        `Written by the Coroner at ${AT}. 2 stuck orders: RESUME 1, SAFE_EXECUTE 0, WAIT_RECHECK 0, RECONCILE 0, QUARANTINE 1.`,
      ),
    );
    assert.ok(lines.includes("| ord_1 | RESUME | Order ord_1 was charged once. It resumes after the charge. |"));
    assert.ok(lines.includes(String.raw`| ord_2 | QUARANTINE | Ambiguous \| needs a human. |`));
    assert.ok(lines.includes("## ord_1: RESUME"));
    assert.ok(lines.includes("- reserve: res_1"));
    assert.ok(lines.includes("- charge: ch_1"));
    assert.ok(lines.includes("## ord_2: QUARANTINE"));
    assert.ok(lines.includes("- untagged charge ch_legacy may be this order's charge"));
    assert.ok(lines.includes("- none proven"));
    assert.ok(lines.includes(`- ${EVIDENCE.paymentsSearch.source} (lagging): nothing found`));
    assert.ok(lines.includes(`- ${EVIDENCE.mail.source} (consistent): unreachable, fetch failed (ECONNREFUSED)`));
    assert.ok(
      lines.includes(
        `- ${EVIDENCE.inventory.source} (consistent): res_1 reserved 1 x SKU-LAMP`,
      ),
    );
  });

  it("says so when no order was stuck", () => {
    const markdown = renderManifestMarkdown(buildManifest(NIGHT, [], AT));
    assert.match(markdown, /0 stuck orders: RESUME 0/);
    assert.match(markdown, /No order was stuck in PROCESSING\./);
    assert.doesNotMatch(markdown, /\| Order \|/);
  });

  it("marks an aftercare entry and counts it apart from the stuck orders", () => {
    const manifest = buildManifest(
      NIGHT,
      [
        entry("ord_1"),
        entry("ord_late", {
          class: "QUARANTINE",
          reasons: ["a late worker acted after recovery: shipment shp_2 booked at x, after the Resurrector finished at y"],
          explanation: "A late worker booked a second shipment.",
          aftercare: { resurrectedAt: AT },
        }),
      ],
      AT,
    );
    const lines = renderManifestMarkdown(manifest).split("\n");

    assert.ok(
      lines.includes(
        `Written by the Coroner at ${AT}. 1 stuck order and 1 resurrected order in aftercare: RESUME 1, SAFE_EXECUTE 0, WAIT_RECHECK 0, RECONCILE 0, QUARANTINE 1.`,
      ),
      lines.join("\n"),
    );
    assert.ok(lines.includes("| ord_1 | RESUME | Order ord_1 was charged once. It resumes after the charge. |"));
    assert.ok(lines.includes("| ord_late | QUARANTINE (aftercare) | A late worker booked a second shipment. |"));
    assert.ok(lines.includes("## ord_late: QUARANTINE"));
    assert.ok(
      lines.includes(`Aftercare: the Resurrector finished this order at ${AT}, and the Coroner looked at it again.`),
    );
    assert.equal(lines.filter((line) => line.startsWith("Aftercare:")).length, 1, "only on the aftercare entry");
  });

  it("says 1 stuck order in the singular", () => {
    assert.match(renderManifestMarkdown(buildManifest(NIGHT, [entry("ord_1")], AT)), /1 stuck order: /);
  });

  it("keeps table cells on one line with pipes escaped", () => {
    assert.equal(tableCell("  a |\n b\t c  "), String.raw`a \| b c`);
  });
});

describe("writeManifest", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-manifest-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("writes manifest-<night>.json and .md, creating the folder, with no temp files left", async () => {
    const out = join(dir, "morning");
    const manifest = buildManifest(NIGHT, [entry("ord_1")], AT);

    const paths = await writeManifest(out, manifest);

    assert.deepEqual(paths, {
      json: join(out, `manifest-${NIGHT}.json`),
      markdown: join(out, `manifest-${NIGHT}.md`),
    });
    assert.deepEqual(JSON.parse(readFileSync(paths.json, "utf8")), manifest);
    assert.equal(readFileSync(paths.markdown, "utf8"), renderManifestMarkdown(manifest));
    assert.deepEqual(readdirSync(out).sort(), [`manifest-${NIGHT}.json`, `manifest-${NIGHT}.md`]);
  });

  it("replaces the night's manifest when written again", async () => {
    await writeManifest(dir, buildManifest(NIGHT, [entry("ord_1")], AT));
    const second = buildManifest(NIGHT, [], AT);
    const paths = await writeManifest(dir, second);
    assert.deepEqual(JSON.parse(readFileSync(paths.json, "utf8")), second);
    assert.equal(readdirSync(dir).length, 2);
  });

  it("refuses a manifest whose night is not a date, writing nothing", async () => {
    const manifest = { ...buildManifest(NIGHT, [], AT), night: "../escape" };
    await assert.rejects(writeManifest(dir, manifest), RangeError);
    assert.deepEqual(readdirSync(dir), []);
  });
});
