# T09 review, round 2

Reviewer: Claude Code. Both fixes from round 1 work: `npm run typecheck` passes, and `npm test` now runs 269 tests, 267 pass, **2 fail**. Both failures are in the tests, not in `operate`.

## The tests read Omega's session store as plain JSON, but Omega encrypts it

```
test at crew\surgeon\operate.test.ts:108:3
✖ runs a full operation: worktree, task file, Tirion, commit, push, pull request
  SyntaxError: Unexpected token 'o', "omega-encr"... is not valid JSON
      at JSON.parse (<anonymous>)
      at TestContext.<anonymous> (crew/surgeon/operate.test.ts:143:27)

test at crew\surgeon\operate.test.ts:171:3
✖ passes TIRION_EXTRA_ARGS to Tirion and leaves the checks to the Gatekeeper when the shell is denied
  SyntaxError: Unexpected token 'o', "omega-encr"... is not valid JSON
      at TestContext.<anonymous> (crew/surgeon/operate.test.ts:182:42)
```

`FileSubagentSessionStore` writes an encrypted file that starts with `omega-encr`. Read the records through its own API: `new FileSubagentSessionStore(paths.subagentStore).list()` (or `.get(id)`), declared in `node_modules/@future-agi/omega-core/dist/subagents.d.ts`. Then assert on the record's fields, not on a JSON string. Fix both tests the same way, and check that no other test parses that file by hand.
