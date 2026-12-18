# T01: Project skeleton and the shop database

## Goal

A runnable TypeScript project with the shop's own database.

## Build

1. `package.json`: name `afterlife`, `"type": "module"`, `"engines": { "node": ">=22.18" }`, license `Apache-2.0`. Dependencies pinned exactly: `@future-agi/omega-core@1.5.0`. Dev dependencies: `typescript`, `@types/node` (for type checking only).
   Scripts:
   - `test`: `node --test --experimental-test-coverage --test-coverage-include="**/*.ts" --test-coverage-exclude="**/*.test.ts" --test-reporter=spec --test-reporter-destination=stdout --test-reporter=lcov --test-reporter-destination=coverage/lcov.info "**/*.test.ts"`
   - `typecheck`: `tsc --noEmit`
2. `tsconfig.json` for type checking only: `"noEmit": true`, `"module": "nodenext"`, `"target": "es2023"`, `"strict": true`, `"allowImportingTsExtensions": true`, `"erasableSyntaxOnly": true`, `"verbatimModuleSyntax": true`.
3. `shop/db.ts`: `openShopDb(path: string)` returns a `DatabaseSync` with WAL on and this schema:
   - `orders(id TEXT PRIMARY KEY, customer TEXT, sku TEXT, quantity INTEGER, amount_cents INTEGER, address TEXT, status TEXT, fence INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT)`. `status` is one of `PENDING`, `PROCESSING`, `DONE`, `FAILED`, `QUARANTINED`.
   - `order_events(id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, at TEXT, actor TEXT, event TEXT, detail TEXT)`: the audit log.
   - Helpers: `insertOrder`, `getOrder`, `listOrdersByStatus`, `setStatus(db, id, status, { fence? })`, `recordEvent`. `setStatus` with a `fence` only updates when the row's fence is not newer, and returns whether it updated.
   - `takeFence(db, id)` increments and returns the order's fence.
4. `shop/clock.ts`: `now()` that tests can override, returning ISO strings.
5. `shop/db.test.ts`: covers every helper, including a stale fence being rejected.

## Done when

`npm test` passes and `npm run typecheck` is clean.
