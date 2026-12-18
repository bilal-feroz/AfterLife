# T08 review, round 2: the merge with main broke the type check

Main has moved. Pull request #3 (traffic and outages) narrowed `shopEnv` in `chaos/jobs.ts`, which now takes `Pick<JobRun, "services" | "dbPath">`. One of your tests still passes an `orderId`. After merging main, `npm run typecheck` fails on main and in CI:

```
crew/resurrector/drain.test.ts(197,22): error TS2353: Object literal may only specify known properties, and 'orderId' does not exist in type 'Pick<JobRun, "services" | "dbPath">'.
```

Remove `orderId` from that `shopEnv(...)` call. Change nothing else.
