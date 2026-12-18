import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Message, ModelRequest } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import {
  CORONER_AGENT_ID,
  CORONER_INSTRUCTIONS,
  DECISION_MARKER,
  MAX_EXPLANATION_LENGTH,
  MAX_MODEL_CALLS_ENV,
  SCRIPTED_MODEL_ID,
  acceptExplanation,
  coronerAgent,
  coronerModel,
  decisionFromPrompt,
  explain,
  explanationPrompt,
  fallbackExplanation,
  lastUserText,
  namesOtherClass,
  scriptedExplanation,
} from "./explain.ts";
import type { ManifestDecision } from "./manifest.ts";
import { CORONER_CLASSES } from "./rules.ts";

const DECISION: ManifestDecision = {
  orderId: "ord_1",
  class: "RESUME",
  reasons: [
    "the consistent list API confirms exactly one charge for the order: ch_1, $49.99 from cus_ada, matching the order",
    "stock reservation res_1 is live",
  ],
  confirmedSteps: { reserve: ["res_1"], charge: ["ch_1"] },
  evidence: [
    {
      system: "payments",
      source: "payments list API (GET /charges?order_id=)",
      reachable: true,
      consistent: true,
      records: ["ch_1 succeeded $49.99 from cus_ada, for ord_1, at 2026-12-18T01:00:00.000Z"],
    },
  ],
};

function requestWith(messages: Message[]): ModelRequest {
  return { messages } as unknown as ModelRequest;
}

describe("explain", () => {
  it("asks the Coroner agent, showing it the reasons and evidence and that it cannot change the class", async () => {
    const model = functionModel({
      id: "test-model",
      respond: () => "  Order ord_1 was charged once.\n  It resumes after the charge.  ",
    });

    const text = await explain(DECISION, model);

    assert.equal(text, "Order ord_1 was charged once. It resumes after the charge.");
    assert.equal(model.calls, 1);
    const [request] = model.requests;
    assert.ok(request !== undefined);
    assert.equal(request.agent.id, CORONER_AGENT_ID);
    assert.equal(request.agent.instructions, CORONER_INSTRUCTIONS);
    const prompt = lastUserText(request.messages);
    assert.match(prompt, /rules classified order ord_1 as RESUME\. You cannot change that class/);
    assert.ok(prompt.includes(DECISION_MARKER));
    assert.deepEqual(decisionFromPrompt(prompt), DECISION);
  });

  it("replaces an answer that names another class with the rule-based one", async () => {
    const model = functionModel({ respond: () => "This should really be SAFE_EXECUTE. Start it over." });
    assert.equal(await explain(DECISION, model), fallbackExplanation(DECISION));
  });

  it("writes the rule-based sentences with the keyless scripted model", async () => {
    const model = coronerModel({});
    assert.equal(model.id, SCRIPTED_MODEL_ID);
    assert.equal(await explain(DECISION, model), fallbackExplanation(DECISION));
    const quarantined: ManifestDecision = { ...DECISION, orderId: "ord_2", class: "QUARANTINE", reasons: ["x unreachable"] };
    assert.equal(await explain(quarantined, model), fallbackExplanation(quarantined));
  });

  it("rejects when the model fails, so the caller can fall back", async () => {
    const model = functionModel({ respond: () => new Error("model down") });
    await assert.rejects(explain(DECISION, model));
  });

  it("stops at CORONER_MAX_MODEL_CALLS calls", async () => {
    const model = coronerModel({ [MAX_MODEL_CALLS_ENV]: "1" });
    assert.equal(await explain(DECISION, model), fallbackExplanation(DECISION));
    await assert.rejects(explain(DECISION, model));
  });
});

describe("coronerModel", () => {
  it("refuses a call cap that is not a positive whole number", () => {
    assert.throws(() => coronerModel({ [MAX_MODEL_CALLS_ENV]: "0" }), /must be at least 1/);
    assert.throws(() => coronerModel({ [MAX_MODEL_CALLS_ENV]: "-2" }), RangeError);
  });
});

describe("coronerAgent", () => {
  it("is the Coroner on the given model, with no tools", () => {
    assert.deepEqual(coronerAgent("m"), {
      id: CORONER_AGENT_ID,
      name: "Coroner",
      instructions: CORONER_INSTRUCTIONS,
      model: "m",
      tools: [],
    });
    assert.match(CORONER_INSTRUCTIONS, /never decide or change a class/);
  });
});

describe("fallbackExplanation", () => {
  it("says what the class means for the order, then the deciding reason, for every class", () => {
    for (const name of CORONER_CLASSES) {
      const text = fallbackExplanation({ ...DECISION, class: name });
      assert.ok(text.includes("ord_1"), text);
      assert.ok(text.endsWith(`Deciding evidence: ${DECISION.reasons[0]}.`), text);
      assert.equal(namesOtherClass(text, name), false, text);
      assert.equal(acceptExplanation(text, name), text);
    }
  });

  it("says so when no reason was recorded", () => {
    assert.match(fallbackExplanation({ ...DECISION, reasons: [] }), /No rule reason was recorded\.$/);
  });
});

describe("acceptExplanation", () => {
  it("puts an answer on one line", () => {
    assert.equal(acceptExplanation(" One.\n\nTwo. ", "RESUME"), "One. Two.");
  });

  it("refuses an empty, over-long or class-changing answer", () => {
    assert.equal(acceptExplanation(" \n ", "RESUME"), undefined);
    assert.equal(acceptExplanation("a".repeat(MAX_EXPLANATION_LENGTH + 1), "RESUME"), undefined);
    assert.equal(acceptExplanation("a".repeat(MAX_EXPLANATION_LENGTH), "RESUME")?.length, MAX_EXPLANATION_LENGTH);
    assert.equal(acceptExplanation("Better as QUARANTINE.", "RESUME"), undefined);
    assert.equal(acceptExplanation("This is a RESUME.", "RESUME"), "This is a RESUME.");
  });

  it("matches class names as whole words only", () => {
    assert.equal(namesOtherClass("It RESUMED later.", "QUARANTINE"), false);
    assert.equal(namesOtherClass("WAIT_RECHECK it.", "QUARANTINE"), true);
  });
});

describe("the prompt", () => {
  it("round-trips the decision", () => {
    assert.deepEqual(decisionFromPrompt(explanationPrompt(DECISION)), DECISION);
  });

  it("yields no decision when there is none to read", () => {
    assert.equal(decisionFromPrompt("no marker here {}"), undefined);
    assert.equal(decisionFromPrompt(`${DECISION_MARKER} {not json}`), undefined);
    assert.equal(decisionFromPrompt(`{} ${DECISION_MARKER} nothing after`), undefined);
    assert.equal(decisionFromPrompt(`${DECISION_MARKER} ${JSON.stringify({ ...DECISION, class: "NOPE" })}`), undefined);
    assert.equal(decisionFromPrompt(`${DECISION_MARKER} ${JSON.stringify({ ...DECISION, reasons: [1] })}`), undefined);
    assert.equal(decisionFromPrompt(`${DECISION_MARKER} ${JSON.stringify({ ...DECISION, orderId: 1 })}`), undefined);
  });

  it("reads the last user message, text parts only", () => {
    const messages = [
      { role: "user", content: "first" },
      { role: "assistant", content: "reply" },
      {
        role: "user",
        content: [
          { type: "text", text: "second " },
          { type: "image", url: "https://example.invalid/x.png" },
          { type: "text", text: "part" },
        ],
      },
    ] as Message[];
    assert.equal(lastUserText(messages), "second part");
    assert.equal(lastUserText([]), "");
  });

  it("has the scripted model explain the decision it reads, or say the class stands", () => {
    const request = requestWith([{ role: "user", content: explanationPrompt(DECISION) }]);
    assert.equal(scriptedExplanation(request), fallbackExplanation(DECISION));
    assert.match(scriptedExplanation(requestWith([{ role: "user", content: "hello" }])), /The class stands as the rules set it\./);
  });
});
