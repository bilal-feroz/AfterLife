import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CREW, CREW_ROLES, crewAgents, memberFor, NIGHT_STEPS, roleOf, type NightStepId } from "./agents.ts";

/** Words in a tool name that would mean it writes, edits or runs things. */
const WRITING_WORDS = /write|edit|patch|file|shell|exec|command|delete|apply/i;

describe("the crew's agents", () => {
  it("has one agent per role, in the order of the night", () => {
    const agents = crewAgents();
    assert.deepEqual(
      agents.map((member) => member.spec.id),
      [...CREW_ROLES],
    );
    assert.deepEqual(
      CREW.map((member) => member.step),
      [...NIGHT_STEPS],
    );
  });

  it("gives each agent only the tool of its own step, and no two agents the same tool", () => {
    const agents = crewAgents();
    const tools = agents.map((member) => member.spec.tools ?? []);
    assert.deepEqual(
      tools,
      NIGHT_STEPS.map((step) => [step]),
    );
    assert.equal(new Set(tools.flat()).size, tools.length);
    assert.ok(agents.every((member) => member.spec.toolAccess === undefined), "no agent may reach every tool");
  });

  it("gives no agent a tool that writes or edits files", () => {
    for (const member of crewAgents()) {
      for (const name of member.spec.tools ?? []) {
        assert.doesNotMatch(name, WRITING_WORDS, `${member.spec.id} holds ${name}`);
      }
      assert.equal(member.tools.length, 0, "a tool object would bring its own code; the crew names its tools only");
    }
  });

  it("writes instructions that name the role and its one tool", () => {
    for (const member of CREW) {
      const spec = crewAgents().find((candidate) => candidate.spec.id === member.role)?.spec;
      assert.ok(spec !== undefined);
      assert.ok(spec.instructions.includes(`You are the ${member.name}.`), spec.instructions);
      assert.ok(spec.instructions.includes(`\`${member.step}\``), spec.instructions);
    }
  });

  it("finds the member and role of every step, and refuses a step nobody runs", () => {
    assert.equal(roleOf("probe"), "chaos-lab");
    assert.equal(memberFor("report").name, "Night Clerk");
    assert.throws(() => memberFor("nap" as NightStepId), RangeError);
  });
});
