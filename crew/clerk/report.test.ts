import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIVE_ENV_VARS, functionModel } from "@future-agi/omega-core/testing";
import type { LogEntry } from "../surgeon/support.ts";
import { coroner } from "./renderers/coroner.ts";
import {
  discordContent,
  nightFromArgs,
  reportPaths,
  runReportScript,
  voiceModelFor,
  WEBHOOK_LOG_PATH,
  webhookUrl,
  writeMorningReport,
  type Fetch,
} from "./report.ts";
import { FIXTURE_NIGHT, fixtureFacts, writeFixtureNight } from "./testing.ts";
import { SCRIPTED_MODEL_ID } from "./voice.ts";

const SCRIPT = join(import.meta.dirname, "report.ts");
const SECRET = "secret-token";

type Received = { method: string | undefined; url: string | undefined; contentType: string | undefined; body: unknown };

type Webhook = { url: string; received: Received[]; status: number; close: () => Promise<void> };

/** A local stand-in for a Discord webhook: records every request and answers `status`. */
async function startWebhook(status: number): Promise<Webhook> {
  const hook: Webhook = { url: "", received: [], status, close: async () => {} };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      hook.received.push({
        method: req.method,
        url: req.url,
        contentType: req.headers["content-type"],
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
      });
      res.writeHead(hook.status);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  hook.url = `http://127.0.0.1:${address.port}/api/webhooks/1/${SECRET}`;
  hook.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return hook;
}

/** The JSON log lines a script printed, skipping anything else on stdout. */
function jsonLines(stdout: string): LogEntry[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as LogEntry);
}

/** The environment of a keyless run: no live model, no webhook, no style or voice settings. */
function keylessEnv(): NodeJS.ProcessEnv {
  const drop = new Set([
    ...LIVE_ENV_VARS,
    "DISCORD_WEBHOOK_URL",
    "MORNING_REPORT_STYLE",
    "MORNING_REPORT_TZ",
    "MORNING_REPORT_VOICE",
    "CLERK_MAX_MODEL_CALLS",
    "NODE_TEST_CONTEXT",
  ]);
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !drop.has(name)));
}

describe("writeMorningReport", () => {
  const facts = fixtureFacts();
  const expected = coroner.render(facts);
  let root: string;
  let dir: string;
  let entries: LogEntry[];
  const log = (entry: LogEntry): void => {
    entries.push(entry);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-clerk-report-"));
    dir = join(root, "morning");
    entries = [];
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("writes the Markdown and the page, through temp files, and posts nothing without a webhook", async () => {
    const report = await writeMorningReport(FIXTURE_NIGHT, facts, { dir, env: {}, model: null, log });
    assert.equal(readFileSync(join(dir, "2026-12-18.md"), "utf8"), expected.markdown);
    assert.equal(readFileSync(join(dir, "2026-12-18.html"), "utf8"), expected.html);
    assert.deepEqual(readdirSync(dir).sort(), ["2026-12-18.html", "2026-12-18.md"]);
    assert.equal(report.style, "coroner");
    assert.equal(report.timeZone, "UTC");
    assert.equal(report.short, expected.short);
    assert.deepEqual(report.paths, reportPaths(dir, FIXTURE_NIGHT));
    assert.deepEqual(report.discord, { status: "not-configured" });
    assert.deepEqual(
      entries.map((entry) => [entry.actor, entry.night, entry.event]),
      [["clerk", FIXTURE_NIGHT, "report-written"]],
    );
  });

  it("runs the voice with the keyless model by default, and not with MORNING_REPORT_VOICE=off", async () => {
    const voiced = await writeMorningReport(FIXTURE_NIGHT, facts, { dir, env: {}, log });
    assert.equal(voiced.markdown, expected.markdown);
    assert.deepEqual(
      entries.map((entry) => entry.event),
      ["voice-used", "voice-used", "report-written"],
    );
    entries = [];
    await writeMorningReport(FIXTURE_NIGHT, facts, { dir, env: { MORNING_REPORT_VOICE: "off" }, log });
    assert.deepEqual(
      entries.map((entry) => entry.event),
      ["report-written"],
    );
  });

  it("shows every time in MORNING_REPORT_TZ, and the voice checks its numbers in that zone", async () => {
    const env = { MORNING_REPORT_TZ: "Asia/Kolkata" };
    const report = await writeMorningReport(FIXTURE_NIGHT, facts, { dir, env, log });
    assert.equal(report.timeZone, "Asia/Kolkata");
    const markdown = readFileSync(report.paths.markdown, "utf8");
    assert.equal(markdown, coroner.render(facts, { timeZone: "Asia/Kolkata" }).markdown);
    assert.ok(markdown.includes("The night opened at 05:25 IST and was pronounced at 12:10 IST."), markdown);
    assert.ok(readFileSync(report.paths.html, "utf8").includes("<strong>06:46 IST outage-generator</strong>"));
    assert.deepEqual(
      entries.map((entry) => entry.event),
      ["voice-used", "voice-used", "report-written"],
    );
    assert.equal(entries.at(-1)?.timeZone, "Asia/Kolkata");
  });

  it("refuses a MORNING_REPORT_TZ that is not a time zone, before writing anything", async () => {
    await assert.rejects(
      writeMorningReport(FIXTURE_NIGHT, facts, { dir, env: { MORNING_REPORT_TZ: "Mars/Olympus_Mons" }, model: null, log }),
      /MORNING_REPORT_TZ must be an IANA time zone such as Asia\/Kolkata, got Mars\/Olympus_Mons/,
    );
    assert.equal(existsSync(dir), false);
  });

  it("keeps the renderer's text when the voice invents a number", async () => {
    const model = functionModel({ respond: () => "4242 ghosts walked in." });
    const report = await writeMorningReport(FIXTURE_NIGHT, facts, { dir, env: {}, model, log });
    assert.equal(readFileSync(report.paths.markdown, "utf8"), expected.markdown);
    assert.equal(report.short, expected.short);
    const kept = entries.filter((entry) => entry.event === "voice-kept-renderer-text");
    assert.deepEqual(
      kept.map((entry) => [entry.part, entry.reason]),
      [
        ["markdown", "numbers not in the facts: 4242"],
        ["short", "numbers not in the facts: 4242"],
      ],
    );
  });

  it("posts the short version to Discord once, and not again for the same night", async () => {
    const hook = await startWebhook(204);
    try {
      const env = { DISCORD_WEBHOOK_URL: hook.url };
      const first = await writeMorningReport(FIXTURE_NIGHT, facts, { dir, env, model: null, fetch: globalThis.fetch, log });
      assert.deepEqual(first.discord, { status: "posted", httpStatus: 204 });
      assert.deepEqual(hook.received, [
        {
          method: "POST",
          url: `/api/webhooks/1/${SECRET}`,
          contentType: "application/json",
          body: { content: expected.short, allowed_mentions: { parse: [] } },
        },
      ]);
      assert.ok(existsSync(join(dir, "2026-12-18.discord.json")));
      const second = await writeMorningReport(FIXTURE_NIGHT, facts, { dir, env, model: null, log });
      assert.equal(second.discord.status, "already-posted");
      assert.equal(hook.received.length, 1);
      assert.deepEqual(
        entries.map((entry) => entry.event),
        ["report-written", "discord-posted", "report-written", "discord-already-posted"],
      );
      assert.doesNotMatch(JSON.stringify(entries), new RegExp(SECRET));
    } finally {
      await hook.close();
    }
  });

  it("records no post Discord refused, so the next report tries again", async () => {
    const hook = await startWebhook(500);
    try {
      const env = { DISCORD_WEBHOOK_URL: hook.url };
      const refused = await writeMorningReport(FIXTURE_NIGHT, facts, { dir, env, model: null, log });
      assert.deepEqual(refused.discord, { status: "failed", reason: "Discord answered 500" });
      assert.equal(existsSync(join(dir, "2026-12-18.discord.json")), false);
      hook.status = 204;
      const accepted = await writeMorningReport(FIXTURE_NIGHT, facts, { dir, env, model: null, log });
      assert.deepEqual(accepted.discord, { status: "posted", httpStatus: 204 });
      assert.equal(hook.received.length, 2);
    } finally {
      await hook.close();
    }
  });

  it("never fails the report for a webhook it cannot reach or a URL that is not one, and never logs the URL", async () => {
    const down: Fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const unreachable = await writeMorningReport(FIXTURE_NIGHT, facts, {
      dir,
      env: { DISCORD_WEBHOOK_URL: `https://discord.invalid/api/webhooks/1/${SECRET}` },
      model: null,
      fetch: down,
      log,
    });
    assert.deepEqual(unreachable.discord, { status: "failed", reason: "fetch failed" });
    for (const raw of [`not a url ${SECRET}`, `ftp://discord.invalid/${SECRET}`]) {
      const report = await writeMorningReport(FIXTURE_NIGHT, facts, {
        dir,
        env: { DISCORD_WEBHOOK_URL: raw },
        model: null,
        fetch: down,
        log,
      });
      assert.deepEqual(report.discord, { status: "failed", reason: "DISCORD_WEBHOOK_URL is not an http(s) URL" });
    }
    assert.ok(existsSync(join(dir, "2026-12-18.md")));
    assert.doesNotMatch(JSON.stringify(entries), new RegExp(SECRET));
  });

  it("posts again when its connect failed, as Discord never got it, and never after a connection lost after sending", async () => {
    const connectFailed = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ETIMEDOUT 162.159.135.232:443"), { code: "ETIMEDOUT", syscall: "connect" }),
    });
    const urls: string[] = [];
    const flaky: Fetch = async (input: unknown): Promise<Response> => {
      urls.push(String(input));
      if (urls.length === 1) {
        throw connectFailed;
      }
      return new Response(null, { status: 204 });
    };
    const retries: LogEntry[] = [];
    const connectRetry = { retries: 3, backoffMs: 1, log: (entry: LogEntry) => retries.push(entry) };
    const env = { DISCORD_WEBHOOK_URL: `https://discord.invalid/api/webhooks/1/${SECRET}` };
    const posted = await writeMorningReport(FIXTURE_NIGHT, facts, { dir, env, model: null, log, fetch: flaky, connectRetry });
    assert.deepEqual(posted.discord, { status: "posted", httpStatus: 204 });
    assert.equal(urls.length, 2);
    assert.deepEqual(
      retries.map((entry) => [entry.event, entry.service, entry.method, entry.path, entry.code]),
      [["connect_retried", "discord", "POST", WEBHOOK_LOG_PATH, "ETIMEDOUT"]],
    );
    assert.doesNotMatch(JSON.stringify([...retries, ...entries]), new RegExp(SECRET), "the webhook's path is never logged");

    rmSync(join(dir, "2026-12-18.discord.json"));
    const reset = new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" }) });
    let tries = 0;
    const lost: Fetch = async () => {
      tries += 1;
      throw reset;
    };
    const failed = await writeMorningReport(FIXTURE_NIGHT, facts, { dir, env, model: null, log, fetch: lost, connectRetry });
    assert.deepEqual(failed.discord, { status: "failed", reason: "fetch failed" });
    assert.equal(tries, 1, "Discord may have posted it, and the post carries no idempotency key");
    assert.equal(retries.length, 1);
  });

  it("refuses facts of another night and a night that is not a date", async () => {
    await assert.rejects(
      writeMorningReport(FIXTURE_NIGHT, facts, { dir, env: { CREW_CONNECT_RETRIES: "lots" }, model: null, log }),
      /CREW_CONNECT_RETRIES must be a non-negative integer/,
      "a bad setting stops the report before it writes anything",
    );
    await assert.rejects(
      writeMorningReport("2026-12-19", facts, { dir, env: {}, model: null, log }),
      /the facts are for the night of 2026-12-18, not 2026-12-19/,
    );
    await assert.rejects(writeMorningReport("tonight", facts, { dir, env: {}, model: null, log }), /night must be YYYY-MM-DD/);
    assert.equal(existsSync(dir), false);
  });
});

describe("report settings", () => {
  it("turns the voice off only when asked, and refuses anything but on or off", () => {
    assert.equal(voiceModelFor({})?.id, SCRIPTED_MODEL_ID);
    assert.equal(voiceModelFor({ MORNING_REPORT_VOICE: " On " })?.id, SCRIPTED_MODEL_ID);
    assert.equal(voiceModelFor({ MORNING_REPORT_VOICE: " OFF " }), null);
    assert.throws(() => voiceModelFor({ MORNING_REPORT_VOICE: "maybe" }), /MORNING_REPORT_VOICE must be "on" or "off"/);
  });

  it("takes only http(s) webhook URLs", () => {
    assert.equal(webhookUrl("https://discord.com/api/webhooks/1/x")?.hostname, "discord.com");
    assert.equal(webhookUrl("http://127.0.0.1:1/x")?.port, "1");
    assert.equal(webhookUrl("ftp://discord.com/x"), undefined);
    assert.equal(webhookUrl("discord"), undefined);
  });

  it("cuts the short version to one Discord message", () => {
    assert.equal(discordContent("short"), "short");
    const cut = discordContent("a".repeat(2500));
    assert.equal(cut.length, 2000);
    assert.ok(cut.endsWith("…"));
    assert.equal(discordContent("a".repeat(2000)).length, 2000);
  });

  it("takes the night from --night, else from the UTC date", () => {
    assert.equal(nightFromArgs([], "2026-12-18T23:59:59.999Z"), "2026-12-18");
    assert.equal(nightFromArgs(["--night", "2026-12-01"]), "2026-12-01");
    assert.equal(nightFromArgs(["--night=2026-12-02"]), "2026-12-02");
    assert.match(nightFromArgs([]), /^\d{4}-\d{2}-\d{2}$/);
    assert.throws(() => nightFromArgs(["--night", "tonight"]), /night must be YYYY-MM-DD/);
    assert.throws(() => nightFromArgs(["--nights", "2026-12-01"]));
    assert.throws(() => nightFromArgs(["2026-12-01"]));
  });
});

describe("node crew/clerk/report.ts", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-clerk-script-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("gathers the night's facts under a folder and writes its report", async () => {
    writeFixtureNight(root);
    const entries: LogEntry[] = [];
    const report = await runReportScript([], {
      root,
      at: "2026-12-18T07:00:00.000Z",
      env: {},
      log: (entry) => entries.push(entry),
    });
    assert.equal(report.night, FIXTURE_NIGHT);
    assert.equal(report.paths.markdown, join(root, "morning", "2026-12-18.md"));
    assert.equal(readFileSync(report.paths.markdown, "utf8"), coroner.render(fixtureFacts()).markdown);
  });

  it("writes a keyless night's report when run as a script, and fails cleanly on a bad night", () => {
    writeFixtureNight(root);
    const run = spawnSync(process.execPath, [SCRIPT, "--night", FIXTURE_NIGHT], {
      cwd: root,
      env: keylessEnv(),
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(join(root, "morning", "2026-12-18.md"), "utf8"), coroner.render(fixtureFacts()).markdown);
    assert.ok(existsSync(join(root, "morning", "2026-12-18.html")));
    const lines = jsonLines(run.stdout);
    assert.deepEqual(lines.at(-1), { ...lines.at(-1), event: "report-done", night: FIXTURE_NIGHT, discord: "not-configured" });

    const bad = spawnSync(process.execPath, [SCRIPT, "--night", "tonight"], {
      cwd: root,
      env: keylessEnv(),
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(bad.status, 1, bad.stderr);
    const failed = jsonLines(bad.stdout).at(-1);
    assert.equal(failed?.event, "report-failed");
    assert.match(String(failed?.error), /night must be YYYY-MM-DD/);
  });
});
