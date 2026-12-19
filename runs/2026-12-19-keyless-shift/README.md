# The keyless night shift of 2026-12-19

AFTERLIFE's night shift ran unattended on a laptop for 14 hours. It ran keyless: Tirion, SonarQube Cloud and GitHub were local stand-ins (`crew/keyless.ts`), so no real pull request was opened and the bill was $0.00. Every other part was real: the four services, the order traffic, the outage generator that SIGKILLs legacy workers, and the crew that sweeps, resurrects and reports.

This README, `SHA256SUMS` and `.gitattributes` were added afterwards. Every other file is copied byte for byte from the run, and `SHA256SUMS` lets you check that:

```sh
sha256sum -c SHA256SUMS
```

## How it ran

- **Code:** commit `919d726`. That is before PR #13, which added connection retries, and before PR #14, which made an outage try the next order when another worker takes the first one.
- **Command:** `NIGHT_AT=08:40 AFTERLIFE_TZ=Asia/Kolkata node night-shift.ts`, with every other setting at its default.
- **Started:** 07:50 IST (02:20 UTC).
- **Asleep:** the laptop went into Modern Standby from 19:07 to 21:51 IST (13:37 to 16:21 UTC), which paused the shift. Windows logged this as Kernel-Power events 506 and 507.
- **Stopped:** 21:53 IST (16:23 UTC), stopped by hand with `taskkill`. That is why the log has no closing line.

## What happened

| | |
|---|---|
| Nights finished | 2 (all 6 steps each) |
| Outages started | 15 |
| Outages that killed a legacy worker mid-order | 3 |
| Outages that missed | 12 (8 because another legacy worker took the order first, 4 because the shop had run out of stock) |
| Hourly sweep-and-resurrect cycles | 25 |
| Orders resurrected | 3, saving $395.93 in duplicate charges |

Each killed order, from `night-shift.log` and `morning/resurrect-*.json`:

| Order | Killed (IST) | At | What the crew did |
|---|---|---|---|
| `ord_1_000449` | 09:42 | after-charge | Resurrected by the 10:20 sweep. $269.97 not charged twice. |
| `ord_1_001242` | 13:00 | before-done | Quarantined by the 13:50 sweep, because the 13:48 outage had taken the payment service down for 10 minutes and its charges could not be checked. Resurrected at 14:10 by the night's own resurrect step, once payments was back. $99.98 not charged twice. |
| `ord_1_001435` | 13:48 | after-charge-before-ack | Resurrected by the 14:20 sweep. $25.98 not charged twice. |

The night of 2026-12-18 ran first, at start-up. Its gate step failed on `fetch failed`, and a minute later the night resumed from its checkpoint at step 5 of 6 and finished. Both its Morning Report and `night-shift.jsonl` record this.

The night of 2026-12-19 is the long one: it opened at 07:50 IST and was pronounced at 14:12 IST, 6 hours 22 minutes unattended. The Night Clerk's report for it is `morning/2026-12-19.md`.

## What this run found

- **A stale entry in the Morning Report.** `morning/2026-12-19.md` lists `ord_1_001242` under "Purgatory: needs you", although the night's own resurrect step brought it back at 14:10 IST (`morning/resurrect-2026-12-19.json`). The report took the quarantine from the 13:50 sweep and did not check later steps.
- **The shop runs out of stock after about 6 hours.** The inventory service starts with three SKUs of 1000. At 4 orders a minute, the order traffic failed with `out_of_stock` from 14:00 IST, and 4 outages missed for that reason.
- **Outages often missed.** By the time the doomed worker started, another legacy worker had usually taken the order already. PR #14 fixed this after the run.

## The files

- `night-shift.log`: the night, one readable line per event (times in IST).
- `night-shift.jsonl`: the same events as JSON, one object per line (times in UTC).
- `night-shift.stdout.jsonl` and `night-shift.stderr.txt`: the night shift's own start-up output.
- `services.log`, `traffic.log`, `outage.log` and `crew.log`: each child process's log.
- `morning/`: the Night Clerk's Morning Reports for both nights, as Markdown and HTML, with the recovery manifests, crash matrices and sweep cycles they were built from. The `2026-12-20` files are from the hourly sweeps after the second night, before the shift was stopped.
