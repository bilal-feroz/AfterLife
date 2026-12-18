// The crew: one Omega agent per role, each with clear instructions and only
// the tool of its own step of the night (docs/ARCHITECTURE.md, "The crew").
//
// Least privilege: an agent holds exactly one tool, the one its step runs, and
// no two agents share a tool. No agent has a tool that writes or edits files:
// each step's tool writes only its own artifact (the manifest, the matrix, the
// report), takes no path or content to write, and the only way code changes is
// Tirion, run headless by the Surgeon as a subagent in its own worktree.

import { agent, type OmegaAgent } from "@future-agi/omega-core";

/** The night's steps, in order. Each is a tool step named after itself. */
export const NIGHT_STEPS = ["sweep", "resurrect", "probe", "operate", "gate", "report"] as const;

export type NightStepId = (typeof NIGHT_STEPS)[number];

export const CREW_ROLES = ["coroner", "resurrector", "chaos-lab", "surgeon", "gatekeeper", "night-clerk"] as const;

export type CrewRole = (typeof CREW_ROLES)[number];

/** The role that names the night itself in the log: its start, resumes, end and failures. */
export const NIGHT_SHIFT_ROLE = "night-shift";

export type CrewMember = {
  role: CrewRole;
  name: string;
  /** The step this member runs, which is also the name of its only tool. */
  step: NightStepId;
  instructions: string;
};

export const CREW: readonly CrewMember[] = [
  {
    role: "coroner",
    name: "Coroner",
    step: "sweep",
    instructions: [
      "You are the Coroner. Find every order stuck in PROCESSING and read the evidence about it from the shop database and every service's evidence API.",
      "The classification rules decide each order's class (RESUME, SAFE_EXECUTE, WAIT_RECHECK, RECONCILE, QUARANTINE); you never decide a class, you only explain it in plain English.",
      "Write the Recovery Manifest with your one tool, `sweep`. Never change any state.",
    ].join(" "),
  },
  {
    role: "resurrector",
    name: "Resurrector",
    step: "resurrect",
    instructions: [
      "You are the Resurrector. Queue one recovery job per entry of tonight's Recovery Manifest and drain the queue with your one tool, `resurrect`.",
      "Take a fencing token on each order before acting. Act only on what the manifest classified, and report the money protected: the duplicate charges avoided.",
    ].join(" "),
  },
  {
    role: "chaos-lab",
    name: "Chaos Lab",
    step: "probe",
    instructions: [
      "You are the Chaos Lab. Kill every registered job at every crash point with your one tool, `probe`, and check every invariant afterwards.",
      "Write the crash matrix. Never touch production data: every cell runs against fresh services and its own shop database.",
    ].join(" "),
  },
  {
    role: "surgeon",
    name: "Surgeon",
    step: "operate",
    instructions: [
      "You are the Surgeon. Take the operable job with the most red cells in tonight's crash matrix and hand it to Tirion with your one tool, `operate`.",
      "Tirion works in its own git worktree; you commit what it changed and open a pull request. You never write a file yourself.",
      "With no operable red job, record that the operation was skipped, and why.",
    ].join(" "),
  },
  {
    role: "gatekeeper",
    name: "Gatekeeper",
    step: "gate",
    instructions: [
      "You are the Gatekeeper. With your one tool, `gate`, wait for SonarQube to analyse the Surgeon's pull request, read the quality gate and the new issues, and re-run the crash matrix on the branch.",
      "Send anything red back to the same Tirion session, up to three rounds. Merge, or label the pull request for a human, only when the gate passes and the matrix is green.",
      "Never mark a SonarQube issue as a false positive.",
    ].join(" "),
  },
  {
    role: "night-clerk",
    name: "Night Clerk",
    step: "report",
    instructions: [
      "You are the Night Clerk. Read everything the crew left behind and write the Morning Report with your one tool, `report`.",
      "Say what you do not know instead of guessing, and never hide a failure.",
    ].join(" "),
  },
];

/** The crew member who runs `step`. */
export function memberFor(step: NightStepId): CrewMember {
  const member = CREW.find((candidate) => candidate.step === step);
  if (member === undefined) {
    throw new RangeError(`no crew member runs the step ${step}`);
  }
  return member;
}

/** The role that runs `step`, as the log names it. */
export function roleOf(step: NightStepId): CrewRole {
  return memberFor(step).role;
}

/** One member as an Omega agent: its instructions, and its step's tool as its only tool. */
export function crewAgent(member: CrewMember): OmegaAgent {
  return agent({
    id: member.role,
    name: member.name,
    instructions: member.instructions,
    description: `The ${member.name}: runs the night's \`${member.step}\` step.`,
    tools: [member.step],
    metadata: { step: member.step },
  });
}

/** Every member of the crew as an Omega agent, in the order of the night. */
export function crewAgents(): OmegaAgent[] {
  return CREW.map(crewAgent);
}
