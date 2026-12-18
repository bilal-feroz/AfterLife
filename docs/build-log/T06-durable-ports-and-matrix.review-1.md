# T06 review, round 1

Reviewer: Claude Code. `npm run typecheck` passes. `chaos/matrix.test.ts` passes on its own (9 tests, about 80 s of real kills). `node chaos/matrix-cli.ts` gave the full grid:

```
crash point               | legacy                                              | naive-omega                        | afterlife-omega
after-reserve             | RED: stock-conserved                                | green                              | green
after-charge-before-ack   | RED: charge-at-most-once, stock-conserved (+$99.98) | RED: charge-at-most-once (+$99.98) | green
after-charge              | RED: charge-at-most-once, stock-conserved (+$99.98) | green                              | green
after-shipment-before-ack | RED: charge-at-most-once, stock-conserved (+$99.98) | green                              | green
...
duplicate charges         | $599.88                                             | $99.98                             | $0.00
```

That's the result the spec asks for. One gap is left, and you named it yourself.

## Make a double shipment red: add a seventh invariant, `ship-at-most-once`

At `after-shipment-before-ack` the naive port books **two shipments** for one order and the matrix shows it **green**, because none of the six invariants looks at shipments. A grid that calls a double shipment green overstates the naive port. The whole point of the matrix is that it is honest.

- Add `ship-at-most-once` to `chaos/invariants.ts`: at most one live (not cancelled) shipment per order. Put it after `charge-at-most-once` and report the shipment ids, the way `charge-at-most-once` reports charge ids.
- Expected grid after the change: `naive-omega` is red at `after-charge-before-ack` and at `after-shipment-before-ack`. `afterlife-omega` stays green everywhere. `legacy` gains `ship-at-most-once` wherever its rerun ships again.
- Update `chaos/matrix.test.ts` so naive is red at exactly those two points. Make sure the CI-sized run includes `after-shipment-before-ack` for naive.
- Update the invariant tests, the matrix report, its HTML text ("checks the seven invariants") and anything else that says "six".
- Add a column total for duplicate shipments next to the duplicate charges in dollars.

I'll update `docs/ARCHITECTURE.md` myself.
