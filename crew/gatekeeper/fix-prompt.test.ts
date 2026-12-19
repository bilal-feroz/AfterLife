import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { MatrixRow } from "../surgeon/task-file.ts";
import type { CiCheck, CiFinding, CiReport } from "./ci.ts";
import {
  blockers,
  cell,
  fenceFor,
  issueRow,
  joinAnd,
  location,
  MAX_ISSUES_IN_PROMPT,
  MAX_MESSAGES_PER_RULE,
  MAX_RATIONALE_CHARS,
  plural,
  renderFixPrompt,
  requirement,
  ruleKind,
  truncate,
  type FixPromptInput,
} from "./fix-prompt.ts";
import type { SonarIssue } from "./sonar.ts";

const FILE = "shop/jobs/legacy/fulfil-order.ts";

const ISSUES: SonarIssue[] = [
  {
    key: "I2",
    rule: "typescript:S3776",
    severity: "CRITICAL",
    impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "HIGH" }],
    file: FILE,
    line: 40,
    message: "Refactor this function to reduce its Cognitive Complexity from 18 to the 15 allowed.",
  },
  {
    key: "I1",
    rule: "typescript:S1854",
    severity: "MAJOR",
    impacts: [],
    file: FILE,
    line: 12,
    message: 'Remove this useless assignment to variable "charge".',
  },
  {
    key: "I3",
    rule: "typescript:S1854",
    severity: "MAJOR",
    impacts: [],
    file: "shop/jobs/legacy/fulfil-order.test.ts",
    line: null,
    message: "A | pipe\nand a newline",
  },
];

/** An issue of `severity` with `impacts`, for the tests that only care about blocking. */
function issueOf(line: number, severity: string, impactSeverities: readonly string[] = []): SonarIssue {
  return {
    key: `S${line}`,
    rule: "typescript:S1192",
    severity,
    impacts: impactSeverities.map((impact) => ({ softwareQuality: "MAINTAINABILITY", severity: impact })),
    file: FILE,
    line,
    message: `Issue on line ${line}.`,
  };
}

const RED_CELLS: MatrixRow[] = [
  {
    job: "legacy",
    point: "before-done",
    invariants: [{ name: "no-lost-orders", ok: false, detail: "ord_3 is stuck in PROCESSING" }],
    ok: false,
  },
  {
    job: "legacy",
    point: "after-charge-before-ack",
    invariants: [
      { name: "stock-conserved", ok: true, detail: "" },
      { name: "charge-at-most-once", ok: false, detail: "ord_1 has 2 successful charges ($49.99 extra)" },
    ],
    ok: false,
  },
];

function input(extra: Partial<FixPromptInput> = {}): FixPromptInput {
  return {
    pr: 101,
    jobId: "legacy",
    branch: "night/2026-12-18/legacy",
    round: 1,
    maxRounds: 3,
    qualityGate: {
      status: "ERROR",
      conditions: [
        { metric: "new_coverage", status: "ERROR", comparator: "LT", threshold: "80", actual: "62.5" },
        { metric: "new_violations", status: "ERROR", comparator: "GT", threshold: "0", actual: "3" },
        { metric: "new_duplicated_lines_density", status: "OK", comparator: "GT", threshold: "3", actual: "0.0" },
      ],
    },
    issues: ISSUES,
    rules: {
      // As SonarQube answers with a token: the rule's description gives its rationale.
      "typescript:S1854": {
        name: "Unused assignments should be removed",
        type: "CODE_SMELL",
        severity: "MAJOR",
        rationale: "A dead store wastes work and hides bugs.",
        url: "https://rules.sonarsource.com/typescript/RSPEC-1854/",
      },
      // As SonarQube Cloud answers anonymous callers: no description, so no rationale.
      "typescript:S3776": {
        name: "Cognitive Complexity of functions should not be too high",
        type: "CODE_SMELL",
        severity: "CRITICAL",
        rationale: "",
        url: "https://rules.sonarsource.com/typescript/RSPEC-3776/",
      },
    },
    redCells: RED_CELLS,
    canRunCommands: true,
    matrixCommand: "node chaos/matrix-cli.ts --job legacy",
    ...extra,
  };
}

const EXPECTED = [
  "# Gatekeeper round 1 of 3: pull request #101 (`legacy`)",
  "",
  "The Gatekeeper checked your pull request from `night/2026-12-18/legacy`, and it cannot merge yet: 2 failing quality gate conditions, 3 blocking new issues (highest severity CRITICAL) and 2 red crash-matrix cells. Fix every finding below in this worktree.",
  "",
  "## Quality gate: ERROR",
  "",
  "| Condition | Actual | Required |",
  "| --- | --- | --- |",
  "| `new_coverage` | 62.5 | at least 80 |",
  "| `new_violations` | 3 | at most 0 |",
  "",
  "## New issues (3)",
  "",
  "Blocking: 3 of 3. An issue blocks the merge when it has severity `BLOCKER`, `CRITICAL` or `MAJOR`, or a `BLOCKER`, `HIGH` or `MEDIUM` impact; the others don't, but fix them too if the change is small.",
  "",
  "| Rule | Severity | Where | Message |",
  "| --- | --- | --- | --- |",
  "| `typescript:S1854` | MAJOR | `shop/jobs/legacy/fulfil-order.test.ts` | A " + String.raw`\|` + " pipe and a newline |",
  '| `typescript:S1854` | MAJOR | `shop/jobs/legacy/fulfil-order.ts:12` | Remove this useless assignment to variable "charge". |',
  "| `typescript:S3776` | CRITICAL | `shop/jobs/legacy/fulfil-order.ts:40` | Refactor this function to reduce its Cognitive Complexity from 18 to the 15 allowed. |",
  "",
  "### Why these rules matter",
  "",
  "- `typescript:S1854`: Unused assignments should be removed (code smell, MAJOR). A dead store wastes work and hides bugs. Rule page: https://rules.sonarsource.com/typescript/RSPEC-1854/",
  '- `typescript:S3776`: Cognitive Complexity of functions should not be too high (code smell, CRITICAL). SonarQube sent no rationale for this rule. On this pull request it says: "Refactor this function to reduce its Cognitive Complexity from 18 to the 15 allowed." Rule page: https://rules.sonarsource.com/typescript/RSPEC-3776/',
  "",
  "## Red crash-matrix cells (2)",
  "",
  "| Crash point | Invariant | What the checker saw |",
  "| --- | --- | --- |",
  "| `after-charge-before-ack` | `charge-at-most-once` | ord_1 has 2 successful charges ($49.99 extra) |",
  "| `before-done` | `no-lost-orders` | ord_3 is stuck in PROCESSING |",
  "",
  "## How to work",
  "",
  "- Follow `AGENTS.md`. Keep to the files your surgery's task file named, and the tests next to them.",
  "- Run `npm ci` first if `node_modules` is missing.",
  "- Fix the code. Do not mark any SonarQube issue as a false positive or as won't fix, do not change the quality gate, and do not change `.sonarcloud.properties` or what SonarQube analyses.",
  "- Do not commit or push. The Gatekeeper commits your changes, pushes them, and checks the quality gate and the crash matrix again (round 2 of 3).",
  "",
  "## Before you finish",
  "",
  "Run `npm test` and the crash matrix for this job, and make sure both pass:",
  "",
  "```sh",
  "npm test",
  "node chaos/matrix-cli.ts --job legacy",
  "```",
  "",
].join("\n");

const CHECKED = "The Gatekeeper checked your pull request from `night/2026-12-18/legacy`";

const GATE_OK_MATRIX_GREEN: Partial<FixPromptInput> = { qualityGate: { status: "OK", conditions: [] }, rules: {}, redCells: [] };

/** The prompt's first sentence, under its heading. */
function openingOf(prompt: string): string {
  return prompt.split("\n")[2];
}

function manyIssues(count: number): SonarIssue[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `K${index}`,
    rule: "typescript:S1854",
    severity: "MAJOR",
    impacts: [],
    file: FILE,
    line: index + 1,
    message: `Issue ${index + 1}`,
  }));
}

describe("fix prompt", () => {
  it("names the failing conditions, the new issues with their rules, and the red cells", () => {
    assert.equal(renderFixPrompt(input()), EXPECTED);
  });

  it("renders the same bytes whatever order the findings come in", () => {
    const shuffled = input({ issues: [...ISSUES].reverse(), redCells: [...RED_CELLS].reverse() });
    assert.equal(renderFixPrompt(shuffled), EXPECTED);
  });

  it("leaves the checks to the Gatekeeper when Tirion cannot run commands", () => {
    const text = renderFixPrompt(input({ canRunCommands: false }));
    assert.match(text, /^- Your shell tool is turned off: you cannot run commands, so read and edit files only\.$/m);
    assert.match(text, /^You cannot run `npm test` or the crash matrix yourself\. The Gatekeeper runs both/m);
    assert.match(text, /^Read your change against every finding above/m);
    assert.doesNotMatch(text, /npm ci/);
    assert.match(text, /^node chaos\/matrix-cli\.ts --job legacy$/m);
  });

  it("opens by naming only what blocks the merge", () => {
    const matrixRed = renderFixPrompt(input({ qualityGate: { status: "OK", conditions: [] }, issues: [], redCells: [RED_CELLS[0]] }));
    assert.equal(openingOf(matrixRed), `${CHECKED}, and it cannot merge yet: 1 red crash-matrix cell. Fix every finding below in this worktree.`);
    assert.match(matrixRed, /^## Quality gate: OK\n\nNo condition of the quality gate fails\.$/m);
    assert.match(matrixRed, /^## New issues\n\nSonarQube reports no new issues\.$/m);
    assert.doesNotMatch(matrixRed, /Why these rules matter/);
    const matrixGreen = renderFixPrompt(input({ redCells: [] }));
    assert.equal(
      openingOf(matrixGreen),
      `${CHECKED}, and it cannot merge yet: 2 failing quality gate conditions and 3 blocking new issues (highest severity CRITICAL). Fix every finding below in this worktree.`,
    );
    assert.match(matrixGreen, /^## Crash matrix\n\nEvery cell of the crash matrix is green\.$/m);
    const statusOnly = renderFixPrompt(input({ qualityGate: { status: "ERROR", conditions: [] }, issues: [], redCells: [] }));
    assert.equal(
      openingOf(statusOnly),
      `${CHECKED}, and it cannot merge yet: a quality gate status of \`ERROR\`. Fix every finding below in this worktree.`,
    );
  });

  it("names a new MAJOR issue as what blocks, even when the gate passes and the matrix is green", () => {
    // What SonarQube Cloud reported on pull request #2: gate OK, matrix green, one new MAJOR code smell.
    const text = renderFixPrompt(input({ ...GATE_OK_MATRIX_GREEN, issues: [issueOf(370, "MAJOR")] }));
    const opening = openingOf(text);
    assert.equal(
      opening,
      `${CHECKED}, and it cannot merge yet: 1 blocking new issue (highest severity MAJOR). Fix every finding below in this worktree.`,
    );
    assert.doesNotMatch(opening, /passes|green/);
    assert.match(text, /^Blocking: 1 of 1\. An issue blocks the merge when it has severity `BLOCKER`, `CRITICAL` or `MAJOR`/m);
  });

  it("counts an issue's impacts in its severity, and leaves issues that don't block out of the opening", () => {
    const issues = [issueOf(1, "MINOR"), issueOf(2, "MAJOR"), issueOf(3, "MINOR", ["LOW", "HIGH"]), issueOf(4, "INFO", ["LOW"])];
    const mixed = renderFixPrompt(input({ ...GATE_OK_MATRIX_GREEN, issues }));
    assert.equal(
      openingOf(mixed),
      `${CHECKED}, and it cannot merge yet: 2 blocking new issues (highest severity HIGH). Fix every finding below in this worktree.`,
    );
    assert.match(mixed, /^Blocking: 2 of 4\./m);
    assert.match(mixed, /^\| `typescript:S1192` \| HIGH \| `shop\/jobs\/legacy\/fulfil-order\.ts:3` \| Issue on line 3\. \|$/m);
    assert.match(mixed, /^\| `typescript:S1192` \| LOW \| `shop\/jobs\/legacy\/fulfil-order\.ts:4` \| Issue on line 4\. \|$/m);

    const minorOnly = renderFixPrompt(input({ ...GATE_OK_MATRIX_GREEN, issues: [issueOf(1, "MINOR")] }));
    assert.equal(openingOf(minorOnly), `${CHECKED}, and nothing in it blocks the merge.`);
    assert.match(minorOnly, /^Blocking: 0 of 1\./m);
  });

  it("does not promise another round on the last one", () => {
    const text = renderFixPrompt(input({ round: 3 }));
    assert.match(text, /^# Gatekeeper round 3 of 3:/);
    assert.match(text, /checks the quality gate and the crash matrix again\.$/m);
    assert.doesNotMatch(text, /round 4/);
  });

  it("shows at most MAX_ISSUES_IN_PROMPT issues and counts the rest", () => {
    const two = renderFixPrompt(input({ issues: manyIssues(MAX_ISSUES_IN_PROMPT + 2) }));
    assert.match(two, new RegExp(`^## New issues \\(${MAX_ISSUES_IN_PROMPT + 2}\\)$`, "m"));
    assert.match(two, new RegExp(`Issue ${MAX_ISSUES_IN_PROMPT} \\|`));
    assert.doesNotMatch(two, new RegExp(`Issue ${MAX_ISSUES_IN_PROMPT + 1} \\|`));
    assert.match(two, /^And 2 more issues; SonarQube lists them all on the pull request\.$/m);
    const one = renderFixPrompt(input({ issues: manyIssues(MAX_ISSUES_IN_PROMPT + 1) }));
    assert.match(one, /^And 1 more issue; SonarQube lists them all on the pull request\.$/m);
  });

  it("marks red cells with no broken invariant, empty details and unknown rules", () => {
    const text = renderFixPrompt(
      input({
        qualityGate: { status: "ERROR", conditions: [{ metric: "m", status: "ERROR", comparator: "", threshold: "1", actual: "" }] },
        issues: [{ key: "X", rule: "x:y", severity: "MINOR", impacts: [], file: "a.ts", line: 1, message: "m" }],
        rules: { "x:y": { name: "Named", type: "", severity: "", rationale: "", url: null } },
        redCells: [
          { job: "legacy", point: "after-email", invariants: [], ok: false },
          { job: "legacy", point: "custom-point", invariants: [{ name: "stock-conserved", ok: false, detail: "" }], ok: false },
        ],
      }),
    );
    assert.match(text, /^\| `m` \| - \| 1 \|$/m);
    assert.match(text, /^- `x:y`: Named\. SonarQube sent no rationale for this rule\. On this pull request it says: "m"$/m);
    assert.match(text, /^\| `after-email` \| \(none named\) \| the cell is red \|\n\| `custom-point` \| `stock-conserved` \| - \|$/m);
  });

  it("shortens long rationales", () => {
    const long = "word ".repeat(400);
    const note = { name: "", type: "", severity: "", rationale: long, url: null };
    const text = renderFixPrompt(input({ rules: { "typescript:S1854": note } }));
    const line = text.split("\n").find((entry) => entry.startsWith("- `typescript:S1854`")) ?? "";
    const prefix = "- `typescript:S1854`: ";
    const suffix = " Rule page: https://rules.sonarsource.com/typescript/RSPEC-1854/";
    assert.ok(line.startsWith(`${prefix}word word`), line);
    assert.ok(line.endsWith(`…${suffix}`), line);
    assert.equal(line.length, prefix.length + MAX_RATIONALE_CHARS + suffix.length);
  });

  it("without a rationale, quotes up to MAX_MESSAGES_PER_RULE distinct messages and still links the rule's page", () => {
    const issue = (line: number, rule: string, message: string): SonarIssue => ({
      key: `K${line}`,
      rule,
      severity: "MINOR",
      impacts: [],
      file: FILE,
      line,
      message,
    });
    const text = renderFixPrompt(
      input({
        issues: [
          issue(1, "typescript:S1192", "Define a constant instead of duplicating this literal."),
          issue(2, "typescript:S1192", "Define a constant instead of duplicating this literal."),
          issue(3, "typescript:S1192", "Second\n  message"),
          issue(4, "typescript:S1192", ""),
          issue(5, "typescript:S1192", "Third message"),
          issue(6, "typescript:S1192", "Fourth message"),
          issue(7, "external_eslint_repo:no-console", ""),
        ],
        rules: {},
      }),
    );
    assert.equal(MAX_MESSAGES_PER_RULE, 3);
    assert.match(
      text,
      /^- `typescript:S1192`: SonarQube sent no rationale for this rule\. On this pull request it says: "Define a constant instead of duplicating this literal\."; "Second message"; "Third message" Rule page: https:\/\/rules\.sonarsource\.com\/typescript\/RSPEC-1192\/$/m,
    );
    assert.match(text, /^- `external_eslint_repo:no-console`: SonarQube sent no rationale for this rule\.$/m);
    assert.doesNotMatch(text, /Fourth message" /);
  });
});

const HEAD = "fe4c4a647f8577cee1dda4e5b5d0f607c5000426";
const TEST_LINK = "https://github.com/bilal-feroz/AfterLife/actions/runs/7/job/70";
const SONAR_LINK = "https://sonarcloud.io/dashboard?id=bilal-feroz_AfterLife&pullRequest=101";
const TEST_LINES = [
  "✖ naive-omega is red only where an effect lands before its checkpoint: it charges or ships twice (5123.4ms)",
  "  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:",
];

const SONAR_PASSED: CiCheck = { name: "SonarCloud Code Analysis", state: "SUCCESS", bucket: "pass", link: SONAR_LINK };

const TEST_FAILED: CiFinding = {
  name: "test",
  state: "FAILURE",
  bucket: "fail",
  link: TEST_LINK,
  outcome: "failed",
  failingTests: 1,
  lines: TEST_LINES,
  logError: "",
};

const CI_FAILED: CiReport = {
  status: "failed",
  headSha: HEAD,
  checks: [{ name: "test", state: "FAILURE", bucket: "fail", link: TEST_LINK }, SONAR_PASSED],
  blocking: [TEST_FAILED],
  summary: "CI failed (test: 1 failing test)",
};

/** One `## ` section of a prompt, from its heading to the next one. */
function sectionOf(prompt: string, heading: string): string {
  const start = prompt.indexOf(`\n${heading}\n`);
  assert.ok(start !== -1, `no ${heading} in:\n${prompt}`);
  const end = prompt.indexOf("\n## ", start + 1);
  return prompt.slice(start + 1, end + 1);
}

describe("fix prompt: CI", () => {
  it("lists each check that did not pass, with its link and the failing test lines of its log", () => {
    const text = renderFixPrompt(input({ ...GATE_OK_MATRIX_GREEN, issues: [], ci: CI_FAILED }));
    assert.equal(
      openingOf(text),
      `${CHECKED}, and it cannot merge yet: 1 failing CI check. Fix every finding below in this worktree.`,
    );
    assert.equal(
      sectionOf(text, "## CI: failed"),
      [
        "## CI: failed",
        "",
        `CI failed (test: 1 failing test). Every check on commit \`${HEAD}\` must pass before the merge. The checks that did not pass:`,
        "",
        "### `test`: 1 failing test",
        "",
        `Details: ${TEST_LINK}`,
        "",
        "The failing tests in its log:",
        "",
        "```text",
        ...TEST_LINES,
        "```",
        "",
        "",
      ].join("\n"),
    );
    // The CI comes first, then SonarQube's findings.
    assert.ok(text.indexOf("## CI: failed") < text.indexOf("## Quality gate: OK"));
  });

  it("names CI first among what blocks the merge", () => {
    const text = renderFixPrompt(input({ ci: CI_FAILED }));
    assert.equal(
      openingOf(text),
      `${CHECKED}, and it cannot merge yet: 1 failing CI check, 2 failing quality gate conditions, 3 blocking new issues (highest severity CRITICAL) and 2 red crash-matrix cells. Fix every finding below in this worktree.`,
    );
    assert.deepEqual(blockers({ qualityGate: { status: "OK", conditions: [] }, issues: [], redCells: [], ci: CI_FAILED }), ["1 failing CI check"]);
  });

  it("says which checks passed, and adds nothing to what blocks", () => {
    const passed: CiReport = {
      status: "passed",
      headSha: HEAD,
      checks: [{ name: "test", state: "SUCCESS", bucket: "pass", link: TEST_LINK }, SONAR_PASSED],
      blocking: [],
      summary: "CI passed (test, SonarCloud Code Analysis)",
    };
    const text = renderFixPrompt(input({ ...GATE_OK_MATRIX_GREEN, issues: [], ci: passed }));
    assert.equal(openingOf(text), `${CHECKED}, and nothing in it blocks the merge.`);
    assert.equal(
      sectionOf(text, "## CI: passed"),
      "## CI: passed\n\nEvery check on the head commit passed: `SonarCloud Code Analysis` and `test`.\n\n",
    );
  });

  it("marks a check still running at the timeout, and a failed check whose log could not be read", () => {
    const running: CiFinding = {
      ...SONAR_PASSED,
      state: "IN_PROGRESS",
      bucket: "pending",
      outcome: "pending",
      failingTests: null,
      lines: [],
      logError: "",
    };
    const unread: CiFinding = { ...TEST_FAILED, failingTests: null, lines: [], logError: "gh run view 7 exited with 1:\nno logs" };
    const unfinished: CiReport = {
      status: "unfinished",
      headSha: HEAD,
      checks: [],
      blocking: [unread, running],
      summary: "CI did not finish within 30 minutes (test: failed; SonarCloud Code Analysis: in progress)",
    };
    const text = renderFixPrompt(input({ ...GATE_OK_MATRIX_GREEN, issues: [], ci: unfinished }));
    assert.equal(
      openingOf(text),
      `${CHECKED}, and it cannot merge yet: 1 failing CI check and CI that did not finish in time. Fix every finding below in this worktree.`,
    );
    assert.equal(
      sectionOf(text, "## CI: did not finish"),
      [
        "## CI: did not finish",
        "",
        `CI did not finish within 30 minutes (test: failed; SonarCloud Code Analysis: in progress). Every check on commit \`${HEAD}\` must pass before the merge. The checks that did not pass:`,
        "",
        "### `SonarCloud Code Analysis`: still running",
        "",
        `Details: ${SONAR_LINK}`,
        "",
        "It was still running when the Gatekeeper stopped waiting. There is nothing to fix for it unless your change makes it hang or run much longer.",
        "",
        "### `test`: failed",
        "",
        `Details: ${TEST_LINK}`,
        "",
        "Its log could not be read: gh run view 7 exited with 1: no logs",
        "",
        "",
      ].join("\n"),
    );
  });

  it("says when no check reported at all, and when a failed check's log names no test", () => {
    const none: CiReport = {
      status: "unfinished",
      headSha: HEAD,
      checks: [],
      blocking: [],
      summary: `CI did not finish within 30 minutes (no check has reported on ${HEAD} yet)`,
    };
    const silent = renderFixPrompt(input({ ...GATE_OK_MATRIX_GREEN, issues: [], ci: none }));
    assert.equal(openingOf(silent), `${CHECKED}, and it cannot merge yet: CI that did not finish in time. Fix every finding below in this worktree.`);
    assert.match(silent, /^## CI: did not finish\n\nCI did not finish within 30 minutes \(no check has reported on fe4c4a6\w+ yet\)\. Every check on commit `fe4c4a6\w+` must pass before the merge\.\n\n## Quality gate/m);

    const status: CiFinding = { ...TEST_FAILED, name: "ci/jenkins", link: "", failingTests: null, lines: [] };
    const failed: CiReport = { ...CI_FAILED, blocking: [status], summary: "CI failed (ci/jenkins: failed)" };
    const text = renderFixPrompt(input({ ...GATE_OK_MATRIX_GREEN, issues: [], ci: failed }));
    assert.match(text, /^### `ci\/jenkins`: failed\n\nIts log shows no failing test lines; its details say what it found\.$/m);
  });

  it("fences the log lines with more backticks than any line holds", () => {
    assert.equal(fenceFor([]), "```");
    assert.equal(fenceFor(["`x` and ``y``"]), "```");
    assert.equal(fenceFor(["a ``` b", "c"]), "````");
    const fenced: CiFinding = { ...TEST_FAILED, lines: ["Expected ```code```"] };
    const text = renderFixPrompt(input({ ...GATE_OK_MATRIX_GREEN, issues: [], ci: { ...CI_FAILED, blocking: [fenced] } }));
    assert.match(text, /^````text\nExpected ```code```\n````$/m);
  });
});

describe("fix prompt helpers", () => {
  it("formats cells, locations, requirements and counts", () => {
    assert.equal(cell(" a|b\r\nc "), String.raw`a\|b c`);
    assert.equal(location({ key: "k", rule: "r", severity: "s", impacts: [], file: "f.ts", line: 3, message: "" }), "f.ts:3");
    assert.equal(location({ key: "k", rule: "r", severity: "s", impacts: [], file: "f.ts", line: null, message: "" }), "f.ts");
    const condition = { metric: "m", status: "ERROR", threshold: "80", actual: "1" };
    assert.equal(requirement({ ...condition, comparator: "LT" }), "at least 80");
    assert.equal(requirement({ ...condition, comparator: "GT" }), "at most 80");
    assert.equal(requirement({ ...condition, comparator: "EQ" }), "EQ 80");
    assert.equal(requirement({ ...condition, comparator: "" }), "80");
    assert.equal(plural(1, "cell", "cells"), "1 cell");
    assert.equal(plural(0, "cell", "cells"), "0 cells");
    assert.equal(truncate("short", 10), "short");
    assert.equal(truncate("abcdefghij", 5), "abcd…");
  });

  it("names a rule's type in words with its severity", () => {
    assert.equal(ruleKind("CODE_SMELL", "MAJOR"), "code smell, MAJOR");
    assert.equal(ruleKind("SECURITY_HOTSPOT", ""), "security hotspot");
    assert.equal(ruleKind("", "HIGH"), "HIGH");
    assert.equal(ruleKind("", ""), "");
  });

  it("joins phrases, finds the blockers and shows an issue's most serious severity", () => {
    assert.equal(joinAnd([]), "");
    assert.equal(joinAnd(["a"]), "a");
    assert.equal(joinAnd(["a", "b"]), "a and b");
    assert.equal(joinAnd(["a", "b", "c"]), "a, b and c");
    assert.deepEqual(blockers({ qualityGate: { status: "OK", conditions: [] }, issues: [issueOf(1, "MINOR")], redCells: [] }), []);
    assert.deepEqual(
      blockers({ qualityGate: { status: "NONE", conditions: [] }, issues: [issueOf(1, "BLOCKER"), issueOf(2, "INFO")], redCells: RED_CELLS }),
      ["a quality gate status of `NONE`", "1 blocking new issue (highest severity BLOCKER)", "2 red crash-matrix cells"],
    );
    assert.equal(
      issueRow(issueOf(9, "MINOR", ["MEDIUM"])),
      "| `typescript:S1192` | MEDIUM | `shop/jobs/legacy/fulfil-order.ts:9` | Issue on line 9. |",
    );
  });
});
