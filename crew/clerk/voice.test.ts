import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OmegaFinalResponseRequiredError, type ModelRequest } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import { lastUserText } from "../coroner/explain.ts";
import { logLine, type LogEntry } from "../surgeon/support.ts";
import { coroner } from "./renderers/coroner.ts";
import { FIXTURE_NIGHT, fixtureFacts } from "./testing.ts";
import {
  CLERK_AGENT_ID,
  CLERK_INSTRUCTIONS,
  MAX_MODEL_CALLS_ENV,
  NOTHING_ANSWERED,
  SCRIPTED_MODEL_ID,
  TEXT_END,
  TEXT_START,
  applyVoice,
  clerkAgent,
  clerkLogger,
  clerkModel,
  failureReason,
  headingsOf,
  isEmptyAnswer,
  rejectionOf,
  scriptedVoice,
  textFromPrompt,
  voicePrompt,
} from "./voice.ts";

const facts = fixtureFacts();
const rendered = coroner.render(facts);

function capture(): { entries: LogEntry[]; log: ReturnType<typeof clerkLogger> } {
  const entries: LogEntry[] = [];
  return { entries, log: clerkLogger(FIXTURE_NIGHT, (entry) => entries.push(entry)) };
}

/** The text the model was asked to rewrite. */
function askedText(request: ModelRequest): string {
  return textFromPrompt(lastUserText(request.messages)) ?? "";
}

describe("applyVoice", () => {
  it("hands the renderer's text back word for word with the keyless scripted model", async () => {
    const { entries, log } = capture();
    const model = clerkModel({});
    assert.equal(model.id, SCRIPTED_MODEL_ID);
    const voiced = await applyVoice(rendered, facts, { model, log });
    assert.deepEqual(voiced, rendered);
    assert.deepEqual(
      entries.map((entry) => [entry.event, entry.part]),
      [
        ["voice-used", "markdown"],
        ["voice-used", "short"],
      ],
    );
  });

  it("uses a rewrite whose numbers all come from the facts, and keeps the page as the renderer wrote it", async () => {
    const { log } = capture();
    const model = functionModel({
      respond: (request) => {
        const text = askedText(request);
        return text.startsWith("# ")
          ? text.replace("Filed by the Night Clerk", "Signed, sealed and filed by the Night Clerk")
          : "Night of 2026-12-18: 2 outages, 8 things went wrong, and the bill came to $0.67.";
      },
    });
    const voiced = await applyVoice(rendered, facts, { model, log });
    assert.ok(voiced.markdown.includes("Signed, sealed and filed by the Night Clerk"));
    assert.ok(voiced.markdown.endsWith(".\n"));
    assert.equal(voiced.short, "Night of 2026-12-18: 2 outages, 8 things went wrong, and the bill came to $0.67.");
    assert.equal(voiced.html, rendered.html);
    assert.equal(model.calls, 2);
    const [request] = model.requests;
    assert.ok(request !== undefined);
    assert.equal(request.agent.id, CLERK_AGENT_ID);
    assert.equal(request.agent.instructions, CLERK_INSTRUCTIONS);
  });

  it("keeps the renderer's text when the model invents a number, and logs why in one JSON line", async () => {
    const lines: string[] = [];
    const log = clerkLogger(FIXTURE_NIGHT, (entry) => logLine(entry, (text) => lines.push(text)));
    const model = functionModel({ respond: () => "# Coroner's report\n\n4242 orders came back from the dead." });
    const voiced = await applyVoice(rendered, facts, { model, log });
    assert.deepEqual(voiced, rendered);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.ok(line.endsWith("\n") && !line.slice(0, -1).includes("\n"), line);
      const entry = JSON.parse(line) as LogEntry;
      assert.equal(entry.actor, "clerk");
      assert.equal(entry.night, FIXTURE_NIGHT);
      assert.equal(entry.event, "voice-kept-renderer-text");
      assert.equal(entry.reason, "numbers not in the facts: 4242");
    }
  });

  it("keeps the Markdown when the rewrite drops or renames a heading", async () => {
    const { entries, log } = capture();
    const model = functionModel({ respond: (request) => askedText(request).replace("## The bill", "## Invoice") });
    const voiced = await applyVoice(rendered, facts, { model, log });
    assert.equal(voiced.markdown, rendered.markdown);
    assert.equal(voiced.short, rendered.short);
    assert.deepEqual(entries[0], { ...entries[0], event: "voice-kept-renderer-text", part: "markdown", reason: "the headings changed" });
    assert.equal(entries[1]?.event, "voice-used");
  });

  it("keeps the renderer's text when the model says nothing, says too much or fails", async () => {
    const cases: [ReturnType<typeof functionModel>, RegExp][] = [
      [functionModel({ respond: () => "   " }), /^the model answered nothing$/],
      [functionModel({ respond: () => new Error("model down") }), /^the model call failed: /],
    ];
    for (const [model, reason] of cases) {
      const { entries, log } = capture();
      assert.deepEqual(await applyVoice(rendered, facts, { model, log }), rendered);
      assert.equal(entries.length, 2);
      for (const entry of entries) {
        assert.match(String(entry.reason), reason);
      }
    }
    const { entries, log } = capture();
    const long = functionModel({ respond: () => "a".repeat(2001) });
    assert.deepEqual(await applyVoice(rendered, facts, { model: long, log }), rendered);
    assert.deepEqual(
      entries.map((entry) => entry.reason),
      ["the headings changed", "longer than one Discord message"],
    );
  });

  it("reads the facts' times in the report's zone when it checks a rewrite", async () => {
    const short = "The night opened at 05:25 IST.";
    const model = functionModel({ respond: (request) => (askedText(request).startsWith("# ") ? askedText(request) : short) });
    const kolkata = capture();
    const voiced = await applyVoice(rendered, facts, { model, log: kolkata.log, timeZone: "Asia/Kolkata" });
    assert.equal(voiced.short, short);
    const utc = capture();
    assert.equal((await applyVoice(rendered, facts, { model, log: utc.log })).short, rendered.short);
    assert.match(String(utc.entries[1]?.reason), /^numbers not in the facts: (?:05, )?25$/);
  });

  it("stops at CLERK_MAX_MODEL_CALLS calls and keeps the renderer's text past them", async () => {
    const { entries, log } = capture();
    const voiced = await applyVoice(rendered, facts, { model: clerkModel({ [MAX_MODEL_CALLS_ENV]: "1" }), log });
    assert.deepEqual(voiced, rendered);
    assert.deepEqual(
      entries.map((entry) => entry.event),
      ["voice-used", "voice-kept-renderer-text"],
    );
    assert.throws(() => clerkModel({ [MAX_MODEL_CALLS_ENV]: "0" }), /must be at least 1/);
    assert.throws(() => clerkModel({ [MAX_MODEL_CALLS_ENV]: "-1" }), RangeError);
  });
});

describe("the voice's prompt", () => {
  it("round-trips the text to rewrite, even an empty one", () => {
    for (const text of [rendered.markdown, rendered.short, "", `odd\n${TEXT_END} inside`]) {
      assert.equal(textFromPrompt(voicePrompt("markdown", text)), text);
      assert.equal(textFromPrompt(voicePrompt("short", text)), text);
    }
    assert.match(voicePrompt("markdown", "x"), /Keep every heading/);
    assert.match(voicePrompt("short", "x"), /Keep it short/);
  });

  it("finds no text where there is none", () => {
    assert.equal(textFromPrompt("hello"), undefined);
    assert.equal(textFromPrompt(`${TEXT_START}\nno end`), undefined);
    assert.equal(scriptedVoice({ messages: [{ role: "user", content: "hello" }] } as unknown as ModelRequest), "");
  });

  it("asks a tool-less Night Clerk to keep every number", () => {
    assert.deepEqual(clerkAgent("m"), {
      id: CLERK_AGENT_ID,
      name: "Night Clerk",
      instructions: CLERK_INSTRUCTIONS,
      model: "m",
      tools: [],
    });
    assert.match(CLERK_INSTRUCTIONS, /Never add, drop, round or change a number/);
  });
});

describe("failureReason", () => {
  it("says the model answered nothing when Omega rejects an empty answer", () => {
    const empty = new OmegaFinalResponseRequiredError("empty_response", 1);
    assert.equal(isEmptyAnswer(empty), true);
    assert.equal(failureReason(empty), NOTHING_ANSWERED);
    assert.equal(failureReason(new Error("The model returned no user-visible content during turn 2.")), NOTHING_ANSWERED);
  });

  it("says the call failed, and why, for any other failure", () => {
    const toolCall = new OmegaFinalResponseRequiredError("tool_call_during_finalization", 3);
    assert.equal(isEmptyAnswer(toolCall), false);
    assert.equal(failureReason(toolCall), `the model call failed: ${toolCall.message}`);
    assert.equal(failureReason(new Error("model down")), "the model call failed: model down");
    assert.equal(failureReason("lost"), "the model call failed: lost");
  });
});

describe("rejectionOf", () => {
  it("accepts a rewrite that keeps the facts' numbers and the headings", () => {
    assert.equal(rejectionOf("markdown", rendered.markdown, `  ${rendered.markdown}  `, facts), undefined);
    assert.equal(rejectionOf("short", rendered.short, "2 outages; 1 worker dead.", facts), undefined);
  });

  it("names the invented numbers", () => {
    assert.equal(rejectionOf("short", rendered.short, "13 outages and 2.5 deaths", facts), "numbers not in the facts: 13, 2.5");
  });

  it("reads the headings in order", () => {
    assert.deepEqual(headingsOf("# A\ntext\n## B \n#nope\n### C"), ["# A", "## B", "### C"]);
  });
});
