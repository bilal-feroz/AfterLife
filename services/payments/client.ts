// A typed fetch client for the payments service. Non-2xx replies throw a
// PaymentsApiError carrying the status and the service's error code; network
// failures propagate as fetch raises them. Callers decide what each means.
// Every call is one try, unless `connectRetry` (ClientOptions) is given: then a
// call whose connection dropped is tried again where that is safe
// (services/kit/connect-retry.ts).

import { senderFor, type ClientOptions, type Send } from "../kit/connect-retry.ts";
import type { Charge } from "./store.ts";

export type { Charge, ChargeStatus } from "./store.ts";

export type NewChargeRequest = {
  amount_cents: number;
  customer: string;
  metadata?: { order_id?: string };
};

export type CallOptions = {
  /** Sent as `Idempotency-Key`. */
  idempotencyKey?: string;
  /** Sent as `X-Hold-Reply`: the service commits, then holds the reply until released. */
  holdReply?: string;
  signal?: AbortSignal;
};

/** A charge reply, and whether it was replayed from an earlier request with the same key. */
export type ChargeReply = { charge: Charge; replayed: boolean };

export type ChargeQuery = { order_id?: string; customer?: string };

export type OutageRequest = { down: boolean; search_lag_ms?: number };

export type OutageState = { down: boolean; search_lag_ms: number };

export type Health = { ok: boolean; service: string };

export type PaymentsClient = {
  url: string;
  createCharge(input: NewChargeRequest, options?: CallOptions): Promise<ChargeReply>;
  refund(chargeId: string, options?: CallOptions): Promise<ChargeReply>;
  /** The consistent list API. */
  listCharges(query?: ChargeQuery): Promise<Charge[]>;
  /** The lagging search API: recent charges may be missing. */
  searchCharges(query?: ChargeQuery): Promise<Charge[]>;
  health(): Promise<Health>;
  setOutage(request: OutageRequest): Promise<OutageState>;
  /** Release replies held under `token`. Resolves whether any was waiting. */
  release(token: string): Promise<boolean>;
  heldTokens(): Promise<string[]>;
};

/** A non-2xx reply from the payments service. */
export class PaymentsApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(status: number, code: string, body: unknown) {
    super(`payments service replied ${status} ${code}`);
    this.name = "PaymentsApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

type ApiRequest = {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  options?: CallOptions;
};

type ApiResponse = { headers: Headers; body: unknown };

function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charAt(end - 1) === "/") {
    end--;
  }
  return url.slice(0, end);
}

function withQuery(path: string, query: ChargeQuery): string {
  const params = new URLSearchParams();
  if (query.order_id !== undefined) {
    params.set("order_id", query.order_id);
  }
  if (query.customer !== undefined) {
    params.set("customer", query.customer);
  }
  const text = params.toString();
  return text === "" ? path : `${path}?${text}`;
}

function requestHeaders(request: ApiRequest): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (request.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (request.options?.idempotencyKey !== undefined) {
    headers["idempotency-key"] = request.options.idempotencyKey;
  }
  if (request.options?.holdReply !== undefined) {
    headers["x-hold-reply"] = request.options.holdReply;
  }
  return headers;
}

function parseBody(text: string): unknown {
  if (text === "") {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function errorCode(body: unknown, status: number): string {
  const code = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  return typeof code === "string" ? code : `http_${status}`;
}

async function call(root: string, request: ApiRequest, transport: Send): Promise<ApiResponse> {
  const response = await transport(`${root}${request.path}`, {
    method: request.method,
    headers: requestHeaders(request),
    body: request.body === undefined ? undefined : JSON.stringify(request.body),
    signal: request.options?.signal,
  });
  const body = parseBody(await response.text());
  if (!response.ok) {
    throw new PaymentsApiError(response.status, errorCode(body, response.status), body);
  }
  return { headers: response.headers, body };
}

function toChargeReply(response: ApiResponse): ChargeReply {
  return {
    charge: response.body as Charge,
    replayed: response.headers.get("idempotent-replayed") === "true",
  };
}

function toCharges(response: ApiResponse): Charge[] {
  return (response.body as { data: Charge[] }).data;
}

/**
 * A client for the payments service at `baseUrl`, e.g. `http://127.0.0.1:4100`.
 * One try per call, unless `options.connectRetry` is given.
 */
export function createPaymentsClient(baseUrl: string, options: ClientOptions = {}): PaymentsClient {
  const root = trimTrailingSlashes(baseUrl);
  const transport = senderFor("payments", options.connectRetry);
  const send = (request: ApiRequest): Promise<ApiResponse> => call(root, request, transport);
  return {
    url: root,
    createCharge: async (input, options) =>
      toChargeReply(await send({ method: "POST", path: "/charges", body: input, options })),
    refund: async (chargeId, options) =>
      toChargeReply(
        await send({ method: "POST", path: "/refunds", body: { charge_id: chargeId }, options }),
      ),
    listCharges: async (query = {}) =>
      toCharges(await send({ method: "GET", path: withQuery("/charges", query) })),
    searchCharges: async (query = {}) =>
      toCharges(await send({ method: "GET", path: withQuery("/charges/search", query) })),
    health: async () => (await send({ method: "GET", path: "/health" })).body as Health,
    setOutage: async (request) =>
      (await send({ method: "POST", path: "/admin/outage", body: request })).body as OutageState,
    release: async (token) => {
      const response = await send({ method: "POST", path: "/admin/release", body: { token } });
      return (response.body as { released: boolean }).released;
    },
    heldTokens: async () =>
      ((await send({ method: "GET", path: "/admin/held" })).body as { tokens: string[] }).tokens,
  };
}
