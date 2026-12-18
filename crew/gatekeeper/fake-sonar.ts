// A stand-in for the SonarQube Cloud Web API, for tests: a node:http server on
// 127.0.0.1 that answers GET requests from a table of routes and records every
// request it receives, so a test can check what the client asked for. Any
// other method gets 405, and an unknown path gets 404 shaped like SonarQube's
// own errors.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeSonarQuery = Record<string, string>;

export type FakeSonarReply = { status: number; body: unknown };

/** Answers one endpoint, such as `api/issues/search`. The request tells, for one, whether the caller sent a token. */
export type FakeSonarRoute = (query: FakeSonarQuery, request: FakeSonarRequest) => FakeSonarReply | Promise<FakeSonarReply>;

export type FakeSonarRequest = {
  method: string;
  /** Without the leading slash, such as `api/issues/search`. */
  path: string;
  query: FakeSonarQuery;
  authorization: string | undefined;
};

export type FakeSonar = {
  url: string;
  requests: FakeSonarRequest[];
  close(): Promise<void>;
};

/** A JSON answer; a string body is sent as it is. */
export function reply(body: unknown, status = 200): FakeSonarReply {
  return { status, body };
}

/** SonarQube's error shape: `{"errors":[{"msg":"..."}]}`. */
export function sonarError(status: number, message: string): FakeSonarReply {
  return reply({ errors: [{ msg: message }] }, status);
}

function requestOf(req: IncomingMessage): FakeSonarRequest {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  return {
    method: req.method ?? "",
    path: url.pathname.replace(/^\/+/, ""),
    query: Object.fromEntries(url.searchParams),
    authorization: req.headers.authorization,
  };
}

async function answer(routes: Readonly<Record<string, FakeSonarRoute>>, request: FakeSonarRequest): Promise<FakeSonarReply> {
  if (request.method !== "GET") {
    return sonarError(405, "The fake SonarQube only answers GET");
  }
  const route = Object.hasOwn(routes, request.path) ? routes[request.path] : undefined;
  if (route === undefined) {
    return sonarError(404, `Unknown url : /${request.path}`);
  }
  try {
    return await route(request.query, request);
  } catch (error) {
    return sonarError(500, error instanceof Error ? error.message : String(error));
  }
}

function send(res: ServerResponse, answered: FakeSonarReply): void {
  const body = typeof answered.body === "string" ? answered.body : JSON.stringify(answered.body);
  res.writeHead(answered.status, { "content-type": "application/json" });
  res.end(body);
}

/** Start the fake on a free port of 127.0.0.1. */
export async function startFakeSonar(routes: Readonly<Record<string, FakeSonarRoute>>): Promise<FakeSonar> {
  const requests: FakeSonarRequest[] = [];
  const server = createServer((req, res) => {
    const request = requestOf(req);
    requests.push(request);
    // Drain any body, so the client never waits on an unread upload.
    req.resume();
    void answer(routes, request).then((answered) => send(res, answered));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
