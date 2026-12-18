# T10 review, round 4

Reviewer: Claude Code. The fix in `crew/gatekeeper/blocking.ts` is right: both `reduce` calls now take an arrow callback and an initial value, and `highestSeverity([])` returns `undefined` without reducing. The new test breaks the build, though.

`npm run typecheck`:

```
crew/gatekeeper/blocking.test.ts(81,51): error TS2345: Argument of type 'string' is not assignable to parameter of type 'FunctionPropertyNames<any[]>'.
crew/gatekeeper/blocking.test.ts(83,28): error TS2339: Property 'mock' does not exist on type 'never'.
```

`npm test`, 408 tests, 1 failure:

```
✖ has no highest severity for an empty list, and never reduces an empty list to find it
  TypeError [ERR_INVALID_ARG_TYPE]: The "object" argument must be of type object. Received an instance of Array
      at MockTracker.method (node:internal/test_runner/mock/mock:475:7)
      at TestContext.<anonymous> (crew/gatekeeper/blocking.test.ts:81:27)
```

Don't mock `Array.prototype.reduce`. `t.mock.method` can't patch it, and patching a global built-in in a test is fragile anyway. Test the behaviour instead: `highestSeverity([])` is `undefined`, `blockingIssues([])` is `[]`, and `effectiveSeverity` of an issue with no impacts is its own severity. Touch nothing else.
