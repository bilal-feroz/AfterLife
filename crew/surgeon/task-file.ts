// The Surgeon's task file: a Markdown brief for Tirion naming what broke (the
// red rows of the crash matrix), the invariants it must restore, the files it
// may touch and the checks to run before it finishes. The same input always
// renders the same bytes, so a resumed surgery hands Tirion the same brief.

import { writeFileAtomic } from "./support.ts";

/** Crash points in the order a job reaches them (docs/tasks/T05). */
export const CRASH_POINTS: readonly string[] = [
  "after-reserve",
  "after-charge-before-ack",
  "after-charge",
  "after-shipment-before-ack",
  "after-shipment",
  "after-email",
  "before-done",
];

/** What each invariant means, from docs/ARCHITECTURE.md. */
export const INVARIANT_MEANINGS: ReadonlyMap<string, string> = new Map([
  ["charge-at-most-once", "No order has more than one successful, unrefunded charge."],
  ["paid-implies-reserved", "Every charged order has a stock reservation."],
  ["shipped-implies-paid", "No shipment without a charge."],
  ["email-implies-shipped", "No confirmation email without a shipment."],
  [
    "no-lost-orders",
    "Every order ends `DONE`, `FAILED` (with compensation) or `QUARANTINED`, never stuck.",
  ],
  ["stock-conserved", "Reserved plus available stock equals the starting stock."],
]);

/** One invariant check of one crash-matrix cell (docs/tasks/T05, `checkInvariants`). */
export type InvariantResult = { name: string; ok: boolean; detail: string };

/** One row of the crash matrix (docs/tasks/T06, `runMatrix`). */
export type MatrixRow = {
  job: string;
  point: string;
  invariants: readonly InvariantResult[];
  ok: boolean;
};

/** A job the Chaos Lab found red, as the Surgeon receives it. */
export type SurgeonJob = {
  id: string;
  /** The files Tirion may change. */
  files: readonly string[];
  /** The job's rows from the crash matrix. */
  rows: readonly MatrixRow[];
  /** How to re-run the crash matrix for this job. */
  matrixCommand?: string;
};

export type TaskFileContent = {
  job: SurgeonJob;
  failingPoints: readonly MatrixRow[];
  invariants: readonly string[];
  /**
   * Whether Tirion can run commands in this surgery. When its shell tool is
   * turned off, the task file says the Gatekeeper runs the checks instead.
   * Default true.
   */
  canRunCommands?: boolean;
};

export type TaskFileInput = TaskFileContent & {
  /** Where the task file is written. */
  specPath: string;
};

export type TaskFile = { path: string; markdown: string };

/** The job's red rows. */
export function failingPointsOf(job: SurgeonJob): MatrixRow[] {
  return job.rows.filter((row) => !row.ok && row.job === job.id);
}

/** The names of the invariants these rows break, sorted. */
export function brokenInvariants(rows: readonly MatrixRow[]): string[] {
  const names = new Set<string>();
  for (const row of rows) {
    for (const invariant of row.invariants) {
      if (!invariant.ok) {
        names.add(invariant.name);
      }
    }
  }
  return [...names].sort(compareText);
}

export function matrixCommandFor(job: SurgeonJob): string {
  return job.matrixCommand ?? `node chaos/matrix-cli.ts --job ${job.id}`;
}

/** Ordinal comparison, so the order never depends on the machine's locale. */
function compareText(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function pointRank(point: string): number {
  const rank = CRASH_POINTS.indexOf(point);
  return rank === -1 ? CRASH_POINTS.length : rank;
}

function byCrashPoint(a: MatrixRow, b: MatrixRow): number {
  return pointRank(a.point) - pointRank(b.point) || compareText(a.point, b.point);
}

/** Text that fits in one Markdown table cell. */
function cell(text: string): string {
  return text.replaceAll(/\r?\n/g, " ").replaceAll("|", String.raw`\|`).trim();
}

function rowLines(row: MatrixRow): string[] {
  const point = `\`${cell(row.point)}\``;
  const broken = row.invariants
    .filter((invariant) => !invariant.ok)
    .sort((a, b) => compareText(a.name, b.name));
  if (broken.length === 0) {
    return [`| ${point} | (none named) | the cell is red |`];
  }
  return broken.map(
    (invariant) => `| ${point} | \`${cell(invariant.name)}\` | ${cell(invariant.detail) || "-"} |`,
  );
}

function heading(job: SurgeonJob): string[] {
  return [
    `# Surgery on \`${job.id}\``,
    "",
    `The Chaos Lab killed the job \`${job.id}\` at named crash points, restarted it the way it restarts after a real crash, and checked the shop's invariants. The rows below came back red. Change the job so that a kill at any crash point leaves every invariant intact.`,
    "",
  ];
}

function whatBroke(rows: readonly MatrixRow[]): string[] {
  if (rows.length === 0) {
    return ["## What broke", "", "No red rows were handed over.", ""];
  }
  return [
    "## What broke",
    "",
    "| Crash point | Invariant | What the checker saw |",
    "| --- | --- | --- |",
    ...[...rows].sort(byCrashPoint).flatMap(rowLines),
    "",
  ];
}

function invariantLine(name: string): string {
  const meaning = INVARIANT_MEANINGS.get(name);
  return meaning === undefined ? `- \`${name}\`` : `- \`${name}\`: ${meaning}`;
}

function toRestore(invariants: readonly string[]): string[] {
  const names = [...new Set(invariants)].sort(compareText);
  const lines = names.length === 0 ? ["- (none named)"] : names.map(invariantLine);
  return ["## Invariants to restore", "", ...lines, ""];
}

function filesYouMayTouch(files: readonly string[]): string[] {
  const paths = [...new Set(files)].sort(compareText);
  return [
    "## Files you may touch",
    "",
    ...paths.map((path) => `- \`${path}\``),
    "",
    "You may also add or change tests next to these files (`*.test.ts`). Do not change any other file.",
    "",
  ];
}

function howToWork(canRunCommands: boolean): string[] {
  const setup = canRunCommands
    ? "- This is a fresh git worktree: run `npm ci` first if `node_modules` is missing."
    : "- Your shell tool is turned off for this surgery: you cannot run commands, so read and edit files only.";
  return [
    "## How to work",
    "",
    "- Follow `AGENTS.md`, and read `docs/ARCHITECTURE.md` first.",
    setup,
    "- Every external call runs at least once and may run again after a crash. Make each one safe to repeat: look before acting, and send an idempotency key derived from business ids.",
    "- Do not commit or push. The Surgeon commits your changes and opens the pull request.",
    "",
  ];
}

function checkCommands(job: SurgeonJob): string[] {
  return ["```sh", "npm test", matrixCommandFor(job), "```", ""];
}

function beforeYouFinish(job: SurgeonJob, canRunCommands: boolean): string[] {
  if (canRunCommands) {
    return [
      "## Before you finish",
      "",
      "Run `npm test` and the crash matrix for this job, and make sure both pass:",
      "",
      ...checkCommands(job),
      'Every row in "What broke" must come back green.',
      "",
    ];
  }
  return [
    "## Before you finish",
    "",
    "You cannot run `npm test` or the crash matrix yourself. After the surgery the Gatekeeper runs both on this branch:",
    "",
    ...checkCommands(job),
    'It sends anything still red back to this session. Read your change against every row in "What broke", and update the tests next to the files you changed, so that both come back green.',
    "",
  ];
}

/** The task file's Markdown. Deterministic: rows, invariants and files are sorted. */
export function renderTaskFile(content: TaskFileContent): string {
  const canRunCommands = content.canRunCommands ?? true;
  return [
    ...heading(content.job),
    ...whatBroke(content.failingPoints),
    ...toRestore(content.invariants),
    ...filesYouMayTouch(content.job.files),
    ...howToWork(canRunCommands),
    ...beforeYouFinish(content.job, canRunCommands),
  ].join("\n");
}

/** Render the task file and write it to `specPath` (temp file, then rename). */
export function writeTaskFile(input: TaskFileInput): TaskFile {
  const markdown = renderTaskFile(input);
  writeFileAtomic(input.specPath, markdown);
  return { path: input.specPath, markdown };
}
