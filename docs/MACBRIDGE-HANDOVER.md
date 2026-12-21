# MacBridge handover

MacBridge is a local automation layer within API Anything. It gives Codex and other MCP or CLI clients a common way to run existing API operations, inspect and interact with a browser, and control macOS apps. Prefer an existing API operation, then structured browser automation, then native Accessibility (AX). Use screenshots as a last resort. API Anything still owns API learning and execution.

## Get running

Use Node 22.13 or newer and the repository’s locked dependencies (`npm ci` on a fresh checkout). Browser actions use installed Chrome. Build the native helper on the target Mac with Swift and a current macOS SDK. The build skips the Swift helper on non-Mac hosts.

From the repository root:

```sh
npm run build
export MACBRIDGE_HOME="$PWD/.local-state/macbridge"
npm run macbridge -- doctor
npm run macbridge -- discover x
npm run macbridge -- workflow list
```

`doctor` reports host and permission status. `discover` lists locally known operations and workflows. For Codex, adapt the absolute paths in the [MCP example](../examples/macbridge-codex.toml) to the checkout and Node installation, merge it into the project’s `.codex/config.toml`, then reopen the trusted project. The MCP server uses stdio via `dist/macbridge/cli.js mcp` and exposes `doctor`, `discover`, `review`, `execute`, and `workflow`. Use the [MacBridge skill](../skills/macbridge/SKILL.md) for agent routing and the [setup guide](MACBRIDGE.md) for task examples and manual login.

## Where to work

| Area | Entry point |
|---|---|
| Task JSON, CLI and MCP | [`contracts.ts`](../src/macbridge/contracts.ts), [`cli.ts`](../src/macbridge/cli.ts), [`mcp.ts`](../src/macbridge/mcp.ts) |
| Dispatch, approvals and isolated storage | [`core.ts`](../src/macbridge/core.ts), [`adapter.ts`](../src/macbridge/adapter.ts), [`runtime.ts`](../src/macbridge/runtime.ts) |
| Browser sessions and guarded DOM operations | [`browser-ui.ts`](../src/macbridge/browser-ui.ts), [`browser.ts`](../src/browser.ts) |
| macOS helper, IPC and input ownership | [`native.ts`](../src/macbridge/native.ts), [`MacBridge.swift`](../native/MacBridge.swift) |
| Workflow revisions and duplicate execution protection | [`registry.ts`](../src/macbridge/registry.ts), [`ledger.ts`](../src/macbridge/ledger.ts) |

Read [DESIGN.md](DESIGN.md) before changing behavior and [the Phase 2–3 guide](MACBRIDGE-PHASE23.md) before changing workflow or native contracts. A workflow starts as a candidate learned from a verified run. Validate it, obtain human approval for promotion, then replay its trusted revision with explicit parameters and postconditions. Selector repair proposes a new candidate. Workflow rollback selects an earlier validated revision and cannot undo browser or app side effects.

## Operating boundaries

- Use a dedicated `MACBRIDGE_HOME` and sign in manually in its Chrome profile. Keep the MCP server idle or stop it before CLI login to avoid profile contention. Keep the entire store, approval receipts, private task files and screenshots out of Git and chat.
- Use the human terminal approval flow for mutations. Receipts bind the exact action or workflow revision and parameters, expire after five minutes, and can be consumed once. Existing API write rules still apply. The DOM write exception is one reviewed same-origin localhost POST. Use a vetted API operation for external writes.
- Workflows stop at the first failure. Inspect the external result before retrying an uncertain mutation. A duplicate execution record can prevent a repeat but cannot prove an interrupted action had no effect.
- Stop the MCP server before backing up or moving its private workflow database. To disable the native helper, stop the server and follow the [native rollback instructions](MACBRIDGE-PHASE23.md#tests-benchmark-and-rollback). Preserve the dedicated store and unrelated working changes.

## Evidence and next work

The October 14, 2026 regression run recorded **625 passed, 0 failed, 3 skipped**. The localhost browser form, workflow promotion and replay, and changed-selector recovery passed. The three native UI tests for Calculator, TextEdit, and Finder skipped because Accessibility was unavailable. The [benchmark](MACBRIDGE-PHASE23-BENCHMARK.md) measured three warm app-state checks at 194 → 4 ms and three repeated localhost text reads at 2,846 → 26 ms median. Those timings cover metadata and retained DOM reads. Actual native input, authenticated sites, and model token savings were outside the measurement.

1. Run `npm run check`, `npm run lint`, `npm run build`, and `npm test` on the handoff revision. For a narrower run, use `node --import tsx --test test/macbridge*.test.ts` after building.
2. On an unlocked Mac, run `doctor` in the actual execution host and have the operator review the required Accessibility grant. Rerun the native acceptance tests, then validate masking on harmless test content before using screenshots with private data.
3. Validate the required X and Pinterest reads after manual login in the dedicated profile. Pinterest requires a user-supplied site spec. Keep authenticated live-site checks separate from the localhost test suite. OpenCode and Hermes interoperability remains unverified.
