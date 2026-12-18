// Who writes to the shop's audit log on the crew's behalf, in a module both
// the Coroner and the Resurrector import, so neither has to import the other.

import { SAGA_ACTOR } from "../shop/jobs/durable/fulfil-order.ts";

/** Names the Resurrector in the audit log and its log lines. */
export const RESURRECTOR_ACTOR = "resurrector";

/** The Resurrector's audit event when it takes a fence on an order, before it sends any key. */
export const FENCED_EVENT = "fenced";

/**
 * The Resurrector's audit event when a resurrected run has marked the order
 * DONE. It is written in the same transaction as the DONE status, so an order
 * the Resurrector finished always carries it. The Coroner's aftercare looks
 * for it.
 */
export const RESURRECTED_EVENT = "resurrected";

/**
 * Actors whose audit events mean idempotency keys were sent for the order:
 * the saga port, and the Resurrector, which drives the same saga.
 */
export const KEYED_ACTORS: readonly string[] = [SAGA_ACTOR, RESURRECTOR_ACTOR];
