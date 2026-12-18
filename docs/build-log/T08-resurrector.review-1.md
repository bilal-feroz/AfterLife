# T08 review, round 1

Reviewer: Claude Code. `npm run typecheck` passes and `npm test` passes all 666 tests on the first run. You extended the saga in place instead of copying it, and the fence is only ever taken on a PROCESSING order. Both are right.

You named the one real problem yourself. It needs fixing, because the README and the architecture doc will make claims about it.

## 1. The late-worker test must not hide the gap

`crew/resurrector/real-kills.test.ts` wakes the late legacy worker **while shipping is down**. Its next call fails, and the test can say "every invariant holds". With shipping up, the late worker books a second shipment and sends a second email. The fence refuses only its status writes. A test that holds a service down to pass tells the judges something untrue.

Change the test so the late worker wakes with **every service up**, and assert what really happens:
- Its status writes are refused, and the order stays `DONE` with the Resurrector's fence.
- `retryStuckOrders` refuses the order too.
- It **does** book a second shipment and send a second email.
- The crew **catches it**, as in section 2.

## 2. Aftercare: the Coroner re-examines what the Resurrector finished

Add this to `crew/coroner/sweep.ts`, with the rules in `rules.ts`. Besides PROCESSING orders, each sweep re-examines every order the Resurrector finished within the key window: the shop's audit log has its `resurrected` event, or whatever event you record when a resurrected run finishes. Classify it with the same evidence:

- Still exactly one live charge, one live shipment and one email: no entry. Log one JSON line, `aftercare_ok`.
- More than one live charge: `RECONCILE`. The reason names the extra charge and that it appeared after the Resurrector finished (its time against the `resurrected` event's time).
- Any other duplicate effect (a second shipment or email): `QUARANTINE`, with a reason such as "a late worker acted after recovery: shipment shp_… booked at …, after the Resurrector finished at …".

The Resurrector must never act on these entries. The order isn't PROCESSING, so it already skips them. Test that it does.

Then extend the late-worker test: after the late worker finishes, sweep again. The manifest must list `ord_late` as `QUARANTINE` with the second shipment named.

## 3. Shrink the window

The fence can't reach the services, so the other defence is to wait out any legacy worker that could still be alive. Work out the longest time a legacy worker can still act after its last shop write. Look at the clients' request timeouts and the 5-minute hold cap in `chaos/crashpoints.ts`. Then give the Coroner a default stuck threshold above it: `DEFAULT_STUCK_AFTER_MS`, which `CORONER_STUCK_AFTER_MS` overrides. Put the reasoning in a comment next to it. The night workflow will use this default.

## 4. Resurrector runs count as open keys

As you suggested, move the keyed actors to a small shared module that both `rules.ts` and the Resurrector import, with no cycle. Include the Resurrector's actor, and add a rules test for it.

## 5. Say what "money protected" means where it is counted

Keep the definition. Name the field and its doc comment so a reader can't mistake it: for example `duplicateChargesAvoidedCents`, "the charges the legacy restart path would have made again, which the Resurrector reused instead". The Morning Report will print it.

I'll update `docs/ARCHITECTURE.md` with the fence's limits myself.
