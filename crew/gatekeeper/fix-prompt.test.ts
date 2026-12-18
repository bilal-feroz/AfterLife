import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { MatrixRow } from "../surgeon/task-file.ts";
import {
  cell,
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
    file: FILE,
    line: 40,
    message: "Refactor this function to reduce its Cognitive Complexity from 18 to the 15 allowed.",
  },
  { key: "I1", rule: "typescript:S1854", severity: "MAJOR", file: FILE, line: 12, message: 'Remove this useless assignment to variable "charge".' },
  { key: "I3", rule: "typescript:S1854", severity: "MAJOR", file: "shop/jobs/legacy/fulfil-order.test.ts", line: null, message: "A | pipe\nand a newline" },
];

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
  "The Gatekeeper checked your pull request from `night/2026-12-18/legacy`, and it cannot merge yet: SonarQube Cloud's quality gate is `ERROR`, and the crash matrix has 2 red cells. Fix every finding below in this worktree.",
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

function manyIssues(count: number): SonarIssue[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `K${index}`,
    rule: "typescript:S1854",
    severity: "MAJOR",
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

  it("says when the gate passes but the matrix is red, and when the matrix is green but the gate fails", () => {
    const gateOk = renderFixPrompt(input({ qualityGate: { status: "OK", conditions: [] }, issues: [], redCells: [RED_CELLS[0]] }));
    assert.match(gateOk, /it cannot merge yet: SonarQube Cloud's quality gate passes, and the crash matrix has 1 red cell\./);
    assert.match(gateOk, /^## Quality gate: OK\n\nNo condition of the quality gate fails\.$/m);
    assert.match(gateOk, /^## New issues\n\nSonarQube reports no new issues\.$/m);
    assert.doesNotMatch(gateOk, /Why these rules matter/);
    const matrixGreen = renderFixPrompt(input({ redCells: [] }));
    assert.match(matrixGreen, /quality gate is `ERROR`, and the crash matrix is green\./);
    assert.match(matrixGreen, /^## Crash matrix\n\nEvery cell of the crash matrix is green\.$/m);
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
        issues: [{ key: "X", rule: "x:y", severity: "MINOR", file: "a.ts", line: 1, message: "m" }],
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
    const issue = (line: number, rule: string, message: string): SonarIssue => ({ key: `K${line}`, rule, severity: "MINOR", file: FILE, line, message });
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

describe("fix prompt helpers", () => {
  it("formats cells, locations, requirements and counts", () => {
    assert.equal(cell(" a|b\r\nc "), String.raw`a\|b c`);
    assert.equal(location({ key: "k", rule: "r", severity: "s", file: "f.ts", line: 3, message: "" }), "f.ts:3");
    assert.equal(location({ key: "k", rule: "r", severity: "s", file: "f.ts", line: null, message: "" }), "f.ts");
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
});
