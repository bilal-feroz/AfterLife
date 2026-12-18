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
- Your shell tool is turned off for this surgery: you cannot run commands, so read and edit files only.
- Every external call runs at least once and may run again after a crash. Make each one safe to repeat: look before acting, and send an idempotency key derived from business ids.
- Do not commit or push. The Surgeon commits your changes and opens the pull request.

## Before you finish

You cannot run `npm test` or the crash matrix yourself. After the surgery the Gatekeeper runs both on this branch:

```sh
npm test
node chaos/matrix-cli.ts --job legacy
```

It sends anything still red back to this session. Read your change against every row in "What broke", and update the tests next to the files you changed, so that both come back green.
