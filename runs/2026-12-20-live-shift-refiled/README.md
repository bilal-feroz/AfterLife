# The live night's Morning Report, re-filed

The Night Clerk filed the [live night's Morning Report](../2026-12-20-live-shift/morning/2026-12-20.md) at 06:12 IST on 20 December 2026. That report is evidence, so it stays as filed, byte for byte, in the run's folder. It got two things wrong. Tirion fixed both in the Night Clerk afterwards, and this folder holds the same night's report filed again by the fixed Night Clerk from the same files.

## What the 06:12 report got wrong

1. **It missed an order that still needed someone.**
   - It said "Nobody in purgatory. Enjoy your coffee." Order `ord_1_001420` was still stuck in `PROCESSING`, and the report did not mention it.
   - That order got stuck at 05:44. A sweep counts an order as stuck after 30 minutes, so the night's sweep at 06:04 left it for the next cycle. The run was stopped at 06:15, before that cycle.
   - It said 15 workers died, and 13 orders came back, without saying where the other 2 went. One was still stuck. The other, `ord_1_001127`, was finished by a second legacy worker (listed under "What went wrong").
2. **It counted crash tests that could not run as failures.**
   - Two of the 21 crash cells failed with `fetch failed` before they ran: `afterlife-omega` at `after-email` and `legacy` at `before-done`.
   - The report counted both as red. So it said "red before: 10", and it showed AFTERLIFE's own reference port red at 1, which contradicts the crash matrix in the [README](../../README.md) (0 of 7). It did list both cells under "What went wrong".

Both were fixed in [pull request #22](https://github.com/bilal-feroz/AfterLife/pull/22), in Tirion session `sess_598e9955bd24564d`:
- `e702466`: facts for every stuck order, and cells that could not run apart from red.
- `1480089`: the Morning Report accounts for every outage and names what still waits.

## What changed

The line-by-line difference between the two Markdown reports. Every other line is the same.

```diff
-15 outages: 15 killed a legacy worker mid-job; 15 workers died on the table.
+15 outages: 15 killed a legacy worker mid-job, 14 left an order stuck and 1 order was finished by a second worker; 15 workers died on the table.
+Not swept yet: 1 order the outages left stuck. ord_1_001420, stuck since 05:44 IST, 20 minutes before the night's sweep at 06:04 IST; the next sweep looks at it again.
-Nobody in purgatory. Enjoy your coffee.
+Nobody in purgatory, but 1 order is still waiting for its sweep (see Resurrected).
-21 cells in the crash matrix; red before: 10.
+21 cells in the crash matrix; red before: 8; 2 could not run.
-- **legacy**: red at 7 (…, after-email, before-done); not operated, because it is replaced by the AFTERLIFE port, not patched.
+- **legacy**: red at 6 (…, after-email); before-done could not run; not operated, because it is replaced by the AFTERLIFE port, not patched.
-- **afterlife-omega**: red at 1 (after-email); not operated, because it is the reference port.
+- **afterlife-omega**: green at the 6 crash points that ran; after-email could not run.
```

## How it was re-filed

On 20 December 2026, from `main` at `1ae33ed`, after the run. Nothing new was run against the shop: the Night Clerk only reads files. It read these six, unchanged, from [the run's folder](../2026-12-20-live-shift):
- `morning/manifest-2026-12-20.json`, `morning/matrix-2026-12-20.json`, `morning/resurrect-2026-12-20.json` and `morning/resurrect-cycles-2026-12-20.jsonl`;
- `night-shift.jsonl`;
- `crew-state/gate-2026-12-20-20.json`, the Gatekeeper's record of pull request #20.

The settings were the run's: `NIGHT_AT=00:34` and `AFTERLIFE_TZ=Asia/Kolkata`. `MORNING_REPORT_VOICE=off` skips the model pass. The live run's pass used the scripted model, which hands the text back unchanged, so the result is the same.

To do it again and compare:

```sh
sh runs/2026-12-20-live-shift-refiled/refile.sh
```

It copies the six files into a temporary folder, runs `node crew/clerk/report.ts --night 2026-12-20` there, and checks both reports against the ones kept here. It prints `same:` for each. `sha256sum -c SHA256SUMS`, run in this folder, checks the two files themselves.

## The files

- `2026-12-20.md` and `2026-12-20.html`: the re-filed report.
- `refile.sh`: re-files it and compares.
- `SHA256SUMS` and `.gitattributes`: keep the two reports byte for byte.
