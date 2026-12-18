// The Coroner's explanation: an Omega agent turns one manifest decision into
// two plain-English sentences for the engineer reading the manifest in the
// morning. The rules (rules.ts) have already decided the class; the agent is
// given their reasons and the evidence and told it cannot change the class.
// An answer that is empty, too long, or names another class is replaced by two
// sentences built from the rules' own reasons, so the model can never move an
// order to a different class, not even in prose.
//
// Keyless runs use a scripted model from `@future-agi/omega-core/testing` that
// writes those same rule-based sentences. Setting `OMEGA_LIVE_MODEL` switches
// to a real model, capped at `CORONER_MAX_MODEL_CALLS` calls.

import {
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec,
  type ContentPart,
  type Message,
  type ModelProvider,
  type ModelRequest,
} from "@future-agi/omega-core";
import { liveOrScripted, type TestingEnv } from "@future-agi/omega-core/testing";
import { isRecord } from "../../services/kit/http.ts";
import { readInteger } from "../../services/kit/service.ts";
import type { ManifestDecision } from "./manifest.ts";
import { CORONER_CLASSES, isCoronerClass, type CoronerClass } from "./rules.ts";

export const CORONER_AGENT_ID = "coroner";

/** The id of the keyless scripted model. */
export const SCRIPTED_MODEL_ID = "coroner-scripted";

/** Caps the model calls one process makes for explanations. */
export const MAX_MODEL_CALLS_ENV = "CORONER_MAX_MODEL_CALLS";

export const DEFAULT_MAX_MODEL_CALLS = 200;

/** A longer answer is not two sentences, and is replaced. */
export const MAX_EXPLANATION_LENGTH = 800;

/** Opens the decision's JSON in the prompt. */
export const DECISION_MARKER = "Decision (JSON):";

export const CORONER_INSTRUCTIONS = [
  "You are the Coroner of AFTERLIFE, the night crew that looks after an order shop.",
  "Fixed rules have already classified a stuck order from independent evidence. You never decide or change a class.",
  "Explain the decision in exactly two plain-English sentences for a tired engineer: what the evidence shows, and what happens next.",
  "Use only the reasons and evidence you are given. Do not invent ids, amounts or events, and do not name any other class.",
].join(" ");

const WHAT_HAPPENS: Readonly<Record<CoronerClass, (orderId: string) => string>> = {
  RESUME: (orderId) =>
    `Order ${orderId} was charged exactly once, so the Resurrector resumes it after the charge and runs only the steps that remain.`,
  SAFE_EXECUTE: (orderId) =>
    `Order ${orderId} was never charged, so the Resurrector can run it again from the start with a fresh idempotency key.`,
  WAIT_RECHECK: (orderId) =>
    `The payments list API could not be read for order ${orderId} and the lagging search API found nothing, which does not prove it was never charged, so it is checked again on the next sweep.`,
  RECONCILE: (orderId) =>
    `Order ${orderId} was charged more than once, so refunding the extra charges is proposed for a human to approve in the morning.`,
  QUARANTINE: (orderId) =>
    `The evidence for order ${orderId} is missing, contradictory or unreachable, so the crew leaves it alone and lists it under "Needs you".`,
};

const UNREADABLE_DECISION =
  "The Coroner's rules classified this order from its evidence. The class stands as the rules set it.";

/** Two sentences built from the decision alone: what the class means for the order, and the deciding reason. */
export function fallbackExplanation(decision: ManifestDecision): string {
  const reason = decision.reasons[0];
  const evidence = reason === undefined ? "No rule reason was recorded." : `Deciding evidence: ${reason}.`;
  return `${WHAT_HAPPENS[decision.class](decision.orderId)} ${evidence}`;
}

/** What the agent is asked: the task, the fixed class, and the decision as JSON after DECISION_MARKER. */
export function explanationPrompt(decision: ManifestDecision): string {
  return [
    "Explain this Recovery Manifest decision in exactly two plain-English sentences.",
    `The rules classified order ${decision.orderId} as ${decision.class}. You cannot change that class and must not suggest another.`,
    "Use only the reasons and evidence below.",
    DECISION_MARKER,
    JSON.stringify(decision),
  ].join("\n");
}

/** The decision in a prompt written by explanationPrompt, or undefined when there is none. */
export function decisionFromPrompt(text: string): ManifestDecision | undefined {
  const start = text.indexOf(DECISION_MARKER);
  const end = text.lastIndexOf("}");
  if (start === -1 || end < start) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(text.slice(start + DECISION_MARKER.length, end + 1));
    return isDecision(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isDecision(value: unknown): value is ManifestDecision {
  return (
    isRecord(value) &&
    typeof value.orderId === "string" &&
    isCoronerClass(value.class) &&
    Array.isArray(value.reasons) &&
    value.reasons.every((reason) => typeof reason === "string")
  );
}

function textOf(content: string | ContentPart[]): string {
  return typeof content === "string"
    ? content
    : content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** The text of the last user message, or "" when there is none. */
export function lastUserText(messages: readonly Message[]): string {
  const user = messages.findLast((message) => message.role === "user");
  return user === undefined ? "" : textOf(user.content);
}

/** The keyless model's answer: the rule-based sentences for the decision in the prompt. */
export function scriptedExplanation(request: ModelRequest): string {
  const decision = decisionFromPrompt(lastUserText(request.messages));
  return decision === undefined ? UNREADABLE_DECISION : fallbackExplanation(decision);
}

/** Whether `text` names a class other than `own`. */
export function namesOtherClass(text: string, own: CoronerClass): boolean {
  return CORONER_CLASSES.some((name) => name !== own && new RegExp(String.raw`\b${name}\b`).test(text));
}

/** The model's answer on one line, or undefined when it is empty, too long or names another class. */
export function acceptExplanation(answer: string, own: CoronerClass): string | undefined {
  const text = answer.replaceAll(/\s+/g, " ").trim();
  if (text === "" || text.length > MAX_EXPLANATION_LENGTH || namesOtherClass(text, own)) {
    return undefined;
  }
  return text;
}

/**
 * The model the Coroner explains with: the scripted one, or the real model
 * `OMEGA_LIVE_MODEL` names. Either way at most `CORONER_MAX_MODEL_CALLS`
 * (default 200) calls are made; past that, explaining throws.
 */
export function coronerModel(env: TestingEnv = process.env): ModelProvider {
  const maxCalls = readInteger(env, MAX_MODEL_CALLS_ENV, DEFAULT_MAX_MODEL_CALLS);
  if (maxCalls === 0) {
    throw new RangeError(`${MAX_MODEL_CALLS_ENV} must be at least 1`);
  }
  return liveOrScripted({
    env,
    maxCalls,
    label: CORONER_AGENT_ID,
    scripted: { id: SCRIPTED_MODEL_ID, turns: Array.from({ length: maxCalls }, () => scriptedExplanation) },
  });
}

/** The Coroner as an Omega agent on `modelId`, with no tools: it can only write. */
export function coronerAgent(modelId: string): AgentSpec {
  return { id: CORONER_AGENT_ID, name: "Coroner", instructions: CORONER_INSTRUCTIONS, model: modelId, tools: [] };
}

/**
 * Ask the Coroner agent on `model` to explain `decision` in two plain-English
 * sentences. An answer that is empty, too long or names another class is
 * replaced by fallbackExplanation. A model call that fails rejects.
 */
export async function explain(decision: ManifestDecision, model: ModelProvider): Promise<string> {
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    autoTracing: false,
    modelRetry: false,
  });
  const output = await runtime.run(
    coronerAgent(model.id),
    { input: explanationPrompt(decision) },
    { actionFollowThrough: false },
  );
  return acceptExplanation(textOf(output.content), decision.class) ?? fallbackExplanation(decision);
}
