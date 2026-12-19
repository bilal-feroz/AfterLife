import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { LogEntry } from "../surgeon/support.ts";
import { reply, sonarError, startFakeSonar, type FakeSonar, type FakeSonarQuery, type FakeSonarRequest } from "./fake-sonar.ts";
import {
  createSonarClient,
  DEFAULT_PROJECT_KEY,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SONAR_HOST,
  endpointUrl,
  errorMessage,
  failingConditions,
  gateStatusOf,
  PAGE_SIZE,
  parsePullRequests,
  parseQualityGate,
  parseRule,
  plainText,
  rationaleOf,
  READ_ONLY_ENDPOINTS,
  ruleUrl,
  sonarConfig,
  SonarHttpError,
  type SonarClient,
} from "./sonar.ts";

const KEY = "bilal-feroz_AfterLife";
const TOKEN = "t0ken";
const PR1_HEAD = "fe4c4a647f8577cee1dda4e5b5d0f607c5000426";

const GATE_ERROR = {
  projectStatus: {
    status: "ERROR",
    conditions: [
      { status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "62.5" },
      { status: "OK", metricKey: "new_violations", comparator: "GT", errorThreshold: "0", actualValue: "0" },
    ],
  },
};

function uselessAssignment(line: number): Record<string, unknown> {
  return {
    key: `AX${line}`,
    rule: "typescript:S1854",
    severity: "MAJOR",
    component: `${KEY}:shop/b.ts`,
    line,
    message: `Remove this useless assignment on line ${line}.`,
  };
}

/** Page one holds PAGE_SIZE issues (in reverse line order), page two the last two. */
function issuesPage(query: FakeSonarQuery): Record<string, unknown> {
  const paging = { pageIndex: Number(query.p), pageSize: PAGE_SIZE, total: PAGE_SIZE + 2 };
  if (query.p === "1") {
    return { paging, issues: Array.from({ length: PAGE_SIZE }, (_, index) => uselessAssignment(PAGE_SIZE - index)), components: [] };
  }
  return {
    paging,
    issues: [
      {
        key: "AY1",
        rule: "typescript:S3776",
        impacts: [
          { softwareQuality: "MAINTAINABILITY", severity: "HIGH" },
          { softwareQuality: "RELIABILITY", severity: "MEDIUM" },
        ],
        component: "component-a",
        message: "Refactor this function to reduce its Cognitive Complexity.",
      },
      { key: "AZ1", rule: "other:R1", component: "other:thing.ts", line: 3, message: "m" },
    ],
    components: [{ key: "component-a", path: "shop/a.ts" }, { key: "no-path" }],
  };
}

const ROOT_CAUSE =
  "<p>A dead store &amp; a <code>x = 1</code> wastes&nbsp;work &lt;here&gt; &#8212; &#x41; &amp;lt; &bogus; &#99999999;</p>";

/** Rules as SonarQube Cloud shows them to anonymous callers: a name, a type and severities, but no description. */
const ANONYMOUS_RULES: Readonly<Record<string, Record<string, unknown>>> = {
  "typescript:S1854": {
    key: "typescript:S1854",
    repo: "typescript",
    name: "Unused assignments should be removed",
    severity: "MAJOR",
    type: "CODE_SMELL",
    impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "MEDIUM" }],
    lang: "ts",
    langName: "TypeScript",
  },
  "typescript:S5332": {
    key: "typescript:S5332",
    repo: "typescript",
    name: "Clear-text protocols should not be used",
    severity: "CRITICAL",
    type: "VULNERABILITY",
    impacts: [{ softwareQuality: "SECURITY", severity: "HIGH" }],
    lang: "ts",
    langName: "TypeScript",
  },
};

/** `api/rules/show` the way SonarQube Cloud answers it: the description only for callers with a token. */
function ruleShow(query: FakeSonarQuery, request: FakeSonarRequest) {
  const anonymous = Object.hasOwn(ANONYMOUS_RULES, query.key) ? ANONYMOUS_RULES[query.key] : undefined;
  if (anonymous !== undefined) {
    const description = {
      htmlDesc: "<p>The old description.</p>",
      descriptionSections: [
        { key: "introduction", content: "<p>Introduction.</p>" },
        { key: "root_cause", content: ROOT_CAUSE },
      ],
    };
    return reply({ rule: request.authorization === undefined ? anonymous : { ...anonymous, ...description } });
  }
  if (query.key === "external_eslint_repo:no-console") {
    return reply({
      rule: {
        key: query.key,
        name: "no-console",
        type: "CODE_SMELL",
        impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "LOW" }],
        descriptionSections: [{ key: "how_to_fix", content: "<p>Remove the call.</p>" }],
      },
    });
  }
  if (query.key === "old:rule") {
    return reply({ rule: { name: "Old", htmlDesc: "<p>Old <b>style</b>\n description.</p>" } });
  }
  return sonarError(404, `Cannot find rule ${query.key}`);
}

const ROUTES = {
  "api/qualitygates/project_status": (query: FakeSonarQuery) =>
    query.branch === undefined ? reply(GATE_ERROR) : reply({ projectStatus: { status: "OK", conditions: [] } }),
  "api/issues/search": (query: FakeSonarQuery) => reply(issuesPage(query)),
  "api/rules/show": ruleShow,
  "api/measures/component": () =>
    reply({
      component: {
        key: KEY,
        measures: [
          { metric: "coverage", value: "81.2" },
          { metric: "new_coverage", period: { index: 1, value: "62.5" } },
          { metric: "new_violations", periods: [{ index: 1, value: "3" }] },
          { metric: "security_rating", value: 1 },
          { metric: "empty" },
        ],
      },
    }),
  // The shape SonarQube Cloud answers with; the second entry has only some of the fields.
  "api/project_pull_requests/list": () =>
    reply({
      pullRequests: [
        {
          key: "1",
          title: "T09: the Surgeon",
          branch: "build/t09-surgeon",
          base: "main",
          status: { qualityGateStatus: "OK", bugs: 0, vulnerabilities: 0, codeSmells: 0 },
          analysisDate: "2026-12-18T17:28:27+0000",
          url: "https://github.com/bilal-feroz/AfterLife/pull/1",
          target: "main",
          commit: { sha: PR1_HEAD, author: { login: "bilal-feroz" }, date: "2026-12-18T17:20:00+0000" },
        },
        { key: "2", branch: "build/t10-gatekeeper", target: "main", status: { qualityGateStatus: "ERROR" } },
      ],
    }),
};

describe("sonar client", () => {
  let server: FakeSonar;
  /** Anonymous, as the crew reads the public project. */
  let client: SonarClient;
  /** With a token, as for a private project. */
  let signedIn: SonarClient;

  before(async () => {
    server = await startFakeSonar(ROUTES);
    // The fake runs on 127.0.0.1, not sonarcloud.io, so the organization is named here.
    const env = { SONAR_HOST: server.url, SONAR_PROJECT_KEY: KEY, SONAR_ORGANIZATION: "bilal-feroz" };
    client = createSonarClient(sonarConfig(env));
    signedIn = createSonarClient(sonarConfig({ ...env, SONAR_TOKEN: TOKEN }));
  });

  after(() => server.close());

  function queriesTo(path: string): FakeSonarQuery[] {
    return server.requests.filter((request) => request.path === path).map((request) => request.query);
  }

  it("reads the quality gate of a pull request or a branch", async () => {
    assert.deepEqual(await client.qualityGate({ pullRequest: 7 }), {
      status: "ERROR",
      conditions: [
        { metric: "new_coverage", status: "ERROR", comparator: "LT", threshold: "80", actual: "62.5" },
        { metric: "new_violations", status: "OK", comparator: "GT", threshold: "0", actual: "0" },
      ],
    });
    assert.deepEqual(await client.qualityGate({ branch: "main" }), { status: "OK", conditions: [] });
    assert.deepEqual(queriesTo("api/qualitygates/project_status"), [
      { projectKey: KEY, pullRequest: "7" },
      { projectKey: KEY, branch: "main" },
    ]);
  });

  it("reads every page of the pull request's new issues, sorted by file and line", async () => {
    const issues = await client.newIssues({ pullRequest: "7" });
    assert.equal(issues.length, PAGE_SIZE + 2);
    assert.deepEqual(issues[0], {
      key: "AZ1",
      rule: "other:R1",
      severity: "UNKNOWN",
      impacts: [],
      file: "other:thing.ts",
      line: 3,
      message: "m",
    });
    assert.deepEqual(issues[1], {
      key: "AY1",
      rule: "typescript:S3776",
      severity: "HIGH",
      impacts: [
        { softwareQuality: "MAINTAINABILITY", severity: "HIGH" },
        { softwareQuality: "RELIABILITY", severity: "MEDIUM" },
      ],
      file: "shop/a.ts",
      line: null,
      message: "Refactor this function to reduce its Cognitive Complexity.",
    });
    assert.deepEqual(issues[2], {
      key: "AX1",
      rule: "typescript:S1854",
      severity: "MAJOR",
      impacts: [],
      file: "shop/b.ts",
      line: 1,
      message: "Remove this useless assignment on line 1.",
    });
    assert.equal(issues.at(-1)?.line, PAGE_SIZE);
    const base = { componentKeys: KEY, pullRequest: "7", resolved: "false", sinceLeakPeriod: "true", ps: String(PAGE_SIZE) };
    assert.deepEqual(queriesTo("api/issues/search"), [
      { ...base, p: "1" },
      { ...base, p: "2" },
    ]);
  });

  it("reads a rule's rationale as plain text when SonarQube sends its description, as it does with a token", async () => {
    assert.deepEqual(await signedIn.rule("typescript:S1854"), {
      key: "typescript:S1854",
      name: "Unused assignments should be removed",
      type: "CODE_SMELL",
      severity: "MAJOR",
      rationale: "A dead store & a x = 1 wastes work <here> \u2014 A &lt; &bogus; &#99999999;",
      url: "https://rules.sonarsource.com/typescript/RSPEC-1854/",
    });
    assert.deepEqual(await client.rule("old:rule"), {
      key: "old:rule",
      name: "Old",
      type: "",
      severity: "",
      rationale: "Old style description.",
      url: null,
    });
    assert.deepEqual(await client.rule("external_eslint_repo:no-console"), {
      key: "external_eslint_repo:no-console",
      name: "no-console",
      type: "CODE_SMELL",
      severity: "LOW",
      rationale: "Remove the call.",
      url: null,
    });
    await assert.rejects(
      client.rule("nope"),
      (error: unknown) =>
        error instanceof SonarHttpError &&
        error.status === 404 &&
        error.message === "SonarQube api/rules/show answered 404: Cannot find rule nope",
    );
  });

  it("still gives the rule's name, type, severity and page when SonarQube sends no description, as for anonymous callers", async () => {
    assert.deepEqual(await client.rule("typescript:S1854"), {
      key: "typescript:S1854",
      name: "Unused assignments should be removed",
      type: "CODE_SMELL",
      severity: "MAJOR",
      rationale: "",
      url: "https://rules.sonarsource.com/typescript/RSPEC-1854/",
    });
    assert.deepEqual(await client.rule("typescript:S5332"), {
      key: "typescript:S5332",
      name: "Clear-text protocols should not be used",
      type: "VULNERABILITY",
      severity: "CRITICAL",
      rationale: "",
      url: "https://rules.sonarsource.com/typescript/RSPEC-5332/",
    });
    assert.ok(queriesTo("api/rules/show").every((query) => query.organization === "bilal-feroz"));
  });

  it("reads measures, taking a new-code metric's period value", async () => {
    const metrics = ["coverage", "new_coverage", "new_violations", "security_rating", "empty"];
    assert.deepEqual(await client.measures(KEY, metrics, { pullRequest: 7 }), {
      coverage: "81.2",
      new_coverage: "62.5",
      new_violations: "3",
      security_rating: "1",
    });
    await client.measures(KEY, ["coverage"]);
    assert.deepEqual(queriesTo("api/measures/component"), [
      { component: KEY, metricKeys: metrics.join(","), pullRequest: "7" },
      { component: KEY, metricKeys: "coverage" },
    ]);
  });

  it("lists the pull requests SonarQube analysed, each with the commit it analysed last", async () => {
    assert.deepEqual(await client.pullRequests(), [
      {
        key: "1",
        branch: "build/t09-surgeon",
        base: "main",
        qualityGateStatus: "OK",
        analysisDate: "2026-12-18T17:28:27+0000",
        commitSha: PR1_HEAD,
      },
      { key: "2", branch: "build/t10-gatekeeper", base: "main", qualityGateStatus: "ERROR", analysisDate: null, commitSha: null },
    ]);
    assert.deepEqual(queriesTo("api/project_pull_requests/list"), [{ project: KEY }]);
  });

  it("only ever sends GET requests to the read-only endpoints, with a token only when one is set", () => {
    const paths = [...new Set(server.requests.map((request) => request.path))].sort();
    assert.deepEqual(paths, [...READ_ONLY_ENDPOINTS].sort());
    for (const request of server.requests) {
      assert.equal(request.method, "GET");
    }
    const authorized = server.requests.filter((request) => request.authorization !== undefined);
    assert.deepEqual(
      authorized.map((request) => [request.path, request.authorization]),
      [["api/rules/show", `Bearer ${TOKEN}`]],
    );
  });
});

describe("the client exposes no write calls", () => {
  it("has only the five read functions", () => {
    const client = createSonarClient(sonarConfig({}));
    assert.deepEqual(Object.keys(client).sort(), ["measures", "newIssues", "pullRequests", "qualityGate", "rule"]);
  });

  it("names only endpoints that read", () => {
    assert.deepEqual([...READ_ONLY_ENDPOINTS].sort(), [
      "api/issues/search",
      "api/measures/component",
      "api/project_pull_requests/list",
      "api/qualitygates/project_status",
      "api/rules/show",
    ]);
  });

  it("has no state-changing endpoint or method anywhere in its source", () => {
    const source = readFileSync(join(import.meta.dirname, "sonar.ts"), "utf8");
    const forbidden = [
      "do_transition",
      "set_severity",
      "set_type",
      "set_tags",
      "add_comment",
      "issues/assign",
      "bulk_change",
      "qualitygates/select",
      "qualitygates/deselect",
      "qualitygates/create",
      "qualitygates/destroy",
      // Not a write, but it ignores `pullRequest` on SonarQube Cloud: nothing may rely on it.
      "project_analyses",
      '"POST"',
      '"PUT"',
      '"PATCH"',
      '"DELETE"',
    ];
    for (const text of forbidden) {
      assert.equal(source.includes(text), false, text);
    }
    assert.match(source, /method: "GET"/);
  });
});

describe("sonar client errors and token", () => {
  let server: FakeSonar;

  before(async () => {
    server = await startFakeSonar({
      "api/measures/component": () => reply("not json"),
      "api/rules/show": () => reply("<html>Bad gateway</html>", 502),
      "api/project_pull_requests/list": () => reply({ pullRequests: [] }),
      "api/qualitygates/project_status": () => {
        throw new Error("the fake broke");
      },
    });
  });

  after(() => server.close());

  it("sends the token as a bearer token", async () => {
    const client = createSonarClient(sonarConfig({ SONAR_HOST: server.url, SONAR_TOKEN: TOKEN }));
    assert.deepEqual(await client.pullRequests(), []);
    assert.equal(server.requests.at(-1)?.authorization, `Bearer ${TOKEN}`);
  });

  it("explains HTTP errors and bodies that are not JSON", async () => {
    const client = createSonarClient(sonarConfig({ SONAR_HOST: `${server.url}/` }));
    await assert.rejects(client.measures(KEY, ["coverage"]), /api\/measures\/component answered with no JSON object: not json/);
    await assert.rejects(
      client.rule("x:y"),
      (error: unknown) => error instanceof SonarHttpError && error.status === 502 && /answered 502: <html>Bad gateway<\/html>/.test(error.message),
    );
    await assert.rejects(client.qualityGate({ pullRequest: 1 }), /answered 500: the fake broke/);
    await assert.rejects(client.newIssues({ pullRequest: 1 }), /answered 404: Unknown url : \/api\/issues\/search/);
  });

  it("never tries an HTTP error again, even with connect retries", async () => {
    const logs: LogEntry[] = [];
    const client = createSonarClient(sonarConfig({ SONAR_HOST: server.url }), {
      connectRetry: { retries: 3, backoffMs: 1, log: (entry) => logs.push(entry) },
    });
    const before = server.requests.length;
    await assert.rejects(client.rule("x:y"), /answered 502/);
    assert.equal(server.requests.length, before + 1);
    assert.deepEqual(logs, []);
  });

  it("the fake answers only GET", async () => {
    const response = await fetch(`${server.url}/api/project_pull_requests/list`, { method: "POST", body: "x" });
    assert.equal(response.status, 405);
    assert.equal(errorMessage(await response.text()), "The fake SonarQube only answers GET");
    assert.equal(server.requests.at(-1)?.method, "POST");
  });
});

describe("a SonarQube connection that drops", () => {
  it("tries the GET again, logs the retry without the token, and reads the answer", async () => {
    let requests = 0;
    const server = createServer((req, res) => {
      requests += 1;
      if (requests === 1) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ pullRequests: [] }));
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const logs: LogEntry[] = [];
    try {
      const client = createSonarClient(sonarConfig({ SONAR_HOST: host, SONAR_TOKEN: TOKEN }), {
        connectRetry: { retries: 3, backoffMs: 1, log: (entry) => logs.push(entry) },
      });
      assert.deepEqual(await client.pullRequests(), []);
      assert.equal(requests, 2);
      assert.deepEqual(
        logs.map((entry) => [entry.event, entry.service, entry.method, entry.path, entry.attempt]),
        [["connect_retried", "sonarqube", "GET", "/api/project_pull_requests/list", 1]],
      );
      assert.doesNotMatch(JSON.stringify(logs), new RegExp(TOKEN), "no header value is logged");
    } finally {
      server.closeAllConnections();
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  });
});

describe("sonar config and parsing", () => {
  it("defaults to the public AFTERLIFE project on SonarQube Cloud", () => {
    assert.deepEqual(sonarConfig({}), {
      host: DEFAULT_SONAR_HOST,
      projectKey: DEFAULT_PROJECT_KEY,
      token: undefined,
      organization: "bilal-feroz",
      timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    });
  });

  it("reads the environment", () => {
    const env = {
      SONAR_HOST: "https://sonar.example.com/sonar",
      SONAR_PROJECT_KEY: "acme_shop",
      SONAR_TOKEN: " tok ",
      SONAR_TIMEOUT_MS: "500",
    };
    assert.deepEqual(sonarConfig(env), {
      host: "https://sonar.example.com/sonar",
      projectKey: "acme_shop",
      token: "tok",
      organization: undefined,
      timeoutMs: 500,
    });
    assert.equal(sonarConfig({ SONAR_ORGANIZATION: "acme" }).organization, "acme");
    assert.equal(sonarConfig({ SONAR_PROJECT_KEY: "plainkey" }).organization, undefined);
    assert.throws(() => sonarConfig({ SONAR_HOST: "not a url" }), /SONAR_HOST must be an http or https URL/);
    assert.throws(() => sonarConfig({ SONAR_HOST: "ftp://sonar.example.com" }), TypeError);
    assert.throws(() => sonarConfig({ SONAR_TIMEOUT_MS: "0" }), RangeError);
  });

  it("builds endpoint URLs under the host's path", () => {
    assert.equal(
      endpointUrl("https://sonar.example.com/sonar", "api/rules/show", { key: "a:b", organization: undefined }).href,
      "https://sonar.example.com/sonar/api/rules/show?key=a%3Ab",
    );
    assert.equal(
      endpointUrl("https://sonarcloud.io/", "api/qualitygates/project_status", { projectKey: "k" }).href,
      "https://sonarcloud.io/api/qualitygates/project_status?projectKey=k",
    );
  });

  it("maps gate statuses and finds the failing conditions", () => {
    assert.equal(gateStatusOf("OK"), "OK");
    assert.equal(gateStatusOf("ERROR"), "ERROR");
    assert.equal(gateStatusOf("WARN"), "ERROR");
    assert.equal(gateStatusOf("NONE"), "NONE");
    assert.equal(gateStatusOf(undefined), "NONE");
    assert.deepEqual(parseQualityGate({}), { status: "NONE", conditions: [] });
    const gate = parseQualityGate(GATE_ERROR);
    assert.deepEqual(
      failingConditions(gate).map((condition) => condition.metric),
      ["new_coverage"],
    );
    const warn = { ...gate, conditions: [{ ...gate.conditions[0], status: "WARN" }] };
    assert.equal(failingConditions(warn).length, 1);
  });

  it("reads error bodies and rule descriptions", () => {
    assert.equal(errorMessage('{"errors":[{"msg":"a"},{"msg":"b"}]}'), "a; b");
    assert.equal(errorMessage(" plain "), "plain");
    assert.equal(errorMessage('{"errors":[]}'), '{"errors":[]}');
    assert.equal(rationaleOf({ mdDesc: "Plain *markdown*" }), "Plain *markdown*");
    assert.equal(rationaleOf({}), "");
    const sections = [
      { key: "how_to_fix", content: "<p>Fix it</p>" },
      { key: "introduction", content: "<p>Intro</p>" },
    ];
    assert.equal(rationaleOf({ descriptionSections: sections }), "Intro");
    assert.equal(rationaleOf({ htmlDesc: "<p>Html</p>", descriptionSections: [sections[0]] }), "Html");
    assert.equal(rationaleOf({ descriptionSections: [sections[0]] }), "Fix it");
    assert.equal(plainText("<p>a</p>\n\n<p>b &QUOT;c&quot;</p>"), 'a b "c"');
    assert.equal(plainText('<a href="https://example.com/x?a=1&amp;b=2">link</a>'), "link");
  });

  it("keeps a stray < that opens no tag", () => {
    assert.equal(plainText("<p>if a < b <i>then</i> stop</p>"), "if a < b then stop");
    assert.equal(plainText("x << <b>y</b> >"), "x << y >");
  });

  it("strips tags in linear time, however many unclosed < the text holds", { timeout: 5_000 }, () => {
    // With a tag pattern whose class can match `<`, each `<` would rescan the rest of the text: about 10^10 steps here.
    const unclosed = "<a".repeat(100_000);
    assert.equal(plainText(unclosed), unclosed);
    assert.equal(plainText(`${"<".repeat(100_000)}<b>x</b>`), `${"<".repeat(100_000)} x`);
  });

  it("finds a rule's page on rules.sonarsource.com", () => {
    assert.equal(ruleUrl("typescript:S5332"), "https://rules.sonarsource.com/typescript/RSPEC-5332/");
    assert.equal(ruleUrl("java:S00100"), "https://rules.sonarsource.com/java/RSPEC-100/");
    assert.equal(ruleUrl("csharpsquid:S2068"), "https://rules.sonarsource.com/csharp/RSPEC-2068/");
    assert.equal(ruleUrl("Web:S5254"), "https://rules.sonarsource.com/html/RSPEC-5254/");
    assert.equal(ruleUrl("jssecurity:S3649"), "https://rules.sonarsource.com/javascript/RSPEC-3649/");
    for (const key of ["external_eslint_repo:no-console", "constructor:S1", "typescript:X1", "typescript:S12a", "S5332", ""]) {
      assert.equal(ruleUrl(key), null, key);
    }
  });

  it("reads rules and pull request lists with missing fields", () => {
    assert.deepEqual(parseRule({}, "typescript:S100"), {
      key: "typescript:S100",
      name: "",
      type: "",
      severity: "",
      rationale: "",
      url: "https://rules.sonarsource.com/typescript/RSPEC-100/",
    });
    assert.deepEqual(parsePullRequests({}), []);
    assert.deepEqual(parsePullRequests({ pullRequests: [{}, "x"] }), [
      { key: "", branch: "", base: "", qualityGateStatus: "NONE", analysisDate: null, commitSha: null },
    ]);
  });
});
