# T07 review, round 1

Reviewer: Claude Code. `npm run typecheck` passes and the 78 Coroner tests pass, including the four that relied on Omega runtime behaviour you could not confirm. The rules match the architecture table, and the stricter conditions for acting are right.

I also ran the Coroner on orders left stuck by **real kills**. I `SIGKILL`ed the legacy worker at all 7 crash points, once with charges tagged and once untagged, and made one double charge with the legacy retry. Then I ran `sweep`. All 15 classes are what the table says:

```
ord-t-double                       RECONCILE     reserve,charge
ord-t-after-reserve                SAFE_EXECUTE  reserve
ord-t-after-charge-before-ack      RESUME        reserve,charge
ord-t-after-charge                 RESUME        reserve,charge
ord-t-after-shipment-before-ack    RESUME        reserve,charge,shipment
ord-t-after-shipment               RESUME        reserve,charge,shipment
ord-t-after-email                  RESUME        reserve,charge,shipment,email
ord-t-before-done                  RESUME        reserve,charge,shipment,email
ord-u-after-reserve                SAFE_EXECUTE  reserve
ord-u-after-charge-before-ack      QUARANTINE    reserve              (untagged charge)
ord-u-after-charge ... ord-u-before-done          QUARANTINE           (untagged charge)
```

One thing to add.

## Add an end-to-end test from real kills: `crew/coroner/real-kills.test.ts`

Your tests build evidence by hand or with direct service calls. Keep them. Also add one test that does what I did, so the claim "the Coroner reads the evidence real crashes leave" stays true as the code changes:

- Start one `startShopFixture()`. Put each order in that fixture's shop database with its own id and customer, and kill the **real** legacy worker with `runWithCrash` from `chaos/harness.ts`. Use a `CrashJob` whose restart path does nothing, so the order stays stuck, and whose command is `legacyWorkerEnv(run)` with `LEGACY_TAG_CHARGES` set per case.
- Cases, to keep it fast:
  - tagged at `after-reserve` → SAFE_EXECUTE;
  - tagged at `after-charge-before-ack` → RESUME, confirmed `reserve` and `charge`;
  - tagged at `after-shipment` → RESUME, confirmed `reserve`, `charge` and `shipment`;
  - untagged at `after-charge` → QUARANTINE, with a reason naming the untagged charge;
  - one double charge → RECONCILE: kill at `after-charge`, call `retryStuckOrders({ db }, 0)`, kill at `after-charge` again.
- **Watch out:** the legacy `retryStuckOrders` requeues *every* stuck order, and the worker then takes the oldest. Run the double-charge case first, while it is the only order in the database. Otherwise the retry re-runs the other stuck orders. My first probe hit exactly this.
- Assert each order's class and confirmed steps, and that `writeManifest` writes both files with these counts in the Markdown summary.

This is the probe I ran, for reference. It isn't a style to copy: use the repo's helpers and `node:test`.

```ts
// Real kills leave real stuck orders; the Coroner classifies them.
import { startShopFixture } from "./shop/testing.ts";
import { insertOrder } from "./shop/db.ts";
import { runWithCrash, type CrashJob } from "./chaos/harness.ts";
import { CRASH_POINTS } from "./chaos/crashpoints.ts";
import { legacyWorkerEnv, LEGACY_WORKER_SCRIPT } from "./chaos/jobs.ts";
import { retryStuckOrders } from "./shop/jobs/legacy/retry-stuck.ts";
import { sweep } from "./crew/coroner/sweep.ts";
import { writeManifest } from "./crew/coroner/manifest.ts";
const quiet = () => {};
const fx = await startShopFixture();
const legacy = (tag: boolean): CrashJob => ({
  name: tag ? "legacy" : "legacy-untagged",
  command: (run) => ({ args: [LEGACY_WORKER_SCRIPT], env: { ...legacyWorkerEnv(run), LEGACY_TAG_CHARGES: String(tag) } }),
  restart: async () => {},
});
const expected: Record<string, string> = {};
async function kill(job: CrashJob, point: string, id: string) {
  const run = await runWithCrash({ job, orderId: id, plan: { jobId: job.name, point: point as any, seed: 1 }, services: fx.urls, dbPath: fx.dbPath, log: quiet });
  if (!run.killed) throw new Error(id + " not killed");
}
try {
  // Legacy's own retry charges a second time, then dies again: two charges for one order.
  const id = "ord-t-double";
  insertOrder(fx.db, { id, customer: "cus-double", sku: "SKU-LAMP", quantity: 2, amountCents: 9998, address: "1 Test St" });
  await kill(legacy(true), "after-charge", id);
  retryStuckOrders({ db: fx.db }, 0);
  await kill(legacy(true), "after-charge", id);
  for (const tag of [true, false]) {
    for (const point of CRASH_POINTS) {
      const id = `ord-${tag ? "t" : "u"}-${point}`;
      insertOrder(fx.db, { id, customer: `cus-${id}`, sku: "SKU-LAMP", quantity: 2, amountCents: 9998, address: "1 Test St" });
      await kill(legacy(tag), point, id);
    }
  }
  const manifest = await sweep({ db: fx.db, clients: fx.clients, olderThanMs: 0, night: "2026-12-18", log: quiet });
  for (const e of manifest.entries) console.log(e.orderId.padEnd(34), e.class.padEnd(13), Object.keys(e.confirmedSteps).join(","), "|", e.reasons[0]?.slice(0, 90));
  writeManifest(process.argv[2], manifest);
  console.log(JSON.stringify(manifest.entries.find((e) => e.class === "QUARANTINE")?.explanation));
} finally { await fx.close(); }
```
