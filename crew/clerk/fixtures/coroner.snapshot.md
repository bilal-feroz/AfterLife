# Coroner's report: the night of 2026-12-18

Filed by the Night Clerk from the crew's own files. Nothing here is invented, and what is missing says so.

## Time of death

The night opened at 23:55 UTC and was pronounced at 06:40 UTC.

2 outages: 1 killed a legacy worker mid-job, 1 failed; 1 worker died on the table.

## Resurrected

3 orders brought back (RESUME 1, SAFE_EXECUTE 2).

Money protected: $99.98 in duplicate charges that never happened.

3 orders were left alone, as the manifest ordered.

## Purgatory: needs you

- **ord_7** (RECONCILE): the consistent list API confirms 2 charges for the order: ch_7a, ch_7b. To do: decide which of ch_7a, ch_7b to keep and approve refunding the others.
- **ord_9** (QUARANTINE): untagged charge ch_u9 for $99.98 could be this order's. To do: look up the order's charges, stock and shipment by hand; the crew will not touch it.
- **1 recovery job** landed on the dead-letter list after failing too often; treat it as quarantined.

## Surgery

- **Pull request #12**: naive-omega on night/2026-12-18/naive-omega, 2 quality gate rounds (last gate OK), merged. SonarQube rules fixed: typescript:S1854.

## Autopsy

5 cells in the crash matrix; red before: 3; 1 could not run.

- **legacy**: red at 2 (after-charge-before-ack, after-charge); not operated.
- **naive-omega**: red at 1 before (after-shipment-before-ack); 0 on its branch after the fix.
- **afterlife-omega**: green at the 1 crash point that ran; after-email could not run.

Duplicate charges across the matrix: $199.96; duplicate shipments: 1.

## What went wrong

- **chaos-lab**: afterlife-omega at after-email could not run: the job never reached its crash point
- **resurrector**: 1 order failed to resurrect
- **resurrector**: 1 recovery job landed on the dead-letter list
- **gatekeeper**: Tirion needed 2 attempts in round 1 of pull request #12
- **01:16 UTC outage-generator**: outage_failed: payments did not answer
- **02:00 UTC crew**: resumed: picked up again from step 3 of 6
- **03:12 UTC gatekeeper**: measures-unavailable: SonarQube timed out
- **night-shift**: 2 lines of runs/night-shift.jsonl could not be read

## The bill

- **Tirion, pull request #12 round 1**: $0.42
- **Tirion, the Surgeon**: $0.25

Total: $0.67.
