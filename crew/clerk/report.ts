// The Night Clerk's Morning Report. writeMorningReport renders the night's
// facts in the style MORNING_REPORT_STYLE names (default coroner), with every
// time shown in the zone MORNING_REPORT_TZ names, else AFTERLIFE_TZ (the
// night-shift log's zone), else UTC, lets the
// optional voice pass rewrite the text, writes `morning/<night>.md` and
// `morning/<night>.html`, each to a temp file that is then renamed, and posts
// the short version to Discord when DISCORD_WEBHOOK_URL is set.
//
// The post runs at least once, made safe by looking first: once Discord
// accepts it, `morning/<night>.discord.json` records it, and a report written
// again for the same night does not post again. A process killed between the
// post and that record posts again on the next run.
//
// As a script: `node crew/clerk/report.ts [--night YYYY-MM-DD]` gathers the
// facts from the crew's files under the current directory (default night: the
// UTC date) and writes the report.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { ModelProvider } from "@future-agi/omega-core";
import { connectRetryPolicyFromEnv, fetchRetryingConnect, type ConnectRetryPolicy } from "../../services/kit/connect-retry.ts";
import { errorMessage } from "../../services/kit/http.ts";
import { now } from "../../shop/clock.ts";
import { requireNight } from "../coroner/manifest.ts";
import { nightAtMsFromEnv } from "../night-window.ts";
import { isMainModule, isObject, logLine, nonEmpty, type Env, type Logger } from "../surgeon/support.ts";
import { factDirs, gatherFacts, type NightFacts } from "./facts.ts";
import { rendererFor } from "./renderers/registry.ts";
import { SHORT_MAX_LENGTH, type RenderedReport } from "./renderers/renderer.ts";
import { timeZoneFrom } from "./time.ts";
import { applyVoice, CLERK_ACTOR, clerkLogger, clerkModel, type ClerkLog } from "./voice.ts";

export const DEFAULT_REPORT_DIR = "morning";
export const WEBHOOK_ENV = "DISCORD_WEBHOOK_URL";
/** `off` turns the voice pass off; unset or `on` keeps it. */
export const VOICE_ENV = "MORNING_REPORT_VOICE";
export const DISCORD_TIMEOUT_MS = 10_000;
/** Names Discord in the connect retries' log lines. */
export const DISCORD_SERVICE = "discord";
/** What a connect retry's log line gives as the webhook's path, which is a secret. */
export const WEBHOOK_LOG_PATH = "(the webhook; its path is a secret)";

export type Fetch = typeof fetch;

export type ReportOptions = {
  /** Where the report is written. Default `morning`. */
  dir?: string;
  /** Read for MORNING_REPORT_STYLE, MORNING_REPORT_TZ (else AFTERLIFE_TZ), MORNING_REPORT_VOICE, DISCORD_WEBHOOK_URL and the model. Default process.env. */
  env?: Env;
  /** Posts to Discord. Default the global fetch. */
  fetch?: Fetch;
  /**
   * How the Discord post is tried again when its connect failed; the post has
   * no idempotency key, so a connection lost after sending is never tried
   * again. Default: CREW_CONNECT_RETRIES from `env`.
   */
  connectRetry?: ConnectRetryPolicy;
  /** The voice's model; null skips the voice pass. Default: clerkModel, unless MORNING_REPORT_VOICE is `off`. */
  model?: ModelProvider | null;
  /** Gets one JSON-ready object per log line. Default: one JSON line on stdout. */
  log?: Logger;
};

export type ReportPaths = { markdown: string; html: string; discord: string };

export type DiscordOutcome =
  | { status: "not-configured" }
  | { status: "already-posted"; postedAt: string }
  | { status: "posted"; httpStatus: number }
  | { status: "failed"; reason: string };

export type MorningReport = RenderedReport & {
  night: string;
  style: string;
  /** The zone the report's times are shown in. */
  timeZone: string;
  paths: ReportPaths;
  discord: DiscordOutcome;
};

/** The report's files for `night` inside `dir`, and the record of its Discord post. */
export function reportPaths(dir: string, night: string): ReportPaths {
  const base = join(dir, requireNight(night));
  return { markdown: `${base}.md`, html: `${base}.html`, discord: `${base}.discord.json` };
}

/** The voice's model from MORNING_REPORT_VOICE: null for `off`, else clerkModel. Anything but `on` or `off` throws. */
export function voiceModelFor(env: Env): ModelProvider | null {
  const value = nonEmpty(env[VOICE_ENV])?.toLowerCase() ?? "on";
  if (value !== "on" && value !== "off") {
    throw new RangeError(`${VOICE_ENV} must be "on" or "off", got ${env[VOICE_ENV]}`);
  }
  return value === "off" ? null : clerkModel(env);
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, text);
  await rename(temp, path);
}

/** The webhook URL, when it is an http(s) URL. Never logged: it is a secret. */
export function webhookUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/** The short version as one Discord message: at most SHORT_MAX_LENGTH characters. */
export function discordContent(short: string): string {
  return short.length <= SHORT_MAX_LENGTH ? short : `${short.slice(0, SHORT_MAX_LENGTH - 1)}…`;
}

async function postedAt(path: string): Promise<string | undefined> {
  try {
    const json: unknown = JSON.parse(await readFile(path, "utf8"));
    return isObject(json) && typeof json.postedAt === "string" ? json.postedAt : undefined;
  } catch {
    // No record, or an unreadable one: post (again). At least once, never fewer.
    return undefined;
  }
}

/**
 * What a post to Discord needs: the webhook's setting, fetch, the log, where
 * the post is recorded, and how a post whose connect failed is tried again
 * (none when `connectRetry` is unset).
 */
export type DiscordContext = { env: Env; fetch: Fetch; log: ClerkLog; recordPath: string; connectRetry?: ConnectRetryPolicy };

/**
 * POST to the webhook. With a policy, a post whose connect failed is tried
 * again: it never reached Discord. It carries no idempotency key, so one whose
 * connection was lost after sending is not, as Discord may have posted it.
 */
async function post(url: URL, init: RequestInit, ctx: DiscordContext): Promise<Response> {
  if (ctx.connectRetry === undefined) {
    return await ctx.fetch(url, init);
  }
  return await fetchRetryingConnect(url, init, {
    ...ctx.connectRetry,
    service: DISCORD_SERVICE,
    logPath: WEBHOOK_LOG_PATH,
    fetch: ctx.fetch,
  });
}

async function send(url: URL, short: string, ctx: DiscordContext): Promise<DiscordOutcome> {
  const response = await post(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      // Nothing in the report may ping anyone.
      body: JSON.stringify({ content: discordContent(short), allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
    },
    ctx,
  );
  await response.arrayBuffer();
  if (!response.ok) {
    return { status: "failed", reason: `Discord answered ${response.status}` };
  }
  const record = { postedAt: new Date().toISOString(), httpStatus: response.status };
  await writeAtomic(ctx.recordPath, `${JSON.stringify(record)}\n`);
  return { status: "posted", httpStatus: response.status };
}

/** Post the short version to DISCORD_WEBHOOK_URL, unless it is unset or tonight's was already posted. Never throws. */
export async function postToDiscord(short: string, ctx: DiscordContext): Promise<DiscordOutcome> {
  const raw = nonEmpty(ctx.env[WEBHOOK_ENV]);
  if (raw === undefined) {
    return { status: "not-configured" };
  }
  const already = await postedAt(ctx.recordPath);
  if (already !== undefined) {
    ctx.log("discord-already-posted", { postedAt: already });
    return { status: "already-posted", postedAt: already };
  }
  const url = webhookUrl(raw);
  let outcome: DiscordOutcome;
  if (url === undefined) {
    outcome = { status: "failed", reason: `${WEBHOOK_ENV} is not an http(s) URL` };
  } else {
    try {
      outcome = await send(url, short, ctx);
    } catch (error) {
      outcome = { status: "failed", reason: errorMessage(error) };
    }
  }
  ctx.log(outcome.status === "posted" ? "discord-posted" : "discord-failed", { ...outcome });
  return outcome;
}

/**
 * Write the Morning Report of `night` from `facts`: `<night>.md` and
 * `<night>.html` in `options.dir` (default `morning`), and the short version
 * to Discord when DISCORD_WEBHOOK_URL is set. Returns the texts written, the
 * paths and what Discord said. A failed post does not fail the report.
 */
export async function writeMorningReport(
  night: string,
  facts: NightFacts,
  options: ReportOptions = {},
): Promise<MorningReport> {
  requireNight(night);
  if (facts.night !== night) {
    throw new RangeError(`the facts are for the night of ${facts.night}, not ${night}`);
  }
  const env = options.env ?? process.env;
  const log = clerkLogger(night, options.log ?? logLine);
  const renderer = rendererFor(env);
  const timeZone = timeZoneFrom(env);
  const model = options.model === undefined ? voiceModelFor(env) : options.model;
  // Read with the other settings, before anything is written, so a bad CREW_CONNECT_RETRIES stops the report at once.
  const connectRetry = options.connectRetry ?? connectRetryPolicyFromEnv(env, options.log ?? logLine);
  const rendered = renderer.render(facts, { timeZone });
  const report = model === null ? rendered : await applyVoice(rendered, facts, { model, log, timeZone });
  const dir = options.dir ?? DEFAULT_REPORT_DIR;
  const paths = reportPaths(dir, night);
  await mkdir(dir, { recursive: true });
  await writeAtomic(paths.markdown, report.markdown);
  await writeAtomic(paths.html, report.html);
  log("report-written", { style: renderer.name, timeZone, markdown: paths.markdown, html: paths.html });
  const discord = await postToDiscord(report.short, {
    env,
    fetch: options.fetch ?? fetch,
    log,
    recordPath: paths.discord,
    connectRetry,
  });
  return { ...report, night, style: renderer.name, timeZone, paths, discord };
}

/** The night `--night` names, else the UTC date of `at`. Unknown arguments and a night that is not a date throw. */
export function nightFromArgs(args: readonly string[], at: string = now()): string {
  const { values } = parseArgs({
    args: [...args],
    options: { night: { type: "string" } },
    strict: true,
    allowPositionals: false,
  });
  return requireNight(values.night ?? at.slice(0, 10));
}

export type ScriptOptions = Omit<ReportOptions, "dir"> & {
  /** Where the crew's folders are. Default the current directory. */
  root?: string;
  at?: string;
};

/** What `node crew/clerk/report.ts [--night YYYY-MM-DD]` does: gather the night's facts and write its report. */
export async function runReportScript(args: readonly string[], options: ScriptOptions = {}): Promise<MorningReport> {
  const night = nightFromArgs(args, options.at);
  const root = options.root ?? process.cwd();
  const facts = await gatherFacts(night, factDirs(root), nightAtMsFromEnv(options.env ?? process.env));
  return writeMorningReport(night, facts, {
    dir: join(root, DEFAULT_REPORT_DIR),
    env: options.env,
    fetch: options.fetch,
    model: options.model,
    log: options.log,
    connectRetry: options.connectRetry,
  });
}

async function main(): Promise<void> {
  try {
    const report = await runReportScript(process.argv.slice(2));
    logLine({
      at: new Date().toISOString(),
      actor: CLERK_ACTOR,
      night: report.night,
      event: "report-done",
      markdown: report.paths.markdown,
      html: report.paths.html,
      discord: report.discord.status,
    });
  } catch (error) {
    logLine({ at: new Date().toISOString(), actor: CLERK_ACTOR, event: "report-failed", error: errorMessage(error) });
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
