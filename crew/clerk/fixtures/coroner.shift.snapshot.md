## Time of death

The night opened at 03:29 UTC and was pronounced at 01:00 UTC.

4 outages: 3 killed a legacy worker mid-job, 2 left an order stuck and 1 order was finished by a second worker, 1 missed (the order finished first); 3 workers died on the table.

## Resurrected

5 orders brought back (RESUME 4, SAFE_EXECUTE 1): 4 by the 2 sweeps during the shift, 1 by the night's own sweep.

Money protected: $128.96 in duplicate charges that never happened.

2 orders were left alone, as the manifest ordered.

## Purgatory: needs you

- **ord_r** (RECONCILE): the consistent list API confirms 2 charges for the order: ch_r1, ch_r2. To do: decide which of ch_r1, ch_r2 to keep and approve refunding the others.
- **ord_q** (QUARANTINE): untagged charge ch_q for $49.99 could be this order's. To do: look up the order's charges, stock and shipment by hand; the crew will not touch it.
- **1 recovery job** landed on the dead-letter list after failing too often; treat it as quarantined.

## What went wrong

- **resurrector**: 1 order failed to resurrect
- **resurrector**: 1 recovery job landed on the dead-letter list
- **resurrector**: 1 line of morning/resurrect-cycles-2026-12-18.jsonl could not be read
- **06:10 UTC chaos**: payments_restore_failed: fetch failed
- **23:00 UTC chaos**: two legacy workers on one order: ord_c (it ended DONE)
- **services** died 3 times, 03:29 to 03:31 UTC: Error: listen EACCES: permission denied 127.0.0.1:4500
- **traffic** died once, at 04:00 UTC: exit code -1, with no error on its stderr
