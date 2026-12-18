# Notes for the agent

You are building AFTERLIFE. Read `docs/ARCHITECTURE.md` before any task; task specs live in `docs/tasks/`.

## Runtime and language

- Node.js 22.18 or later. TypeScript files run directly with Node's native type stripping: `node src/file.ts`. There is no build step and no `tsc` emit.
- Use only erasable TypeScript syntax: no `enum`, no `namespace`, no parameter properties, no decorators. Use `as const` objects and union types instead of enums.
- ES modules only (`"type": "module"`). Import local files with their `.ts` extension: `import { x } from "./x.ts"`.
- Databases use `node:sqlite` (`DatabaseSync`). Enable WAL mode. Never use an ORM.
- HTTP services use `node:http`. Do not add Express or any web framework.
- Tests use `node:test` and `node:assert/strict`, live next to the code as `*.test.ts`, and run with `npm test`.
- Keep runtime dependencies to `@future-agi/omega-core`, `@future-agi/omega-sdk` and `@future-agi/omega-memory`. Ask before adding any other package.

## Omega

- The package is `@future-agi/omega-core`, pinned to `1.5.0`. **Never install anything from the `@omega` npm scope**: the cookbook's `@omega/core` imports are the monorepo's internal name, and `@omega/core` on npm is an unrelated package.
- Scripted models for keyless runs come from `@future-agi/omega-core/testing` (`liveOrScripted`, `functionModel`, `echoModel`).
- Workflows: `defineWorkflow`, `inputStep`, `toolStep`, `agentStep`, `outputStep`, run by `AgentWorkflowRunner`. The runner writes nothing to disk itself: persist every `workflow.checkpointed` event from an awaited `onEvent` handler (write to a temp file, then rename). Resume with `runner.resume(workflow, { input }, { checkpoint })`.
- The step that was running when the process died runs again on resume. Every step with an external effect must be safe to repeat: look before acting, and send an idempotency key derived from business ids.
- Saga steps: `runOmegaDurableTaskEpoch` with a `FileOmegaDurableTaskJournalStore`, undo with `compensateOmegaDurableTaskEpoch`, plan recovery with `planOmegaDurableTaskRecovery`.
- CLI coding agents run as subagents: `SubagentSupervisor`, `createShellSubagentProfile`, `FileSubagentSessionStore`, `LocalSandbox`.

## Rules for every change

- Write tests for every module you add or change. SonarQube Cloud gates every merge, and coverage on new code counts.
- No secrets in code. Read configuration from environment variables with safe local defaults.
- Never claim "exactly once" in code, comments or docs. Say "at least once, made safe by idempotency keys".
- Keep functions small and named for what they do. Prefer plain data and pure functions over classes.
- Log with one JSON object per line.
- When you finish, list the files you changed and how you tested them.
