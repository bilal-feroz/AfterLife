# AFTERLIFE architecture

AFTERLIFE has two halves:

- **The shop** (`shop/`, `services/`): a small but real order system with the kind of fragile background jobs every team has. It is the patient.
- **The crew** (`crew/`): six Omega agents that look after the shop every night. They are the doctors.

Everything is TypeScript run directly by Node.js 22.18+ (native type stripping, no build step). State lives in SQLite through `node:sqlite`.

## The shop

| Part | What it is |
| --- | --- |
| `shop/db.ts` | The shop's own database: `orders`, `order_events` (audit log), `outbox` |
| `shop/jobs/legacy/fulfil-order.ts` | The fragile job: reserve stock, charge card, create shipment, send email, mark `DONE`. Status is only written at the end, and the charge carries no idempotency key |
| `shop/worker.ts` | The legacy worker loop that picks `PENDING` orders and runs the job |
| `services/payments` | A payment provider modelled on Stripe's documented behaviour |
| `services/inventory` | Stock reservations keyed by order |
| `services/shipping` | Shipments keyed by order |
| `services/mail` | An email outbox that records every message sent |

Each service is its own HTTP process with its own SQLite file, so a crash of the shop never rolls back what the outside world already did. That separation is the whole problem AFTERLIFE exists to solve.

### Payments behaves like the real thing

The mock follows Stripe's documented rules, because recovery logic that only works against a friendly mock proves nothing:

- An `Idempotency-Key` header replays the first response for 24 hours, then expires. A retry after expiry creates a **new** charge.
- Reusing a key with different parameters is an error.
- `GET /charges?order_id=` (the list API) is consistent.
- `GET /charges/search?order_id=` lags behind writes by a configurable delay, which the outage switch can raise.
- Charges carry `metadata.order_id` only if the caller sent it. Legacy code sometimes didn't.

## Crash points

Every external call in a job passes through a named crash point (`after-reserve`, `after-charge-before-ack`, `after-shipment`, `after-email`, `before-done`). The chaos controller can hold a service's reply until the job process is killed with a real `SIGKILL`, so "the charge happened but the job never heard back" is reproducible every time, not a timing accident.

## Invariants

The invariant checker reads the shop database and every service's database after a run:

| Invariant | Meaning |
| --- | --- |
| `charge-at-most-once` | No order has more than one successful, unrefunded charge |
| `ship-at-most-once` | No order has more than one live (not cancelled) shipment |
| `paid-implies-reserved` | Every charged order has a stock reservation |
| `shipped-implies-paid` | No shipment without a charge |
| `email-implies-shipped` | No confirmation email without a shipment |
| `no-lost-orders` | Every order ends `DONE`, `FAILED` (with compensation) or `QUARANTINED`, never stuck |
| `stock-conserved` | Reserved plus available stock equals the starting stock, and no order holds more stock than it ordered |

The seventh, `ship-at-most-once`, was added after the first full crash matrix. The naive Omega port booked two shipments at `after-shipment-before-ack`, and with only six invariants that cell showed green.

## The crew

The crew is one Omega workflow per night with six steps, one per agent. A checkpoint is written to disk after every step, so killing the crew at any moment loses nothing finished: on restart it picks up at the step that was running.

```
Coroner -> Resurrector -> Chaos Lab -> Surgeon -> Gatekeeper -> Night Clerk
 sweep      resurrect      probe        port/fix    gate          report
```

| Agent | Reads | Writes | Never does |
| --- | --- | --- | --- |
| Coroner | Shop DB, every service's evidence API | Recovery Manifest (`morning/manifest-<night>.json`) | Change any state |
| Resurrector | The manifest | New durable runs, fencing tokens | Act on anything the manifest didn't classify |
| Chaos Lab | Job registry, crash harness | Crash matrix (`morning/matrix-<night>.json`) | Touch production data |
| Surgeon | The worst red job in the matrix | A Tirion session and a pull request | Write a file itself |
| Gatekeeper | SonarQube quality gate and issues, the matrix re-run on the PR | Feedback to Tirion, merge | Mark a SonarQube issue as a false positive |
| Night Clerk | Everything above | The Morning Report | Hide a failure |

### Coroner: classification rules

Decisions come from this table, in order. The model never decides a class; it only writes the explanation.

| Class | When | What happens |
| --- | --- | --- |
| `RESUME` | Exactly one charge for the order is confirmed by the consistent list API, amount matches | Start a durable workflow that skips reserve and charge, and runs the remaining steps |
| `SAFE_EXECUTE` | The consistent list API shows no charge for the order, and no idempotency key for it is still inside its 24-hour window | Start a durable workflow from the beginning, with a fresh key |
| `WAIT_RECHECK` | Only the lagging search API was reachable and it found nothing | Recheck on the next sweep; "not found" is not "never happened" |
| `RECONCILE` | Two or more charges are confirmed for one order | Propose a refund of the extras; a human approves it in the morning |
| `QUARANTINE` | Evidence is missing, contradictory or unreachable (for example a charge with the right amount but no order id) | Do nothing; list it under "Needs you" with the evidence |

### Resurrector: never two workers on one order

Before acting, the Resurrector takes a fencing token on the order row. Every write the recovered workflow makes carries the token, and a write with an older token is rejected, so a legacy worker that wakes up late can't change the order or put it back in the queue.

The fence protects the shop's own data, not the services. A legacy worker that is still alive when the recovery starts can still call payments or shipping, because the legacy job sends no token and checks nothing between its calls. Two things cover that gap:

- **Wait it out.** The Coroner treats an order as stuck only after `DEFAULT_STUCK_AFTER_MS`, which is longer than any legacy worker can still be acting after its last write (its request timeouts and the hold cap).
- **Aftercare.** Each sweep re-examines the orders the Resurrector finished inside the key window. A second charge that appears afterwards becomes `RECONCILE`, and any other duplicate effect becomes `QUARANTINE`, with the time it appeared. Both go into the Morning Report.

### Surgeon and Gatekeeper: the only way code changes

The crew has no tool that writes files. When the Chaos Lab finds a job that breaks an invariant, the Surgeon writes a task file and hands it to **Tirion**, run headless as an Omega CLI subagent (`SubagentSupervisor` with a shell profile), in its own git worktree. The Surgeon saves the Tirion session id before the call, so if the crew is killed mid-surgery it resumes the same session instead of starting over.

The Gatekeeper waits for **SonarQube Cloud** to analyse the pull request, reads the quality gate and the new issues, and re-runs the crash matrix on the branch. If anything is red it sends the findings back to the same Tirion session (`--resume`), up to three rounds. It merges only when the quality gate passes **and** the matrix is green.

## What "durable" means here

Omega gives at-least-once execution, not exactly-once. AFTERLIFE never claims more than that. Durable jobs are made safe by:

- an idempotency key per step, derived from the order id, created inside the step;
- Omega's journal, which answers a repeated successful step from its record;
- look-before-you-act steps that query the service before calling it;
- compensation in reverse order when a later step fails;
- sending the email last, because it can't be undone.
