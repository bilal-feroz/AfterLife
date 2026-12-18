// Helpers for tests that drive a running service over HTTP.

import { setTimeout as delay } from "node:timers/promises";

export type Json = Record<string, unknown>;

export type HeaderMap = Record<string, string>;

export type HttpCaller = {
  /** POST a JSON body; a string is sent as it is, so tests can send broken JSON. */
  post(path: string, body?: unknown, headers?: HeaderMap): Promise<Response>;
  get(path: string, headers?: HeaderMap): Promise<Response>;
  /** GET a list endpoint and return its `data`, failing on any status but 200. */
  list(path: string): Promise<Json[]>;
  /** Tokens of the replies the service is holding. */
  heldTokens(): Promise<string[]>;
};

/** Poll `check` until it holds, failing after `timeoutMs`. */
export async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for condition");
    }
    await delay(10);
  }
}

function encodeBody(body: unknown): string | undefined {
  if (body === undefined || typeof body === "string") {
    return body;
  }
  return JSON.stringify(body);
}

/** A caller for the service at `baseUrl`. */
export function httpCaller(baseUrl: string): HttpCaller {
  const get = (path: string, headers: HeaderMap = {}): Promise<Response> =>
    fetch(`${baseUrl}${path}`, { headers });
  return {
    post: (path, body, headers = {}) =>
      fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: encodeBody(body),
      }),
    get,
    list: async (path) => {
      const response = await get(path);
      if (response.status !== 200) {
        throw new Error(`GET ${path} answered ${response.status}`);
      }
      return ((await response.json()) as { data: Json[] }).data;
    },
    heldTokens: async () =>
      ((await (await get("/admin/held")).json()) as { tokens: string[] }).tokens,
  };
}
