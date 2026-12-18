// The mock mail service: an outbox that records every message sent.
// `POST /messages` appends one; it takes an Idempotency-Key and honours
// `X-Hold-Reply` (see services/kit/http.ts). Mail can't be undone, so there
// is no endpoint that deletes or recalls a message.

import {
  invalid,
  logLine,
  ok,
  parseStringFields,
  reply,
  type Logger,
  type Reply,
  type Result,
  type Route,
  type RunningService,
} from "../kit/http.ts";
import { idempotentEndpoint, type IdempotencyContext } from "../kit/idempotency.ts";
import {
  closeOnSignals,
  isMainModule,
  listByOrder,
  serviceConfigFromEnv,
  startDbService,
  startDbServiceFromEnv,
  type DbServiceSpec,
  type Env,
  type ServiceConfig,
  type ServiceOptions,
} from "../kit/service.ts";
import { appendMessage, listMessages, newMessageId, openMailDb } from "./store.ts";

export const DEFAULT_PORT = 4103;
export const DEFAULT_DB_PATH = ".afterlife/services/mail.db";

type MessageRequest = { to: string; orderId: string; subject: string; body: string };

function parseMessageRequest(body: unknown): Result<MessageRequest> {
  const fields = parseStringFields(body, ["to", "order_id", "subject", "body"]);
  if (!fields.ok) {
    return fields;
  }
  const { to, order_id: orderId, subject, body: text } = fields.value;
  return to.includes("@")
    ? ok({ to, orderId, subject, body: text })
    : invalid("to must be an email address");
}

function sendMessage(ctx: IdempotencyContext, input: MessageRequest, at: Date): Reply {
  const message = appendMessage(ctx.db, {
    id: newMessageId(),
    ...input,
    sentAt: at.toISOString(),
  });
  return reply(201, message);
}

const ROUTES: readonly Route<IdempotencyContext>[] = [
  {
    method: "POST",
    path: "/messages",
    handler: idempotentEndpoint(parseMessageRequest, sendMessage),
    mutating: true,
  },
  { method: "GET", path: "/messages", handler: listByOrder(listMessages) },
];

const MAIL: DbServiceSpec = {
  name: "mail",
  envPrefix: "MAIL",
  defaultPort: DEFAULT_PORT,
  defaultDbPath: DEFAULT_DB_PATH,
  routes: ROUTES,
  openDb: openMailDb,
};

/** Start the mail service on 127.0.0.1. Port 0 picks a free port. */
export function startMailServer(options: ServiceOptions): Promise<RunningService> {
  return startDbService(MAIL, options);
}

/** Settings from `PORT`, `MAIL_DB` and `MAIL_KEY_TTL_MS`. */
export function mailConfigFromEnv(env: Env): ServiceConfig {
  return serviceConfigFromEnv(env, MAIL);
}

/** Start from environment settings, creating the database's folder, and log where it listens. */
export function startMailFromEnv(
  env: Env = process.env,
  log: Logger = logLine,
): Promise<RunningService> {
  return startDbServiceFromEnv(MAIL, env, log);
}

if (isMainModule(import.meta.url)) {
  closeOnSignals(await startMailFromEnv());
}
