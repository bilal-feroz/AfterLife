# T13 part 2 review, round 6: a dropped connection must not stop the crew

Reviewer: Claude Code. Pull request #12 is merged. Round 4's drill passes at every step except `--step resurrect`. That one resumed correctly: all three stuck orders ended `DONE`. Then the night stopped:

```
01:25:10  gatekeeper  step 5 of 6, gate: started
01:25:12  gatekeeper  step 5 of 6, gate: failed: fetch failed
01:25:12  night-shift  the night stopped at gate: fetch failed; the next run picks it up again
```

The cause is the machine. On this Windows machine, a fresh Node process's connection to 127.0.0.1 sometimes times out at `connect` after about 370 ms: `TypeError: fetch failed`, cause `connect ETIMEDOUT 127.0.0.1:<port>`.
- At its worst, 68 of 150 tries failed, with nothing of ours running.
- `curl` never failed.

The crew must run 6 hours unattended. A night that stops at one dropped connection and waits for a restart is not good enough. The crew's calls should survive it.

## 1. Retry a call that never reached the service

Add one shared helper for the crew's HTTP calls: for example `fetchRetryingConnect(url, init, policy)` in a small module of its own, with tests next to it.
- **Always retry when the request never left the machine.** That means the fetch rejected, and its `cause` has `syscall: "connect"` (ECONNREFUSED, ETIMEDOUT, EADDRNOTAVAIL…) or the code `UND_ERR_CONNECT_TIMEOUT`. Such a request did nothing on the service, so retrying it is safe for any method.
- **Retry a connection lost after sending** (`ECONNRESET`, `UND_ERR_SOCKET`, other `fetch failed` causes that are not `connect`) only for GET or HEAD, or for a request that carries an `idempotency-key` header. Otherwise the service may already have acted, so throw as now.
- **Never retry:**
  - an HTTP answer of any status (that is the service speaking);
  - a call whose own `signal` was aborted.
- **Bounds.** At most 3 retries, waiting about 250, 500 and 1000 ms, with jitter. `CREW_CONNECT_RETRIES` sets the count (default 3; 0 turns retries off). When the retries run out, throw the last error unchanged.
- **Logging.** Log each retry as one JSON line: `connect_retried`, with the service, method, path, attempt and the cause's code. Never log a body or a header value.

## 2. Who uses it

- **The crew's service clients.** Give `createServiceClients` and `createPaymentsClient` an option to use the helper. Pass it where the crew makes its clients: `crew/steps.ts` and `crew/resurrector/drain.ts`. Check the Coroner's sweep too.
- **The Gatekeeper's SonarQube GETs** in `crew/gatekeeper/sonar.ts`: the keyless stand-in on 127.0.0.1 and SonarCloud alike.
- **The Clerk's Discord POST**, for `connect` failures only. It has no idempotency key.
- **Not the shop's own worker.** `shop/worker.ts` and the jobs it runs (legacy and durable) keep one try. The crash matrix and the outages show how the legacy job behaves when a service is down, and that picture must not change. Say so in a comment where the worker makes its clients.

## 3. Tests

- **A connection refused at first, real server.** A server on a port that starts listening a moment after the first try: the call succeeds after a retry, and a `connect_retried` line is logged.
- **The rules.** Use a fake fetch that rejects with each kind of cause:
  - a `connect` failure is retried for POST without a key;
  - `ECONNRESET` is retried for GET and for POST with an `idempotency-key`, but not for POST without one;
  - an HTTP 503 is not retried;
  - an aborted signal is not retried;
  - `CREW_CONNECT_RETRIES=0` makes one try;
  - when the retries run out, the last error is thrown.
- **The worker.** Its clients make one try.
- **Speed.** Tests that point the crew at a service on purpose down must not become slow: use `CREW_CONNECT_RETRIES=0` or short waits there. `npm test` should not grow by more than a few seconds.

I will run `npm test` and then `node pull-the-plug.ts --step resurrect` and `--step gate` again.
