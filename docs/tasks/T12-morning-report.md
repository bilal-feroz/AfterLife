# T12: The Night Clerk's Morning Report

## Goal

Every night ends with a handover a tired engineer actually wants to read: short, honest, and a little bit funny.

## Build

`crew/clerk/report.ts`: `writeMorningReport(night, facts)` produces `morning/<night>.md` and `morning/<night>.html` (one self-contained page, no external assets), and, if `DISCORD_WEBHOOK_URL` is set, posts a short version to Discord.

Structure, in this order (the voice is a coroner's report; keep it to one screen):

1. **Time of death**: when the night started and ended, how many outages, how many workers died.
2. **Resurrected**: orders brought back, by class, and the money protected (duplicate charges avoided, in dollars).
3. **Purgatory: needs you**: every quarantined or reconcile order, with the one line of evidence that made it ambiguous and what a human should check.
4. **Surgery**: pull requests opened, quality gate rounds, the SonarQube rules fixed, merged or waiting.
5. **Autopsy**: the crash matrix summary, red cells before and after.
6. **What went wrong**: anything that failed, timed out or was retried, including the crew's own restarts. Never empty if something failed.
7. **The bill**: model cost from Tirion's usage and the crew's own calls.

Facts come from the run's files (`manifest`, `matrix`, gate records, `runs/night-shift.jsonl`), never invented. The model only rewrites the facts into the report's voice, and every number in the output must appear in the facts (test this).

## Tests

Snapshot of a report from fixture facts; every number in the rendered text is present in the facts; a night with a failure has a non-empty "What went wrong".

## Done when

`npm test` passes and a keyless night writes a report.
