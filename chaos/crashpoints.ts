// Named crash points: the exact places a job can be killed, and the plan that
// says which one to use. A job reads its plan from AFTERLIFE_CRASH_POINT and
// calls `crashpoint(name)` after each external effect; that is a no-op unless
// the plan names the point, and then it prints a marker line and pauses until
// the harness kills the process. At a `*-before-ack` point the job instead
// sends `X-Hold-Reply` on the call itself (`holdReplyAt(name)`), so the service
// commits the effect and holds its reply: it happened, but the job never hears.

import { createHash } from "node:crypto";
import { isNonNegativeInteger, isRecord } from "../services/kit/http.ts";
import { canonicalJson } from "../services/kit/idempotency.ts";
import type { Env } from "../services/kit/service.ts";
import type { CallOptions } from "../services/payments/client.ts";
import type { ServiceName } from "../services/start-all.ts";

/** The crash points, in the order a job passes them. */
export const CRASH_POINTS = [
  "after-reserve",
  "after-charge-before-ack",
  "after-charge",
  "after-shipment-before-ack",
  "after-shipment",
  "after-email",
  "before-done",
] as const;

export type CrashPointName = (typeof CRASH_POINTS)[number];

/** The `*-before-ack` points, and the service that holds its reply at each. */
export const HOLD_POINTS = {
  "after-charge-before-ack": "payments",
  "after-shipment-before-ack": "shipping",
} as const satisfies Partial<Record<CrashPointName, ServiceName>>;

/** Points where the service commits and holds its reply. */
export type HoldPoint = keyof typeof HOLD_POINTS;

/** Points where the job prints a marker and pauses. */
export type PausePoint = Exclude<CrashPointName, HoldPoint>;

/** Where to kill which job. `seed` fixes everything else the run picks, such as its orders. */
export type CrashPlan = { jobId: string; point: CrashPointName; seed: number };

/** The line a job prints to stdout when it pauses at a crash point. */
export type CrashMarker = { crashpoint: CrashPointName; pid: number };

/** What `crashpoint` uses from its process. Tests swap these. */
export type CrashpointHooks = {
  env?: Env;
  /** Where the marker line goes. Defaults to stdout. */
  write?: (text: string) => void;
  pid?: number;
  /** Waits to be killed. Defaults to `holdUntilKilled`. */
  hold?: () => Promise<void>;
};

/** The environment variable holding the plan. */
export const CRASH_POINT_ENV = "AFTERLIFE_CRASH_POINT";

/** The job id of a plan given as a bare point name, e.g. `AFTERLIFE_CRASH_POINT=after-charge`. */
export const MANUAL_JOB_ID = "manual";

/** A job paused at a crash point ends itself after this long, in case nobody comes to kill it. */
export const MAX_HOLD_MS = 5 * 60 * 1000;

/** The exit code of a job that ended itself at a crash point because nobody killed it. */
export const HOLD_EXPIRED_EXIT_CODE = 75;

const PLAN_KEYS = ["jobId", "point", "seed"];

export function isCrashPoint(value: unknown): value is CrashPointName {
  return (CRASH_POINTS as readonly unknown[]).includes(value);
}

export function isHoldPoint(point: CrashPointName): point is HoldPoint {
  return Object.hasOwn(HOLD_POINTS, point);
}

/** A plan holding exactly `jobId` (non-empty), a known `point` and a non-negative integer `seed`. */
export function isCrashPlan(value: unknown): value is CrashPlan {
  if (!isRecord(value) || !Object.keys(value).every((key) => PLAN_KEYS.includes(key))) {
    return false;
  }
  const { jobId, point, seed } = value;
  return typeof jobId === "string" && jobId !== "" && isCrashPoint(point) && isNonNegativeInteger(seed);
}

/** The plan as canonical JSON: its three fields only, keys sorted. */
export function encodePlan(plan: CrashPlan): string {
  return canonicalJson({ jobId: plan.jobId, point: plan.point, seed: plan.seed });
}

/** SHA-256 of the plan's canonical JSON, in hex. Equal plans always hash the same. */
export function planHash(plan: CrashPlan): string {
  return createHash("sha256").update(encodePlan(plan)).digest("hex");
}

/** The `X-Hold-Reply` token a job sends under `plan`, so the harness knows which held reply is its. */
export function holdToken(plan: CrashPlan): string {
  return `crash-${planHash(plan)}`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Read a plan from a bare point name or from a plan's JSON. Anything else is refused. */
export function parseCrashPlan(text: string): CrashPlan {
  const trimmed = text.trim();
  if (isCrashPoint(trimmed)) {
    return { jobId: MANUAL_JOB_ID, point: trimmed, seed: 0 };
  }
  const value = parseJson(trimmed);
  if (!isCrashPlan(value)) {
    throw new RangeError(
      `${CRASH_POINT_ENV} must be a crash point name or a plan's JSON {"jobId","point","seed"}, got ${text}`,
    );
  }
  return { jobId: value.jobId, point: value.point, seed: value.seed };
}

/** The plan in `env`, or undefined when AFTERLIFE_CRASH_POINT is unset or blank. */
export function readCrashPlan(env: Env): CrashPlan | undefined {
  const raw = env[CRASH_POINT_ENV];
  return raw === undefined || raw.trim() === "" ? undefined : parseCrashPlan(raw);
}

/** The marker line for `point`: one JSON object, newline-terminated. */
export function markerLine(point: CrashPointName, pid: number): string {
  return `${JSON.stringify({ crashpoint: point, pid })}\n`;
}

/** The marker on `line`, or undefined when the line is anything else, such as a log line. */
export function parseMarker(line: string): CrashMarker | undefined {
  const value = parseJson(line);
  if (!isRecord(value)) {
    return undefined;
  }
  const { crashpoint: point, pid } = value;
  return isCrashPoint(point) && isNonNegativeInteger(pid) ? { crashpoint: point, pid } : undefined;
}

/**
 * Never resolves: the process waits here to be killed. The timer keeps it
 * alive, and ends it with HOLD_EXPIRED_EXIT_CODE after `maxMs` if nobody came.
 */
export function holdUntilKilled(
  maxMs: number = MAX_HOLD_MS,
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<never> {
  return new Promise(() => {
    setTimeout(() => exit(HOLD_EXPIRED_EXIT_CODE), maxMs);
  });
}

function writeStdout(text: string): void {
  process.stdout.write(text);
}

/**
 * Call options that make the service hold its reply when the plan names
 * `point`; undefined otherwise, so the call goes out unchanged.
 */
export function holdReplyAt(point: HoldPoint, env: Env = process.env): CallOptions | undefined {
  const plan = readCrashPlan(env);
  return plan?.point === point ? { holdReply: holdToken(plan) } : undefined;
}

/**
 * A no-op unless the plan names `point`. Then it prints the marker line
 * `{"crashpoint":"<point>","pid":<pid>}` and waits to be killed.
 */
export async function crashpoint(point: PausePoint, hooks: CrashpointHooks = {}): Promise<void> {
  if (readCrashPlan(hooks.env ?? process.env)?.point !== point) {
    return;
  }
  (hooks.write ?? writeStdout)(markerLine(point, hooks.pid ?? process.pid));
  await (hooks.hold ?? holdUntilKilled)();
}
