# T08: The Resurrector: start safe durable runs from confirmed state

## Goal

Act on the Coroner's manifest, and only on it, without ever racing a late legacy worker.

## Build

1. `crew/resurrector/resurrect.ts`: `resurrect(entry, ctx)`:
   - `RESUME`: take a fencing token on the order, then drive the safe saga from T06 with the confirmed steps passed in, so reserve and charge are recorded as done from their evidence ids and never called again. Continue under a **new** epoch id (`resurrect-<orderId>-<night>`).
   - `SAFE_EXECUTE`: take a fence, then drive the saga from the start with fresh keys.
   - `WAIT_RECHECK`, `RECONCILE`, `QUARANTINE`: do nothing; return `{ skipped: true }`.
   - Every shop write uses the fence; a write rejected for a stale fence stops the run and is reported.
2. Queue one recovery job per order on an Omega work queue (`createWorkQueue` with a `filePath`), keyed by `<orderId>:<night>` so a repeated sweep can't queue it twice. Jobs that fail three times land on the dead-letter list and are reported as quarantined.
3. `crew/resurrector/drain.ts`: drains the queue and returns a summary: resurrected, skipped, failed, dead-lettered, and money protected (duplicate charges avoided, in cents).

## Tests

- `RESUME` completes the order with no new charge.
- `SAFE_EXECUTE` charges exactly once even if the process is killed mid-charge and drained again.
- A stale fence write is rejected.
- Queuing the same entry twice runs it once.

## Done when

`npm test` passes.
