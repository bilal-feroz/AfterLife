# T07: The Coroner: evidence, rules and the Recovery Manifest

## Goal

For every order stuck in `PROCESSING`, find out what really happened from independent evidence, and decide with fixed rules what is safe to do.

## Build

1. `crew/coroner/evidence.ts`: `gatherEvidence(order, clients)` returns, per system, `{ source, reachable, records, consistent }`:
   - payments via the **list** API (consistent) and the **search** API (lagging), plus a fallback scan for charges with no `order_id` whose amount and customer match (candidates for an untagged legacy charge);
   - inventory reservations, shipments and outbox messages by `order_id`;
   - the shop's own `order_events` audit log.
   An unreachable service is evidence too: record it, never throw.
2. `crew/coroner/rules.ts`: `classify(order, evidence)` returns `{ class, reasons[] }` using the table in `docs/ARCHITECTURE.md`, evaluated top to bottom. Classes: `RESUME`, `SAFE_EXECUTE`, `WAIT_RECHECK`, `RECONCILE`, `QUARANTINE`. Also return `confirmedSteps`: which of reserve, charge, shipment, email are proven done, and the ids that prove them.
   This is a pure function. No model is involved.
3. `crew/coroner/manifest.ts`: `buildManifest(night, entries)` and `writeManifest(dir, manifest)` writing `manifest-<night>.json` and `manifest-<night>.md`. Each entry: order id, class, reasons, confirmed steps, evidence summary, and an `explanation` string.
4. `crew/coroner/explain.ts`: `explain(entry, model)` asks an Omega agent (`agentStep` or a runtime call) for a two-sentence plain-English explanation of the decision. It receives the rule reasons and evidence and is told it can't change the class. Keyless runs use a scripted model from `@future-agi/omega-core/testing`.
5. `crew/coroner/sweep.ts`: `sweep({ db, clients, olderThanMs })` finds stuck orders and returns the manifest.

## Tests

A table-driven test with at least one case per class, including:
- charge confirmed once → `RESUME`;
- list API reachable and empty → `SAFE_EXECUTE`;
- payments down, search lagging → `WAIT_RECHECK`;
- two charges → `RECONCILE`;
- untagged charge with matching amount and customer → `QUARANTINE`.

## Done when

`npm test` passes with every class covered.
