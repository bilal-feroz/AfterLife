// Small helpers the Surgeon's modules share: environment parsing, atomic file
// writes, one-JSON-object-per-line logging and the "run as a script" check.

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export type Env = Record<string, string | undefined>;
export type LogEntry = Record<string, unknown>;
export type Logger = (entry: LogEntry) => void;

/** The trimmed value, or `undefined` when it is unset or blank. */
export function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

/** A positive whole number from `env[name]`, or `fallback` when it is unset or blank. */
export function positiveInteger(env: Env, name: string, fallback: number): number {
  const text = nonEmpty(env[name]);
  if (text === undefined) {
    return fallback;
  }
  const value = Number(text);
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive whole number, got ${text}`);
  }
  return value;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Write `text` to a temp file next to `path`, then rename it into place. */
export function writeFileAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

function writeStdout(text: string): void {
  process.stdout.write(text);
}

/** Log one JSON object on one line. */
export function logLine(entry: LogEntry, write: (text: string) => void = writeStdout): void {
  write(`${JSON.stringify(entry)}\n`);
}

/** Whether the module at `moduleUrl` is the script Node was started with. */
export function isMainModule(moduleUrl: string, entry: string | undefined = process.argv[1]): boolean {
  return entry !== undefined && pathToFileURL(resolve(entry)).href === moduleUrl;
}
