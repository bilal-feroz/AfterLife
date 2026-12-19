# T13 part 2 review, round 7: CI red on pull request #13, a test that stops too soon

Reviewer: Claude Code.
- **What passes:** the SonarQube quality gate (0 new issues), and the drills `--step resurrect` and `--step gate`.
- **What fails:** CI on Linux, so the Gatekeeper calls pull request #13 red.

```
test at night-shift.test.ts:553:3
✖ restarts a child each time it dies, after a capped backoff, and logs every death and restart (275.88756ms)
  AssertionError [ERR_ASSERTION]: run 1 on stdout
  run 1 on stderr
  run 2 on stdout
  run 2 on stderr
  run 3 on stdout
```

## 1. The race in the restart test

The test is not new and this pull request does not touch it, but it must not fail at random. Here is the race:
1. The test waits until `run 3 on stdout` is in the flaky child's log.
2. It then aborts the shift at once.
3. Later it asserts that `run 3 on stderr` is in the log too.

The child writes its stderr line after its stdout line, and the two pipes are read separately. So the shift can stop the child before that line reaches the log.

**The fix:**
- Wait for everything the test later asserts on, here both lines of run 3, before stopping the shift.
- Then read the rest of `night-shift.test.ts` and the other tests that wait on a child's log for the same pattern: a test waits for one line, stops, then asserts on a line written after it.
- Fix each one you find the same way. Do not lengthen timeouts to hide a race.

## 2. A service can land on a port fetch refuses

This machine's dynamic port range starts at 1024 (`netsh int ipv4 show dynamicport tcp`: start 1024, 64511 ports). Windows' default is 49152. So a service that listens on port 0 can be given a port that fetch refuses outright. One local run failed that way:

```
TypeError: fetch failed
  [cause]: Error: bad port
    at async Object.reserve (shop/clients.ts:170:8)
```

The Fetch standard's bad ports at 1024 and above are 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697 and 10080.

**The fix:**
- In `listen` in `services/kit/http.ts`, when the port asked for is 0 and the port given is on that list, close the server and listen on 0 again, a few times at most.
- A port asked for by number is not changed. Instead, refuse a bad one at startup with a clear message, the same way the night shift already refuses a port it cannot bind.
- Test both, with the given port injected so the test does not depend on luck.

## 3. Tests

- The restart test waits for both of run 3's lines.
- Any other race you fix gets the same treatment.
- `listen` picks again when port 0 gives a bad port.
- A bad port asked for by number is refused.

I will run `npm test` and push. CI decides.
