import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { createServer, type Server } from "node:net";
import {
  BAD_PORT_RETRIES,
  badPortMessage,
  createRouter,
  errorMessage,
  headerValue,
  HOST,
  invalid,
  isFetchBadPort,
  isPositiveInteger,
  listen,
  logLine,
  loopbackUrl,
  matchPath,
  ok,
  parseObject,
  parseRequestTarget,
  parseStringField,
  parseStringFields,
  readJsonBody,
  readQuery,
  reply,
  requireFetchablePort,
  requireStrings,
  startService,
  type LogEntry,
  type OutageExtension,
  type Route,
  type RunningService,
} from "./http.ts";
import { httpCaller, waitFor, type HttpCaller, type Json } from "./testing.ts";

describe("request parsing", () => {
  it("accepts an object holding only allowed keys", () => {
    assert.deepEqual(parseObject({ a: 1 }, ["a", "b"]), ok({ a: 1 }));
    assert.deepEqual(parseObject([1], ["a"]), invalid("body must be a JSON object"));
    assert.deepEqual(parseObject(null, ["a"]), invalid("body must be a JSON object"));
    assert.deepEqual(parseObject({ c: 1 }, ["a"]), invalid("unknown parameter: c"));
  });

  it("requires non-empty strings", () => {
    assert.deepEqual(requireStrings({ a: "x", b: "y", c: 1 }, ["a", "b"]), ok({ a: "x", b: "y" }));
    assert.deepEqual(requireStrings({ a: "" }, ["a"]), invalid("a must be a non-empty string"));
    assert.deepEqual(requireStrings({}, ["a"]), invalid("a must be a non-empty string"));
  });

  it("parses an object of exactly the named string fields", () => {
    assert.deepEqual(parseStringFields({ a: "x" }, ["a"]), ok({ a: "x" }));
    assert.equal(parseStringFields({ a: "x", b: "y" }, ["a"]).ok, false);
    assert.equal(parseStringFields("x", ["a"]).ok, false);
    assert.deepEqual(parseStringField({ token: "t" }, "token"), ok("t"));
    assert.equal(parseStringField({ token: 1 }, "token").ok, false);
  });

  it("knows positive integers", () => {
    assert.equal(isPositiveInteger(1), true);
    assert.equal(isPositiveInteger(0), false);
    assert.equal(isPositiveInteger(1.5), false);
    assert.equal(isPositiveInteger("1"), false);
  });

  it("reads an optional query parameter and refuses an empty one", () => {
    assert.deepEqual(readQuery(parseRequestTarget("/r?order_id=o1"), "order_id"), ok("o1"));
    assert.deepEqual(readQuery(parseRequestTarget("/r"), "order_id"), ok(undefined));
    assert.deepEqual(
      readQuery(parseRequestTarget("/r?order_id="), "order_id"),
      invalid("order_id must not be empty when given"),
    );
  });

  it("joins a repeated header", () => {
    const req = { headers: { "x-a": ["1", "2"], "x-b": "3" } } as unknown as IncomingMessage;
    assert.equal(headerValue(req, "x-a"), "1, 2");
    assert.equal(headerValue(req, "x-b"), "3");
    assert.equal(headerValue(req, "x-c"), undefined);
  });

  it("reads an empty body as the given value, or refuses it", async () => {
    const empty = (): IncomingMessage =>
      ({ async *[Symbol.asyncIterator]() {} }) as unknown as IncomingMessage;
    assert.deepEqual(await readJsonBody(empty(), {}), ok({}));
    const refused = await readJsonBody(empty());
    assert.equal(refused.ok, false);
  });

  it("builds replies with and without headers", () => {
    assert.deepEqual(reply(200, { a: 1 }), { status: 200, body: { a: 1 } });
    assert.deepEqual(reply(200, null, { "X-A": "1" }), {
      status: 200,
      body: null,
      headers: { "X-A": "1" },
    });
  });

  it("describes any thrown value", () => {
    assert.equal(errorMessage(new Error("boom")), "boom");
    assert.equal(errorMessage("plain"), "plain");
  });
});

describe("parseRequestTarget", () => {
  it("splits the path from a query string and decodes the query", () => {
    const target = parseRequestTarget("/reservations?order_id=ord_1&sku=SKU%20LAMP&note=a+b");
    assert.equal(target.pathname, "/reservations");
    assert.equal(target.searchParams.get("order_id"), "ord_1");
    assert.equal(target.searchParams.get("sku"), "SKU LAMP");
    assert.equal(target.searchParams.get("note"), "a b");
    assert.equal(target.searchParams.get("missing"), null);
  });

  it("keeps repeated values and decodes encoded characters, & and = included", () => {
    const target = parseRequestTarget("/messages?tag=%E2%9C%93&tag=a%26b%3Dc");
    assert.equal(target.pathname, "/messages");
    assert.deepEqual(target.searchParams.getAll("tag"), ["\u2713", "a&b=c"]);
  });

  it("keeps a path with no query as sent, percent-encoding included", () => {
    const target = parseRequestTarget("/stock/SKU%2FLAMP");
    assert.equal(target.pathname, "/stock/SKU%2FLAMP");
    assert.equal(target.searchParams.toString(), "");
    assert.deepEqual(matchPath("/stock/:sku", target.pathname), { sku: "SKU/LAMP" });
  });

  it("reads an empty query, a missing path and a fragment", () => {
    const emptyQuery = parseRequestTarget("/shipments?");
    assert.equal(emptyQuery.pathname, "/shipments");
    assert.equal(emptyQuery.searchParams.toString(), "");
    assert.equal(parseRequestTarget(undefined).pathname, "/");
    assert.equal(parseRequestTarget("").pathname, "/");
    const bare = parseRequestTarget("?order_id=o1");
    assert.equal(bare.pathname, "/");
    assert.equal(bare.searchParams.get("order_id"), "o1");
    const withFragment = parseRequestTarget("/health?a=1#part?b=2");
    assert.equal(withFragment.pathname, "/health");
    assert.equal(withFragment.searchParams.get("a"), "1");
    assert.equal(withFragment.searchParams.has("b"), false);
    assert.equal(parseRequestTarget("/health#top").pathname, "/health");
  });

  it("never resolves a target against a host", () => {
    const target = parseRequestTarget("//elsewhere.example/charges?order_id=o1");
    assert.equal(target.pathname, "//elsewhere.example/charges");
    assert.equal(target.searchParams.get("order_id"), "o1");
  });
});

describe("ports fetch refuses", () => {
  /** A port-0 listen whose picks are `given` in turn, then `fallback` for good: the real port is never asked for. */
  function scriptedPicks(given: readonly number[], fallback: number): { picks: () => number; portOf: (server: Server) => number } {
    let picks = 0;
    return {
      picks: () => picks,
      portOf: () => {
        picks += 1;
        return given[picks - 1] ?? fallback;
      },
    };
  }

  function stop(server: Server): Promise<void> {
    return new Promise((resolveClose) => server.close(() => resolveClose()));
  }

  it("knows the Fetch standard's bad ports at 1024 and above, and none the services use", () => {
    const bad = [1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080];
    for (const port of bad) {
      assert.equal(isFetchBadPort(port), true, String(port));
    }
    for (const port of [0, 1024, 4100, 4101, 4102, 4103, 5100, 49_152, 65_535]) {
      assert.equal(isFetchBadPort(port), false, String(port));
    }
    assert.equal(requireFetchablePort(4100), 4100);
    assert.equal(requireFetchablePort(0), 0, "a free port passes");
    assert.throws(() => requireFetchablePort(6000), (error: unknown) => error instanceof RangeError && error.message === badPortMessage(6000));
    assert.match(badPortMessage(6000), /^port 6000 is one fetch refuses to connect to \(a bad port in the Fetch standard\).*choose another port$/);
  });

  it("listens on a free port and says which", async () => {
    const server = createServer();
    try {
      const port = await listen(server, 0);
      assert.equal(server.listening, true);
      assert.equal(port, (server.address() as { port: number }).port);
      assert.equal(isFetchBadPort(port), false);
    } finally {
      await stop(server);
    }
  });

  it("lets go of a free port fetch refuses and asks again, until it gets one fetch takes", async () => {
    const server = createServer();
    const script = scriptedPicks([6000, 10080], 5100);
    try {
      const port = await listen(server, 0, { portOf: script.portOf });
      assert.equal(port, 5100, "the first pick fetch takes");
      assert.equal(script.picks(), 3, "two bad picks, each let go before the next listen");
      assert.equal(server.listening, true);
    } finally {
      await stop(server);
    }
  });

  it("gives up after BAD_PORT_RETRIES more picks fetch refuses, and is left not listening", async () => {
    const server = createServer();
    const script = scriptedPicks([], 6000);
    await assert.rejects(
      listen(server, 0, { portOf: script.portOf }),
      new RegExp(`^Error: asked ${BAD_PORT_RETRIES + 1} times for a free port and got only ports fetch refuses to connect to: 6000(, 6000)+$`),
    );
    assert.equal(script.picks(), BAD_PORT_RETRIES + 1);
    assert.equal(server.listening, false);
  });

  it("refuses a bad port asked for by number at once, before anything listens, and never changes it", async () => {
    const server = createServer();
    const script = scriptedPicks([], 5100);
    await assert.rejects(listen(server, 6000, { portOf: script.portOf }), (error: unknown) => error instanceof RangeError && /port 6000/.test(error.message));
    await assert.rejects(listen(server, 10080, { portOf: script.portOf }), RangeError);
    assert.equal(script.picks(), 0);
    assert.equal(server.listening, false);
  });
});

describe("loopbackUrl", () => {
  it("names a port on the loopback interface the services listen on", () => {
    assert.equal(loopbackUrl(4100), "http://127.0.0.1:4100");
    assert.equal(new URL(loopbackUrl(1)).hostname, HOST);
  });
});

describe("router", () => {
  it("matches literal segments and captures decoded params", () => {
    assert.deepEqual(matchPath("/health", "/health"), {});
    assert.deepEqual(matchPath("/stock/:sku", "/stock/SKU%20LAMP"), { sku: "SKU LAMP" });
    assert.deepEqual(matchPath("/r/:id/release", "/r/res_1/release"), { id: "res_1" });
  });

  it("refuses other paths, empty captures and broken escapes", () => {
    assert.equal(matchPath("/health", "/health/"), undefined);
    assert.equal(matchPath("/health", "/other"), undefined);
    assert.equal(matchPath("/r/:id/release", "/r/res_1/cancel"), undefined);
    assert.equal(matchPath("/stock/:sku", "/stock/"), undefined);
    assert.equal(matchPath("/stock/:sku", "/stock/%E0%A4%A"), undefined);
  });

  it("picks the first route with the same method and a matching path", () => {
    const first = { method: "GET", path: "/a/:x", handler: () => reply(200, 1) } as const;
    const second = { method: "GET", path: "/a/b", handler: () => reply(200, 2) } as const;
    const post = { method: "POST", path: "/a/b", handler: () => reply(200, 3) } as const;
    const route = createRouter<null>([first, second, post]);
    assert.equal(route("GET", "/a/b")?.route, first);
    assert.deepEqual(route("GET", "/a/b")?.params, { x: "b" });
    assert.equal(route("POST", "/a/b")?.route, post);
    assert.equal(route("PUT", "/a/b"), undefined);
    assert.equal(route(undefined, "/a/b"), undefined);
  });
});

describe("logLine", () => {
  it("writes one JSON object per line with a timestamp", () => {
    const write = mock.method(process.stdout, "write", () => true);
    try {
      logLine({ event: "hello" });
    } finally {
      write.mock.restore();
    }
    const text = String(write.mock.calls[0]?.arguments[0]);
    assert.ok(text.endsWith("\n"));
    const entry = JSON.parse(text) as Json;
    assert.equal(entry.event, "hello");
    assert.equal(typeof entry.at, "string");
  });
});

describe("startService", () => {
  type Ctx = { counter: number };
  let service: RunningService;
  let http: HttpCaller;
  let logs: LogEntry[];
  let closed: number;
  let ctx: Ctx;

  const routes: readonly Route<Ctx>[] = [
    {
      method: "POST",
      path: "/count",
      handler: ({ ctx: state }) => reply(201, { counter: ++state.counter }),
      mutating: true,
    },
    { method: "GET", path: "/count", handler: ({ ctx: state }) => reply(200, state) },
    {
      method: "GET",
      path: "/echo/:word",
      handler: ({ params, target }) =>
        reply(200, { word: params.word, q: target.searchParams.get("q") }),
      mutating: true,
    },
    {
      method: "GET",
      path: "/fail",
      handler: () => {
        throw new Error("handler broke");
      },
    },
    {
      method: "GET",
      path: "/fail-oddly",
      handler: () => {
        throw "not an error";
      },
    },
  ];

  async function start(outage?: OutageExtension): Promise<void> {
    service = await startService({
      name: "toy",
      port: 0,
      ctx,
      routes,
      log: (entry) => logs.push(entry),
      onClose: () => closed++,
      ...(outage === undefined ? {} : { outage }),
    });
    http = httpCaller(service.url);
  }

  beforeEach(async () => {
    logs = [];
    closed = 0;
    ctx = { counter: 0 };
    await start();
  });

  afterEach(async () => {
    await service.close();
  });

  it("answers GET /health with the service's name", async () => {
    const response = await http.get("/health");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, service: "toy" });
    assert.match(service.url, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  });

  it("parses an encoded path and query from the request line", async () => {
    const encoded = await http.get("/echo/hi%20there?q=a%26b%3Dc");
    assert.deepEqual(await encoded.json(), { word: "hi there", q: "a&b=c" });
    const plain = await http.get("/echo/plain");
    assert.deepEqual(await plain.json(), { word: "plain", q: null });
  });

  it("routes by method and path, with params and the query", async () => {
    assert.equal((await http.post("/count", {})).status, 201);
    assert.deepEqual(await (await http.get("/count")).json(), { counter: 1 });
    assert.deepEqual(await (await http.get("/echo/hi?q=1")).json(), { word: "hi", q: "1" });
    const response = await http.get("/nowhere");
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "not_found" });
    assert.equal((await http.post("/health", {})).status, 404);
  });

  it("answers 500 and logs one entry when a handler throws", async () => {
    const response = await http.get("/fail");
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "internal_error" });
    assert.equal((await http.get("/fail-oddly")).status, 500);
    assert.deepEqual(logs, [
      { service: "toy", event: "request_failed", method: "GET", path: "/fail", error: "handler broke" },
      {
        service: "toy",
        event: "request_failed",
        method: "GET",
        path: "/fail-oddly",
        error: "not an error",
      },
    ]);
  });

  describe("outage mode", () => {
    it("answers 503 everywhere but /admin/ while down", async () => {
      const down = await http.post("/admin/outage", { down: true });
      assert.deepEqual(await down.json(), { down: true });
      for (const response of [
        await http.get("/health"),
        await http.post("/count", {}),
        await http.get("/nowhere"),
      ]) {
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { error: "service_unavailable" });
      }
      assert.equal(ctx.counter, 0);
      assert.deepEqual(await http.heldTokens(), []);

      assert.deepEqual(await (await http.post("/admin/outage", { down: false })).json(), {
        down: false,
      });
      assert.equal((await http.get("/health")).status, 200);
    });

    it("refuses a malformed outage request and fields the service does not take", async () => {
      for (const body of ["{", [true], {}, { down: "yes" }, { down: true, search_lag_ms: 5 }]) {
        const response = await http.post("/admin/outage", body);
        assert.equal(response.status, 400, JSON.stringify(body));
      }
      assert.equal((await http.get("/health")).status, 200);
    });

    it("lets a service add its own outage settings", async () => {
      await service.close();
      let slowness = 1;
      await start({
        fields: ["slowness"],
        parse: ({ slowness: value }) => {
          if (typeof value !== "number") {
            return invalid("slowness must be a number");
          }
          const next: number = value;
          return ok(() => {
            slowness = next;
          });
        },
        describe: () => ({ slowness }),
      });
      const changed = await http.post("/admin/outage", { down: true, slowness: 7 });
      assert.deepEqual(await changed.json(), { down: true, slowness: 7 });
      const refused = await http.post("/admin/outage", { down: false, slowness: "x" });
      assert.equal(refused.status, 400);
      assert.equal((await http.get("/health")).status, 503);
    });
  });

  describe("held replies", () => {
    it("commits, then replies only once released", async () => {
      let settled = false;
      const pending = http.post("/count", {}, { "X-Hold-Reply": "t1" }).then((response) => {
        settled = true;
        return response;
      });
      await waitFor(async () => (await http.heldTokens()).includes("t1"));
      assert.equal(ctx.counter, 1);
      assert.equal(settled, false);

      const release = await http.post("/admin/release", { token: "t1" });
      assert.deepEqual(await release.json(), { released: true });
      const response = await pending;
      assert.equal(response.status, 201);
      assert.deepEqual(await response.json(), { counter: 1 });
      assert.deepEqual(await http.heldTokens(), []);
    });

    it("releases every reply held under one token, and nothing twice", async () => {
      const first = http.post("/count", {}, { "X-Hold-Reply": "t2" });
      const second = http.post("/count", {}, { "X-Hold-Reply": "t2" });
      await waitFor(async () => ctx.counter === 2);
      await waitFor(async () => (await http.heldTokens()).includes("t2"));
      await http.post("/admin/release", { token: "t2" });
      const statuses = (await Promise.all([first, second])).map((response) => response.status);
      assert.deepEqual(statuses, [201, 201]);
      const again = await http.post("/admin/release", { token: "t2" });
      assert.deepEqual(await again.json(), { released: false });
    });

    it("drops a held reply when the caller hangs up", async () => {
      const controller = new AbortController();
      const pending = fetch(`${service.url}/count`, {
        method: "POST",
        headers: { "X-Hold-Reply": "t3" },
        body: "{}",
        signal: controller.signal,
      });
      await waitFor(async () => (await http.heldTokens()).includes("t3"));
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      await waitFor(async () => (await http.heldTokens()).length === 0);
      assert.equal(ctx.counter, 1);
    });

    it("never holds a route that is not mutating, and ignores an empty token", async () => {
      assert.equal((await http.get("/count", { "X-Hold-Reply": "t4" })).status, 200);
      assert.equal((await http.post("/count", {}, { "X-Hold-Reply": "" })).status, 201);
    });

    it("holds any mutating route, even a GET", async () => {
      const pending = http.get("/echo/x", { "X-Hold-Reply": "t5" });
      await waitFor(async () => (await http.heldTokens()).includes("t5"));
      await http.post("/admin/release", { token: "t5" });
      assert.equal((await pending).status, 200);
    });

    it("drops held replies when the service closes", async () => {
      const pending = http.post("/count", {}, { "X-Hold-Reply": "t6" });
      await waitFor(async () => (await http.heldTokens()).includes("t6"));
      await service.close();
      await assert.rejects(pending);
    });

    it("refuses a malformed release request", async () => {
      for (const body of [{}, { token: "" }, { token: 1 }, { token: "t", more: 1 }, "null", "{"]) {
        const response = await http.post("/admin/release", body);
        assert.equal(response.status, 400, JSON.stringify(body));
      }
    });
  });

  describe("bodies", () => {
    const echoBody: Route<Ctx> = {
      method: "POST",
      path: "/body",
      handler: async ({ req }) => {
        const body = await readJsonBody(req);
        return body.ok ? reply(200, { body: body.value }) : body.reply;
      },
    };

    it("parses JSON and refuses broken or oversized bodies", async () => {
      await service.close();
      service = await startService({
        name: "toy",
        port: 0,
        ctx,
        routes: [echoBody],
        log: () => {},
        onClose: () => {},
      });
      http = httpCaller(service.url);
      assert.deepEqual(await (await http.post("/body", { a: 1 })).json(), { body: { a: 1 } });
      const broken = await http.post("/body", "{not json");
      assert.equal(broken.status, 400);
      assert.deepEqual(await broken.json(), { error: "invalid_json" });
      const huge = await http.post("/body", JSON.stringify({ a: "x".repeat(1024 * 1024) }));
      assert.equal(huge.status, 413);
      assert.deepEqual(await huge.json(), { error: "body_too_large" });
    });
  });

  describe("lifecycle", () => {
    it("runs onClose once, however often close is called", async () => {
      await service.close();
      await service.close();
      assert.equal(closed, 1);
    });

    it("runs onClose and fails when the port is taken", async () => {
      const port = Number(new URL(service.url).port);
      let cleaned = false;
      await assert.rejects(
        startService({
          name: "second",
          port,
          ctx,
          routes,
          log: () => {},
          onClose: () => {
            cleaned = true;
          },
        }),
        /EADDRINUSE/,
      );
      assert.equal(cleaned, true);
    });

    it("runs onClose and refuses a port asked for by number that fetch refuses to connect to", async () => {
      let cleaned = false;
      await assert.rejects(
        startService({
          name: "bad-port",
          port: 6000,
          ctx,
          routes,
          log: () => {},
          onClose: () => {
            cleaned = true;
          },
        }),
        (error: unknown) => error instanceof RangeError && error.message === badPortMessage(6000),
      );
      assert.equal(cleaned, true);
    });
  });
});
