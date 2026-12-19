import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import {
  CONNECT_RETRIES_ENV,
  CONNECT_RETRY_EVENT,
  connectRetryPolicyFromEnv,
  DEFAULT_CONNECT_BACKOFF_MS,
  DEFAULT_CONNECT_RETRIES,
  failureCode,
  fetchFailureKind,
  fetchRetryingConnect,
  isRepeatable,
  retryDelayMs,
  senderFor,
  shouldRetry,
  type ConnectRetryCall,
  type Fetch,
} from "./connect-retry.ts";
import { listen, type LogEntry } from "./http.ts";

const TARGET = "http://127.0.0.1:4100/charges?order_id=ord_secret_query";

function codedError(message: string, fields: Record<string, string>): Error {
  return Object.assign(new Error(message), fields);
}

/** What fetch throws when its connect failed: `fetch failed`, caused by an error with `syscall: "connect"`. */
function connectFailed(code: string): TypeError {
  return new TypeError("fetch failed", { cause: codedError(`connect ${code} 127.0.0.1:4100`, { code, syscall: "connect" }) });
}

/** What fetch throws when undici gave up connecting. */
function connectTimeout(): TypeError {
  return new TypeError("fetch failed", { cause: codedError("Connect Timeout Error", { code: "UND_ERR_CONNECT_TIMEOUT" }) });
}

/** What fetch throws when the connection was reset after the request went out. */
function reset(): TypeError {
  return new TypeError("fetch failed", { cause: codedError("read ECONNRESET", { code: "ECONNRESET", syscall: "read" }) });
}

/** What fetch throws when the service closed the socket before it answered. */
function socketClosed(): TypeError {
  return new TypeError("fetch failed", { cause: codedError("other side closed", { code: "UND_ERR_SOCKET" }) });
}

type Scripted = { calls: RequestInit[]; fetch: Fetch };

/** A fetch that answers each call with the next of `script`: rejects with an error, or resolves with a response. */
function scriptedFetch(script: readonly (Error | Response)[]): Scripted {
  const calls: RequestInit[] = [];
  const fake: Fetch = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    calls.push(init ?? {});
    const next = script[calls.length - 1] ?? new Response("ok");
    if (!(next instanceof Response)) {
      throw next;
    }
    return next;
  };
  return { calls, fetch: fake };
}

type Harness = { call: ConnectRetryCall; logs: LogEntry[]; waits: number[] };

/** A call to `payments` with `fake`, three retries, waits recorded instead of slept, and the middle of every jitter. */
function harness(fake: Fetch, extra: Partial<ConnectRetryCall> = {}): Harness {
  const logs: LogEntry[] = [];
  const waits: number[] = [];
  const call: ConnectRetryCall = {
    retries: 3,
    backoffMs: 250,
    log: (entry) => logs.push(entry),
    fetch: fake,
    sleep: async (ms) => {
      waits.push(ms);
    },
    random: () => 0.5,
    service: "payments",
    ...extra,
  };
  return { call, logs, waits };
}

describe("fetchRetryingConnect: what it tries again", () => {
  it("tries a POST without a key again when its connect failed, and logs the retry with no body, header value or query", async () => {
    const { calls, fetch } = scriptedFetch([connectFailed("ETIMEDOUT"), new Response("{}", { status: 201 })]);
    const { call, logs, waits } = harness(fetch);
    const init: RequestInit = {
      method: "POST",
      headers: { authorization: "Bearer tok_secret", "content-type": "application/json" },
      body: JSON.stringify({ customer: "cus_secret_body" }),
    };
    const response = await fetchRetryingConnect(TARGET, init, call);
    assert.equal(response.status, 201);
    assert.equal(calls.length, 2);
    assert.equal(calls[1], init, "the same request is sent again");
    assert.deepEqual(waits, [250]);
    assert.deepEqual(logs, [
      { event: CONNECT_RETRY_EVENT, service: "payments", method: "POST", path: "/charges", attempt: 1, retries: 3, code: "ETIMEDOUT", wait_ms: 250 },
    ]);
    assert.doesNotMatch(JSON.stringify(logs), /secret/);
  });

  it("tries again after undici's connect timeout, and after a connect failure inside an AggregateError", async () => {
    const happyEyeballs = new TypeError("fetch failed", {
      cause: new AggregateError([codedError("connect ECONNREFUSED ::1:4100", { code: "ECONNREFUSED", syscall: "connect" })], ""),
    });
    for (const error of [connectTimeout(), happyEyeballs, connectFailed("EADDRNOTAVAIL")]) {
      const { calls, fetch } = scriptedFetch([error]);
      const response = await fetchRetryingConnect(TARGET, { method: "POST" }, harness(fetch).call);
      assert.equal(response.status, 200);
      assert.equal(calls.length, 2, String(error.cause));
    }
  });

  it("tries a connection lost after sending again for GET, HEAD and a request with an idempotency key, and never for a POST without one", async () => {
    const repeatable: RequestInit[] = [
      {},
      { method: "get" },
      { method: "HEAD" },
      { method: "POST", headers: { "Idempotency-Key": "charge:ord_1" }, body: "{}" },
      { method: "POST", headers: new Headers({ "idempotency-key": "charge:ord_1" }), body: "{}" },
    ];
    for (const init of repeatable) {
      for (const error of [reset(), socketClosed()]) {
        const { calls, fetch } = scriptedFetch([error]);
        assert.equal((await fetchRetryingConnect(TARGET, init, harness(fetch).call)).status, 200);
        assert.equal(calls.length, 2, JSON.stringify(init));
      }
    }
    const lost = reset();
    const { calls, fetch } = scriptedFetch([lost]);
    const { call, logs } = harness(fetch);
    await assert.rejects(fetchRetryingConnect(TARGET, { method: "POST", body: "{}" }, call), (thrown) => thrown === lost);
    assert.equal(calls.length, 1, "the service may already have acted on it");
    assert.equal(logs.length, 0);
  });

  it("returns an HTTP answer of any status as it is, and never tries it again", async () => {
    const { calls, fetch } = scriptedFetch([new Response("down", { status: 503 })]);
    const { call, logs } = harness(fetch);
    const response = await fetchRetryingConnect(TARGET, {}, call);
    assert.equal(response.status, 503);
    assert.equal(await response.text(), "down");
    assert.equal(calls.length, 1);
    assert.equal(logs.length, 0);
  });

  it("never tries again a call whose own signal aborted, before the try or while it waits", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const first = connectFailed("ECONNREFUSED");
    const before = scriptedFetch([first]);
    await assert.rejects(fetchRetryingConnect(TARGET, { signal: aborted.signal }, harness(before.fetch).call), (thrown) => thrown === first);
    assert.equal(before.calls.length, 1);

    const during = new AbortController();
    const second = connectFailed("ECONNREFUSED");
    const waiting = scriptedFetch([second]);
    const { call, logs } = harness(waiting.fetch, {
      sleep: async () => {
        during.abort();
      },
    });
    await assert.rejects(fetchRetryingConnect(TARGET, { signal: during.signal }, call), (thrown) => thrown === second);
    assert.equal(waiting.calls.length, 1, "no try after the signal aborted during the wait");
    assert.equal(logs.length, 1);
  });

  it("makes one try with CREW_CONNECT_RETRIES=0", async () => {
    const error = connectFailed("ECONNREFUSED");
    const { calls, fetch } = scriptedFetch([error]);
    const logs: LogEntry[] = [];
    const policy = connectRetryPolicyFromEnv({ [CONNECT_RETRIES_ENV]: "0" }, (entry) => logs.push(entry));
    await assert.rejects(fetchRetryingConnect(TARGET, {}, { ...policy, fetch, service: "payments" }), (thrown) => thrown === error);
    assert.equal(calls.length, 1);
    assert.equal(logs.length, 0);
  });

  it("throws the last error unchanged once the retries run out, after about 250, 500 and 1000 ms", async () => {
    const errors = [connectFailed("ETIMEDOUT"), connectFailed("ETIMEDOUT"), connectFailed("ECONNREFUSED"), connectFailed("ETIMEDOUT")];
    const { calls, fetch } = scriptedFetch(errors);
    const { call, logs, waits } = harness(fetch);
    await assert.rejects(fetchRetryingConnect(TARGET, { method: "POST" }, call), (thrown) => thrown === errors[3]);
    assert.equal(calls.length, 4);
    assert.deepEqual(waits, [250, 500, 1000]);
    assert.deepEqual(
      logs.map((entry) => [entry.attempt, entry.code]),
      [
        [1, "ETIMEDOUT"],
        [2, "ETIMEDOUT"],
        [3, "ECONNREFUSED"],
      ],
    );
  });

  it("never tries again an error that is not a dropped connection, or a request whose body is a stream", async () => {
    for (const error of [new TypeError("Failed to parse URL from nope"), new Error("boom"), new DOMException("The operation was aborted.", "AbortError")]) {
      const { calls, fetch } = scriptedFetch([error]);
      await assert.rejects(fetchRetryingConnect(TARGET, {}, harness(fetch).call), (thrown) => thrown === error);
      assert.equal(calls.length, 1, String(error));
    }
    const stream = scriptedFetch([connectFailed("ECONNREFUSED")]);
    const body = new Response("payload").body;
    await assert.rejects(fetchRetryingConnect(TARGET, { method: "POST", body }, harness(stream.fetch).call));
    assert.equal(stream.calls.length, 1, "a stream is used up by the first try");
  });

  it("never tries again a port fetch refuses outright, as a real fetch to port 6000 does", async () => {
    const logs: LogEntry[] = [];
    const call: ConnectRetryCall = { retries: 3, backoffMs: 1, log: (entry) => logs.push(entry), service: "payments" };
    await assert.rejects(fetchRetryingConnect("http://127.0.0.1:6000/health", {}, call), (error: unknown) => {
      assert.equal(fetchFailureKind(error), "other", String((error as Error).cause));
      return true;
    });
    assert.deepEqual(logs, [], "no retry: it never left the machine, and never will");
  });

  it("logs the path it is given instead of a secret one", async () => {
    const { fetch } = scriptedFetch([connectFailed("ECONNREFUSED")]);
    const { call, logs } = harness(fetch, { service: "discord", logPath: "(the webhook)" });
    await fetchRetryingConnect("https://discord.example/api/webhooks/1/hook_secret", { method: "POST" }, call);
    assert.equal(logs[0]?.path, "(the webhook)");
    assert.equal(logs[0]?.service, "discord");
    assert.doesNotMatch(JSON.stringify(logs), /secret/);
  });
});

describe("the rules, piece by piece", () => {
  it("tells a failed connect from a connection lost after sending, and both from anything else", () => {
    assert.equal(fetchFailureKind(connectFailed("ECONNREFUSED")), "connect");
    assert.equal(fetchFailureKind(connectTimeout()), "connect");
    assert.equal(fetchFailureKind(reset()), "lost");
    assert.equal(fetchFailureKind(socketClosed()), "lost");
    assert.equal(fetchFailureKind(new TypeError("fetch failed")), "lost", "a fetch failed with no cause is not known to be a connect");
    assert.equal(fetchFailureKind(codedError("read ECONNRESET", { code: "ECONNRESET" })), "lost");
    assert.equal(fetchFailureKind(new Error("boom")), "other");
    assert.equal(fetchFailureKind(new DOMException("timed out", "TimeoutError")), "other");
    assert.equal(fetchFailureKind("ECONNREFUSED"), "other");
    assert.equal(fetchFailureKind(new TypeError("fetch failed", { cause: new Error("bad port") })), "other", "a port fetch refuses outright");
    const loop = new TypeError("fetch failed") as TypeError & { cause?: unknown };
    loop.cause = loop;
    assert.equal(fetchFailureKind(loop), "lost", "a cause that loops ends the search");
  });

  it("names the code behind a failed fetch", () => {
    assert.equal(failureCode(connectFailed("ETIMEDOUT")), "ETIMEDOUT");
    assert.equal(failureCode(connectTimeout()), "UND_ERR_CONNECT_TIMEOUT");
    assert.equal(failureCode(new TypeError("fetch failed")), undefined);
    assert.equal(failureCode(new DOMException("aborted", "AbortError")), undefined, "a DOMException's number code is not one");
  });

  it("calls GET, HEAD and a request with an idempotency key repeatable, and nothing else", () => {
    assert.equal(isRepeatable({}), true);
    assert.equal(isRepeatable({ method: "head" }), true);
    assert.equal(isRepeatable({ method: "POST", headers: [["IDEMPOTENCY-KEY", "k"]] }), true);
    assert.equal(isRepeatable({ method: "POST", headers: { "x-hold-reply": "t" } }), false);
    assert.equal(isRepeatable({ method: "DELETE" }), false);
    assert.equal(shouldRetry(connectFailed("ECONNREFUSED"), { method: "DELETE" }), true);
    assert.equal(shouldRetry(reset(), { method: "DELETE" }), false);
  });

  it("waits about 250, 500 and 1000 ms, each moved by up to a fifth either way", () => {
    assert.deepEqual([1, 2, 3].map((attempt) => retryDelayMs(attempt, 250, 0.5)), [250, 500, 1000]);
    assert.equal(retryDelayMs(1, 250, 0), 200);
    assert.equal(retryDelayMs(1, 250, 0.9999), 300);
    assert.equal(retryDelayMs(3, 250, 0), 800);
  });

  it("reads CREW_CONNECT_RETRIES, 3 by default, and refuses anything but a whole number from 0 up", () => {
    const log = (): void => undefined;
    const policy = connectRetryPolicyFromEnv({}, log);
    assert.equal(policy.retries, DEFAULT_CONNECT_RETRIES);
    assert.equal(DEFAULT_CONNECT_RETRIES, 3);
    assert.equal(policy.backoffMs, DEFAULT_CONNECT_BACKOFF_MS);
    assert.equal(policy.log, log);
    assert.equal(connectRetryPolicyFromEnv({ [CONNECT_RETRIES_ENV]: " 5 " }, log).retries, 5);
    assert.equal(connectRetryPolicyFromEnv({ [CONNECT_RETRIES_ENV]: "" }, log).retries, 3);
    assert.throws(() => connectRetryPolicyFromEnv({ [CONNECT_RETRIES_ENV]: "lots" }, log), /CREW_CONNECT_RETRIES must be a non-negative integer/);
    assert.throws(() => connectRetryPolicyFromEnv({ [CONNECT_RETRIES_ENV]: "-1" }, log), RangeError);
  });
});

/** A port nothing listens on, a moment ago, and never one fetch refuses to connect to. */
async function freePort(): Promise<number> {
  const probe = createNetServer();
  const port = await listen(probe, 0);
  await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
  return port;
}

async function stop(server: Server): Promise<void> {
  if (server.listening) {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

describe("against a real server", () => {
  it("connects once the service listens, after a refused first try, and logs the retry", { timeout: 30_000 }, async () => {
    const port = await freePort();
    const server = createServer((_request, response) => {
      response.end("up");
    });
    const logs: LogEntry[] = [];
    try {
      const response = await fetchRetryingConnect(`http://127.0.0.1:${port}/health`, {}, {
        retries: 3,
        backoffMs: 1,
        log: (entry) => logs.push(entry),
        service: "payments",
        // The service starts listening while the crew waits to try again.
        sleep: async () => {
          if (!server.listening) {
            await listen(server, port);
          }
        },
      });
      assert.equal(await response.text(), "up");
      assert.equal(logs.length, 1, JSON.stringify(logs));
      const [line] = logs;
      assert.equal(line?.event, CONNECT_RETRY_EVENT);
      assert.equal(line?.service, "payments");
      assert.equal(line?.method, "GET");
      assert.equal(line?.path, "/health");
      assert.equal(line?.attempt, 1);
      assert.ok(["ECONNREFUSED", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(String(line?.code)), String(line?.code));
    } finally {
      await stop(server);
    }
  });

  it("sends once without a policy, and again with one, when the service drops a GET's connection", async () => {
    let requests = 0;
    const server = createServer((request) => {
      requests += 1;
      request.socket.destroy();
    });
    const url = `http://127.0.0.1:${await listen(server, 0)}/reservations`;
    try {
      await assert.rejects(senderFor("inventory", undefined)(url, {}), /fetch failed/);
      assert.equal(requests, 1, "one try without a policy");
      const logs: LogEntry[] = [];
      const policy = { retries: 2, backoffMs: 1, log: (entry: LogEntry) => logs.push(entry) };
      await assert.rejects(senderFor("inventory", policy)(url, {}), /fetch failed/);
      assert.equal(requests, 4, "and three with two retries");
      assert.deepEqual(
        logs.map((entry) => [entry.service, entry.method, entry.path, entry.attempt]),
        [
          ["inventory", "GET", "/reservations", 1],
          ["inventory", "GET", "/reservations", 2],
        ],
      );
    } finally {
      await stop(server);
    }
  });
});
