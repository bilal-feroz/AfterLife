import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { httpCaller, waitFor, type HttpCaller } from "./testing.ts";

describe("waitFor", () => {
  it("resolves once the check holds", async () => {
    let calls = 0;
    await waitFor(async () => ++calls === 3);
    assert.equal(calls, 3);
  });

  it("fails after the timeout", async () => {
    await assert.rejects(waitFor(async () => false, 20), /timed out/);
  });
});

describe("httpCaller", () => {
  let server: Server;
  let caller: HttpCaller;
  let seen: { method?: string; body: string; headers: Record<string, unknown> }[];

  beforeEach(async () => {
    seen = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      req.on("end", () => {
        seen.push({ method: req.method, body, headers: req.headers });
        if (req.url === "/broken") {
          res.writeHead(500).end();
          return;
        }
        const reply = req.url === "/admin/held" ? { tokens: ["t"] } : { data: [{ id: 1 }] };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    caller = httpCaller(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolveClose) => server.close(resolveClose));
  });

  it("posts JSON, raw strings and empty bodies with extra headers", async () => {
    await caller.post("/a", { x: 1 }, { "x-test": "yes" });
    await caller.post("/a", "{");
    await caller.post("/a");
    assert.deepEqual(
      seen.map((request) => request.body),
      ['{"x":1}', "{", ""],
    );
    assert.equal(seen[0]?.headers["x-test"], "yes");
    assert.equal(seen[0]?.headers["content-type"], "application/json");
  });

  it("gets, lists and reads held tokens", async () => {
    assert.equal((await caller.get("/a", { "x-test": "1" })).status, 200);
    assert.deepEqual(await caller.list("/a"), [{ id: 1 }]);
    assert.deepEqual(await caller.heldTokens(), ["t"]);
  });

  it("fails a list that does not answer 200", async () => {
    await assert.rejects(caller.list("/broken"), /GET \/broken answered 500/);
  });
});
