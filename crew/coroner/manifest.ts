// The Recovery Manifest: one entry per stuck order with the Coroner's class,
// the rule reasons, the steps the evidence proves done, a summary of every
// source read, and a plain-English explanation. It is written as
// `manifest-<night>.json`, which the Resurrector acts on, and
// `manifest-<night>.md`, which people read, each to a temp file that is then
// renamed, so a kill mid-write leaves the previous file whole.

import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { now } from "../../shop/clock.ts";
import type {
  Charge,
  Evidence,
  EvidenceSystem,
  Message,
  OrderEvent,
  Reservation,
  Shipment,
  SystemEvidence,
} from "./evidence.ts";
import { CORONER_CLASSES, PROVEN_STEPS, dollars, type ConfirmedSteps, type CoronerClass } from "./rules.ts";

/** Where the crew leaves the manifest for the morning. */
export const DEFAULT_MANIFEST_DIR = "morning";

/** What one source said, as the manifest shows it: one line per record. */
export type EvidenceSummary = {
  system: EvidenceSystem;
  source: string;
  reachable: boolean;
  consistent: boolean;
  records: string[];
  error?: string;
};

/** Why an order that is not stuck is in the manifest: the Resurrector finished it, and aftercare found something. */
export type Aftercare = { resurrectedAt: string };

/** The rules' decision about one order, before it is explained. */
export type ManifestDecision = {
  orderId: string;
  class: CoronerClass;
  reasons: string[];
  confirmedSteps: ConfirmedSteps;
  evidence: EvidenceSummary[];
  /** Present only on an aftercare entry. The Resurrector never acts on one: the order is not PROCESSING. */
  aftercare?: Aftercare;
};

export type ManifestEntry = ManifestDecision & { explanation: string };

export type Manifest = {
  night: string;
  generatedAt: string;
  counts: Record<CoronerClass, number>;
  entries: ManifestEntry[];
};

export type ManifestPaths = { json: string; markdown: string };

const NIGHT = /^\d{4}-\d{2}-\d{2}$/;

/** `night` when it is a `YYYY-MM-DD` date; anything else is refused, as it names files. */
export function requireNight(night: string): string {
  if (!NIGHT.test(night)) {
    throw new RangeError(`night must be YYYY-MM-DD, got ${night}`);
  }
  return night;
}

// ---------------------------------------------------------------------------
// Evidence, one line per record

function describeCharge(charge: Charge): string {
  const orderId = charge.metadata.order_id;
  const tag = orderId === undefined ? "untagged" : `for ${orderId}`;
  return `${charge.id} ${charge.status} ${dollars(charge.amount_cents)} from ${charge.customer}, ${tag}, at ${charge.created_at}`;
}

function describeReservation(reservation: Reservation): string {
  return `${reservation.id} ${reservation.status} ${reservation.quantity} x ${reservation.sku}`;
}

function describeShipment(shipment: Shipment): string {
  return `${shipment.id} ${shipment.status} to ${shipment.address}`;
}

function describeMessage(message: Message): string {
  return `${message.id} to ${message.to} at ${message.sent_at}`;
}

function describeEvent(event: OrderEvent): string {
  const detail = event.detail === null ? "" : `: ${event.detail}`;
  return `#${event.id} ${event.actor} ${event.event} at ${event.at}${detail}`;
}

function summarize<T>(
  system: EvidenceSystem,
  found: SystemEvidence<T>,
  describe: (record: T) => string,
): EvidenceSummary {
  const summary: EvidenceSummary = {
    system,
    source: found.source,
    reachable: found.reachable,
    consistent: found.consistent,
    records: found.records.map(describe),
  };
  return found.error === undefined ? summary : { ...summary, error: found.error };
}

/** Every source in the evidence, in a fixed order, as the manifest shows it. */
export function summarizeEvidence(evidence: Evidence): EvidenceSummary[] {
  return [
    summarize("payments", evidence.payments, describeCharge),
    summarize("paymentsSearch", evidence.paymentsSearch, describeCharge),
    summarize("untaggedCharges", evidence.untaggedCharges, describeCharge),
    summarize("inventory", evidence.inventory, describeReservation),
    summarize("shipping", evidence.shipping, describeShipment),
    summarize("mail", evidence.mail, describeMessage),
    summarize("auditLog", evidence.auditLog, describeEvent),
  ];
}

// ---------------------------------------------------------------------------
// The manifest

/** How many entries fall in each class; every class is present, zero or not. */
export function countByClass(entries: readonly ManifestDecision[]): Record<CoronerClass, number> {
  const counts = Object.fromEntries(CORONER_CLASSES.map((name) => [name, 0])) as Record<CoronerClass, number>;
  for (const entry of entries) {
    counts[entry.class] += 1;
  }
  return counts;
}

/** The manifest for `night`: the entries in the order given, and the count per class. */
export function buildManifest(
  night: string,
  entries: readonly ManifestEntry[],
  generatedAt: string = now(),
): Manifest {
  return { night: requireNight(night), generatedAt, counts: countByClass(entries), entries: [...entries] };
}

/** The two files of the manifest for `night` inside `dir`. */
export function manifestPaths(dir: string, night: string): ManifestPaths {
  const base = join(dir, `manifest-${requireNight(night)}`);
  return { json: `${base}.json`, markdown: `${base}.md` };
}

/** Text for one Markdown table cell: pipes escaped, all on one line. */
export function tableCell(text: string): string {
  return text.replaceAll("|", String.raw`\|`).replaceAll(/\s+/g, " ").trim();
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function confirmedLines(steps: ConfirmedSteps): string[] {
  const lines = PROVEN_STEPS.flatMap((step) => {
    const ids = steps[step];
    return ids === undefined ? [] : [`- ${step}: ${ids.join(", ")}`];
  });
  return lines.length > 0 ? lines : ["- none proven"];
}

function evidenceLine(summary: EvidenceSummary): string {
  const label = `- ${summary.source} (${summary.consistent ? "consistent" : "lagging"})`;
  if (!summary.reachable) {
    return `${label}: unreachable, ${summary.error ?? "no answer"}`;
  }
  return summary.records.length === 0 ? `${label}: nothing found` : `${label}: ${summary.records.join("; ")}`;
}

function aftercareLines(entry: ManifestEntry): string[] {
  return entry.aftercare === undefined
    ? []
    : [
        `Aftercare: the Resurrector finished this order at ${entry.aftercare.resurrectedAt}, and the Coroner looked at it again.`,
        "",
      ];
}

function entrySection(entry: ManifestEntry): string[] {
  return [
    `## ${entry.orderId}: ${entry.class}`,
    "",
    entry.explanation,
    "",
    ...aftercareLines(entry),
    "Reasons:",
    "",
    ...entry.reasons.map((reason) => `- ${reason}`),
    "",
    "Confirmed steps:",
    "",
    ...confirmedLines(entry.confirmedSteps),
    "",
    "Evidence:",
    "",
    ...entry.evidence.map(evidenceLine),
    "",
  ];
}

/** `3 stuck orders`, and `and 1 resurrected order in aftercare` when there are aftercare entries. */
function entriesPhrase(entries: readonly ManifestEntry[]): string {
  const aftercare = entries.filter((entry) => entry.aftercare !== undefined).length;
  const stuck = plural(entries.length - aftercare, "stuck order");
  return aftercare === 0 ? stuck : `${stuck} and ${plural(aftercare, "resurrected order")} in aftercare`;
}

function classCell(entry: ManifestEntry): string {
  return entry.aftercare === undefined ? entry.class : `${entry.class} (aftercare)`;
}

/** The manifest for people: a summary, a table of every order, then each order's reasons and evidence. */
export function renderManifestMarkdown(manifest: Manifest): string {
  const counts = CORONER_CLASSES.map((name) => `${name} ${manifest.counts[name]}`).join(", ");
  const lines = [
    `# Recovery Manifest: night of ${manifest.night}`,
    "",
    `Written by the Coroner at ${manifest.generatedAt}. ${entriesPhrase(manifest.entries)}: ${counts}.`,
    "",
  ];
  if (manifest.entries.length === 0) {
    return [...lines, "No order was stuck in PROCESSING.", ""].join("\n");
  }
  const rows = manifest.entries.map(
    (entry) => `| ${tableCell(entry.orderId)} | ${classCell(entry)} | ${tableCell(entry.explanation)} |`,
  );
  return [
    ...lines,
    "| Order | Class | Explanation |",
    "| --- | --- | --- |",
    ...rows,
    "",
    ...manifest.entries.flatMap(entrySection),
  ].join("\n");
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, text);
  await rename(temp, path);
}

/** Write `manifest-<night>.json` and `manifest-<night>.md` into `dir`, creating it, and return their paths. */
export async function writeManifest(dir: string, manifest: Manifest): Promise<ManifestPaths> {
  const paths = manifestPaths(dir, manifest.night);
  await mkdir(dir, { recursive: true });
  await writeAtomic(paths.json, `${JSON.stringify(manifest, null, 2)}\n`);
  await writeAtomic(paths.markdown, renderManifestMarkdown(manifest));
  return paths;
}
