// fetch, tried again when a connection drops, for the crew's HTTP calls.
//
// On some machines a fresh Node process's connection to 127.0.0.1 now and
// then times out at `connect`, while nothing is wrong with the service. A
// crew that runs all night must not stop at one such drop, so its calls go
// through fetchRetryingConnect, which tries a call again when, and only when,
// that is safe:
//
// - The request never left the machine: fetch rejected, and its cause is a
//   failed `connect` (`syscall: "connect"`: ECONNREFUSED, ETIMEDOUT,
//   EADDRNOTAVAIL...) or undici's UND_ERR_CONNECT_TIMEOUT. The service saw
//   nothing, so a call of any method is tried again.
// - The connection was lost after the request went out (ECONNRESET,
//   UND_ERR_SOCKET, any other `fetch failed`): only a GET or HEAD, or a request
//   that carries an `idempotency-key` header, is tried again. Anything else
//   may already have acted on the service, so the error is thrown as it is.
//
// It never tries again after an HTTP answer of any status (that is the
// service speaking, and the answer is returned as it is), after the call's own
// signal aborted, for a body that is a stream and cannot be sent twice, or for
// a port fetch refuses outright (`bad port`), which no retry can change. At
// most `retries` more tries (CREW_CONNECT_RETRIES, default 3; 0 turns retries
// off), after about 250, 500 and 1000 ms, each moved by up to a fifth either
// way. When they run out, the last error is thrown unchanged.
//
// Each retry is one JSON line, `connect_retried`, naming the service, the
// method, the path, the attempt and the cause's code. It never holds a body or
// a header value, and the path can be replaced where it is a secret, as a
// webhook's is.
//
// The shop's own worker and its jobs never use it: see shop/worker.ts.

import { setTimeout as delay } from "node:timers/promises";
import { isRecord, type LogEntry, type Logger } from "./http.ts";
import { readInteger, type Env } from "./service.ts";

/** How many more tries a call gets after a dropped connection; 0 turns retries off. */
export const CONNECT_RETRIES_ENV = "CREW_CONNECT_RETRIES";
export const DEFAULT_CONNECT_RETRIES = 3;
/** The wait before the first retry; each one after it waits twice as long as the one before. */
export const DEFAULT_CONNECT_BACKOFF_MS = 250;
/** Each wait is moved by up to this fraction of itself either way. */
export const CONNECT_JITTER = 0.2;
/** The event of a retry's log line. */
export const CONNECT_RETRY_EVENT = "connect_retried";

export type Fetch = typeof fetch;

/** How a call is tried again after a dropped connection. */
export type ConnectRetryPolicy = {
  /** How many more tries after the first. 0 means one try. */
  retries: number;
  /** The wait before the first retry; it doubles for each one after it. */
  backoffMs: number;
  /** Gets one JSON line per retry. */
  log: Logger;
  /** Sends the request. Default: the global fetch, read at the time of the call. */
  fetch?: Fetch;
  /** Waits between tries; may end early when `signal` aborts. Default: a real timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** A number in [0, 1) that places each wait within its jitter. Default: Math.random. */
  random?: () => number;
};

/** One call's policy, and how its log lines name it. */
export type ConnectRetryCall = ConnectRetryPolicy & {
  /** Names the service the call goes to, such as `payments`. */
  service: string;
  /** What the log line gives as the path. Default: the URL's path, without its query. Set it when the path is a secret. */
  logPath?: string;
};

/** How a client sends its requests: one try with fetch, unless `connectRetry` is given. */
export type ClientOptions = { connectRetry?: ConnectRetryPolicy };

/** Sends one request, as fetch does. */
export type Send = (url: string, init: RequestInit) => Promise<Response>;

/** What a fetch that rejected ran into: a connect that failed, a connection lost after sending, or something else. */
export type FetchFailure = "connect" | "lost" | "other";

const CONNECT_TIMEOUT_CODE = "UND_ERR_CONNECT_TIMEOUT";
/** The message of undici's cause when fetch refuses the URL's port (a bad port in the Fetch standard). */
const BAD_PORT_MESSAGE = "bad port";
/** Codes of a connection lost after the request went out. */
const LOST_CODES: ReadonlySet<string> = new Set(["ECONNRESET", "UND_ERR_SOCKET", "EPIPE"]);
/** Methods that ask the service to change nothing, so sending one twice is safe. */
const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
const IDEMPOTENCY_HEADER = "idempotency-key";
/** How deep the search for the cause of a failed fetch goes. */
const MAX_CAUSE_DEPTH = 5;

/** `error`, then every error behind it: its `cause` chain and an AggregateError's `errors`, depth first. */
function errorChain(error: unknown, depth = 0): Record<string, unknown>[] {
  if (!isRecord(error) || depth > MAX_CAUSE_DEPTH) {
    return [];
  }
  const { cause, errors } = error;
  const inner: unknown[] = [cause, ...(Array.isArray(errors) ? errors : [])];
  return [error, ...inner.flatMap((next) => errorChain(next, depth + 1))];
}

function isConnectFailure(error: Record<string, unknown>): boolean {
  return error.syscall === "connect" || error.code === CONNECT_TIMEOUT_CODE;
}

function isFetchFailed(error: Record<string, unknown> | undefined): boolean {
  return error?.name === "TypeError" && error.message === "fetch failed";
}

/** The code of the error behind a failed fetch, such as `ECONNREFUSED`: the first text code in its chain. */
export function failureCode(error: unknown): string | undefined {
  for (const link of errorChain(error)) {
    if (typeof link.code === "string" && link.code !== "") {
      return link.code;
    }
  }
  return undefined;
}

/**
 * What a rejected fetch ran into: `connect` when any error in its chain is a
 * failed connect, so the request never left the machine; `lost` for any other
 * `fetch failed`, or a connection reset or closed after the request went out;
 * `other` for anything else, such as an abort, a URL fetch cannot parse, or a
 * port fetch refuses outright (`bad port`).
 */
export function fetchFailureKind(error: unknown): FetchFailure {
  const chain = errorChain(error);
  if (chain.some((link) => link.message === BAD_PORT_MESSAGE)) {
    return "other";
  }
  if (chain.some(isConnectFailure)) {
    return "connect";
  }
  const lost = isFetchFailed(chain[0]) || chain.some((link) => typeof link.code === "string" && LOST_CODES.has(link.code));
  return lost ? "lost" : "other";
}

/** The request's method, upper case; GET when it names none. */
export function methodOf(init: RequestInit): string {
  return (init.method ?? "GET").toUpperCase();
}

/** Whether the request may reach the service twice: a GET or HEAD, or one carrying an `idempotency-key` header. */
export function isRepeatable(init: RequestInit): boolean {
  return SAFE_METHODS.has(methodOf(init)) || new Headers(init.headers).has(IDEMPOTENCY_HEADER);
}

/** Whether the body is a stream, which is used up by the first try. */
function hasStreamBody(init: RequestInit): boolean {
  const { body } = init;
  return typeof body === "object" && body !== null && "getReader" in body;
}

/**
 * Whether a fetch that rejected with `error` may be sent again: never after
 * its own signal aborted or with a stream body; always when the connect
 * failed; after a connection lost mid-request only when isRepeatable.
 */
export function shouldRetry(error: unknown, init: RequestInit): boolean {
  if (init.signal?.aborted === true || hasStreamBody(init)) {
    return false;
  }
  const kind = fetchFailureKind(error);
  return kind === "connect" || (kind === "lost" && isRepeatable(init));
}

/** The wait before retry number `attempt` (from 1): `backoffMs` doubled for each retry before it, moved by `roll` within CONNECT_JITTER. */
export function retryDelayMs(attempt: number, backoffMs: number, roll: number): number {
  const spread = 1 - CONNECT_JITTER + 2 * CONNECT_JITTER * roll;
  return Math.round(backoffMs * 2 ** (attempt - 1) * spread);
}

/** CREW_CONNECT_RETRIES (default 3; 0 turns retries off) and the default waits, logging to `log`. Anything but a whole number from 0 up throws. */
export function connectRetryPolicyFromEnv(env: Env, log: Logger): ConnectRetryPolicy {
  return {
    retries: readInteger(env, CONNECT_RETRIES_ENV, DEFAULT_CONNECT_RETRIES),
    backoffMs: DEFAULT_CONNECT_BACKOFF_MS,
    log,
  };
}

/** Wait `ms`, or less when `signal` aborts first. Never rejects. */
async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal }).catch(() => undefined);
}

function pathOf(url: string | URL): string {
  return (typeof url === "string" ? new URL(url) : url).pathname;
}

/** A retry's log line: no body, no header value, and the path only (or `logPath`), never the query. */
function retryLine(url: string | URL, init: RequestInit, call: ConnectRetryCall, attempt: number, error: unknown, waitMs: number): LogEntry {
  return {
    event: CONNECT_RETRY_EVENT,
    service: call.service,
    method: methodOf(init),
    path: call.logPath ?? pathOf(url),
    attempt,
    retries: call.retries,
    code: failureCode(error) ?? "unknown",
    wait_ms: waitMs,
  };
}

/**
 * fetch(url, init), tried again after a dropped connection when shouldRetry
 * says it is safe, up to `call.retries` more times with growing waits, each
 * retry logged. An HTTP answer of any status is returned as it is. When the
 * retries run out, or the call's signal aborts while it waits, the last error
 * is thrown unchanged.
 */
export async function fetchRetryingConnect(url: string | URL, init: RequestInit, call: ConnectRetryCall): Promise<Response> {
  const sleep = call.sleep ?? pause;
  const random = call.random ?? Math.random;
  const signal = init.signal ?? undefined;
  let attempt = 0;
  for (;;) {
    try {
      return await (call.fetch ?? fetch)(url, init);
    } catch (error) {
      attempt += 1;
      if (attempt > call.retries || !shouldRetry(error, init)) {
        throw error;
      }
      const waitMs = retryDelayMs(attempt, call.backoffMs, random());
      call.log(retryLine(url, init, call, attempt, error, waitMs));
      await sleep(waitMs, signal);
      if (signal?.aborted === true) {
        throw error;
      }
    }
  }
}

/** How a client for `service` sends: plain fetch, one try, without a policy; fetchRetryingConnect with one. */
export function senderFor(service: string, policy: ConnectRetryPolicy | undefined): Send {
  if (policy === undefined) {
    return (url, init) => fetch(url, init);
  }
  return (url, init) => fetchRetryingConnect(url, init, { ...policy, service });
}
