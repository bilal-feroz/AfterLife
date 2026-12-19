// The Gatekeeper's fix prompt: what kept a pull request from merging, written
// for the same Tirion session that made it. Its first sentence names what
// blocks the merge: CI checks that did not pass, failing quality gate
// conditions, blocking new issues (how many, and the highest severity) and red
// crash-matrix cells. Then it lists the CI checks that did not pass (with their
// links and the failing test lines of their logs), the failing conditions, the
// new SonarQube issues (rule, `file:line`, message and why the rule matters)
// and the red cells. The same findings always render the same bytes, so a
// resumed round hands Tirion the same prompt.

import { CRASH_POINTS, type MatrixRow } from "../surgeon/task-file.ts";
import { BLOCKING_DESCRIPTION, blockingIssues, effectiveSeverity, highestSeverity } from "./blocking.ts";
import { findingDetail, type CiFinding, type CiReport } from "./ci.ts";
import {
  byFileAndLine,
  compareText,
  failingConditions,
  ruleUrl,
  type GateCondition,
  type QualityGate,
  type SonarIssue,
  type SonarRule,
} from "./sonar.ts";

export const MAX_ISSUES_IN_PROMPT = 50;
export const MAX_RATIONALE_CHARS = 600;
/** The distinct issue messages quoted for a rule that came with no rationale. */
export const MAX_MESSAGES_PER_RULE = 3;

/** What the prompt says about a rule; `rationale` is empty when SonarQube sent no description. */
export type RuleNote = Pick<SonarRule, "name" | "type" | "severity" | "rationale" | "url">;

export type FixPromptInput = {
  pr: number;
  jobId: string;
  branch: string;
  round: number;
  maxRounds: number;
  qualityGate: QualityGate;
  issues: readonly SonarIssue[];
  /** Rule key to what SonarQube said about the rule; a rule missing here is still named, with its page. */
  rules: Readonly<Record<string, RuleNote>>;
  redCells: readonly MatrixRow[];
  /** What CI said about the head commit; without it, the prompt has no CI section. */
  ci?: CiReport;
  /** Whether Tirion can run commands; when its shell tool is off, the Gatekeeper runs the checks. */
  canRunCommands: boolean;
  /** How to re-run the crash matrix for this job. */
  matrixCommand: string;
};

/** Text that fits in one Markdown table cell. */
export function cell(text: string): string {
  return text.replaceAll(/\r?\n/g, " ").replaceAll("|", String.raw`\|`).trim();
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** `file:line`, or the file alone for an issue on the whole file. */
export function location(issue: SonarIssue): string {
  return issue.line === null ? issue.file : `${issue.file}:${issue.line}`;
}

/** What a condition requires: `LT` fails below the threshold, `GT` above it. */
export function requirement(condition: GateCondition): string {
  if (condition.comparator === "LT") {
    return `at least ${condition.threshold}`;
  }
  if (condition.comparator === "GT") {
    return `at most ${condition.threshold}`;
  }
  return `${condition.comparator} ${condition.threshold}`.trim();
}

/** `1 thing` or `2 things`. */
export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function pointRank(point: string): number {
  const rank = CRASH_POINTS.indexOf(point);
  return rank === -1 ? CRASH_POINTS.length : rank;
}

function byCrashPoint(a: MatrixRow, b: MatrixRow): number {
  return pointRank(a.point) - pointRank(b.point) || compareText(a.point, b.point) || compareText(a.job, b.job);
}

/** `a`, `a and b`, `a, b and c`. */
export function joinAnd(parts: readonly string[]): string {
  if (parts.length <= 1) {
    return parts.join("");
  }
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

function ciBlocker(ci: CiReport | undefined): string | undefined {
  if (ci === undefined || ci.status === "passed") {
    return undefined;
  }
  const failed = ci.blocking.filter((finding) => finding.outcome === "failed").length;
  const checks = plural(failed, "failing CI check", "failing CI checks");
  if (ci.status === "failed") {
    return checks;
  }
  return failed === 0 ? "CI that did not finish in time" : `${checks} and CI that did not finish in time`;
}

function gateBlocker(gate: QualityGate): string | undefined {
  const failing = failingConditions(gate).length;
  if (failing > 0) {
    return plural(failing, "failing quality gate condition", "failing quality gate conditions");
  }
  return gate.status === "OK" ? undefined : `a quality gate status of \`${gate.status}\``;
}

function issuesBlocker(issues: readonly SonarIssue[]): string | undefined {
  const blocking = blockingIssues(issues);
  if (blocking.length === 0) {
    return undefined;
  }
  const count = plural(blocking.length, "blocking new issue", "blocking new issues");
  return `${count} (highest severity ${highestSeverity(blocking)})`;
}

function matrixBlocker(redCells: readonly MatrixRow[]): string | undefined {
  return redCells.length === 0 ? undefined : plural(redCells.length, "red crash-matrix cell", "red crash-matrix cells");
}

/** What keeps the pull request from merging, in words; empty when nothing does. */
export function blockers(input: Pick<FixPromptInput, "qualityGate" | "issues" | "redCells" | "ci">): string[] {
  const found = [ciBlocker(input.ci), gateBlocker(input.qualityGate), issuesBlocker(input.issues), matrixBlocker(input.redCells)];
  return found.filter((blocker): blocker is string => blocker !== undefined);
}

function opening(input: FixPromptInput): string {
  const checked = `The Gatekeeper checked your pull request from \`${input.branch}\``;
  const found = blockers(input);
  if (found.length === 0) {
    return `${checked}, and nothing in it blocks the merge.`;
  }
  return `${checked}, and it cannot merge yet: ${joinAnd(found)}. Fix every finding below in this worktree.`;
}

function heading(input: FixPromptInput): string[] {
  return [
    `# Gatekeeper round ${input.round} of ${input.maxRounds}: pull request #${input.pr} (\`${input.jobId}\`)`,
    "",
    opening(input),
    "",
  ];
}

/** A code fence longer than any run of backticks in `lines`, so no line closes it. */
export function fenceFor(lines: readonly string[]): string {
  const runs = lines.flatMap((line) => (line.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(2, ...runs) + 1);
}

function byCheckName(a: CiFinding, b: CiFinding): number {
  return compareText(a.name, b.name) || compareText(a.link, b.link);
}

function ciFindingTitle(finding: CiFinding): string {
  return finding.outcome === "pending" ? "still running" : findingDetail(finding);
}

function ciFindingBody(finding: CiFinding): string[] {
  const link = finding.link === "" ? [] : [`Details: ${finding.link}`, ""];
  if (finding.outcome === "pending") {
    const why = "It was still running when the Gatekeeper stopped waiting. There is nothing to fix for it unless your change makes it hang or run much longer.";
    return [...link, why, ""];
  }
  if (finding.lines.length > 0) {
    const fence = fenceFor(finding.lines);
    return [...link, "The failing tests in its log:", "", `${fence}text`, ...finding.lines, fence, ""];
  }
  if (finding.logError !== "") {
    return [...link, `Its log could not be read: ${oneLine(finding.logError)}`, ""];
  }
  return [...link, "Its log shows no failing test lines; its details say what it found.", ""];
}

function ciSection(ci: CiReport | undefined): string[] {
  if (ci === undefined) {
    return [];
  }
  if (ci.status === "passed") {
    const names = ci.checks.map((check) => `\`${oneLine(check.name)}\``).sort(compareText);
    return ["## CI: passed", "", `Every check on the head commit passed: ${joinAnd(names)}.`, ""];
  }
  const title = ci.status === "failed" ? "failed" : "did not finish";
  const must = `${ci.summary}. Every check on commit \`${ci.headSha}\` must pass before the merge.`;
  if (ci.blocking.length === 0) {
    return [`## CI: ${title}`, "", must, ""];
  }
  const findings = [...ci.blocking].sort(byCheckName).flatMap((finding) => [
    `### \`${oneLine(finding.name)}\`: ${ciFindingTitle(finding)}`,
    "",
    ...ciFindingBody(finding),
  ]);
  return [`## CI: ${title}`, "", `${must} The checks that did not pass:`, "", ...findings];
}

function gateSection(gate: QualityGate): string[] {
  const failing = failingConditions(gate);
  const lines =
    failing.length === 0
      ? ["No condition of the quality gate fails."]
      : [
          "| Condition | Actual | Required |",
          "| --- | --- | --- |",
          ...failing.map(
            (condition) =>
              `| \`${cell(condition.metric)}\` | ${cell(condition.actual) || "-"} | ${cell(requirement(condition))} |`,
          ),
        ];
  return [`## Quality gate: ${gate.status}`, "", ...lines, ""];
}

/** One row of an issue table (`| Rule | Severity | Where | Message |`); the severity is the issue's most serious. */
export function issueRow(issue: SonarIssue): string {
  return `| \`${cell(issue.rule)}\` | ${cell(effectiveSeverity(issue))} | \`${cell(location(issue))}\` | ${cell(issue.message)} |`;
}

/** `code smell, MAJOR`: the rule's type in words and its severity, whichever SonarQube gave. */
export function ruleKind(type: string, severity: string): string {
  const words = type.toLowerCase().replaceAll("_", " ");
  return [words, severity].filter((part) => part !== "").join(", ");
}

function oneLine(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

/** Each rule's distinct issue messages, in the issues' order, at most MAX_MESSAGES_PER_RULE each. */
function messagesByRule(issues: readonly SonarIssue[]): Map<string, string[]> {
  const byRule = new Map<string, string[]>();
  for (const issue of issues) {
    const messages = byRule.get(issue.rule) ?? [];
    const message = oneLine(issue.message);
    if (message !== "" && !messages.includes(message) && messages.length < MAX_MESSAGES_PER_RULE) {
      messages.push(message);
    }
    byRule.set(issue.rule, messages);
  }
  return byRule;
}

function ruleTitle(note: RuleNote | undefined): string {
  const kind = ruleKind(note?.type ?? "", note?.severity ?? "");
  const title = [note?.name ?? "", kind === "" ? "" : `(${kind})`].filter((part) => part !== "").join(" ");
  return title === "" ? "" : ` ${title}.`;
}

/** The rule's rationale; without one (SonarQube Cloud sends none to anonymous callers), what SonarQube said on this pull request. */
function whyItMatters(note: RuleNote | undefined, messages: readonly string[]): string {
  if (note?.rationale) {
    return ` ${truncate(oneLine(note.rationale), MAX_RATIONALE_CHARS)}`;
  }
  const quoted = messages.map((message) => `"${message}"`).join("; ");
  const said = quoted === "" ? "" : ` On this pull request it says: ${quoted}`;
  return ` SonarQube sent no rationale for this rule.${said}`;
}

function ruleLine(key: string, note: RuleNote | undefined, messages: readonly string[]): string {
  const url = note?.url ?? ruleUrl(key);
  const page = url ? ` Rule page: ${url}` : "";
  return `- \`${key}\`:${ruleTitle(note)}${whyItMatters(note, messages)}${page}`;
}

function noteOf(rules: Readonly<Record<string, RuleNote>>, key: string): RuleNote | undefined {
  return Object.hasOwn(rules, key) ? rules[key] : undefined;
}

function issuesSection(issues: readonly SonarIssue[], rules: Readonly<Record<string, RuleNote>>): string[] {
  if (issues.length === 0) {
    return ["## New issues", "", "SonarQube reports no new issues.", ""];
  }
  const sorted = [...issues].sort(byFileAndLine);
  const shown = sorted.slice(0, MAX_ISSUES_IN_PROMPT);
  const hidden = sorted.length - shown.length;
  const more = hidden > 0 ? ["", `And ${plural(hidden, "more issue", "more issues")}; SonarQube lists them all on the pull request.`] : [];
  const byRule = [...messagesByRule(shown)].sort(([a], [b]) => compareText(a, b));
  const blocking = blockingIssues(sorted).length;
  return [
    `## New issues (${sorted.length})`,
    "",
    `Blocking: ${blocking} of ${sorted.length}. An issue blocks the merge when it has ${BLOCKING_DESCRIPTION}; the others don't, but fix them too if the change is small.`,
    "",
    "| Rule | Severity | Where | Message |",
    "| --- | --- | --- | --- |",
    ...shown.map(issueRow),
    ...more,
    "",
    "### Why these rules matter",
    "",
    ...byRule.map(([key, messages]) => ruleLine(key, noteOf(rules, key), messages)),
    "",
  ];
}

function matrixRowLines(row: MatrixRow): string[] {
  const point = `\`${cell(row.point)}\``;
  const broken = row.invariants.filter((invariant) => !invariant.ok).sort((a, b) => compareText(a.name, b.name));
  if (broken.length === 0) {
    return [`| ${point} | (none named) | the cell is red |`];
  }
  return broken.map((invariant) => `| ${point} | \`${cell(invariant.name)}\` | ${cell(invariant.detail) || "-"} |`);
}

function matrixSection(redCells: readonly MatrixRow[]): string[] {
  if (redCells.length === 0) {
    return ["## Crash matrix", "", "Every cell of the crash matrix is green.", ""];
  }
  return [
    `## Red crash-matrix cells (${redCells.length})`,
    "",
    "| Crash point | Invariant | What the checker saw |",
    "| --- | --- | --- |",
    ...[...redCells].sort(byCrashPoint).flatMap(matrixRowLines),
    "",
  ];
}

function howToWork(input: FixPromptInput): string[] {
  const setup = input.canRunCommands
    ? "- Run `npm ci` first if `node_modules` is missing."
    : "- Your shell tool is turned off: you cannot run commands, so read and edit files only.";
  const next =
    input.round < input.maxRounds
      ? `the quality gate and the crash matrix again (round ${input.round + 1} of ${input.maxRounds})`
      : "the quality gate and the crash matrix again";
  return [
    "## How to work",
    "",
    "- Follow `AGENTS.md`. Keep to the files your surgery's task file named, and the tests next to them.",
    setup,
    "- Fix the code. Do not mark any SonarQube issue as a false positive or as won't fix, do not change the quality gate, and do not change `.sonarcloud.properties` or what SonarQube analyses.",
    `- Do not commit or push. The Gatekeeper commits your changes, pushes them, and checks ${next}.`,
    "",
  ];
}

function beforeYouFinish(input: FixPromptInput): string[] {
  const commands = ["```sh", "npm test", input.matrixCommand, "```", ""];
  if (input.canRunCommands) {
    return ["## Before you finish", "", "Run `npm test` and the crash matrix for this job, and make sure both pass:", "", ...commands];
  }
  return [
    "## Before you finish",
    "",
    "You cannot run `npm test` or the crash matrix yourself. The Gatekeeper runs both, and SonarQube analyses the push:",
    "",
    ...commands,
    "Read your change against every finding above, and update the tests next to the files you changed.",
    "",
  ];
}

/** The fix prompt's Markdown. Deterministic: issues, rules and cells are sorted. */
export function renderFixPrompt(input: FixPromptInput): string {
  return [
    ...heading(input),
    ...ciSection(input.ci),
    ...gateSection(input.qualityGate),
    ...issuesSection(input.issues, input.rules),
    ...matrixSection(input.redCells),
    ...howToWork(input),
    ...beforeYouFinish(input),
  ].join("\n");
}
