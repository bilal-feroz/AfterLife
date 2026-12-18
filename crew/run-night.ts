// `node crew/run-night.ts [--night YYYY-MM-DD]`: run the night (default: the
// UTC date on the shop's clock), keyless unless AFTERLIFE_LIVE=1.
//
// - If a checkpoint for the night exists, it resumes from it and logs
//   `picked up again from step N of 6`.
// - Otherwise it starts fresh.
// - A night that already finished is not run again.
//
// The night's lines go to runs/night-shift.log (its clock read in
// AFTERLIFE_TZ, default UTC) and runs/night-shift.jsonl, the first of them
// saying whether the night is keyless or live;
// stdout gets the modules' JSON log lines and, last, one JSON line with how
// the night ended. The exit code is 1 when the night failed.

import { join } from "node:path";
import { errorMessage, logLine, type Logger } from "../services/kit/http.ts";
import { isMainModule, type Env } from "../services/kit/service.ts";
import { NIGHT_SHIFT_ROLE } from "./agents.ts";
import { nightFromArgs } from "./clerk/report.ts";
import { afterlifeTimeZone } from "./clerk/time.ts";
import { nightLog, RUNS_DIR } from "./log.ts";
import { loggedDetails, runNight, type NightResult } from "./night.ts";
import { nightConfigFromEnv, nightPorts, sweepCycle } from "./steps.ts";

export type ScriptOptions = {
  /** The crew's root. Default: the current directory. */
  root?: string;
  env?: Env;
  /** Gets the modules' JSON log lines. Default: stdout. */
  log?: Logger;
  /** The time the default night is taken from. Default: the shop's clock. */
  at?: string;
};

/** Run (or resume) `night` with the steps the environment configures. */
export async function runNightFromEnv(night: string, env: Env, root: string, log: Logger = logLine): Promise<NightResult> {
  const config = nightConfigFromEnv(env, root, log);
  return await runNight({
    root,
    night,
    ports: nightPorts(config),
    crash: { env },
    mode: config.mode,
    timeZone: afterlifeTimeZone(env),
  });
}

/**
 * The scheduler's sweep-and-resurrect cycle for `night`, logged to the
 * night's log like the night's own steps. Throws when it fails, after logging it.
 */
export async function runSweepCycleFromEnv(night: string, env: Env, root: string, log: Logger = logLine): Promise<void> {
  const config = nightConfigFromEnv(env, root, log);
  const shift = nightLog({ night, dir: join(root, RUNS_DIR), timeZone: afterlifeTimeZone(env) });
  shift("coroner", "sweep_cycle_started", "sweep-and-resurrect cycle: started", { mode: config.mode });
  try {
    const cycle = await sweepCycle(config, night);
    shift("coroner", "sweep_cycle_swept", cycle.sweep.summary, loggedDetails(cycle.sweep));
    shift("resurrector", "sweep_cycle_resurrected", cycle.resurrect.summary, loggedDetails(cycle.resurrect));
  } catch (error) {
    const message = errorMessage(error);
    shift(NIGHT_SHIFT_ROLE, "sweep_cycle_failed", `sweep-and-resurrect cycle: failed: ${message}`, { error: message });
    throw error;
  }
}

/** What `node crew/run-night.ts [--night YYYY-MM-DD]` does. Unknown arguments and a night that is not a date throw. */
export async function runNightScript(args: readonly string[], options: ScriptOptions = {}): Promise<NightResult> {
  const night = nightFromArgs(args, options.at);
  return await runNightFromEnv(night, options.env ?? process.env, options.root ?? process.cwd(), options.log ?? logLine);
}

async function main(): Promise<void> {
  try {
    const result = await runNightScript(process.argv.slice(2));
    logLine({ service: NIGHT_SHIFT_ROLE, event: "night_run_ended", ...result });
    process.exitCode = result.status === "failed" ? 1 : 0;
  } catch (error) {
    logLine({ service: NIGHT_SHIFT_ROLE, event: "night_run_failed", error: errorMessage(error) });
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
