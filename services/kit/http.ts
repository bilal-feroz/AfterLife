// The HTTP kit every mock service is built on: JSON replies and request
// parsing, a tiny router, an outage switch, `GET /health`, and hold-and-release.
// Mutating routes honour `X-Hold-Reply: <token>`: the change commits, then the
// reply waits for `POST /admin/release` or for the caller to hang up. That is
// how the chaos harness makes "it happened, but the caller never heard back".

import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo, Server } from "node:net";

/** Services listen on the loopback interface only, so nothing they serve leaves this machine. */
export const HOST = "127.0.0.1";

/**
 * The origin of a service on this machine. Plain HTTP is enough: the traffic
 * never leaves the loopback interface that `HOST` names.
 */
const LOOPBACK_ORIGIN = "http://127.0.0.1";

const MAX_BODY_BYTES = 1024 * 1024;

/**
 * The Fetch standard's bad ports (https://fetch.spec.whatwg.org/#bad-port):
 * fetch refuses to connect to any of them, with `TypeError: fetch failed`,
 * cause `bad port`. A service on one of them cannot be reached by the shop.
 */
export const FETCH_BAD_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111,
  113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548,
  554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** How many more times `listen` asks for a free port after the system gave it one fetch refuses. */
export const BAD_PORT_RETRIES = 5;

export type Clock = () => Date;
export type LogEntry = Record<string, unknown>;
export type Logger = (entry: LogEntry) => void;

export type Reply = { status: number; body: unknown; headers?: Record<string, string> };

export type Result<T> = { ok: true; value: T } | { ok: false; reply: Reply };

/** Values captured by `:name` segments of a route's path. */
export type Params = Readonly<Record<string, string>>;

/** A request's path and query, split from its request line. */
export type RequestTarget = { readonly pathname: string; readonly searchParams: URLSearchParams };

export type RouteInput<C> = { ctx: C; req: IncomingMessage; target: RequestTarget; params: Params };

export type Handler<C> = (input: RouteInput<C>) => Reply | Promise<Reply>;

export type Route<C> = {
  method: "GET" | "POST";
  /** Literal segments and `:name` captures, e.g. `/reservations/:id/release`. */
  path: string;
  handler: Handler<C>;
  /** Mutating routes honour X-Hold-Reply. */
  mutating?: boolean;
};

export type RouteMatch<C> = { route: Route<C>; params: Params };

export type Router<C> = (method: string | undefined, pathname: string) => RouteMatch<C> | undefined;

/** Extra settings a service lets `POST /admin/outage` change besides `down`. */
export type OutageExtension = {
  fields: readonly string[];
  /** Validate the extra fields; the returned function applies them. */
  parse(body: Record<string, unknown>): Result<() => void>;
  /** The extra fields of the outage state reply. */
  describe(): Record<string, unknown>;
};

export type ServiceDefinition<C> = {
  /** Names the service in `/health` and in log lines. */
  name: string;
  /** Port 0 picks a free port fetch can reach. A port fetch refuses (FETCH_BAD_PORTS) is refused at startup. */
  port: number;
  ctx: C;
  routes: readonly Route<C>[];
  log: Logger;
  outage?: OutageExtension;
  /** Runs once the server has stopped, or when it fails to start: close the database here. */
  onClose(): void;
};

export type RunningService = {
  url: string;
  /** Drops held replies, stops the server and runs `onClose`. Calling it again is harmless. */
  close(): Promise<void>;
};

type HeldReplies = Map<string, Set<() => void>>;

type KitState = { down: boolean; held: HeldReplies };

/** Write one JSON object per line to stdout. */
export function logLine(entry: LogEntry): void {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

// ---------------------------------------------------------------------------
// Replies and request parsing

export function reply(status: number, body: unknown, headers?: Record<string, string>): Reply {
  return headers === undefined ? { status, body } : { status, body, headers };
}

export function errorReply(status: number, error: string, message?: string): Reply {
  return reply(status, message === undefined ? { error } : { error, message });
}

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function invalid(message: string): Result<never> {
  return { ok: false, reply: errorReply(400, "invalid_request", message) };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}

/** A JSON object that holds no keys outside `allowed`. */
export function parseObject(
  body: unknown,
  allowed: readonly string[],
): Result<Record<string, unknown>> {
  if (!isRecord(body)) {
    return invalid("body must be a JSON object");
  }
  const extra = Object.keys(body).find((key) => !allowed.includes(key));
  return extra === undefined ? ok(body) : invalid(`unknown parameter: ${extra}`);
}

/** Pick `fields` from `object`, each of which must be a non-empty string. */
export function requireStrings<K extends string>(
  object: Record<string, unknown>,
  fields: readonly K[],
): Result<Record<K, string>> {
  const values: Partial<Record<K, string>> = {};
  for (const field of fields) {
    const value = object[field];
    if (!isNonEmptyString(value)) {
      return invalid(`${field} must be a non-empty string`);
    }
    values[field] = value;
  }
  return ok(values as Record<K, string>);
}

/** A JSON object holding exactly `fields`, each a non-empty string. */
export function parseStringFields<K extends string>(
  body: unknown,
  fields: readonly K[],
): Result<Record<K, string>> {
  const object = parseObject(body, fields);
  return object.ok ? requireStrings(object.value, fields) : object;
}

export function parseStringField(body: unknown, field: string): Result<string> {
  const fields = parseStringFields(body, [field]);
  return fields.ok ? ok(fields.value[field] as string) : fields;
}

/**
 * Split a request target such as `/reservations?order_id=ord_1` into its path
 * and its decoded query. Nothing is resolved against a host: the target only
 * names a path on this service. The path keeps its percent-encoding (the
 * router decodes captures), a fragment is dropped, and an empty path is `/`.
 */
export function parseRequestTarget(target: string | undefined): RequestTarget {
  const raw = target ?? "";
  const fragmentStart = raw.indexOf("#");
  const withoutFragment = fragmentStart === -1 ? raw : raw.slice(0, fragmentStart);
  const queryStart = withoutFragment.indexOf("?");
  const path = queryStart === -1 ? withoutFragment : withoutFragment.slice(0, queryStart);
  const query = queryStart === -1 ? "" : withoutFragment.slice(queryStart + 1);
  return { pathname: path === "" ? "/" : path, searchParams: new URLSearchParams(query) };
}

/** An optional query parameter, refused when given but empty. */
export function readQuery(target: RequestTarget, name: string): Result<string | undefined> {
  const value = target.searchParams.get(name);
  if (value === "") {
    return invalid(`${name} must not be empty when given`);
  }
  return ok(value ?? undefined);
}

export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw.join(", ") : raw;
}

/**
 * Read the whole body as JSON. Oversized bodies are drained, then refused.
 * An empty body is invalid JSON unless the caller names a value to read it as.
 */
export async function readJsonBody(req: IncomingMessage, emptyAs?: unknown): Promise<Result<unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size <= MAX_BODY_BYTES) {
      chunks.push(buffer);
    }
  }
  if (size > MAX_BODY_BYTES) {
    return { ok: false, reply: errorReply(413, "body_too_large") };
  }
  if (size === 0 && emptyAs !== undefined) {
    return ok(emptyAs);
  }
  try {
    return ok(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    return { ok: false, reply: errorReply(400, "invalid_json") };
  }
}

// ---------------------------------------------------------------------------
// Router

function splitPath(path: string): string[] {
  return path.split("/").slice(1);
}

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** Match `pathname` against a route path, returning the `:name` captures. */
export function matchPath(pattern: string, pathname: string): Params | undefined {
  const wanted = splitPath(pattern);
  const given = splitPath(pathname);
  if (wanted.length !== given.length) {
    return undefined;
  }
  const params: Record<string, string> = {};
  for (const [index, segment] of wanted.entries()) {
    const actual = given[index] as string;
    if (!segment.startsWith(":")) {
      if (segment !== actual) {
        return undefined;
      }
      continue;
    }
    const value = decodeSegment(actual);
    if (value === undefined || value === "") {
      return undefined;
    }
    params[segment.slice(1)] = value;
  }
  return params;
}

/** The first route whose method and path match, tried in the order given. */
export function createRouter<C>(routes: readonly Route<C>[]): Router<C> {
  return (method, pathname) => {
    for (const route of routes) {
      const params = route.method === method ? matchPath(route.path, pathname) : undefined;
      if (params !== undefined) {
        return { route, params };
      }
    }
    return undefined;
  };
}

// ---------------------------------------------------------------------------
// Held replies

function addHeld(held: HeldReplies, token: string, release: () => void): void {
  const waiting = held.get(token) ?? new Set<() => void>();
  waiting.add(release);
  held.set(token, waiting);
}

function removeHeld(held: HeldReplies, token: string, release: () => void): void {
  const waiting = held.get(token);
  waiting?.delete(release);
  if (waiting?.size === 0) {
    held.delete(token);
  }
}

/** Let every reply held under `token` go. Returns whether any was waiting. */
function releaseHeld(held: HeldReplies, token: string): boolean {
  const waiting = held.get(token);
  if (waiting === undefined) {
    return false;
  }
  held.delete(token);
  for (const release of waiting) {
    release();
  }
  return true;
}

/**
 * Wait until `token` is released (resolves true) or the caller hangs up
 * (resolves false, and the reply is never written).
 */
function waitForRelease(held: HeldReplies, token: string, res: ServerResponse): Promise<boolean> {
  if (res.socket === null || res.socket.destroyed) {
    return Promise.resolve(false);
  }
  return new Promise((resolveHold) => {
    const finish = (delivered: boolean): void => {
      removeHeld(held, token, onRelease);
      res.off("close", onHangUp);
      resolveHold(delivered);
    };
    const onRelease = (): void => finish(true);
    const onHangUp = (): void => finish(false);
    addHeld(held, token, onRelease);
    res.on("close", onHangUp);
  });
}

// ---------------------------------------------------------------------------
// Routes every service gets: health, outage, release and held

type OutageRequest = { down: boolean; apply: () => void };

function parseOutageRequest(
  body: unknown,
  extension: OutageExtension | undefined,
): Result<OutageRequest> {
  const object = parseObject(body, ["down", ...(extension?.fields ?? [])]);
  if (!object.ok) {
    return object;
  }
  const down = object.value.down;
  if (typeof down !== "boolean") {
    return invalid("down must be a boolean");
  }
  const apply = extension === undefined ? ok(() => {}) : extension.parse(object.value);
  return apply.ok ? ok({ down, apply: apply.value }) : apply;
}

function kitRoutes<C>(definition: ServiceDefinition<C>, state: KitState): Route<C>[] {
  const outageState = (): Reply =>
    reply(200, { down: state.down, ...definition.outage?.describe() });
  return [
    {
      method: "GET",
      path: "/health",
      handler: () => reply(200, { ok: true, service: definition.name }),
    },
    {
      method: "POST",
      path: "/admin/outage",
      handler: async ({ req }) => {
        const body = await readJsonBody(req);
        const input = body.ok ? parseOutageRequest(body.value, definition.outage) : body;
        if (!input.ok) {
          return input.reply;
        }
        state.down = input.value.down;
        input.value.apply();
        return outageState();
      },
    },
    {
      method: "POST",
      path: "/admin/release",
      handler: async ({ req }) => {
        const body = await readJsonBody(req);
        const token = body.ok ? parseStringField(body.value, "token") : body;
        return token.ok ? reply(200, { released: releaseHeld(state.held, token.value) }) : token.reply;
      },
    },
    {
      method: "GET",
      path: "/admin/held",
      handler: () => reply(200, { tokens: [...state.held.keys()] }),
    },
  ];
}

// ---------------------------------------------------------------------------
// Server

type Service<C> = { definition: ServiceDefinition<C>; state: KitState; router: Router<C> };

function send(res: ServerResponse, result: Reply): void {
  const text = JSON.stringify(result.body);
  res.writeHead(result.status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    ...result.headers,
  });
  res.end(text);
}

async function handleRequest<C>(
  service: Service<C>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const target = parseRequestTarget(req.url);
  if (service.state.down && !target.pathname.startsWith("/admin/")) {
    send(res, errorReply(503, "service_unavailable"));
    return;
  }
  const match = service.router(req.method, target.pathname);
  if (match === undefined) {
    send(res, errorReply(404, "not_found"));
    return;
  }
  const { route, params } = match;
  const result = await route.handler({ ctx: service.definition.ctx, req, target, params });
  const holdToken = route.mutating === true ? headerValue(req, "x-hold-reply") : undefined;
  if (isNonEmptyString(holdToken) && !(await waitForRelease(service.state.held, holdToken, res))) {
    return;
  }
  send(res, result);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requestListener<C>(service: Service<C>) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    handleRequest(service, req, res).catch((error: unknown) => {
      service.definition.log({
        service: service.definition.name,
        event: "request_failed",
        method: req.method,
        path: req.url,
        error: errorMessage(error),
      });
      if (!res.headersSent && !res.destroyed) {
        send(res, errorReply(500, "internal_error"));
      }
    });
  };
}

/** Whether fetch refuses to connect to `port`: it is one of FETCH_BAD_PORTS. */
export function isFetchBadPort(port: number): boolean {
  return FETCH_BAD_PORTS.has(port);
}

/** The message for a port asked for by number that fetch refuses to connect to. */
export function badPortMessage(port: number): string {
  return `port ${port} is one fetch refuses to connect to (a bad port in the Fetch standard), so nothing in the shop could reach a service there; choose another port`;
}

/** `port`, or a RangeError that says fetch refuses it (badPortMessage). Port 0, a free port, passes. */
export function requireFetchablePort(port: number): number {
  if (isFetchBadPort(port)) {
    throw new RangeError(badPortMessage(port));
  }
  return port;
}

/** What `listen` lets a test swap. */
export type ListenOptions = {
  /** The port the server was given, once it listens. Default: the port of its address. */
  portOf?: (server: Server) => number;
};

function addressPort(server: Server): number {
  return (server.address() as AddressInfo).port;
}

function listenOnce(server: Server, port: number): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, HOST, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
}

/** Stop listening. Never rejects: a server that is not listening is already stopped. */
function stopListening(server: Server): Promise<void> {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}

/**
 * Listen on `port` on 127.0.0.1 and resolve with the port the server got.
 *
 * - A port asked for by number is used as it is. One that fetch refuses to
 *   connect to (FETCH_BAD_PORTS) is refused at once with a RangeError, before
 *   anything listens.
 * - With 0 the system picks a free port. On a machine whose dynamic port range
 *   starts low (Windows can start it at 1024), that can be a port fetch
 *   refuses: the server then stops listening and asks for 0 again, up to
 *   BAD_PORT_RETRIES more times, and throws when every pick was one.
 */
export async function listen(server: Server, port: number, options: ListenOptions = {}): Promise<number> {
  const portOf = options.portOf ?? addressPort;
  if (port !== 0) {
    requireFetchablePort(port);
    await listenOnce(server, port);
    return portOf(server);
  }
  const refused: number[] = [];
  for (;;) {
    await listenOnce(server, 0);
    const given = portOf(server);
    if (!isFetchBadPort(given)) {
      return given;
    }
    refused.push(given);
    await stopListening(server);
    if (refused.length > BAD_PORT_RETRIES) {
      throw new Error(`asked ${refused.length} times for a free port and got only ports fetch refuses to connect to: ${refused.join(", ")}`);
    }
  }
}

async function closeServer(server: HttpServer, onClose: () => void): Promise<void> {
  const closed = new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => (error === undefined ? resolveClose() : rejectClose(error)));
  });
  server.closeAllConnections();
  await closed;
  onClose();
}

/** The address of a service listening on `port` on this machine's loopback interface. */
export function loopbackUrl(port: number): string {
  return `${LOOPBACK_ORIGIN}:${port}`;
}

/**
 * Start a service on 127.0.0.1 with the kit's routes (`GET /health`,
 * `POST /admin/outage`, `POST /admin/release`, `GET /admin/held`) ahead of its
 * own. The returned `url` names the real port, which is never one fetch
 * refuses to connect to (see listen): a free port is picked again, and a port
 * asked for by number is refused.
 */
export async function startService<C>(definition: ServiceDefinition<C>): Promise<RunningService> {
  const state: KitState = { down: false, held: new Map() };
  const router = createRouter([...kitRoutes(definition, state), ...definition.routes]);
  const server = createServer(requestListener({ definition, state, router }));
  let port: number;
  try {
    port = await listen(server, definition.port);
  } catch (error) {
    definition.onClose();
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    url: loopbackUrl(port),
    close: () => (closing ??= closeServer(server, definition.onClose)),
  };
}
