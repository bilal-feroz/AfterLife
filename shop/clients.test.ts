import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { LogEntry } from "../services/kit/http.ts";
import { httpCaller, waitFor } from "../services/kit/testing.ts";
import {
  byOrder,
  createInventoryClient,
  createMailClient,
  createServiceClients,
  createShippingClient,
  ServiceApiError,
  type InventoryClient,
  type MailClient,
  type ShippingClient,
} from "./clients.ts";
import { startShopFixture, type ShopFixture } from "./testing.ts";

function serviceError(service: string, status: number, code: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof ServiceApiError);
    assert.equal(error.name, "ServiceApiError");
    assert.equal(error.service, service);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    assert.match(error.message, new RegExp(`^${service} service replied ${status} ${code}$`));
    return true;
  };
}

describe("byOrder", () => {
  it("adds an encoded order_id only when one is given", () => {
    assert.equal(byOrder("/shipments", undefined), "/shipments");
    assert.equal(byOrder("/shipments", "ord_1"), "/shipments?order_id=ord_1");
    assert.equal(byOrder("/shipments", "a b&c"), "/shipments?order_id=a+b%26c");
  });
});

describe("service clients against the real services", () => {
  let fixture: ShopFixture;
  let inventory: InventoryClient;
  let shipping: ShippingClient;
  let mail: MailClient;

  beforeEach(async () => {
    fixture = await startShopFixture();
    ({ inventory, shipping, mail } = fixture.clients);
  });

  afterEach(async () => {
    await fixture.close();
  });

  it("builds one client per service from their URLs, without trailing slashes", () => {
    assert.equal(fixture.clients.payments.url, fixture.urls.payments);
    assert.equal(inventory.url, fixture.urls.inventory);
    assert.equal(shipping.url, fixture.urls.shipping);
    assert.equal(mail.url, fixture.urls.mail);
    assert.equal(createInventoryClient(`${fixture.urls.inventory}//`).url, fixture.urls.inventory);
    const again = createServiceClients(fixture.urls);
    assert.equal(again.mail.url, fixture.urls.mail);
  });

  describe("inventory", () => {
    const request = { order_id: "ord_1", sku: "SKU-LAMP", quantity: 2 };

    it("reserves, lists, reads stock and releases", async () => {
      const reservation = await inventory.reserve(request);
      assert.match(reservation.id, /^res_/);
      assert.equal(reservation.status, "reserved");
      assert.deepEqual(await inventory.listReservations("ord_1"), [reservation]);
      assert.deepEqual(await inventory.listReservations("ord_2"), []);
      assert.equal((await inventory.listReservations()).length, 1);
      assert.deepEqual(await inventory.getStock("SKU-LAMP"), {
        sku: "SKU-LAMP",
        initial: 1000,
        available: 998,
        reserved: 2,
      });

      const released = await inventory.release(reservation.id);
      assert.equal(released.status, "released");
      assert.equal((await inventory.getStock("SKU-LAMP")).available, 1000);
      await assert.rejects(
        inventory.release(reservation.id),
        serviceError("inventory", 409, "reservation_already_released"),
      );
    });

    it("replays a reservation sent again with the same key", async () => {
      const first = await inventory.reserve(request, { idempotencyKey: "reserve-stock:ord_1" });
      const second = await inventory.reserve(request, { idempotencyKey: "reserve-stock:ord_1" });
      assert.deepEqual(second, first);
      assert.equal((await inventory.listReservations("ord_1")).length, 1);
    });

    it("throws the service's error codes", async () => {
      await assert.rejects(
        inventory.reserve({ ...request, quantity: 1001 }),
        serviceError("inventory", 409, "out_of_stock"),
      );
      await assert.rejects(inventory.getStock("SKU-NONE"), (error: unknown) => {
        assert.ok(serviceError("inventory", 404, "sku_not_found")(error));
        assert.deepEqual((error as ServiceApiError).body, { error: "sku_not_found" });
        return true;
      });
      await assert.rejects(
        inventory.release("res_missing"),
        serviceError("inventory", 404, "reservation_not_found"),
      );
    });
  });

  describe("shipping", () => {
    const parcel = { order_id: "ord_1", address: "1 Main St" };

    it("creates, lists and cancels shipments", async () => {
      const shipment = await shipping.createShipment(parcel);
      assert.match(shipment.id, /^shp_/);
      assert.equal(shipment.status, "created");
      assert.deepEqual(await shipping.listShipments("ord_1"), [shipment]);
      assert.equal((await shipping.listShipments()).length, 1);

      const cancelled = await shipping.cancelShipment(shipment.id, { idempotencyKey: "cancel:ord_1" });
      assert.equal(cancelled.status, "cancelled");
      assert.deepEqual(
        await shipping.cancelShipment(shipment.id, { idempotencyKey: "cancel:ord_1" }),
        cancelled,
      );
      await assert.rejects(
        shipping.cancelShipment(shipment.id),
        serviceError("shipping", 409, "shipment_already_cancelled"),
      );
    });

    it("replays a shipment sent again with the same key", async () => {
      const first = await shipping.createShipment(parcel, { idempotencyKey: "create-shipment:ord_1" });
      const second = await shipping.createShipment(parcel, { idempotencyKey: "create-shipment:ord_1" });
      assert.deepEqual(second, first);
      assert.equal((await shipping.listShipments("ord_1")).length, 1);
    });
  });

  describe("mail", () => {
    const email = { to: "ada@example.com", order_id: "ord_1", subject: "Hello", body: "Thanks." };

    it("sends and lists messages", async () => {
      const message = await mail.sendMessage(email);
      assert.match(message.id, /^msg_/);
      assert.equal(message.to, "ada@example.com");
      assert.deepEqual(await mail.listMessages("ord_1"), [message]);
      assert.equal((await mail.listMessages()).length, 1);
    });

    it("refuses a malformed message", async () => {
      await assert.rejects(
        mail.sendMessage({ ...email, to: "nobody" }),
        serviceError("mail", 400, "invalid_request"),
      );
    });

    it("sends X-Hold-Reply, so the reply waits until it is released", async () => {
      const pending = mail.sendMessage(email, { holdReply: "after-email" });
      const admin = httpCaller(fixture.urls.mail);
      await waitFor(async () => (await admin.heldTokens()).includes("after-email"));
      assert.equal((await mail.listMessages("ord_1")).length, 1);
      await admin.post("/admin/release", { token: "after-email" });
      assert.equal((await pending).order_id, "ord_1");
    });

    it("gives up on a held reply when the signal aborts", async () => {
      const controller = new AbortController();
      const pending = mail.sendMessage(email, { holdReply: "hold-1", signal: controller.signal });
      const admin = httpCaller(fixture.urls.mail);
      await waitFor(async () => (await admin.heldTokens()).includes("hold-1"));
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
    });
  });
});

describe("service clients against a broken upstream", () => {
  let upstream: Server;
  let baseUrl: string;

  beforeEach(async () => {
    upstream = createServer((req, res) => {
      if (req.url?.startsWith("/shipments") === true) {
        res.writeHead(502, { "content-type": "text/plain" }).end("Bad gateway");
        return;
      }
      res.writeHead(500).end();
    });
    await new Promise<void>((resolveListen) => upstream.listen(0, "127.0.0.1", resolveListen));
    baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    upstream.closeAllConnections();
    await new Promise((resolveClose) => upstream.close(resolveClose));
  });

  it("reports a non-JSON error body as text", async () => {
    await assert.rejects(createShippingClient(baseUrl).listShipments(), (error: unknown) => {
      assert.ok(serviceError("shipping", 502, "http_502")(error));
      assert.equal((error as ServiceApiError).body, "Bad gateway");
      return true;
    });
  });

  it("reports an empty error body as undefined", async () => {
    await assert.rejects(createMailClient(baseUrl).listMessages("ord_1"), (error: unknown) => {
      assert.ok(serviceError("mail", 500, "http_500")(error));
      assert.equal((error as ServiceApiError).body, undefined);
      return true;
    });
  });

  it("never tries an HTTP error again, even with the crew's connect retries", async () => {
    const logs: LogEntry[] = [];
    const shipping = createShippingClient(baseUrl, { connectRetry: { retries: 3, backoffMs: 1, log: (entry) => logs.push(entry) } });
    await assert.rejects(shipping.listShipments(), serviceError("shipping", 502, "http_502"));
    assert.deepEqual(logs, []);
  });
});

describe("a connection the service drops", () => {
  let server: Server;
  let requests: string[];
  let url: string;

  beforeEach(async () => {
    requests = [];
    server = createServer((req) => {
      requests.push(`${req.method} ${req.url}`);
      req.socket.destroy();
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolveClose) => server.close(resolveClose));
  });

  function urls() {
    return { payments: url, inventory: url, shipping: url, mail: url };
  }

  it("is one try per call by default, for every client", async () => {
    const clients = createServiceClients(urls());
    await assert.rejects(clients.payments.listCharges(), /fetch failed/);
    await assert.rejects(clients.inventory.listReservations(), /fetch failed/);
    await assert.rejects(clients.shipping.listShipments(), /fetch failed/);
    await assert.rejects(clients.mail.listMessages(), /fetch failed/);
    assert.equal(requests.length, 4);
  });

  it("is tried again with the crew's policy for a GET or a POST with an idempotency key, and never for a POST without one", async () => {
    const logs: LogEntry[] = [];
    const clients = createServiceClients(urls(), { connectRetry: { retries: 1, backoffMs: 1, log: (entry) => logs.push(entry) } });
    await assert.rejects(clients.payments.listCharges({ order_id: "ord_1" }), /fetch failed/);
    await assert.rejects(clients.inventory.listReservations(), /fetch failed/);
    const shipment = { order_id: "ord_1", address: "1 Main Street" };
    await assert.rejects(clients.shipping.createShipment(shipment, { idempotencyKey: "ship:ord_1" }), /fetch failed/);
    const message = { to: "cus_ada", order_id: "ord_1", subject: "s", body: "b" };
    await assert.rejects(clients.mail.sendMessage(message), /fetch failed/);
    assert.deepEqual(requests, [
      "GET /charges?order_id=ord_1",
      "GET /charges?order_id=ord_1",
      "GET /reservations",
      "GET /reservations",
      "POST /shipments",
      "POST /shipments",
      "POST /messages",
    ]);
    assert.deepEqual(
      logs.map((entry) => [entry.service, entry.method, entry.path, entry.attempt]),
      [
        ["payments", "GET", "/charges", 1],
        ["inventory", "GET", "/reservations", 1],
        ["shipping", "POST", "/shipments", 1],
      ],
    );
    assert.doesNotMatch(JSON.stringify(logs), /ship:ord_1|1 Main Street/, "no header value or body is logged");
  });
});
