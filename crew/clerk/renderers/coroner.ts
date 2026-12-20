// The coroner style: the Morning Report as a coroner's report. Short, honest
// and a little bit funny, on one screen, in seven sections in a fixed order.
// Every number it prints comes from the facts; what the facts do not know, it
// says it does not know.

import type {
  AutopsyFacts,
  Bill,
  JobAutopsy,
  KilledOrders,
  NightFacts,
  NightMode,
  NightSweep,
  OutageOutcomes,
  Problem,
  PurgatoryOrder,
  ResurrectionTotals,
  SurgeryFacts,
  SurgeryStatus,
  TimeOfDeath,
  UnsweptOrder,
} from "../facts.ts";
import { compareText, dollars, plural, usd } from "../text.ts";
import { clockTime, DEFAULT_TIME_ZONE } from "../time.ts";
import { li, p, renderMarkdown, renderPage, type Line, type ReportDocument } from "./document.ts";
import type { Renderer } from "./renderer.ts";

const TITLES = {
  time: "Time of death",
  resurrected: "Resurrected",
  purgatory: "Purgatory: needs you",
  surgery: "Surgery",
  autopsy: "Autopsy",
  wrong: "What went wrong",
  bill: "The bill",
} as const;

/** The section headings, in the order the report shows them. */
export const CORONER_SECTIONS: readonly string[] = Object.values(TITLES);

const INTRO =
  "Filed by the Night Clerk from the crew's own files. Nothing here is invented, and what is missing says so.";

/** The line a keyless night's report opens with: nothing in it happened on the real GitHub, SonarQube Cloud or Tirion. */
export const KEYLESS_NOTICE =
  "A keyless night: Tirion, SonarQube Cloud and GitHub were local stand-ins (crew/keyless.ts); no real pull request was opened.";

/** The keyless line of the short version. */
export const KEYLESS_SHORT = "Keyless night: Tirion, SonarQube and GitHub were stand-ins.";

const STATUS_TEXT: Readonly<Record<SurgeryStatus, string>> = {
  merged: "merged",
  "ready-for-human": "waiting for a human to merge it",
  "needs-human": "waiting for you",
  "in-progress": "still under the knife",
};

const SHORT_STATUS: Readonly<Record<SurgeryStatus, string>> = {
  merged: "merged",
  "ready-for-human": "ready to merge",
  "needs-human": "needs you",
  "in-progress": "in progress",
};

const CSS = `
body { margin: 0; background: #f3efe6; color: #1f1d1a; font: 16px/1.5 "Courier New", Courier, monospace; }
main { max-width: 46rem; margin: 2rem auto; padding: 1.5rem 2rem; background: #fffdf8; border: 1px solid #c9c2b4; }
h1 { font-size: 1.4rem; margin: 0 0 0.5rem; padding-bottom: 0.4rem; border-bottom: 2px solid #1f1d1a; }
h2 { font-size: 1rem; text-transform: uppercase; letter-spacing: 0.08em; margin: 1.4rem 0 0.4rem; }
p, ul { margin: 0.3rem 0; }
ul { padding-left: 1.2rem; }
.intro { font-style: italic; color: #5a554c; }
.notice { border-left: 4px solid #8a5a00; padding-left: 0.6rem; }
`;

function withoutFullStop(text: string): string {
  let trimmed = text.trim();
  while (trimmed.endsWith(".")) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

/** `a`, `a and b`, `a, b and c`. */
function andList(items: readonly string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * `, 14 left an order stuck and 1 order was finished by a second worker`: what
 * the killed outages left of their orders, so the counts add up to them;
 * nothing when the log has neither line.
 */
function killedOrdersText(killed: KilledOrders | undefined): string {
  if (killed === undefined) {
    return "";
  }
  const parts = [
    killed.stuck > 0 ? `${killed.stuck} left an order stuck` : "",
    killed.doublePicked > 0 ? `${plural(killed.doublePicked, "order was", "orders were")} finished by a second worker` : "",
  ].filter((part) => part !== "");
  return parts.length === 0 ? "" : `, ${parts.join(" and ")}`;
}

/** `: 3 killed a legacy worker mid-job, 2 left an order stuck, 1 missed (the order finished first)`, or nothing without outages. */
function outcomesText(outages: number, outcomes: OutageOutcomes | undefined, killed: KilledOrders | undefined): string {
  if (outages === 0 || outcomes === undefined) {
    return "";
  }
  const parts = [
    outcomes.killed > 0 ? `${outcomes.killed} killed a legacy worker mid-job${killedOrdersText(killed)}` : "",
    outcomes.missed > 0 ? `${outcomes.missed} missed (the order finished first)` : "",
    outcomes.failed > 0 ? `${outcomes.failed} failed` : "",
    outcomes.unknown > 0 ? `${outcomes.unknown} left no outcome in the log` : "",
  ].filter((part) => part !== "");
  return parts.length === 0 ? "" : `: ${parts.join(", ")}`;
}

function timeOfDeathLines(time: TimeOfDeath, timeZone: string): Line[] {
  if (time.outages === null || time.workersDied === null) {
    return [p("Time of death unknown: the night-shift log could not be read. See what went wrong.")];
  }
  const outages = `${plural(time.outages, "outage", "outages")}${outcomesText(time.outages, time.outcomes, time.killedOrders)}`;
  const toll = p(`${outages}; ${plural(time.workersDied, "worker", "workers")} died on the table.`);
  if (time.startedAt === null || time.endedAt === null) {
    return [p("The night-shift log has no lines for this night, so the hours are unknown."), toll];
  }
  const opened = clockTime(time.startedAt, timeZone);
  const closed = clockTime(time.endedAt, timeZone);
  return [p(`The night opened at ${opened} and was pronounced at ${closed}.`), toll];
}

function classCounts(byClass: Readonly<Record<string, number>>): string {
  return Object.entries(byClass)
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => compareText(a, b))
    .map(([name, count]) => `${name} ${count}`)
    .join(", ");
}

/** `: 4 by the 12 sweeps during the shift, 1 by the night's own sweep`, when sweeps ran during the shift. */
function whoBroughtBack(parts: ResurrectionTotals["parts"]): string {
  if (parts === undefined) {
    return "";
  }
  const sweeps = parts.cycleCount === 1 ? "the sweep" : `the ${parts.cycleCount} sweeps`;
  const own =
    parts.ownSweep === null
      ? "and the night's own sweep left no summary"
      : `${parts.ownSweep.resurrected} by the night's own sweep`;
  return `: ${parts.cycles.resurrected} by ${sweeps} during the shift, ${own}`;
}

/** `, 20 minutes before the night's sweep at 06:04 IST`; `, after ...` for an order stuck after it; nothing without a sweep line. */
function sweepClause(order: UnsweptOrder, sweep: NightSweep | null, timeZone: string): string {
  if (sweep === null) {
    return "";
  }
  const at = clockTime(sweep.at, timeZone);
  const minutes = order.minutesBeforeSweep;
  if (minutes !== undefined) {
    const before = minutes === 0 ? "less than a minute" : plural(minutes, "minute", "minutes");
    return `, ${before} before the night's sweep at ${at}`;
  }
  return Date.parse(order.stuckAt) > Date.parse(sweep.at) ? `, after the night's sweep at ${at}` : "";
}

/**
 * Why the next sweep takes the order: the Coroner's threshold, when the night's
 * sweep line carries it and the order was younger than it at the sweep; else
 * only that the next sweep looks at it again. No number is guessed.
 */
function nextSweepClause(order: UnsweptOrder, sweep: NightSweep | null): string {
  const threshold = sweep?.stuckAfterMinutes;
  const minutes = order.minutesBeforeSweep;
  if (threshold !== undefined && minutes !== undefined && minutes < threshold) {
    return `; the Coroner calls an order stuck after ${plural(threshold, "minute", "minutes")}, so the next sweep takes it`;
  }
  return "; the next sweep looks at it again";
}

function unsweptText(order: UnsweptOrder, sweep: NightSweep | null, timeZone: string): string {
  return `stuck since ${clockTime(order.stuckAt, timeZone)}${sweepClause(order, sweep, timeZone)}${nextSweepClause(order, sweep)}.`;
}

/**
 * The stuck orders no sweep has judged yet: one sentence for one order, one
 * line per order for several, as Purgatory lists its orders. Nothing when
 * there are none, or nobody can tell.
 */
function unsweptLines(unswept: readonly UnsweptOrder[] | null, sweep: NightSweep | null, timeZone: string): Line[] {
  if (unswept === null || unswept.length === 0) {
    return [];
  }
  const head = `Not swept yet: ${plural(unswept.length, "order", "orders")} the outages left stuck.`;
  const [only] = unswept;
  if (unswept.length === 1 && only !== undefined) {
    return [p(`${head} ${only.orderId}, ${unsweptText(only, sweep, timeZone)}`)];
  }
  return [p(head), ...unswept.map((order) => li(`: ${unsweptText(order, sweep, timeZone)}`, order.orderId))];
}

function resurrectedLines(facts: Pick<NightFacts, "resurrection" | "unswept" | "nightSweep">, timeZone: string): Line[] {
  const summary = facts.resurrection;
  const unswept = unsweptLines(facts.unswept, facts.nightSweep, timeZone);
  if (summary === null) {
    return [p("The Resurrector left no summary, and the coroner does not guess who came back."), ...unswept];
  }
  const classes = classCounts(summary.byClass);
  const byClass = classes === "" ? "" : ` (${classes})`;
  const lines = [
    p(`${plural(summary.resurrected, "order", "orders")} brought back${byClass}${whoBroughtBack(summary.parts)}.`),
    p(`Money protected: ${dollars(summary.moneyProtectedCents)} in duplicate charges that never happened.`),
    ...unswept,
  ];
  if (summary.skipped > 0) {
    lines.push(p(`${plural(summary.skipped, "order was", "orders were")} left alone, as the manifest ordered.`));
  }
  return lines;
}

function purgatoryLine(order: PurgatoryOrder): Line {
  const evidence = withoutFullStop(order.evidence);
  return li(` (${order.class}): ${evidence}. To do: ${withoutFullStop(order.check)}.`, order.orderId);
}

/** `1 order is still waiting for its sweep`, `2 orders are still waiting for their sweep`. */
function stillWaiting(count: number): string {
  return count === 1 ? "1 order is still waiting for its sweep" : `${count} orders are still waiting for their sweep`;
}

function purgatoryLines(
  orders: readonly PurgatoryOrder[] | null,
  summary: ResurrectionTotals | null,
  unswept: readonly UnsweptOrder[] | null = null,
): Line[] {
  const lines = (orders ?? []).map(purgatoryLine);
  const dead = summary?.deadLettered ?? 0;
  if (dead > 0) {
    const them = dead === 1 ? "it" : "them";
    const jobs = plural(dead, "recovery job", "recovery jobs");
    lines.push(li(` landed on the dead-letter list after failing too often; treat ${them} as quarantined.`, jobs));
  }
  if (orders === null) {
    const unknown = "The Coroner's manifest is missing, so nobody knows who is waiting here. Check the shop for stuck orders by hand.";
    return [p(unknown), ...lines];
  }
  if (lines.length > 0) {
    return lines;
  }
  const waiting = unswept?.length ?? 0;
  return waiting === 0
    ? [p("Nobody in purgatory. Enjoy your coffee.")]
    : [p(`Nobody in purgatory, but ${stillWaiting(waiting)} (see Resurrected).`)];
}

function statusText(operation: SurgeryFacts): string {
  if (operation.status === "needs-human") {
    return `${STATUS_TEXT[operation.status]}: ${operation.reason ?? "no reason recorded"}`;
  }
  return STATUS_TEXT[operation.status];
}

function rulesText(rules: readonly string[]): string {
  return rules.length === 0 ? "No SonarQube rule fixed." : `SonarQube rules fixed: ${rules.join(", ")}.`;
}

/** `Pull request #12`, or `Stand-in pull request #12` on a keyless night, whose pull requests were on the local fake GitHub. */
function pullRequestName(pr: number, mode: NightMode | null): string {
  return mode === "keyless" ? `Stand-in pull request #${pr}` : `Pull request #${pr}`;
}

/** What the last judged round found: ` (last round: CI failed (test: 1 failing test), quality gate OK)`, or ` (last gate OK)` without CI. */
function lastRoundText(operation: SurgeryFacts): string {
  const gate = operation.qualityGate === null ? "" : `quality gate ${operation.qualityGate}`;
  if (operation.ci === null) {
    return operation.qualityGate === null ? "" : ` (last gate ${operation.qualityGate})`;
  }
  return ` (last round: ${[operation.ci, gate].filter((part) => part !== "").join(", ")})`;
}

function surgeryLine(operation: SurgeryFacts, mode: NightMode | null): Line {
  const rounds = plural(operation.rounds, "quality gate round", "quality gate rounds");
  const status = statusText(operation);
  const text = `: ${operation.job} on ${operation.branch}, ${rounds}${lastRoundText(operation)}, ${status}. ${rulesText(operation.rulesFixed)}`;
  return li(text, pullRequestName(operation.pr, mode));
}

function surgeryLines(operations: readonly SurgeryFacts[] | null, mode: NightMode | null = null): Line[] {
  if (operations === null) {
    return [p("The Gatekeeper's records could not be read, so the surgery log is blank. See what went wrong.")];
  }
  if (operations.length === 0) {
    return [p("No pull requests tonight. The scalpels stayed in the drawer.")];
  }
  return operations.map((operation) => surgeryLine(operation, mode));
}

/** `; before-done could not run`, `; after-email and before-done could not run`, or nothing when every cell ran. */
function notRunText(job: JobAutopsy): string {
  const cells = job.couldNotRun ?? [];
  return cells.length === 0 ? "" : `; ${andList(cells.map((cell) => cell.point))} could not run`;
}

/** A job with no red cell: `green at 7 crash points.`, or `green at the 6 crash points that ran; after-email could not run.` */
function greenText(job: JobAutopsy): string {
  const notRun = job.couldNotRun ?? [];
  if (notRun.length === 0) {
    return `green at ${plural(job.cells, "crash point", "crash points")}.`;
  }
  const ran = job.cellsRan ?? job.cells - notRun.length;
  const green = ran === 0 ? "no cell ran" : `green at the ${plural(ran, "crash point", "crash points")} that ran`;
  return `${green}${notRunText(job)}.`;
}

/**
 * One job of the matrix, before and after. The Gatekeeper re-runs only an
 * operated job's cells, on its branch, so only that job has an after picture:
 * `naive-omega: red at 2 before (...); 0 on its branch after the fix.`, or
 * `legacy: red at 6 (...); before-done could not run; not operated, because ...`.
 * A cell that could not run is never red: it is named apart.
 */
export function jobAutopsyLine(job: JobAutopsy): Line {
  if (job.redBefore === 0 && !job.operated) {
    return li(`: ${greenText(job)}`, job.job);
  }
  const points = job.redPoints.length === 0 ? "" : ` (${job.redPoints.join(", ")})`;
  const notRun = notRunText(job);
  if (job.operated) {
    const after = job.redAfter === null ? "not re-run on its branch yet" : `${job.redAfter} on its branch after the fix`;
    return li(`: red at ${job.redBefore} before${points}${notRun}; ${after}.`, job.job);
  }
  const because = job.reason === null ? "" : `, because ${withoutFullStop(job.reason)}`;
  return li(`: red at ${job.redBefore}${points}${notRun}; not operated${because}.`, job.job);
}

/** `; 2 could not run`, or nothing when every cell of the matrix ran. */
function matrixNotRunText(autopsy: AutopsyFacts): string {
  const count = autopsy.couldNotRun?.length ?? 0;
  return count === 0 ? "" : `; ${count} could not run`;
}

function autopsyLines(autopsy: AutopsyFacts | null): Line[] {
  if (autopsy === null) {
    return [p("No crash matrix was found, so the autopsy is postponed.")];
  }
  const source = autopsy.latest ? ` (from ${autopsy.file}: tonight's matrix is missing)` : "";
  const cells = plural(autopsy.cells, "cell", "cells");
  const noAfter = autopsy.jobs.every((job) => job.redAfter === null)
    ? [p("The Gatekeeper did not re-run the matrix, so there is no after picture.")]
    : [];
  const charges = dollars(autopsy.duplicateChargeCents);
  return [
    p(`${cells} in the crash matrix${source}; red before: ${autopsy.redBefore.length}${matrixNotRunText(autopsy)}.`),
    ...autopsy.jobs.map(jobAutopsyLine),
    ...noAfter,
    p(`Duplicate charges across the matrix: ${charges}; duplicate shipments: ${autopsy.duplicateShipments}.`),
  ];
}

/** `03:29 to 03:31 IST`: the first time without its zone when both are in the same one. */
export function timeSpan(first: string, last: string, timeZone: string): string {
  const from = clockTime(first, timeZone);
  const to = clockTime(last, timeZone);
  const zone = (time: string): string => time.slice(time.indexOf(" ") + 1);
  const sameZone = from.includes(" ") && zone(from) === zone(to);
  return `${sameZone ? from.slice(0, from.indexOf(" ")) : from} to ${to}`;
}

/** `**services** died 7 times, 03:29 to 03:31 IST: Error: listen EACCES`, or `died once, at 03:29 IST: ...`. */
function repeatedLine(problem: Problem, repeated: NonNullable<Problem["repeated"]>, timeZone: string): Line {
  if (problem.at === null) {
    return li(` ${repeated.verb} ${plural(repeated.count, "time", "times")}: ${problem.what}`, problem.who);
  }
  const when =
    repeated.count === 1
      ? `once, at ${clockTime(problem.at, timeZone)}`
      : `${repeated.count} times, ${timeSpan(problem.at, repeated.lastAt, timeZone)}`;
  return li(` ${repeated.verb} ${when}: ${problem.what}`, problem.who);
}

function wentWrongLines(problems: readonly Problem[], timeZone: string): Line[] {
  if (problems.length === 0) {
    return [p("Nothing failed, timed out or was retried. Suspicious, but true.")];
  }
  return problems.map((problem) => {
    if (problem.repeated !== undefined) {
      return repeatedLine(problem, problem.repeated, timeZone);
    }
    const who = problem.at === null ? problem.who : `${clockTime(problem.at, timeZone)} ${problem.who}`;
    return li(`: ${problem.what}`, who);
  });
}

function billLines(bill: Bill): Line[] {
  const total = p(`Total: ${usd(bill.totalUsd)}.`);
  if (bill.lines.length === 0) {
    return [p("No model cost was recorded tonight."), total];
  }
  return [...bill.lines.map((line) => li(`: ${usd(line.usd)}`, line.what)), total];
}

/** The report's words, section by section, with every time shown in `timeZone`. */
export function coronerDocument(facts: NightFacts, timeZone: string = DEFAULT_TIME_ZONE): ReportDocument {
  return {
    title: `Coroner's report: the night of ${facts.night}`,
    ...(facts.mode === "keyless" ? { notice: KEYLESS_NOTICE } : {}),
    intro: INTRO,
    sections: [
      { title: TITLES.time, lines: timeOfDeathLines(facts.timeOfDeath, timeZone) },
      { title: TITLES.resurrected, lines: resurrectedLines(facts, timeZone) },
      { title: TITLES.purgatory, lines: purgatoryLines(facts.purgatory, facts.resurrection, facts.unswept) },
      { title: TITLES.surgery, lines: surgeryLines(facts.surgery, facts.mode) },
      { title: TITLES.autopsy, lines: autopsyLines(facts.autopsy) },
      { title: TITLES.wrong, lines: wentWrongLines(facts.wentWrong, timeZone) },
      { title: TITLES.bill, lines: billLines(facts.bill) },
    ],
  };
}

function shortTime(time: TimeOfDeath): string {
  if (time.outages === null || time.workersDied === null) {
    return "Time of death: unknown.";
  }
  return `${plural(time.outages, "outage", "outages")}, ${plural(time.workersDied, "worker", "workers")} dead.`;
}

function shortResurrected(summary: ResurrectionTotals | null): string {
  if (summary === null) {
    return "Resurrected: no summary.";
  }
  return `${plural(summary.resurrected, "order", "orders")} resurrected, ${dollars(summary.moneyProtectedCents)} protected.`;
}

/** `; 1 order waits for its sweep`, or nothing when no stuck order waits for one. */
function shortWaiting(unswept: readonly UnsweptOrder[] | null): string {
  const count = unswept?.length ?? 0;
  if (count === 0) {
    return "";
  }
  return count === 1 ? "; 1 order waits for its sweep" : `; ${count} orders wait for their sweep`;
}

/** `Nobody needs you.` only when nothing is pending: a stuck order no sweep has judged yet is said too. */
function shortPurgatory(orders: readonly PurgatoryOrder[] | null, unswept: readonly UnsweptOrder[] | null): string {
  const waiting = shortWaiting(unswept);
  if (orders === null) {
    return `Purgatory: no manifest${waiting}.`;
  }
  return orders.length === 0 ? `Nobody needs you${waiting}.` : `${plural(orders.length, "order needs", "orders need")} you${waiting}.`;
}

function shortSurgery(operations: readonly SurgeryFacts[] | null, mode: NightMode | null): string {
  if (operations === null) {
    return "Surgery: no records.";
  }
  if (operations.length === 0) {
    return "No surgery.";
  }
  const standIn = mode === "keyless" ? "stand-in " : "";
  const list = operations.map((operation) => `${standIn}#${operation.pr} ${SHORT_STATUS[operation.status]}`).join(", ");
  return `Surgery: ${list}.`;
}

function shortAutopsy(autopsy: AutopsyFacts | null): string {
  if (autopsy === null) {
    return "Crash matrix: missing.";
  }
  const before = autopsy.redBefore.length;
  const notRun = matrixNotRunText(autopsy);
  const rerun = autopsy.jobs.filter((job) => job.redAfter !== null);
  if (rerun.length === 0) {
    return `Red cells: ${before} before, not re-run${notRun}.`;
  }
  const after = rerun.map((job) => `${job.job} ${job.redBefore} before, ${job.redAfter} after on its branch`).join("; ");
  return `Red cells: ${before} before; ${after}${notRun}.`;
}

function shortTrouble(problems: readonly Problem[]): string {
  return problems.length === 0 ? "Nothing went wrong." : `${plural(problems.length, "thing", "things")} went wrong.`;
}

/** The short version, for Discord: one line per section. */
export function coronerShort(facts: NightFacts): string {
  return [
    `Coroner's report, night of ${facts.night}.`,
    ...(facts.mode === "keyless" ? [KEYLESS_SHORT] : []),
    shortTime(facts.timeOfDeath),
    shortResurrected(facts.resurrection),
    shortPurgatory(facts.purgatory, facts.unswept),
    shortSurgery(facts.surgery, facts.mode),
    shortAutopsy(facts.autopsy),
    shortTrouble(facts.wentWrong),
    `Bill: ${usd(facts.bill.totalUsd)}.`,
  ].join("\n");
}

export const coroner: Renderer = {
  name: "coroner",
  render(facts, options) {
    const doc = coronerDocument(facts, options?.timeZone ?? DEFAULT_TIME_ZONE);
    return { markdown: renderMarkdown(doc), html: renderPage(doc, CSS), short: coronerShort(facts) };
  },
};
