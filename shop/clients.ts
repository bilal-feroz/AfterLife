// Typed fetch clients for the services the shop's jobs call. Payments has its
// own client in services/payments; this adds inventory, shipping and mail in
// the same style, and bundles all four. Non-2xx replies throw a
// ServiceApiError carrying the service, the status and the service's error
// code; network failures propagate as fetch raises them.
//
// By default every call is one try. The crew passes `connectRetry`
// (ClientOptions) so a call whose connection dropped is tried again where that
// is safe (services/kit/connect-retry.ts); the shop's own worker never does.

import { senderFor, type ClientOptions, type Send } from "../services/kit/connect-retry.ts";
import { createPaymentsClient, type CallOptions, type PaymentsClient } from "../services/payments/client.ts";
import type { Reservation, Stock } from "../services/inventory/store.ts";
import type { Message } from "../services/mail/store.ts";
import type { Shipment } from "../services/shipping/store.ts";
import type { ServiceUrls } from "../services/start-all.ts";

export type { CallOptions, PaymentsClient } from "../services/payments/client.ts";
export type { ClientOptions } from "../services/kit/connect-retry.ts";
export type { Message, Reservation, Shipment, Stock };

export type ReservationRequest = { order_id: string; sku: string; quantity: number };

export type ShipmentRequest = { order_id: string; address: string };

export type MessageRequest = { to: string; order_id: string; subject: string; body: string };

export type InventoryClient = {
  url: string;
  reserve(input: ReservationRequest, options?: CallOptions): Promise<Reservation>;
  release(reservationId: string, options?: CallOptions): Promise<Reservation>;
  listReservations(orderId?: string): Promise<Reservation[]>;
  getStock(sku: string): Promise<Stock>;
};

export type ShippingClient = {
  url: string;
  createShipment(input: ShipmentRequest, options?: CallOptions): Promise<Shipment>;
  cancelShipment(shipmentId: string, options?: CallOptions): Promise<Shipment>;
  listShipments(orderId?: string): Promise<Shipment[]>;
};

export type MailClient = {
  url: string;
  sendMessage(input: MessageRequest, options?: CallOptions): Promise<Message>;
  listMessages(orderId?: string): Promise<Message[]>;
};

/** One client per outside system the shop talks to. */
export type ServiceClients = {
  payments: PaymentsClient;
  inventory: InventoryClient;
  shipping: ShippingClient;
  mail: MailClient;
};

/** A non-2xx reply from the inventory, shipping or mail service. */
export class ServiceApiError extends Error {
  readonly service: string;
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(service: string, status: number, code: string, body: unknown) {
    super(`${service} service replied ${status} ${code}`);
    this.name = "ServiceApiError";
    this.service = service;
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

type Post = { path: string; body?: unknown; options?: CallOptions };

/** Sends requests to one service and decodes its JSON replies. */
type Transport = {
  url: string;
  get(path: string): Promise<unknown>;
  post(request: Post): Promise<unknown>;
};

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charAt(end - 1) === "/") {
    end--;
  }
  return url.slice(0, end);
}

/** `path`, filtered by `?order_id=` when one is given. */
export function byOrder(path: string, orderId: string | undefined): string {
  return orderId === undefined
    ? path
    : `${path}?${new URLSearchParams({ order_id: orderId }).toString()}`;
}

function headersFor(hasBody: boolean, options: CallOptions = {}): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (hasBody) {
    headers["content-type"] = "application/json";
  }
  if (options.idempotencyKey !== undefined) {
    headers["idempotency-key"] = options.idempotencyKey;
  }
  if (options.holdReply !== undefined) {
    headers["x-hold-reply"] = options.holdReply;
  }
  return headers;
}

function decode(text: string): unknown {
  if (text === "") {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function codeOf(body: unknown, status: number): string {
  const error = typeof body === "object" && body !== null ? Reflect.get(body, "error") : undefined;
  return typeof error === "string" ? error : `http_${status}`;
}

async function readReply(service: string, response: Response): Promise<unknown> {
  const body = decode(await response.text());
  if (!response.ok) {
    throw new ServiceApiError(service, response.status, codeOf(body, response.status), body);
  }
  return body;
}

function createTransport(service: string, baseUrl: string, options: ClientOptions): Transport {
  const url = withoutTrailingSlashes(baseUrl);
  const send: Send = senderFor(service, options.connectRetry);
  return {
    url,
    get: async (path) =>
      readReply(service, await send(`${url}${path}`, { headers: headersFor(false) })),
    post: async ({ path, body, options: call }) =>
      readReply(
        service,
        await send(`${url}${path}`, {
          method: "POST",
          headers: headersFor(body !== undefined, call),
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: call?.signal,
        }),
      ),
  };
}

async function listOf<T>(transport: Transport, path: string): Promise<T[]> {
  return ((await transport.get(path)) as { data: T[] }).data;
}

function recordPath(collection: string, id: string, action: string): string {
  return `/${collection}/${encodeURIComponent(id)}/${action}`;
}

/** A client for the inventory service at `baseUrl`, e.g. `http://127.0.0.1:4101`. */
export function createInventoryClient(baseUrl: string, options: ClientOptions = {}): InventoryClient {
  const transport = createTransport("inventory", baseUrl, options);
  return {
    url: transport.url,
    reserve: async (input, options) =>
      (await transport.post({ path: "/reservations", body: input, options })) as Reservation,
    release: async (reservationId, options) =>
      (await transport.post({
        path: recordPath("reservations", reservationId, "release"),
        options,
      })) as Reservation,
    listReservations: (orderId) => listOf<Reservation>(transport, byOrder("/reservations", orderId)),
    getStock: async (sku) => (await transport.get(`/stock/${encodeURIComponent(sku)}`)) as Stock,
  };
}

/** A client for the shipping service at `baseUrl`, e.g. `http://127.0.0.1:4102`. */
export function createShippingClient(baseUrl: string, options: ClientOptions = {}): ShippingClient {
  const transport = createTransport("shipping", baseUrl, options);
  return {
    url: transport.url,
    createShipment: async (input, options) =>
      (await transport.post({ path: "/shipments", body: input, options })) as Shipment,
    cancelShipment: async (shipmentId, options) =>
      (await transport.post({
        path: recordPath("shipments", shipmentId, "cancel"),
        options,
      })) as Shipment,
    listShipments: (orderId) => listOf<Shipment>(transport, byOrder("/shipments", orderId)),
  };
}

/** A client for the mail service at `baseUrl`, e.g. `http://127.0.0.1:4103`. */
export function createMailClient(baseUrl: string, options: ClientOptions = {}): MailClient {
  const transport = createTransport("mail", baseUrl, options);
  return {
    url: transport.url,
    sendMessage: async (input, options) =>
      (await transport.post({ path: "/messages", body: input, options })) as Message,
    listMessages: (orderId) => listOf<Message>(transport, byOrder("/messages", orderId)),
  };
}

/**
 * Clients for all four services, from their base URLs. One try per call,
 * unless `options.connectRetry` is given (the crew's clients).
 */
export function createServiceClients(urls: ServiceUrls, options: ClientOptions = {}): ServiceClients {
  return {
    payments: createPaymentsClient(urls.payments, options),
    inventory: createInventoryClient(urls.inventory, options),
    shipping: createShippingClient(urls.shipping, options),
    mail: createMailClient(urls.mail, options),
  };
}
