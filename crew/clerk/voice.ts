// The Night Clerk's voice: an optional Omega agent pass that rewrites the
// renderer's Markdown and its short version in the Clerk's voice. The model
// only rewrites; the facts decide what happened. Its answer is used only when
// every number in it appears in the facts (and, for the Markdown, every
// heading is still there, in order); otherwise the renderer's own text is
// kept and one JSON log line says why. The HTML page always keeps the
// renderer's text, where every fact is escaped.
//
// Keyless runs use a scripted model from `@future-agi/omega-core/testing` that
// hands the renderer's text back as it is. Setting `OMEGA_LIVE_MODEL` switches
// to a real model, capped at `CLERK_MAX_MODEL_CALLS` calls.

import {
  OmegaFinalResponseRequiredError,
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec,
  type ContentPart,
  type ModelProvider,
  type ModelRequest,
} from "@future-agi/omega-core";
import { liveOrScripted, type TestingEnv } from "@future-agi/omega-core/testing";
import { errorMessage } from "../../services/kit/http.ts";
import { readInteger } from "../../services/kit/service.ts";
import { lastUserText } from "../coroner/explain.ts";
import { logLine, type Logger } from "../surgeon/support.ts";
import type { NightFacts } from "./facts.ts";
import { unsupportedNumbers } from "./numbers.ts";
import { SHORT_MAX_LENGTH, type RenderedReport } from "./renderers/renderer.ts";
import { DEFAULT_TIME_ZONE } from "./time.ts";

export const CLERK_AGENT_ID = "night-clerk";
/** The name the Clerk's log lines carry. */
export const CLERK_ACTOR = "clerk";
/** The id of the keyless scripted model. */
export const SCRIPTED_MODEL_ID = "night-clerk-scripted";
/** Caps the model calls one process makes for the voice. */
export const MAX_MODEL_CALLS_ENV = "CLERK_MAX_MODEL_CALLS";
export const DEFAULT_MAX_MODEL_CALLS = 20;
/** The text to rewrite sits between these two lines of the prompt. */
export const TEXT_START = "<<<REPORT";
export const TEXT_END = "REPORT>>>";

export const CLERK_INSTRUCTIONS = [
  "You are the Night Clerk of AFTERLIFE, the night crew that looks after an order shop.",
  "You rewrite the morning report in the voice of a coroner's report: short, honest and a little bit funny.",
  "Keep every fact. Never add, drop, round or change a number, an id, a name or a time, and write every number in digits exactly as given.",
  "Keep every Markdown heading, word for word and in order. Never hide or soften a failure. Answer with the rewritten text only.",
].join(" ");

export type VoicePart = "markdown" | "short";

/** Logs one event of the Clerk as one JSON object on one line. */
export type ClerkLog = (event: string, detail?: Record<string, unknown>) => void;

/** Why the renderer's text is kept when the model gave no text. */
export const NOTHING_ANSWERED = "the model answered nothing";
/** How Omega words its rejection of a run whose model answered with no text. */
const EMPTY_ANSWER_MESSAGE = /no user-visible content/i;

export type VoiceOptions = {
  model: ModelProvider;
  log: ClerkLog;
  /** The zone the report shows its times in; the number check reads the facts' times there too. Default UTC. */
  timeZone?: string;
};

/** The Clerk's log for `night`: `{ at, actor: "clerk", night, event, ...detail }` through `logger`. */
export function clerkLogger(night: string, logger: Logger = logLine): ClerkLog {
  return (event, detail = {}) => logger({ at: new Date().toISOString(), actor: CLERK_ACTOR, night, event, ...detail });
}

/** What the agent is asked: rewrite `text`, which sits between TEXT_START and TEXT_END. */
export function voicePrompt(part: VoicePart, text: string): string {
  const what = part === "markdown" ? "this Markdown report" : "this short chat message";
  const keep = part === "markdown" ? "Keep every heading, word for word and in order." : "Keep it short.";
  return [
    `Rewrite ${what} in your voice.`,
    "Every number must stay exactly as written, and add no number that is not already in it.",
    keep,
    TEXT_START,
    text,
    TEXT_END,
  ].join("\n");
}

/** The text a prompt from voicePrompt asks to rewrite, or undefined when there is none. */
export function textFromPrompt(prompt: string): string | undefined {
  const open = `${TEXT_START}\n`;
  const start = prompt.indexOf(open);
  const end = prompt.lastIndexOf(`\n${TEXT_END}`);
  if (start === -1 || end < start + open.length - 1) {
    return undefined;
  }
  return prompt.slice(start + open.length, Math.max(end, start + open.length));
}

/** The keyless model's answer: the text it was asked to rewrite, unchanged. */
export function scriptedVoice(request: ModelRequest): string {
  return textFromPrompt(lastUserText(request.messages)) ?? "";
}

/**
 * The model the Clerk writes with: the scripted one, or the real model
 * `OMEGA_LIVE_MODEL` names. Either way at most `CLERK_MAX_MODEL_CALLS`
 * (default 20) calls are made; past that, a call fails and the renderer's
 * text is kept.
 */
export function clerkModel(env: TestingEnv = process.env): ModelProvider {
  const maxCalls = readInteger(env, MAX_MODEL_CALLS_ENV, DEFAULT_MAX_MODEL_CALLS);
  if (maxCalls === 0) {
    throw new RangeError(`${MAX_MODEL_CALLS_ENV} must be at least 1`);
  }
  return liveOrScripted({
    env,
    maxCalls,
    label: CLERK_AGENT_ID,
    scripted: { id: SCRIPTED_MODEL_ID, turns: Array.from({ length: maxCalls }, () => scriptedVoice) },
  });
}

/** The Night Clerk as an Omega agent on `modelId`, with no tools: it can only write. */
export function clerkAgent(modelId: string): AgentSpec {
  return { id: CLERK_AGENT_ID, name: "Night Clerk", instructions: CLERK_INSTRUCTIONS, model: modelId, tools: [] };
}

function textOf(content: string | ContentPart[]): string {
  return typeof content === "string"
    ? content
    : content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

async function askModel(model: ModelProvider, part: VoicePart, text: string): Promise<string> {
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    autoTracing: false,
    modelRetry: false,
  });
  const output = await runtime.run(clerkAgent(model.id), { input: voicePrompt(part, text) }, { actionFollowThrough: false });
  return textOf(output.content);
}

/** The Markdown headings of `markdown`, in order. */
export function headingsOf(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .filter((line) => /^#{1,6} /.test(line))
    .map((line) => line.trim());
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * Whether a failed model call means the model answered with no text. Omega
 * does not hand an empty answer back: it asks once more, then rejects with an
 * OmegaFinalResponseRequiredError whose reason is `empty_response`.
 */
export function isEmptyAnswer(error: unknown): boolean {
  if (error instanceof OmegaFinalResponseRequiredError) {
    return error.reason === "empty_response";
  }
  return EMPTY_ANSWER_MESSAGE.test(errorMessage(error));
}

/** Why the model call failed, as the log line says it. */
export function failureReason(error: unknown): string {
  return isEmptyAnswer(error) ? NOTHING_ANSWERED : `the model call failed: ${errorMessage(error)}`;
}

/**
 * Why the model's `answer` for `part` cannot replace `original`, or undefined
 * when it can. The facts' times are read in `timeZone` (default UTC), the zone
 * the report shows them in.
 */
export function rejectionOf(
  part: VoicePart,
  original: string,
  answer: string,
  facts: NightFacts,
  timeZone: string = DEFAULT_TIME_ZONE,
): string | undefined {
  const text = answer.trim();
  if (text === "") {
    return NOTHING_ANSWERED;
  }
  const invented = unsupportedNumbers(text, facts, timeZone);
  if (invented.length > 0) {
    return `numbers not in the facts: ${invented.join(", ")}`;
  }
  if (part === "markdown" && !sameList(headingsOf(original), headingsOf(text))) {
    return "the headings changed";
  }
  if (part === "short" && text.length > SHORT_MAX_LENGTH) {
    return "longer than one Discord message";
  }
  return undefined;
}

async function voicePart(part: VoicePart, original: string, facts: NightFacts, options: VoiceOptions): Promise<string> {
  let answer: string;
  try {
    answer = await askModel(options.model, part, original);
  } catch (error) {
    options.log("voice-kept-renderer-text", { part, reason: failureReason(error) });
    return original;
  }
  const reason = rejectionOf(part, original, answer, facts, options.timeZone);
  if (reason !== undefined) {
    options.log("voice-kept-renderer-text", { part, reason });
    return original;
  }
  options.log("voice-used", { part, model: options.model.id });
  const text = answer.trim();
  return part === "markdown" ? `${text}\n` : text;
}

/** The report with its Markdown and short version rewritten in the Clerk's voice, where the rewrite keeps to the facts. */
export async function applyVoice(report: RenderedReport, facts: NightFacts, options: VoiceOptions): Promise<RenderedReport> {
  const markdown = await voicePart("markdown", report.markdown, facts, options);
  const short = await voicePart("short", report.short, facts, options);
  return { markdown, html: report.html, short };
}
