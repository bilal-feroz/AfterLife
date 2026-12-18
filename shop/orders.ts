// Deterministic orders for runs and tests: the same seed always places the same
// orders, so a crash run can be repeated and compared with the last one.

import type { DatabaseSync } from "node:sqlite";
import { inTransaction } from "../services/kit/db.ts";
import { requireNonNegativeInteger } from "../services/kit/service.ts";
import { insertOrder, type NewOrder, type Order } from "./db.ts";

export type CatalogItem = { sku: string; priceCents: number };

export type Customer = { id: string; address: string };

/** What the shop sells. The SKUs are the inventory service's default stock. */
export const CATALOG: readonly CatalogItem[] = [
  { sku: "SKU-LAMP", priceCents: 4999 },
  { sku: "SKU-MUG", priceCents: 1299 },
  { sku: "SKU-CHAIR", priceCents: 8999 },
];

export const CUSTOMERS: readonly Customer[] = [
  { id: "cus_ada", address: "12 St James's Square, London" },
  { id: "cus_grace", address: "1 Arlington Ridge Rd, Arlington" },
  { id: "cus_alan", address: "Bletchley Park, Milton Keynes" },
  { id: "cus_edsger", address: "Plantage Muidergracht 4, Amsterdam" },
  { id: "cus_barbara", address: "77 Massachusetts Ave, Cambridge" },
];

export const MAX_QUANTITY = 3;

/** A seeded source of numbers in [0, 1) (mulberry32): the same seed gives the same sequence. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)] as T;
}

/** The id of the order at `index` (from 0) placed with `seed`, e.g. `ord_7_000001`. */
export function seededOrderId(seed: number, index: number): string {
  return `ord_${seed}_${String(index + 1).padStart(6, "0")}`;
}

function planOrder(seed: number, index: number, random: () => number): NewOrder {
  const customer = pick(CUSTOMERS, random);
  const item = pick(CATALOG, random);
  const quantity = 1 + Math.floor(random() * MAX_QUANTITY);
  return {
    id: seededOrderId(seed, index),
    customer: customer.id,
    sku: item.sku,
    quantity,
    amountCents: item.priceCents * quantity,
    address: customer.address,
    status: "PENDING",
  };
}

/**
 * An endless source of the orders `seed` places, in order, without touching a
 * database: the first `n` it gives are `planOrders(n, seed)`. For traffic that
 * keeps placing orders all night.
 */
export function orderStream(seed: number): () => NewOrder {
  requireNonNegativeInteger("seed", seed);
  const random = seededRandom(seed);
  let index = 0;
  return () => {
    const order = planOrder(seed, index, random);
    index += 1;
    return order;
  };
}

/** The `n` orders `seed` places, without touching a database. */
export function planOrders(n: number, seed: number): NewOrder[] {
  requireNonNegativeInteger("n", n);
  const next = orderStream(seed);
  return Array.from({ length: n }, () => next());
}

/**
 * Insert the `n` deterministic PENDING orders for `seed`, all or none, and
 * return them as stored. Placing the same seed twice fails on the duplicate ids.
 */
export function placeOrders(db: DatabaseSync, n: number, seed: number): Order[] {
  const orders = planOrders(n, seed);
  return inTransaction(db, () => orders.map((order) => insertOrder(db, order)));
}
