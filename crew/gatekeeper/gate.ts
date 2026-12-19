// The Gatekeeper: nothing merges until SonarQube Cloud passes it.
//
// Each round of `gate({ night, pr, sessionId, job })`:
// 1. makes sure the branch is pushed, and waits for SonarQube to analyse its head commit,
// 2. reads the quality gate and the new issues, re-runs the crash matrix for the job on the
//    branch, and waits for every CI check on the head commit to finish (see `ci.ts`),
// 3. if every check passed, the gate is OK, the matrix is green and no new issue blocks (see
//    `blocking.ts`: the Gatekeeper is stricter than the gate, and a new MAJOR issue blocks
//    even when the gate passes): squash-merges the pull request at that head commit with a
//    note listing the new issues that don't block, or, with `AFTERLIFE_MERGE=human`, leaves
//    that note as a comment and labels it `ready-for-human`,
// 4. if not: writes a fix prompt from the findings, sends it to the same Tirion session the
//    Surgeon opened, through the Surgeon's profile (`--session-id <name> --resume-existing`),
//    commits and pushes what Tirion changed, and goes round again,
// 5. after the third red round, stops and reports the pull request as needing a human.
//
// A check that failed, was cancelled or timed out, or was still running when the wait ran
// out, makes the round red like a failing quality gate condition, and the fix prompt lists
// it with the failing test lines of its log. `checkPullRequest` judges a pull request once,
// as a first round would, and writes the fix prompt without sending it (crew/gatekeeper/check-pr.ts).
//
// Every round is saved under `.afterlife/gate/<night>-<pr>.json` after each step, so a crew
// restarted mid-round continues at that round with what it already found. Effects run at
// least once, made safe by looking first: the push compares the remote's commit, the fix
// commit is found again by its `Gatekeeper-Round` trailer, and the pull request's state and
// comments are read before it is merged, commented on or labelled.

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { connectRetryPolicyFromEnv } from "../../services/kit/connect-retry.ts";
import { execCommand, mustSucceed, type Exec } from "../surgeon/exec.ts";
import {
  commitAll,
  CREW_STATE_DIR,
  ensurePushed,
  ensureWorktree,
  findCommitWithTrailer,
  hasChanges,
  type GitIdentity,
} from "../surgeon/git.ts";
import { formatUsd, MAX_RETRIES, runTirion, surgeryPaths, type SurgeryPaths } from "../surgeon/operate.ts";
import { isObject, logLine, nonEmpty, positiveInteger, writeFileAtomic, type Env, type Logger } from "../surgeon/support.ts";
import { matrixCommandFor, type MatrixRow, type SurgeonJob } from "../surgeon/task-file.ts";
import {
  createTirionProfile,
  DEFAULT_TIMEOUT_SECONDS,
  deniesShellTool,
  tirionExtraArgs,
  type TirionResult,
} from "../surgeon/tirion.ts";
import { blockingIssues } from "./blocking.ts";
import { ciWaitSettings, ghCi, testFilesOf, waitForChecks, type CiReport, type CiTarget, type GateCi } from "./ci.ts";
import { plural, renderFixPrompt, type RuleNote } from "./fix-prompt.ts";
import { ghGate, hasLabel, READY_LABEL, type GateGitHub, type PullRequestView } from "./github.ts";
import { hasNote, noteComment, renderPassNote, type PassNoteInput } from "./note.ts";
import {
  compareText,
  createSonarClient,
  failingConditions,
  ruleUrl,
  sonarConfig,
  type QualityGate,
  type SonarClient,
  type SonarIssue,
} from "./sonar.ts";
import { errorText, sameCommit, waitForAnalysis, waitSettings, type AnalysisWait, type WaitSettings } from "./wait.ts";

/** Rounds before the Gatekeeper hands the pull request to a human. */
export const MAX_ROUNDS = 3;
/** What a round that judged no CI says about it, as in a record written before the Gatekeeper read CI. */
export const CI_NOT_READ = "CI not read";
/** The commit trailer that marks a round's fix commit. */
export const ROUND_TRAILER = "Gatekeeper-Round";
/** The measures kept with each round, for the Morning Report. */
export const GATE_METRICS: readonly string[] = [
  "coverage",
  "new_coverage",
  "new_violations",
  "reliability_rating",
  "security_rating",
  "new_reliability_rating",
  "new_security_rating",
];

const NIGHT = /^\d{4}-\d{2}-\d{2}$/;
const JOB_ID = /^[A-Za-z0-9][\w-]*$/;
const SESSION_NAME = /^[A-Za-z0-9][\w.-]*$/;

export type MergeMode = "auto" | "human";

/**
 * Re-run the crash matrix for `job` on `branch` (checked out at `worktree`).
 * Every row it returns that is not `ok` counts as red, whichever job it names.
 */
export type RunMatrix = (job: SurgeonJob, branch: string, worktree: string) => Promise<readonly MatrixRow[]>;

export type GateInput = {
  night: string;
  pr: number;
  /**
   * The Tirion session to send fixes to: the Surgeon's session name
   * (`surgeon-<night>-<jobId>`, what it passes as `--session-id`), or the id
   * Tirion reported for that session (`Operation.sessionId`), which is mapped
   * back to the name through the Surgeon's saved state.
   */
  sessionId: string;
  job: SurgeonJob;
  /** The repository the Surgeon worked in. Default: the current directory. */
  repo?: string;
};

export type GateOptions = {
  runMatrix: RunMatrix;
  env?: Env;
  exec?: Exec;
  github?: GateGitHub;
  /** CI on the pull request's head commit. Default: GitHub, through the GitHub CLI. */
  ci?: GateCi;
  sonar?: SonarClient;
  log?: Logger;
  /** For the wait between SonarQube polls, and between looks at CI. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type GateStatus = "merged" | "ready-for-human" | "needs-human";

/** `green` merges, `red` goes round again, `no-verdict` means SonarQube gave no gate to judge by. */
export type Verdict = "green" | "red" | "no-verdict";

export type RoundFindings = {
  qualityGate: QualityGate;
  issues: SonarIssue[];
  /** Rule key to its name and rationale; read only when the round is red. */
  rules: Record<string, RuleNote>;
  redCells: MatrixRow[];
  measures: Record<string, string>;
  /** What CI said about the head commit. Absent when SonarQube gave no gate, and in records written before the Gatekeeper read CI. */
  ci?: CiReport;
};

export type RoundFix = {
  promptFile: string;
  tirion?: TirionResult;
  attempts?: number;
  /** The fix commit; `null` when Tirion changed nothing. */
  commit?: string | null;
  /** Set once the branch is pushed: the round is over. */
  pushedSha?: string;
};

export type GateRound = {
  round: number;
  headSha?: string;
  analysis?: AnalysisWait;
  findings?: RoundFindings;
  verdict?: Verdict;
  fix?: RoundFix;
};

type CheckedRound = GateRound & { headSha: string; verdict: Verdict };

export type GateOutcome = { status: GateStatus; round: number; reason: string };

export type GateRecord = {
  night: string;
  pr: number;
  job: string;
  sessionId: string;
  /** The `--session-id` Tirion is resumed with. */
  sessionName: string;
  branch: string;
  rounds: GateRound[];
  outcome?: GateOutcome;
};

export type GateResult = GateOutcome & {
  pr: number;
  branch: string;
  rounds: number;
  record: string;
  /** Each checked round in words, in order: `red in round 1: CI failed (test: 1 failing test), quality gate OK, ...`. */
  verdicts: string[];
  /** What CI said about the last checked round's head commit; null when it was not read. */
  ci: string | null;
};

type GateContext = {
  night: string;
  pr: number;
  sessionId: string;
  sessionName: string;
  job: SurgeonJob;
  repo: string;
  surgery: SurgeryPaths;
  recordPath: string;
  env: Env;
  exec: Exec;
  github: GateGitHub;
  ci: GateCi;
  ciSettings: WaitSettings;
  sonar: SonarClient;
  projectKey: string;
  runMatrix: RunMatrix;
  remote: string;
  base: string;
  identity: GitIdentity;
  timeoutSeconds: number;
  canRunCommands: boolean;
  mergeMode: MergeMode;
  waitSettings: WaitSettings;
  sleep: ((ms: number) => Promise<void>) | undefined;
  now: (() => number) | undefined;
  log: (event: string, detail?: Record<string, unknown>) => void;
};

/** Where the rounds of one pull request on one night are recorded. */
export function gateRecordPath(repo: string, night: string, pr: number): string {
  return join(resolve(repo), CREW_STATE_DIR, "gate", `${night}-${pr}.json`);
}

/**
 * The Tirion session name to resume: the Surgeon's (from its state file at
 * `surgeryStatePath`) when `sessionId` is the id Tirion reported for it, else
 * `sessionId` as given.
 */
export function resumableSessionName(surgeryStatePath: string, sessionId: string): string {
  let state: unknown;
  try {
    state = JSON.parse(readFileSync(surgeryStatePath, "utf8"));
  } catch {
    // No readable surgery state: the id is used as it was given.
    return sessionId;
  }
  const named = isObject(state) && typeof state.sessionName === "string" ? state.sessionName : undefined;
  const reported = isObject(state) && isObject(state.tirion) ? state.tirion.sessionId : undefined;
  return named !== undefined && reported === sessionId ? named : sessionId;
}

/** `AFTERLIFE_MERGE`: unset or `auto` merges, `human` labels; anything else throws. */
export function mergeModeOf(env: Env): MergeMode {
  const value = nonEmpty(env.AFTERLIFE_MERGE)?.toLowerCase() ?? "auto";
  if (value !== "auto" && value !== "human") {
    throw new RangeError(`AFTERLIFE_MERGE must be "auto" or "human", got ${env.AFTERLIFE_MERGE}`);
  }
  return value;
}

/** Green only when every CI check passed, the gate is OK, no crash-matrix cell is red and no new issue blocks. */
export function verdictOf(findings: RoundFindings): Verdict {
  if (findings.qualityGate.status === "NONE") {
    return "no-verdict";
  }
  const green =
    findings.ci?.status === "passed" &&
    findings.qualityGate.status === "OK" &&
    findings.redCells.length === 0 &&
    blockingIssues(findings.issues).length === 0;
  return green ? "green" : "red";
}

/** What a round found, in one line: `CI failed (test: 1 failing test), quality gate OK, crash matrix green, no blocking new issues`. */
export function findingsSummary(findings: RoundFindings): string {
  const failing = failingConditions(findings.qualityGate).length;
  const conditions = failing === 0 ? "" : ` (${plural(failing, "failing condition", "failing conditions")})`;
  const red = findings.redCells.length;
  const matrix = red === 0 ? "crash matrix green" : `crash matrix red (${plural(red, "red cell", "red cells")})`;
  const blocking = blockingIssues(findings.issues).length;
  const issues = blocking === 0 ? "no blocking new issues" : plural(blocking, "blocking new issue", "blocking new issues");
  const ci = findings.ci?.summary ?? CI_NOT_READ;
  return [ci, `quality gate ${findings.qualityGate.status}${conditions}`, matrix, issues].join(", ");
}

/** A verdict in words: `green`, `red`, `no verdict`, or `not checked` before the round was. */
export function verdictWords(verdict: Verdict | undefined): string {
  if (verdict === "no-verdict") {
    return "no verdict";
  }
  return verdict ?? "not checked";
}

function noVerdictReason(round: Pick<GateRound, "analysis">): string {
  const analysis = round.analysis;
  if (analysis?.status === "NONE") {
    return analysis.reason;
  }
  return "SonarQube reported no quality gate status for the pull request";
}

/** What a round found, or why SonarQube gave it no gate. */
function roundText(round: GateRound): string {
  const findings = round.findings;
  return findings === undefined || findings.qualityGate.status === "NONE" ? noVerdictReason(round) : findingsSummary(findings);
}

/** One round in words: `red in round 1: CI failed (test: 1 failing test), quality gate OK, crash matrix green, no blocking new issues`. */
export function roundVerdict(round: GateRound): string {
  return `${verdictWords(round.verdict)} in round ${round.round}: ${roundText(round)}`;
}

/** The trailer value of one round's fix commit. */
export function roundTrailerValue(night: string, pr: number, round: number): string {
  return `${night}-pr${pr}-round${round}`;
}

export function fixCommitMessage(fix: {
  job: SurgeonJob;
  pr: number;
  round: number;
  sessionId: string;
  trailer: string;
  tirion: TirionResult;
}): string {
  return [
    `fix(${fix.job.id}): Gatekeeper round ${fix.round} on pull request #${fix.pr}`,
    "",
    `Job: ${fix.job.id}`,
    `Tirion session: ${fix.tirion.sessionId ?? fix.sessionId}`,
    `Cost: ${formatUsd(fix.tirion.costUsd)}`,
    `Outcome: ${fix.tirion.outcome.status}`,
    "",
    `${ROUND_TRAILER}: ${fix.trailer}`,
    "",
  ].join("\n");
}

/** What was still red when the rounds ran out. */
export function stillRedReason(findings: RoundFindings, rounds: number): string {
  return `still red after ${rounds} rounds: ${findingsSummary(findings)}`;
}

function readRecord(path: string): GateRecord | undefined {
  try {
    const json: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isObject(json) && Array.isArray(json.rounds) && typeof json.pr === "number" ? (json as GateRecord) : undefined;
  } catch {
    // Missing or unreadable: start at round one; every step still looks before it acts.
    return undefined;
  }
}

function saveRecord(ctx: GateContext, record: GateRecord): void {
  writeFileAtomic(ctx.recordPath, `${JSON.stringify(record, null, 2)}\n`);
}

function newRecord(ctx: GateContext): GateRecord {
  return {
    night: ctx.night,
    pr: ctx.pr,
    job: ctx.job.id,
    sessionId: ctx.sessionId,
    sessionName: ctx.sessionName,
    branch: ctx.surgery.branch,
    rounds: [],
  };
}

function validate(input: GateInput): void {
  if (!NIGHT.test(input.night)) {
    throw new RangeError(`night must be YYYY-MM-DD, got ${input.night}`);
  }
  if (!Number.isInteger(input.pr) || input.pr <= 0) {
    throw new RangeError(`pr must be a positive whole number, got ${input.pr}`);
  }
  if (!JOB_ID.test(input.job.id)) {
    throw new RangeError(`job id must be letters, digits, '-' or '_', got ${input.job.id}`);
  }
  if (!SESSION_NAME.test(input.sessionId)) {
    throw new RangeError(`sessionId must be a Tirion session name or id (letters, digits, '.', '-' or '_'), got ${input.sessionId}`);
  }
}

function gateContext(input: GateInput, options: GateOptions): GateContext {
  const env = options.env ?? process.env;
  const exec = options.exec ?? execCommand;
  const repo = resolve(input.repo ?? process.cwd());
  const config = sonarConfig(env);
  const logger = options.log ?? logLine;
  const surgery = surgeryPaths(repo, input.night, input.job.id);
  return {
    night: input.night,
    pr: input.pr,
    sessionId: input.sessionId,
    sessionName: resumableSessionName(surgery.state, input.sessionId),
    job: input.job,
    repo,
    surgery,
    recordPath: gateRecordPath(repo, input.night, input.pr),
    env,
    exec,
    github: options.github ?? ghGate({ cwd: repo, bin: nonEmpty(env.GH_BIN), exec }),
    ci: options.ci ?? ghCi({ cwd: repo, bin: nonEmpty(env.GH_BIN), exec }),
    ciSettings: ciWaitSettings(env),
    sonar: options.sonar ?? createSonarClient(config, { connectRetry: connectRetryPolicyFromEnv(env, logger) }),
    projectKey: config.projectKey,
    runMatrix: options.runMatrix,
    remote: nonEmpty(env.AFTERLIFE_GIT_REMOTE) ?? "origin",
    base: nonEmpty(env.AFTERLIFE_BASE_BRANCH) ?? "main",
    identity: {
      name: nonEmpty(env.AFTERLIFE_GIT_NAME) ?? "AFTERLIFE Gatekeeper",
      email: nonEmpty(env.AFTERLIFE_GIT_EMAIL) ?? "gatekeeper@afterlife.invalid",
    },
    timeoutSeconds: positiveInteger(env, "TIRION_TIMEOUT_SECONDS", DEFAULT_TIMEOUT_SECONDS),
    // Read here, before any step acts, so an invalid setting stops the Gatekeeper at once.
    canRunCommands: !deniesShellTool(tirionExtraArgs(env)),
    mergeMode: mergeModeOf(env),
    waitSettings: waitSettings(env),
    sleep: options.sleep,
    now: options.now,
    log: (event, detail = {}) =>
      logger({
        at: new Date().toISOString(),
        actor: "gatekeeper",
        night: input.night,
        pr: input.pr,
        job: input.job.id,
        event,
        ...detail,
      }),
  };
}

async function prepareWorktree(ctx: GateContext): Promise<void> {
  const { created } = await ensureWorktree({
    repo: ctx.repo,
    path: ctx.surgery.worktree,
    branch: ctx.surgery.branch,
    base: ctx.base,
    exec: ctx.exec,
    log: ctx.log,
  });
  ctx.log(created ? "worktree-created" : "worktree-reused", { branch: ctx.surgery.branch });
}

/** The round to play: the last one if it is not over (a restart lands here), else a new one. */
function openRound(ctx: GateContext, record: GateRecord): GateRound {
  const last = record.rounds.at(-1);
  if (last !== undefined && last.fix?.pushedSha === undefined) {
    ctx.log("round-resumed", { round: last.round });
    return last;
  }
  const round: GateRound = { round: record.rounds.length + 1 };
  record.rounds.push(round);
  saveRecord(ctx, record);
  ctx.log("round-started", { round: round.round });
  return round;
}

function isChecked(round: GateRound): round is CheckedRound {
  if (round.verdict === undefined || round.headSha === undefined) {
    return false;
  }
  // A green verdict recorded before the Gatekeeper read CI is judged again: nothing merges with CI unread.
  return round.verdict !== "green" || round.findings?.ci?.status === "passed";
}

async function readMeasures(ctx: GateContext): Promise<Record<string, string>> {
  try {
    return await ctx.sonar.measures(ctx.projectKey, GATE_METRICS, { pullRequest: ctx.pr });
  } catch (error) {
    ctx.log("measures-unavailable", { error: errorText(error) });
    return {};
  }
}

async function ruleNote(ctx: GateContext, key: string): Promise<[string, RuleNote]> {
  try {
    const rule = await ctx.sonar.rule(key);
    return [key, { name: rule.name, type: rule.type, severity: rule.severity, rationale: rule.rationale, url: rule.url }];
  } catch (error) {
    // The rule only explains the finding: the fix prompt still names it, quotes its message and links its page.
    ctx.log("rule-unavailable", { rule: key, error: errorText(error) });
    return [key, { name: "", type: "", severity: "", rationale: "", url: ruleUrl(key) }];
  }
}

async function readRules(ctx: GateContext, issues: readonly SonarIssue[]): Promise<Record<string, RuleNote>> {
  const keys = [...new Set(issues.map((issue) => issue.rule))].sort(compareText);
  const entries: [string, RuleNote][] = [];
  for (const key of keys) {
    entries.push(await ruleNote(ctx, key));
  }
  return Object.fromEntries(entries);
}

function ciTarget(ctx: GateContext, headSha: string): CiTarget {
  return { pr: ctx.pr, headSha, worktree: ctx.surgery.worktree, testFiles: testFilesOf(ctx.job.files) };
}

/** Wait for every check on the head commit to finish, then read what each said. */
function readCi(ctx: GateContext, headSha: string): Promise<CiReport> {
  return waitForChecks(ciTarget(ctx, headSha), {
    ci: ctx.ci,
    settings: ctx.ciSettings,
    sleep: ctx.sleep,
    now: ctx.now,
    log: ctx.log,
  });
}

async function readFindings(ctx: GateContext, headSha: string): Promise<RoundFindings> {
  const target = { pullRequest: ctx.pr };
  const qualityGate = await ctx.sonar.qualityGate(target);
  if (qualityGate.status === "NONE") {
    // No gate means no verdict: a human looks, so the costly matrix re-run and the wait for CI are skipped.
    return { qualityGate, issues: [], rules: {}, redCells: [], measures: {} };
  }
  const issues = await ctx.sonar.newIssues(target);
  const measures = await readMeasures(ctx);
  const rows = await ctx.runMatrix(ctx.job, ctx.surgery.branch, ctx.surgery.worktree);
  const redCells = rows.filter((row) => !row.ok);
  // Read last: CI runs on GitHub while the matrix re-runs here.
  const ci = await readCi(ctx, headSha);
  const findings: RoundFindings = { qualityGate, issues, rules: {}, redCells, measures, ci };
  if (verdictOf(findings) === "red") {
    findings.rules = await readRules(ctx, issues);
  }
  return findings;
}

async function checkRound(ctx: GateContext, record: GateRecord, round: GateRound): Promise<CheckedRound> {
  const { sha } = await ensurePushed(ctx.exec, ctx.surgery.worktree, ctx.remote, ctx.surgery.branch);
  round.headSha = sha;
  saveRecord(ctx, record);
  const analysis = await waitForAnalysis(ctx.pr, sha, {
    sonar: ctx.sonar,
    settings: ctx.waitSettings,
    sleep: ctx.sleep,
    now: ctx.now,
    log: ctx.log,
  });
  round.analysis = analysis;
  if (analysis.status === "ANALYSED") {
    round.findings = await readFindings(ctx, sha);
  }
  const verdict: Verdict = round.findings === undefined ? "no-verdict" : verdictOf(round.findings);
  const checked: CheckedRound = Object.assign(round, { headSha: sha, verdict });
  saveRecord(ctx, record);
  ctx.log("round-checked", {
    round: round.round,
    headSha: sha,
    verdict,
    summary: roundVerdict(checked),
    ci: round.findings?.ci?.status ?? "not-read",
    qualityGate: round.findings?.qualityGate.status ?? "NONE",
    issues: round.findings?.issues.length ?? 0,
    redCells: round.findings?.redCells.length ?? 0,
  });
  return checked;
}

/**
 * Merge a green round at its head commit, or label it for a person. Only a
 * round whose every CI check passed is green, so nothing merges past a red check;
 * `--match-head-commit` keeps a commit pushed since from merging unchecked.
 */
async function land(ctx: GateContext, round: CheckedRound, findings: RoundFindings): Promise<GateOutcome> {
  const view = await ctx.github.view(ctx.pr);
  if (view.state === "MERGED") {
    return { status: "merged", round: round.round, reason: "the pull request was already merged" };
  }
  if (view.state === "CLOSED") {
    return { status: "needs-human", round: round.round, reason: "the pull request was closed without merging" };
  }
  const passed = findingsSummary(findings);
  const note: PassNoteInput = {
    pr: ctx.pr,
    round: round.round,
    headSha: round.headSha,
    ci: findings.ci?.summary ?? CI_NOT_READ,
    issues: findings.issues,
  };
  if (ctx.mergeMode === "human") {
    await ensureNoted(ctx, view, note);
    if (!hasLabel(view.labels, READY_LABEL)) {
      await ctx.github.addLabel(ctx.pr, READY_LABEL);
    }
    ctx.log("labelled", { round: round.round, label: READY_LABEL, headSha: round.headSha });
    return {
      status: "ready-for-human",
      round: round.round,
      reason: `${passed}; AFTERLIFE_MERGE=human leaves the merge to a person (label ${READY_LABEL})`,
    };
  }
  // The note on the issues that don't block becomes the squash commit's body.
  await ctx.github.merge(ctx.pr, round.headSha, renderPassNote(note));
  ctx.log("merged", { round: round.round, headSha: round.headSha, nonBlockingIssues: note.issues.length });
  return { status: "merged", round: round.round, reason: passed };
}

/** Comment the note on the pull request, unless a comment for this commit is already there. */
async function ensureNoted(ctx: GateContext, view: PullRequestView, note: PassNoteInput): Promise<void> {
  if (hasNote(view.comments, note.headSha)) {
    ctx.log("note-reused", { round: note.round, headSha: note.headSha });
    return;
  }
  await ctx.github.comment(ctx.pr, noteComment(note));
  ctx.log("noted", { round: note.round, headSha: note.headSha, nonBlockingIssues: note.issues.length });
}

function promptPath(ctx: GateContext, round: number): string {
  return join(ctx.surgery.worktree, CREW_STATE_DIR, `gate-${ctx.pr}-round-${round}.md`);
}

function fixPrompt(ctx: GateContext, round: CheckedRound, findings: RoundFindings): string {
  return renderFixPrompt({
    pr: ctx.pr,
    jobId: ctx.job.id,
    branch: ctx.surgery.branch,
    round: round.round,
    maxRounds: MAX_ROUNDS,
    qualityGate: findings.qualityGate,
    issues: findings.issues,
    rules: findings.rules,
    redCells: findings.redCells,
    ci: findings.ci,
    canRunCommands: ctx.canRunCommands,
    matrixCommand: matrixCommandFor(ctx.job),
  });
}

async function ensureFixRun(
  ctx: GateContext,
  record: GateRecord,
  round: CheckedRound,
  findings: RoundFindings,
  fix: RoundFix,
): Promise<TirionResult> {
  if (fix.tirion !== undefined) {
    ctx.log("tirion-result-reused", { round: round.round });
    return fix.tirion;
  }
  writeFileAtomic(fix.promptFile, fixPrompt(ctx, round, findings));
  ctx.log("fix-prompt-written", { round: round.round, path: fix.promptFile });
  const worktree = ctx.surgery.worktree;
  const profile = createTirionProfile(
    { taskFile: fix.promptFile, worktree, sessionName: ctx.sessionName, timeoutSeconds: ctx.timeoutSeconds },
    ctx.env,
  );
  const { result, attempts } = await runTirion({
    profile,
    sessionName: ctx.sessionName,
    worktree,
    storePath: ctx.surgery.subagentStore,
    task: `Gatekeeper round ${round.round} on pull request #${ctx.pr}: ${fix.promptFile}`,
    maxRetries: MAX_RETRIES,
    log: ctx.log,
  });
  fix.tirion = result;
  fix.attempts = attempts;
  saveRecord(ctx, record);
  ctx.log("tirion-finished", {
    round: round.round,
    sessionId: result.sessionId,
    outcome: result.outcome.status,
    attempts,
    costUsd: result.costUsd,
  });
  return result;
}

async function commitFix(ctx: GateContext, round: CheckedRound, tirion: TirionResult): Promise<string | null> {
  const worktree = ctx.surgery.worktree;
  const trailer = roundTrailerValue(ctx.night, ctx.pr, round.round);
  const existing = await findCommitWithTrailer(ctx.exec, worktree, ROUND_TRAILER, trailer);
  if (existing !== undefined) {
    ctx.log("commit-reused", { round: round.round, commit: existing });
    return existing;
  }
  if (!(await hasChanges(ctx.exec, worktree))) {
    ctx.log("no-changes", { round: round.round });
    return null;
  }
  const message = fixCommitMessage({ job: ctx.job, pr: ctx.pr, round: round.round, sessionId: ctx.sessionName, trailer, tirion });
  const commit = await commitAll(ctx.exec, worktree, message, ctx.identity);
  ctx.log("committed", { round: round.round, commit });
  return commit;
}

async function fixRound(ctx: GateContext, record: GateRecord, round: CheckedRound, findings: RoundFindings): Promise<void> {
  const fix: RoundFix = round.fix ?? { promptFile: promptPath(ctx, round.round) };
  round.fix = fix;
  const tirion = await ensureFixRun(ctx, record, round, findings, fix);
  if (fix.commit === undefined) {
    fix.commit = await commitFix(ctx, round, tirion);
    saveRecord(ctx, record);
  }
  const pushed = await ensurePushed(ctx.exec, ctx.surgery.worktree, ctx.remote, ctx.surgery.branch);
  fix.pushedSha = pushed.sha;
  saveRecord(ctx, record);
  ctx.log(pushed.pushed ? "fix-pushed" : "fix-push-reused", { round: round.round, commit: pushed.sha });
}

/** Merge, stop, or fix and go round again (`undefined`). */
async function decide(ctx: GateContext, record: GateRecord, round: CheckedRound): Promise<GateOutcome | undefined> {
  const findings = round.findings;
  if (round.verdict === "no-verdict" || findings === undefined) {
    return { status: "needs-human", round: round.round, reason: noVerdictReason(round) };
  }
  if (round.verdict === "green") {
    return land(ctx, round, findings);
  }
  if (round.round >= MAX_ROUNDS) {
    return { status: "needs-human", round: round.round, reason: stillRedReason(findings, round.round) };
  }
  await fixRound(ctx, record, round, findings);
  return undefined;
}

async function playRound(ctx: GateContext, record: GateRecord): Promise<GateOutcome | undefined> {
  const round = openRound(ctx, record);
  if (isChecked(round)) {
    ctx.log("findings-reused", { round: round.round, verdict: round.verdict });
    return decide(ctx, record, round);
  }
  return decide(ctx, record, await checkRound(ctx, record, round));
}

async function playUntilDone(ctx: GateContext, record: GateRecord): Promise<GateOutcome> {
  let outcome = await playRound(ctx, record);
  while (outcome === undefined) {
    outcome = await playRound(ctx, record);
  }
  return outcome;
}

function resultOf(ctx: GateContext, record: GateRecord, outcome: GateOutcome): GateResult {
  const checked = record.rounds.filter((round) => round.verdict !== undefined);
  return {
    ...outcome,
    pr: ctx.pr,
    branch: ctx.surgery.branch,
    rounds: record.rounds.length,
    record: ctx.recordPath,
    verdicts: checked.map(roundVerdict),
    ci: checked.at(-1)?.findings?.ci?.summary ?? null,
  };
}

/** Judge one pull request: merge it when SonarQube and the crash matrix pass it, else have Tirion fix it, up to three rounds. */
export async function gate(input: GateInput, options: GateOptions): Promise<GateResult> {
  validate(input);
  const ctx = gateContext(input, options);
  const record = readRecord(ctx.recordPath) ?? newRecord(ctx);
  if (record.outcome !== undefined) {
    ctx.log("outcome-reused", { status: record.outcome.status, round: record.outcome.round });
    return resultOf(ctx, record, record.outcome);
  }
  saveRecord(ctx, record);
  await prepareWorktree(ctx);
  const outcome = await playUntilDone(ctx, record);
  record.outcome = outcome;
  saveRecord(ctx, record);
  ctx.log("gate-finished", { ...outcome });
  return resultOf(ctx, record, outcome);
}

// ---------------------------------------------------------------------------
// Checking an existing pull request

/** What `checkPullRequest` found: the verdict a first round would reach, and the fix prompt it would send. */
export type PullRequestCheck = {
  pr: number;
  branch: string;
  headSha: string;
  verdict: Verdict;
  /** `pull request #9 red: CI failed (test: 1 failing test), quality gate OK, crash matrix green, no blocking new issues`. */
  summary: string;
  analysis: AnalysisWait;
  /** Null when SonarQube gave no analysis of the head commit. */
  findings: RoundFindings | null;
  /** The fix prompt the Gatekeeper would send Tirion, written when the verdict is red; null otherwise. */
  promptFile: string | null;
};

/** Where a check writes the fix prompt it would send. */
export function checkPromptPath(worktree: string, pr: number): string {
  return join(worktree, CREW_STATE_DIR, `gate-${pr}-check.md`);
}

function git(ctx: GateContext, cwd: string, args: readonly string[]): Promise<string> {
  return mustSucceed(ctx.exec, "git", args, { cwd });
}

/** Fetch the pull request's branch when this repository does not have it, so the worktree is not made from the base. */
async function ensureLocalBranch(ctx: GateContext): Promise<void> {
  const ref = `refs/heads/${ctx.surgery.branch}`;
  const known = await ctx.exec("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: ctx.repo });
  if (known.code === 0) {
    return;
  }
  await git(ctx, ctx.repo, ["fetch", "--quiet", ctx.remote, `${ref}:${ref}`]);
  ctx.log("branch-fetched", { branch: ctx.surgery.branch, remote: ctx.remote });
}

/** Refuse to judge a worktree that is not at the pull request's head: the matrix would re-run other code. */
async function ensureAtPullRequestHead(ctx: GateContext, headSha: string): Promise<void> {
  const look = await ctx.ci.look(ciTarget(ctx, headSha));
  if (look.headSha !== null && !sameCommit(look.headSha, headSha)) {
    throw new Error(
      `the worktree ${ctx.surgery.worktree} is at ${headSha}, but pull request #${ctx.pr}'s head is ${look.headSha}: ` +
        `bring ${ctx.surgery.branch} to that commit first (git -C ${ctx.surgery.worktree} pull --ff-only ${ctx.remote} ${ctx.surgery.branch})`,
    );
  }
}

/**
 * Judge a pull request once, as the Gatekeeper's first round would: wait for
 * SonarQube's analysis of the head commit, read the gate and the new issues,
 * re-run the crash matrix on the branch and wait for CI. When the verdict is
 * red, write the fix prompt it would send. It only reads GitHub and SonarQube:
 * it sends nothing to Tirion, and it does not push, merge, label or comment,
 * nor write the pull request's gate record.
 */
export async function checkPullRequest(input: GateInput, options: GateOptions): Promise<PullRequestCheck> {
  validate(input);
  const ctx = gateContext(input, options);
  await ensureLocalBranch(ctx);
  await prepareWorktree(ctx);
  const headSha = (await git(ctx, ctx.surgery.worktree, ["rev-parse", "HEAD"])).trim();
  await ensureAtPullRequestHead(ctx, headSha);
  const analysis = await waitForAnalysis(ctx.pr, headSha, {
    sonar: ctx.sonar,
    settings: ctx.waitSettings,
    sleep: ctx.sleep,
    now: ctx.now,
    log: ctx.log,
  });
  const findings = analysis.status === "ANALYSED" ? await readFindings(ctx, headSha) : undefined;
  const verdict: Verdict = findings === undefined ? "no-verdict" : verdictOf(findings);
  const round: CheckedRound = { round: 1, headSha, analysis, findings, verdict };
  let promptFile: string | null = null;
  if (verdict === "red" && findings !== undefined) {
    promptFile = checkPromptPath(ctx.surgery.worktree, ctx.pr);
    writeFileAtomic(promptFile, fixPrompt(ctx, round, findings));
  }
  const summary = `pull request #${ctx.pr} ${verdictWords(verdict)}: ${roundText(round)}`;
  ctx.log("pull-request-checked", { headSha, verdict, summary, prompt: promptFile });
  return {
    pr: ctx.pr,
    branch: ctx.surgery.branch,
    headSha,
    verdict,
    summary,
    analysis,
    findings: findings ?? null,
    promptFile,
  };
}
