# Coroner's report: the night of 2026-12-20

Filed by the Night Clerk from the crew's own files. Nothing here is invented, and what is missing says so.

## Time of death

The night opened at 23:49 IST and was pronounced at 06:12 IST.

15 outages: 15 killed a legacy worker mid-job, 14 left an order stuck and 1 order was finished by a second worker; 15 workers died on the table.

## Resurrected

13 orders brought back (RESUME 12, SAFE_EXECUTE 1): 12 by the 13 sweeps during the shift, 1 by the night's own sweep.

Money protected: $1537.72 in duplicate charges that never happened.

Not swept yet: 1 order the outages left stuck. ord_1_001420, stuck since 05:44 IST, 20 minutes before the night's sweep at 06:04 IST; the next sweep looks at it again.

## Purgatory: needs you

Nobody in purgatory, but 1 order is still waiting for its sweep (see Resurrected).

## Surgery

- **Pull request #20**: naive-omega on night/2026-12-20/naive-omega, 1 quality gate round (last round: CI passed (test, SonarCloud Code Analysis), quality gate OK), waiting for a human to merge it. No SonarQube rule fixed.

## Autopsy

21 cells in the crash matrix; red before: 8; 2 could not run.

- **legacy**: red at 6 (after-reserve, after-charge-before-ack, after-charge, after-shipment-before-ack, after-shipment, after-email); before-done could not run; not operated, because it is replaced by the AFTERLIFE port, not patched.
- **naive-omega**: red at 2 before (after-charge-before-ack, after-shipment-before-ack); 0 on its branch after the fix.
- **afterlife-omega**: green at the 6 crash points that ran; after-email could not run.

Duplicate charges across the matrix: $599.88; duplicate shipments: 4.

## What went wrong

- **chaos-lab**: afterlife-omega at after-email could not run: fetch failed
- **chaos-lab**: legacy at before-done could not run: fetch failed
- **04:30 IST chaos**: two legacy workers on one order: ord_1_001127 (it ended DONE)

## The bill

- **Tirion, the Surgeon on naive-omega**: $1.57

Total: $1.57.
