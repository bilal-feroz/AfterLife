// A read-only client for the SonarQube Cloud Web API: the quality gate, the new
// issues of a pull request, a rule's rationale, measures, and the pull requests
// SonarQube has analysed with the commit each one was last analysed at.
//
// Every call is a GET to one of READ_ONLY_ENDPOINTS. There is no function here
// that marks an issue as a false positive, changes a quality gate or changes
// anything else: SonarQube is the merge authority, and the crew can only read it.
//
// A GET whose connection dropped is tried again (services/kit/connect-retry.ts,
// CREW_CONNECT_RETRIES), whether the host is SonarQube Cloud or the keyless
// night's stand-in on 127.0.0.1. An HTTP answer is never tried again.

import { connectRetryPolicyFromEnv, senderFor, type ClientOptions, type Send } from "../../services/kit/connect-retry.ts";
import { logLine } from "../../services/kit/http.ts";
import { isObject, nonEmpty, positiveInteger, type Env } from "../surgeon/support.ts";

export const DEFAULT_SONAR_HOST = "https://sonarcloud.io";
/** AFTERLIFE's own project on SonarQube Cloud. It is public, so reading it needs no token. */
export const DEFAULT_PROJECT_KEY = "bilal-feroz_AfterLife";
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Names SonarQube in the connect retries' log lines. */
export const SONAR_SERVICE = "sonarqube";
export const PAGE_SIZE = 100;
/** At most this many pages of issues are read (PAGE_SIZE each). */
export const MAX_ISSUE_PAGES = 10;

/** Every endpoint the client calls. Each one only reads. */
export const READ_ONLY_ENDPOINTS = [
  "api/qualitygates/project_status",
  "api/issues/search",
  "api/rules/show",
  "api/measures/component",
  "api/project_pull_requests/list",
] as const;

/** Where SonarSource publishes every rule's page. */
export const RULES_SITE = "https://rules.sonarsource.com";

/** Rule repositories, and the language their rules are filed under on rules.sonarsource.com. */
const RULE_PAGE_LANGUAGES: ReadonlyMap<string, string> = new Map([
  ["typescript", "typescript"],
  ["tssecurity", "typescript"],
  ["javascript", "javascript"],
  ["jssecurity", "javascript"],
  ["java", "java"],
  ["javasecurity", "java"],
  ["python", "python"],
  ["pythonsecurity", "python"],
  ["csharpsquid", "csharp"],
  ["vbnet", "vbnet"],
  ["php", "php"],
  ["phpsecurity", "php"],
  ["go", "go"],
  ["kotlin", "kotlin"],
  ["ruby", "ruby"],
  ["scala", "scala"],
  ["swift", "swift"],
  ["c", "c"],
  ["cpp", "cpp"],
  ["Web", "html"],
  ["css", "css"],
  ["xml", "xml"],
  ["secrets", "secrets"],
  ["text", "text"],
  ["docker", "docker"],
  ["terraform", "terraform"],
  ["cloudformation", "cloudformation"],
  ["kubernetes", "kubernetes"],
  ["azureresourcemanager", "azureresourcemanager"],
  ["tsql", "tsql"],
  ["plsql", "plsql"],
]);

export type ReadOnlyEndpoint = (typeof READ_ONLY_ENDPOINTS)[number];

export type SonarConfig = {
  host: string;
  projectKey: string;
  /** Only needed for private projects. Never logged. */
  token: string | undefined;
  /** Sent to `api/rules/show`, which SonarQube Cloud scopes by organization. */
  organization: string | undefined;
  timeoutMs: number;
};

export type PullRequestTarget = { pullRequest: string | number };
export type BranchTarget = { branch: string };
export type SonarTarget = PullRequestTarget | BranchTarget;

export type QualityGateStatus = "OK" | "ERROR" | "NONE";

export type GateCondition = {
  metric: string;
  status: string;
  /** `LT` fails when the value is below the threshold, `GT` when it is above. */
  comparator: string;
  threshold: string;
  actual: string;
};

export type QualityGate = { status: QualityGateStatus; conditions: GateCondition[] };

/** One impact of an issue on a software quality, such as `{ softwareQuality: "SECURITY", severity: "HIGH" }`. */
export type SonarImpact = { softwareQuality: string; severity: string };

export type SonarIssue = {
  key: string;
  rule: string;
  /** The legacy severity, such as `MAJOR`; else the first impact's; `UNKNOWN` when SonarQube gave neither. */
  severity: string;
  /** Every impact SonarQube reported; empty when it reported none. */
  impacts: SonarImpact[];
  /** The path in the repository. */
  file: string;
  line: number | null;
  message: string;
};

export type SonarRule = {
  key: string;
  name: string;
  /** `BUG`, `VULNERABILITY`, `CODE_SMELL` or `SECURITY_HOTSPOT`; empty when SonarQube did not say. */
  type: string;
  /** Such as `CRITICAL`; empty when SonarQube did not say. */
  severity: string;
  /**
   * Why the rule matters, as plain text. SonarQube Cloud sends no description
   * to anonymous callers, so without `SONAR_TOKEN` this is usually empty.
   */
  rationale: string;
  /** The rule's public page on rules.sonarsource.com, when it has one. */
  url: string | null;
};

/** A pull request SonarQube has analysed, from `api/project_pull_requests/list`. */
export type SonarPullRequest = {
  /** The pull request's number, as text. */
  key: string;
  branch: string;
  base: string;
  qualityGateStatus: QualityGateStatus;
  analysisDate: string | null;
  /** The commit SonarQube analysed last: the pull request's head at that time. */
  commitSha: string | null;
};

export type Measures = Record<string, string>;

export type SonarClient = {
  /** `api/qualitygates/project_status` for a pull request or a branch. */
  qualityGate(target: SonarTarget): Promise<QualityGate>;
  /** `api/issues/search`: the unresolved issues of the pull request's new code. */
  newIssues(target: PullRequestTarget): Promise<SonarIssue[]>;
  /** `api/rules/show`: the rule's name and why it matters. */
  rule(key: string): Promise<SonarRule>;
  /** `api/measures/component`: metric key to value; a new-code metric gives its period value. */
  measures(component: string, metrics: readonly string[], target?: SonarTarget): Promise<Measures>;
  /** `api/project_pull_requests/list`: every pull request SonarQube has analysed, with the commit it analysed last. */
  pullRequests(): Promise<SonarPullRequest[]>;
};

/** SonarQube answered with an HTTP error, such as 404 for a pull request it has not analysed yet. */
export class SonarHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "SonarHttpError";
    this.status = status;
  }
}

type Params = Record<string, string | undefined>;

/** SonarQube Cloud project keys made by its GitHub import read `<organization>_<repository>`. */
function defaultOrganization(host: string, projectKey: string): string | undefined {
  const separator = projectKey.indexOf("_");
  return new URL(host).hostname.endsWith("sonarcloud.io") && separator > 0
    ? projectKey.slice(0, separator)
    : undefined;
}

function hostOf(env: Env): string {
  const host = nonEmpty(env.SONAR_HOST) ?? DEFAULT_SONAR_HOST;
  let url: URL;
  try {
    url = new URL(host);
  } catch {
    throw new TypeError(`SONAR_HOST must be an http or https URL, got ${host}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError(`SONAR_HOST must be an http or https URL, got ${host}`);
  }
  return host;
}

/** `SONAR_HOST`, `SONAR_PROJECT_KEY`, `SONAR_TOKEN`, `SONAR_ORGANIZATION` and `SONAR_TIMEOUT_MS`, with defaults. */
export function sonarConfig(env: Env = process.env): SonarConfig {
  const host = hostOf(env);
  const projectKey = nonEmpty(env.SONAR_PROJECT_KEY) ?? DEFAULT_PROJECT_KEY;
  return {
    host,
    projectKey,
    token: nonEmpty(env.SONAR_TOKEN),
    organization: nonEmpty(env.SONAR_ORGANIZATION) ?? defaultOrganization(host, projectKey),
    timeoutMs: positiveInteger(env, "SONAR_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS),
  };
}

/** The URL of a read-only endpoint, with the parameters that are set. */
export function endpointUrl(host: string, endpoint: ReadOnlyEndpoint, params: Params): URL {
  const url = new URL(endpoint, host.endsWith("/") ? host : `${host}/`);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) {
      url.searchParams.set(name, value);
    }
  }
  return url;
}

function text(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return typeof value === "number" ? String(value) : "";
}

function listOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** The messages in a SonarQube error body (`{"errors":[{"msg":"..."}]}`), or the body itself. */
export function errorMessage(body: string): string {
  const json = parseJson(body);
  const messages = isObject(json) ? listOf(json.errors).map((error) => text(error.msg)).filter(Boolean) : [];
  return messages.length > 0 ? messages.join("; ") : body.trim().slice(0, 200);
}

async function getJson(
  config: SonarConfig,
  send: Send,
  endpoint: ReadOnlyEndpoint,
  params: Params,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (config.token !== undefined) {
    headers.authorization = `Bearer ${config.token}`;
  }
  const response = await send(endpointUrl(config.host, endpoint, params).href, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new SonarHttpError(`SonarQube ${endpoint} answered ${response.status}: ${errorMessage(body)}`, response.status);
  }
  const json = parseJson(body);
  if (!isObject(json)) {
    throw new SonarHttpError(`SonarQube ${endpoint} answered with no JSON object: ${body.trim().slice(0, 200)}`, response.status);
  }
  return json;
}

function targetParams(target: SonarTarget | undefined): Params {
  if (target === undefined) {
    return {};
  }
  return "pullRequest" in target ? { pullRequest: String(target.pullRequest) } : { branch: target.branch };
}

/** `OK` passes, `ERROR` (and the retired `WARN`) fails, anything else means no gate was computed. */
export function gateStatusOf(value: unknown): QualityGateStatus {
  if (value === "OK") {
    return "OK";
  }
  return value === "ERROR" || value === "WARN" ? "ERROR" : "NONE";
}

export function parseQualityGate(json: Record<string, unknown>): QualityGate {
  const status = isObject(json.projectStatus) ? json.projectStatus : {};
  return {
    status: gateStatusOf(status.status),
    conditions: listOf(status.conditions).map((condition) => ({
      metric: text(condition.metricKey),
      status: text(condition.status),
      comparator: text(condition.comparator),
      threshold: text(condition.errorThreshold),
      actual: text(condition.actualValue),
    })),
  };
}

/** The conditions that fail the gate. */
export function failingConditions(gate: QualityGate): GateCondition[] {
  return gate.conditions.filter((condition) => condition.status === "ERROR" || condition.status === "WARN");
}

/** The legacy severity, else the first impact's; empty when there is neither. */
function severityText(item: Record<string, unknown>): string {
  const impact = listOf(item.impacts)[0];
  return text(item.severity) || text(impact?.severity);
}

function severityOf(issue: Record<string, unknown>): string {
  return severityText(issue) || "UNKNOWN";
}

function componentPaths(json: Record<string, unknown>): Map<string, string> {
  const paths = new Map<string, string>();
  for (const component of listOf(json.components)) {
    const key = text(component.key);
    const path = text(component.path);
    if (key !== "" && path !== "") {
      paths.set(key, path);
    }
  }
  return paths;
}

function fileOf(component: string, paths: ReadonlyMap<string, string>, projectKey: string): string {
  const prefix = `${projectKey}:`;
  return paths.get(component) ?? (component.startsWith(prefix) ? component.slice(prefix.length) : component);
}

function impactsOf(issue: Record<string, unknown>): SonarImpact[] {
  return listOf(issue.impacts).map((impact) => ({
    softwareQuality: text(impact.softwareQuality),
    severity: text(impact.severity),
  }));
}

export function parseIssues(json: Record<string, unknown>, projectKey: string): SonarIssue[] {
  const paths = componentPaths(json);
  return listOf(json.issues).map((issue) => ({
    key: text(issue.key),
    rule: text(issue.rule),
    severity: severityOf(issue),
    impacts: impactsOf(issue),
    file: fileOf(text(issue.component), paths, projectKey),
    line: typeof issue.line === "number" ? issue.line : null,
    message: text(issue.message),
  }));
}

function totalOf(json: Record<string, unknown>): number {
  const paging = isObject(json.paging) ? json.paging : json;
  return typeof paging.total === "number" ? paging.total : 0;
}

/** Ordinal comparison, so the order never depends on the machine's locale. */
export function compareText(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/** By file, then line (issues on the whole file first), then rule and key. */
export function byFileAndLine(a: SonarIssue, b: SonarIssue): number {
  return (
    compareText(a.file, b.file) ||
    (a.line ?? 0) - (b.line ?? 0) ||
    compareText(a.rule, b.rule) ||
    compareText(a.key, b.key)
  );
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function fromCodePoint(code: number, original: string): string {
  return code <= 0x10ffff ? String.fromCodePoint(code) : original;
}

function decodeEntity(entity: string, name: string): string {
  const lower = name.toLowerCase();
  if (lower.startsWith("#x")) {
    return fromCodePoint(Number.parseInt(lower.slice(2), 16), entity);
  }
  if (lower.startsWith("#")) {
    return fromCodePoint(Number(lower.slice(1)), entity);
  }
  return Object.hasOwn(ENTITIES, lower) ? ENTITIES[lower] : entity;
}

/**
 * HTML from a rule description as one line of plain text. A tag is `<`, then
 * neither `<` nor `>`, then `>`: the class can't match the `<` a search starts
 * at, so the search runs in linear time, and a stray `<` in the text is kept.
 * Entities are decoded in one pass, so `&amp;lt;` becomes `&lt;`, not `<`.
 */
export function plainText(html: string): string {
  return html
    .replaceAll(/<[^<>]*>/g, " ")
    .replaceAll(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, decodeEntity)
    .replaceAll(/\s+/g, " ")
    .trim();
}

function sectionContent(sections: readonly Record<string, unknown>[], key: string): string {
  return text(sections.find((section) => section.key === key)?.content);
}

/**
 * Why the rule matters, as plain text: its "root cause" section, else its
 * introduction, else its whole description (`htmlDesc`, then `mdDesc`), else
 * its first section. Empty when SonarQube sent no description, as SonarQube
 * Cloud does for anonymous callers.
 */
export function rationaleOf(rule: Record<string, unknown>): string {
  const sections = listOf(rule.descriptionSections);
  return plainText(
    sectionContent(sections, "root_cause") ||
      sectionContent(sections, "introduction") ||
      text(rule.htmlDesc) ||
      text(rule.mdDesc) ||
      text(sections[0]?.content),
  );
}

/**
 * The rule's page, `https://rules.sonarsource.com/<language>/RSPEC-<number>/`
 * (for `typescript:S5332`, `.../typescript/RSPEC-5332/`); `null` for rules that
 * have none there, such as an external linter's.
 */
export function ruleUrl(key: string): string | null {
  const match = /^([^:]+):S(\d+)$/.exec(key);
  const language = match === null ? undefined : RULE_PAGE_LANGUAGES.get(match[1]);
  return match === null || language === undefined ? null : `${RULES_SITE}/${language}/RSPEC-${Number(match[2])}/`;
}

export function parseRule(json: Record<string, unknown>, key: string): SonarRule {
  const rule = isObject(json.rule) ? json.rule : {};
  const ruleKey = text(rule.key) || key;
  return {
    key: ruleKey,
    name: text(rule.name),
    type: text(rule.type),
    severity: severityText(rule),
    rationale: rationaleOf(rule),
    url: ruleUrl(ruleKey),
  };
}

function periodValue(measure: Record<string, unknown>): string {
  if (isObject(measure.period)) {
    return text(measure.period.value);
  }
  return text(listOf(measure.periods)[0]?.value);
}

export function parseMeasures(json: Record<string, unknown>): Measures {
  const component = isObject(json.component) ? json.component : {};
  const entries = listOf(component.measures)
    .map((measure): [string, string] => [text(measure.metric), text(measure.value) || periodValue(measure)])
    .filter(([metric, value]) => metric !== "" && value !== "");
  return Object.fromEntries(entries);
}

export function parsePullRequests(json: Record<string, unknown>): SonarPullRequest[] {
  return listOf(json.pullRequests).map((pullRequest) => {
    const status = isObject(pullRequest.status) ? pullRequest.status : {};
    const commit = isObject(pullRequest.commit) ? pullRequest.commit : {};
    return {
      key: text(pullRequest.key),
      branch: text(pullRequest.branch),
      base: text(pullRequest.base) || text(pullRequest.target),
      qualityGateStatus: gateStatusOf(status.qualityGateStatus),
      analysisDate: text(pullRequest.analysisDate) || null,
      commitSha: text(commit.sha) || null,
    };
  });
}

async function searchNewIssues(config: SonarConfig, send: Send, target: PullRequestTarget): Promise<SonarIssue[]> {
  const issues: SonarIssue[] = [];
  for (let page = 1; page <= MAX_ISSUE_PAGES; page += 1) {
    const json = await getJson(config, send, "api/issues/search", {
      componentKeys: config.projectKey,
      pullRequest: String(target.pullRequest),
      resolved: "false",
      sinceLeakPeriod: "true",
      ps: String(PAGE_SIZE),
      p: String(page),
    });
    const batch = parseIssues(json, config.projectKey);
    issues.push(...batch);
    if (batch.length < PAGE_SIZE || issues.length >= totalOf(json)) {
      break;
    }
  }
  return issues.sort(byFileAndLine);
}

/**
 * A client that can only read. A GET whose connection dropped is tried again
 * as `options.connectRetry` says; without it, as CREW_CONNECT_RETRIES in this
 * process's environment says, logging to stdout.
 */
export function createSonarClient(config: SonarConfig = sonarConfig(), options: ClientOptions = {}): SonarClient {
  const send = senderFor(SONAR_SERVICE, options.connectRetry ?? connectRetryPolicyFromEnv(process.env, logLine));
  return {
    qualityGate: async (target) =>
      parseQualityGate(
        await getJson(config, send, "api/qualitygates/project_status", { projectKey: config.projectKey, ...targetParams(target) }),
      ),
    newIssues: (target) => searchNewIssues(config, send, target),
    rule: async (key) => parseRule(await getJson(config, send, "api/rules/show", { key, organization: config.organization }), key),
    measures: async (component, metrics, target) =>
      parseMeasures(
        await getJson(config, send, "api/measures/component", {
          component,
          metricKeys: metrics.join(","),
          ...targetParams(target),
        }),
      ),
    pullRequests: async () =>
      parsePullRequests(await getJson(config, send, "api/project_pull_requests/list", { project: config.projectKey })),
  };
}
