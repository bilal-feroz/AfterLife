# Surgery on `legacy`

The Chaos Lab killed the job `legacy` at named crash points, restarted it the way it restarts after a real crash, and checked the shop's invariants. The rows below came back red. Change the job so that a kill at any crash point leaves every invariant intact.

## What broke

| Crash point | Invariant | What the checker saw |
| --- | --- | --- |
| `after-charge-before-ack` | `charge-at-most-once` | ord_1 has 2 successful charges ($49.99 extra) |
| `after-charge-before-ack` | `no-lost-orders` | ord_1 is stuck in PROCESSING |
| `after-shipment` | `charge-at-most-once` | ord_2 has 2 successful charges ($49.99 extra) |

## Invariants to restore

- `charge-at-most-once`: No order has more than one successful, unrefunded charge.
- `no-lost-orders`: Every order ends `DONE`, `FAILED` (with compensation) or `QUARANTINED`, never stuck.

## Files you may touch

- `shop/jobs/legacy/fulfil-order.ts`

You may also add or change tests next to these files (`*.test.ts`). Do not change any other file.

## How to work

- Follow `AGENTS.md`, and read `docs/ARCHITECTURE.md` first.
- This is a fresh git worktree: run `npm ci` first if `node_modules` is missing.
- Every external call runs at least once and may run again after a crash. Make each one safe to repeat: look before acting, and send an idempotency key derived from business ids.
- Do not commit or push. The Surgeon commits your changes and opens the pull request.

## Before you finish

Run `npm test` and the crash matrix for this job, and make sure both pass:

```sh
npm test
node chaos/matrix-cli.ts --job legacy
```

Every row in "What broke" must come back green.
