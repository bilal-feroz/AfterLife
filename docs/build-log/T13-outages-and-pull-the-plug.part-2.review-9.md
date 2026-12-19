# T13 part 2 review, round 9: the Morning Report keeps a rescued order in Purgatory, and the shop runs dry after 6 hours

Reviewer: Claude Code.

The evidence is the 14-hour keyless shift of Dec 19. It is committed, byte for byte, in `runs/2026-12-19-keyless-shift/` (see its README). The crew did its job all night. Two things around it did not.

**Do not change anything under `runs/`.** Those files are the run's evidence, and `SHA256SUMS` pins them. Read them, and copy what a test needs into a fixture.

## 1. The Morning Report lists a rescued order under "Purgatory: needs you"

`runs/2026-12-19-keyless-shift/morning/2026-12-19.md` says:

```
## Purgatory: needs you

- **ord_1_001242** (QUARANTINE): payments list API (GET /charges?order_id=) unreachable: payments service replied 503 service_unavailable. ...
```

That order was brought back 20 minutes later, so the report contradicts its own sources:

1. 13:50 IST: the sweep cycle quarantined `ord_1_001242`, because an outage had taken the payment service down. This is in `morning/resurrect-cycles-2026-12-19.jsonl`, at `"at":"2026-12-19T08:20:33.815Z"`, in its `purgatory` list.
2. 14:10 IST: the night's own sweep classed it RESUME (`morning/manifest-2026-12-19.json`), and the night's own resurrect step resurrected it. `morning/resurrect-2026-12-19.json` has `"orders":{"resurrected":["ord_1_001242"]}`, and the report itself counts it among the "2 orders brought back".

The cause is `purgatoryWithCycles` in `crew/clerk/facts.ts`. It adds every order a cycle left in Purgatory that the manifest does not list, and it never checks whether something later brought that order back.

**The fix:** an order a sweep cycle left in Purgatory stays there only if nothing later says otherwise. It leaves Purgatory when either of these holds:

- a later cycle record (by `at`), or the night's own resurrect summary, lists it in `orders.resurrected`. The night's own resurrect step runs after every cycle in that night's cycles file, so it counts as the latest.
- the night's manifest lists it under a class that is not QUARANTINE or RECONCILE. The manifest is the night's latest word on every order.

If a later cycle puts the order back in Purgatory after it was resurrected, the latest record wins. The manifest's own QUARANTINE and RECONCILE orders are listed as now. When the manifest cannot be read, keep today's behaviour for whatever the cycles do not settle.

**Tests**, in `crew/clerk/facts.test.ts`:

- The real night: copy `manifest-2026-12-19.json`, `resurrect-2026-12-19.json` and `resurrect-cycles-2026-12-19.jsonl` from `runs/2026-12-19-keyless-shift/morning/` into a fixture under `crew/clerk/fixtures/`. Assert that Purgatory comes out empty and the resurrection count is still 2.
- An order resurrected by a later cycle leaves Purgatory.
- An order the manifest classes RESUME leaves Purgatory.
- An order quarantined, then resurrected, then quarantined again by a later cycle stays in Purgatory.
- An order quarantined by a cycle that nothing later mentions stays in Purgatory, as today.

## 2. The shop runs out of stock after about 6 hours

The inventory service starts with three SKUs of 1000 (`DEFAULT_SEED`, `services/inventory/store.ts`). The traffic places 4 orders a minute, each of 1 to 3 units (`MAX_QUANTITY`, `shop/orders.ts`), so about 8 units a minute. That is about 375 minutes of stock.

In the shift, the first `out_of_stock` in `traffic.log` came at 08:29:58 UTC (14:00 IST). After that, nearly every order failed with it: about 235 an hour. From then on, 4 of the shift's outages missed because the order failed at reserve before the crash point. A night shift that runs dry 6 hours in no longer shows anything, and the qualifying run is at least 6 hours long.

The seed only adds SKUs the database lacks, so a restart keeps current stock (`startInventoryServer`). That means a bigger seed is not enough: a services folder kept from an earlier run starts out already short.

**The fix: the warehouse gets deliveries.**

1. **New settings for the inventory service:** `INVENTORY_RESTOCK_BELOW` and `INVENTORY_DELIVERY_UNITS`.
   - `INVENTORY_RESTOCK_BELOW`: unset or blank means no deliveries, exactly as today. When it is set, it must be a positive integer.
   - `INVENTORY_DELIVERY_UNITS`: defaults to 1000; when set, it must be a positive integer.
   - A bad value of either throws a `RangeError` that names the setting, at start-up. Read them in `inventoryConfigFromEnv`, next to `INVENTORY_SEED`.
2. **A delivery before a reservation.** In the reservation's transaction, before taking stock, check the SKU's `available`. If it is below `INVENTORY_RESTOCK_BELOW`, a delivery first adds `INVENTORY_DELIVERY_UNITS` to both `available` and `initial`, so `available + reserved = initial` still holds (the comment at the top of `store.ts`).
   - An unknown SKU gets no delivery.
   - A reservation larger than the stock after a delivery still fails with `out_of_stock`.
3. **Log each delivery** as one JSON line from the service: `stock_delivered`, with `sku`, `units` and `available` after the delivery.
4. **The night shift turns deliveries on.** In `childEnv` (`night-shift.ts`), set `INVENTORY_RESTOCK_BELOW` to 100 when the night shift's own environment does not set it. When it does, pass the value through unchanged. The standalone service, the crash matrix and every existing test keep deliveries off.

Do not change the legacy worker, the legacy job, `MAX_QUANTITY` or the traffic's order rate.

**Tests:**

- `services/inventory/store.test.ts` (new; the store has no test file of its own yet):
  - a delivery happens below the mark and not at or above it;
  - after any mix of reservations, deliveries and releases, `available + reserved = initial`;
  - an unknown SKU gets no delivery;
  - a reservation bigger than the stock after a delivery still fails with `out_of_stock`;
  - with deliveries off, behaviour is unchanged.
- `services/inventory/server.test.ts`: the two settings are parsed, including blank, zero, negative and non-number values. A reservation through HTTP triggers a delivery and logs `stock_delivered`.
- `night-shift.test.ts`: `childEnv` sets `INVENTORY_RESTOCK_BELOW=100` when it is unset, and keeps an explicit value.

## 3. README

In the README's night-shift section, add one short paragraph:

- the shop's warehouse gets a delivery of `INVENTORY_DELIVERY_UNITS` whenever a SKU falls below `INVENTORY_RESTOCK_BELOW`;
- the night shift turns this on, at 100, so a long night never runs dry;
- the 2026-12-19 shift ran dry after about 6 hours, before this change.

## Checks I will run

- `npm run typecheck`, plus the changed test files, then the full suite.
- A short test night on the result, to check that `stock_delivered` appears once the stock runs low.
- The night's Clerk on the committed run's files, to check that Purgatory comes out empty.
