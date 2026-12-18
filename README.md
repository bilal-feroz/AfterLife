# AFTERLIFE

**A night crew that resurrects crashed background jobs on evidence, not hope.**

> 03:12 AM. The order worker dies. The customer was charged, the order is stuck in `PROCESSING`, and the job log says `SUCCESS`.
> Restart it and you charge them twice. Leave it and you lose the order.

AFTERLIFE is a team of AI agents that takes the night shift for the most dreaded on-call chore there is: cleaning up after background jobs that died halfway through. Every night it

1. **finds the dead**: jobs stuck in `PROCESSING` after a crash or outage,
2. **investigates each one** against independent evidence (payment receipts, inventory reservations, shipments, the email outbox, audit logs),
3. **resurrects what it can prove**, quarantines what it can't, and never repeats work that already happened,
4. **crash-tests every job** by killing it at every step and counting duplicate charges, lost work and broken invariants,
5. **hands every fix to Tirion** and merges nothing until SonarQube passes it,
6. **leaves a Morning Report** of what died, what came back and what needs a human.

Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) with **Tirion** (Sonar's coding agent), **SonarQube Cloud** and **Omega** (Future AGI's agent framework).

## Status

Work in progress during the hackathon (Dec 17–23, 2026). This README grows with the project.

## The crew

| Agent | Job |
| --- | --- |
| Coroner | Sweeps for stuck jobs, gathers evidence, classifies each one with a fixed rule table, writes the Recovery Manifest |
| Resurrector | Fences each order and starts a durable Omega workflow from the confirmed state |
| Chaos Lab | Kills every job at every named crash point and checks the business invariants |
| Surgeon | Hands each unsafe job to Tirion to port or fix, then opens a pull request |
| Gatekeeper | Reads the SonarQube quality gate and sends findings back to Tirion until it passes |
| Night Clerk | Writes the Morning Report |

## Principles

- **No exactly-once claims.** External calls are at-least-once; AFTERLIFE makes them safe with idempotency keys, a journal of recorded results and look-before-you-act steps.
- **Rules decide, models explain.** Recovery decisions come from a fixed rule table. The model only writes the explanation.
- **"Not found" is not "never happened".** Missing evidence means wait and recheck, or quarantine for a human.
- **Tirion is the crew's only hands.** The agents have no file-writing tool of their own.
- **SonarQube is the merge authority.** The quality gate can't be weakened by the crew.

## How it's built

Every module starts as a spec in [`docs/tasks`](docs/tasks), is written by **Tirion** from that spec (run headless by [`scripts/tirion-task.ps1`](scripts/tirion-task.ps1), with [`AGENTS.md`](AGENTS.md) in force), and is checked by **SonarQube Cloud** before it lands. Tirion's receipt for every build session is kept in [`docs/build-log`](docs/build-log).

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for how the shop, the crash harness and the crew fit together.

## AI tools used

- **Tirion** (Sonar): the main tool this project is built with.
- **Claude Code** (Anthropic): planning, research and review.

## License

[Apache-2.0](LICENSE)
