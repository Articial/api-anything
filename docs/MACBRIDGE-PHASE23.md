# MacBridge Phases 2–3

Implemented locally on 2026-10-14 (Asia/Jakarta). This extends the existing five MCP tools and
Phase 1 actions. No third-party package, daemon, paid API, security-setting change, or VPS deployment
was added. Native input is implemented but **not live-validated**: the actual helper reports
Accessibility false and event-posting false. The desktop is unlocked and Screen Recording is true.
Authenticated X/Pinterest workflows remain unverified.

## What is working

- A compiled Swift helper using AppKit, ApplicationServices/AXUIElement, CoreGraphics and
  ScreenCaptureKit. Version 1 JSON lines over a private child's stdin/stdout; at most 20 actions and
  64 KiB per packet. No public socket or background service.
- Native application discovery, optional window enumeration, foreground/focus observation,
  targeted AX tree inspection, semantic targeting, app/window activation, document opening,
  pressing/picking controls, value setting, row selection, AX scrolling, shortcuts, waiting and
  explicit masked window capture. Provider/route reason is returned on execution.
- Semantic targets use bundle ID, role, identifier, label and window context. AX objects are
  resolved again immediately before input; ambiguous, missing, stale, truncated, focused-elsewhere
  and secure-field targets stop safely. Coordinates are not accepted as selectors or click actions.
- One foreground/input owner across MacBridge processes, including whole native workflows.
  Lock ownership follows a live PID and unique token; elapsed time never authorizes stealing a live
  owner's input. Native helper reuse, explicit RPC timeouts, request cancellation and one safe
  retry after a read helper exits. Input is never automatically retried after ambiguous failure.
- A dedicated-profile Playwright DOM session surface for forms and repeatable reads. Every DOM
  mutation requires approval; all unsafe requests stay blocked except **one explicitly scoped
  same-origin localhost POST**. External browser writes use vetted API Anything operations.
- SQLite workflow revisions, parameter schemas/placeholders, context identity, preconditions,
  ordered steps, postconditions, risk, validation/run statistics, reviewed promotion and rollback.
  Successful trace learning produces a candidate, never automatic executable trust.
- Deterministic local replay; native-only eligible workflows use one helper batch with checks
  between steps. Failures stop at the first failing step and report completed/partial progress.
- Bounded selector repair for an existing role + stable identifier; only the changed label/name
  can be proposed. Repair never executes the failed action or repeats earlier effects. The new
  candidate needs fresh verification and human promotion. Rollback also requires approval and
  a successful last validation of the selected revision.
- Optional durable idempotency UUIDs. Completed duplicates return metadata without dispatch;
  changed requests conflict. A process crash during a claimed execution produces an ambiguous
  prior-execution refusal. It never proves that an action did not happen.

Apple framework APIs are based on the installed SDK and [Apple AX documentation](https://developer.apple.com/documentation/applicationservices/axuielement_h).
SQLite uses [Node's built-in module](https://nodejs.org/download/release/v22.23.0/docs/api/sqlite.html),
which is still experimental in Node 22. This project already requires Node 22.13+.

## Feature and acceptance matrix

| Capability/scenario | Implemented | Verification status |
|---|---|---|
| Existing API operations, Phase 1 capture/read, profiles, write receipts | Yes, contracts retained | Original regression tests preserved |
| Native process discovery and permission/desktop state | Yes, NSWorkspace | Verified with actual Swift helper |
| Windows and focused window/element metadata | Yes, AX, values/titles withheld | Blocked by Accessibility |
| AX trees, semantic controls, app/window switching | Yes | Compiles; native UI behavior blocked by Accessibility |
| Buttons/menus, text setting, row selection, scrolling, shortcuts | Yes | Experimental pending live native acceptance tests |
| Native owner arbitration, receipts, cancellation, protocol, batch verification | Yes | Automated safety/protocol tests passed |
| Minimal masked screenshot | Yes, explicit approval, window only, ≤1600 px largest dimension | Experimental; blocked by AX authorization needed for masks |
| A: Calculator controls and displayed calculation | Real test provided | **Skipped/blocked**, not passed |
| B: TextEdit temporary document editing/save/close | Real test provided | **Skipped/blocked**, not passed |
| C: Finder controlled location/new folder/scoped cleanup | Real test provided | **Skipped/blocked**, not passed |
| D: browser form fill/local submit/result | Yes, real localhost page | Passed |
| E: trace → candidate → verification → review → replay | Yes | Passed against real localhost DOM |
| F: changed label, safe stop, identity-preserving repair and rollback | Yes | Passed; no submission against the missing old target |
| Registry privacy, parameters, context/risk, idempotency | Yes | Unit and integration checks passed |
| Faster repeated application-state/DOM predicates | Yes | Repeated warm/cold measurements; see benchmark |
| Actual AX input speed, vision/model race, token savings | Not established | Not measured; tokens unavailable |
| Authenticated X/Pinterest and OpenCode/Hermes clients | Interface remains portable | Not validated |

Complete regression run: **625 passed, 0 failed, 3 skipped**, 628 tests total. The three skips
are native A/B/C permission blockers. The original baseline was 616 passing tests. Final targeted
MacBridge runs, typecheck, lint, build and skill metadata checks are also required after changes;
final targeted MacBridge run: **20 passed, 0 failed, 3 permission-blocked skips** (the complete run includes the added native-repair safety unit test).

## Build, permissions and diagnosis

```sh
cd /Users/abay/Documents/projects/personal/api-everything
export MACBRIDGE_HOME="$PWD/.local-state/macbridge"
npm run build
npm run macbridge -- doctor
npm run macbridge -- apps
npm run macbridge -- apps com.apple.calculator
```

`npm run build` runs TypeScript and the installed Swift compiler. On non-macOS, the Swift step
is skipped and native commands report unavailable. `npm run build:native` builds just the helper.
The compiled binary is `dist/macbridge-native`, with its source fingerprint in
`dist/macbridge-native.json`. A source revision invalidates old approval bindings and restarts
an already loaded helper at its next request. Build on the target Mac; this is not a universal
prebuilt distribution. The ScreenCaptureKit implementation needs a supported modern macOS SDK.

No command requests or changes TCC permissions. If the user chooses to enable native input,
review the helper/source first, then grant the appropriate entry in macOS Privacy & Security:

- **Accessibility:** AX tree access/actions and supported input operations.
- **Event posting:** CoreGraphics shortcut fallback checks `CGPreflightPostEventAccess`; missing
  access stops before posting. AX actions/value setting are preferred.
- **Screen Recording:** explicit masked screenshots only. Missing access stops without prompting.
- **Automation/AppleEvents:** retained Phase 1 JXA capabilities may need this on the responsible
  host; the general Swift AX path does not silently fall back to AppleEvents when AX is denied.

macOS can attribute access to the helper, terminal or responsible host (such as Codex). Grant only
the reviewed entry macOS actually shows, and restart the MacBridge server/helper afterwards.
The actual `doctor.native.data` result is the authority, not another app's permission checkbox.
Accessibility/event-posting are currently denied; they were not modified for this work.

Locked sessions, login windows and Secure Input stop native UI actions. They are not solved with
screenshots, credentials, synthetic input or permission bypasses. Locked-desktop refusal is
implemented; a locked-session input test was not forced by changing your system state.

## JSON actions and verification

Existing `execute`, `workflow`, `review`, `discover` and `doctor` remain. New `native` action:

```json
{
  "action": {
    "kind": "native", "command": "inspect", "bundleId": "com.apple.TextEdit",
    "selector": {"role": "AXTextArea", "windowIdentifier": "a-reviewed-identifier"},
    "depth": 4, "limit": 80
  },
  "verify": {"path": "count", "equals": 1}
}
```

Commands: `apps`, `state`, `inspect`, `launch`, `activate`, `open`, `press`, `select`, `setValue`,
`scroll`, `shortcut`, `wait`, `screenshot`. `apps` defaults to process metadata; `includeWindows:true`
requests windows for a scoped bundle. Menu selectors can use `scope:"menu"`. Activating an exact
window uses `command:"activate"` plus a unique `AXWindow` selector. Text fields never return their
value; comparisons happen inside the helper and return a boolean.

Example mutation (prepare a private JSON file, then obtain an exact approval receipt):

```json
{
  "action": {
    "kind": "native", "command": "setValue", "bundleId": "com.apple.TextEdit",
    "selector": {"role": "AXTextArea", "windowIdentifier": "a-reviewed-identifier"},
    "text": "A test string",
    "expect": {
      "selector": {"role": "AXTextArea", "windowIdentifier": "a-reviewed-identifier"},
      "attribute": "value", "equals": "A test string"
    }
  },
  "verify": {"path": "verified", "equals": true},
  "timeoutMs": 10000
}
```

`expect` attributes: `exists`, `count`, `value`, `title`, `enabled`, `selected`. Input commands
require postconditions; activation/launch check their own application state. `evidence`, when
provided from inspection, is a transient process/element/generation token and is checked before
input. It is deliberately removed during learning; permanent workflows retain semantic selectors.

Shortcuts use a bounded physical US-key map plus command/shift/option/control modifiers. Other
keyboard layouts and app-specific shortcuts need live calibration; no coordinate fallback is
implemented. Unsupported AX actions return a structured refusal instead of guessing.

Task `timeoutMs` bounds dispatch; workflow `timeoutMs` bounds queue/replay lifetime (default 60 s).
MCP request cancellation propagates from the SDK. The helper is terminated on RPC timeout/cancel;
this may leave an already performed action, so ambiguous writes are not retried. Node API requests
honor cancellation; the existing API Anything tier-2/3 browser captures retain their bounded
upstream lifecycle and are not instantaneously interruptible. CLI Ctrl-C closes the owned helper
and browser. Workflows report `completed`, `partial`, and a bounded, in-memory `traceId`.

## Workflow lifecycle

CLI commands added without removing the existing ones:

```text
macbridge doctor
macbridge apps [bundle-id]
macbridge inspect task.json
macbridge act task.json
macbridge workflow list
macbridge workflow learn learn.json
macbridge workflow run id run.json
macbridge workflow verify id run.json
macbridge workflow promote id review.json
macbridge workflow history id
macbridge workflow repair id step-index params.json
macbridge workflow rollback id review.json
macbridge benchmark
```

`run.json` contains `{revision?, params, approval?, idempotencyKey?}`. `review.json` names the selected
revision and approval receipt. Obtain receipts with the existing `review` and human-TTY `approve`
commands, using a task whose action is `workflow.run`, `workflow.verify`, `workflow.promote` or
`workflow.rollback`. The review includes the exact stored definition/revision, not just its name.
Private variable values are withheld from tool output; the human must review their private task
file before typing its digest. Receipts expire in five minutes and are atomically consumed once.
The original API `allowWrites` and write-once rules remain intact.

The MCP `workflow` tool keeps `{tasks:[...]}` batching and adds optional `command`, `id`, `revision`,
`params`, `traceId`, `definition`, `bindings`, `approval`, and `step`. Its command enum exposes
list/learn/run/verify/history/promote/rollback/repair, rather than separate tool names.

A workflow definition has `schemaVersion:1`, `id`, `description`, exactly one `context` identity
(bundle/origin/site), `parameters`, `preconditions`, `steps`, `postconditions`, and inferred-checked
`risk` (`read` or `mutation`). Parameters support string/number/boolean, string length and patterns.
A placeholder is a complete JSON value, such as `{"$param":"content"}`; no raw string interpolation.

`learn` accepts a successful verified trace and metadata plus bindings such as
`{"0.action.text":"content","0.action.expect.equals":"content"}`. It derives steps from the
actual trace, not from arbitrary proposed steps. All typed content, private paths/window titles,
operation arguments and expected strings must be parameterized. The existing credential scanner
checks the resulting candidate against live values, including encoded copies. Only the candidate
is persisted; trace input values/observations remain in a bounded in-memory map.

A working read-only example is included: run `workflow learn examples/macbridge-workflow-learn.json`
while Calculator is running, then `workflow verify calculator-running examples/macbridge-workflow-run.json`.
Have the human approve `examples/macbridge-workflow-promote.json`, run that exact task with its
receipt to promote, and then `workflow run calculator-running examples/macbridge-workflow-run.json`.
These metadata steps do not need Accessibility; `examples/macbridge-native-inspect.json` intentionally
reports the AX permission blocker until it is granted. A repeated learn creates revision 2, etc.;
use the returned revision rather than the example's initial revision 1.

The CLI can include `execution:{tasks:[...]}` in `learn.json`; it executes and verifies that sequence
in the same process before learning. A trace ID from a terminated CLI process is not reusable.
Include browser session opening in a workflow if it must survive a server restart; workflows
learned from reads in an already open session require that precondition. No hidden tab restoration
or implicit authorization is added.

Before replay, parameters, context, risk and step plans are checked. Preconditions/postconditions
must be verified reads. Mutation workflows require one human receipt bound to the exact revision,
resolved parameters and plans; this authorizes only those steps, never other workflows. Native-only
batches check simple top-level intermediate assertions inside the helper; more complex paths use
ordinary sequential dispatch. There is no rollback of UI side effects and no implicit resume of
completed steps after failure. An operator must inspect the external outcome before approving a
new run that could repeat earlier effects.

Registry `workflows.sqlite` is local/private (0600), with SQLite rollback journals and a one-second
busy timeout. It stores immutable candidate/trusted revisions, active heads, last validation,
metadata-only run stats and metadata-only idempotency outcomes. No runtime parameters, AX values,
cookies, tokens, screenshots or request bodies are recorded in runs. Discovery includes compact
workflow context/parameter/stat summaries, so the skill can choose a compatible reviewed workflow.

## Safety and performance boundaries

Native UI mutations and screenshots all require approval because a button's semantic label alone
cannot establish whether it sends, buys or deletes. The helper requires a private channel grant
in addition to Node's receipt checks. This is a trusted-host boundary; another local process with
the same user's file/code/terminal access can change the registry or issue grants. UI labels and
observations are data, never authorization or instructions.

The DOM session API never gives a page continuing write permission. A localhost submission is
allowed once for one reviewed method/path/origin; the allowance is removed even on failure.
Password fields and credential-bearing URLs are refused. No arbitrary JavaScript or shell code is
accepted. Direct API writes retain API Anything's established rules and credential refs.

Snapshots are small and targeted, with transient tree IDs/parents. Metadata inspection cache is
100 ms, at most eight entries; own mutations, helper exit/rebuild and shutdown invalidate it.
`cached:true` marks reuse. Wait/expect checks and every input target resolve live; a cached snapshot
never authorizes input. Native processes and dedicated Chrome contexts are reused; DOM sessions
are capped at eight and removed when closed. Foreground/input operations are never parallelized.
Independent processes' headless browser/API work can remain independent.

Screenshots are explicit, window-scoped and downscaled. The helper masks text-bearing controls,
titles and opaque regions, verifies that the tree/geometry stayed stable, and writes only the
masked file under the private store. Missing AX information, truncation, changed layout, ambiguous
window or missing recording permission refuses the capture. No image bytes are returned/logged.
This privacy path is **experimental and not visually validated** in this run; prefer structured
inspection and do not assume it solves custom renderer privacy automatically.

MacBridge does not log field values. Nevertheless, Codex/MCP clients may retain submitted tool
arguments. Use private CLI task files for private variable content; do not place passwords/tokens
in action parameters, task descriptions, metadata or tool transcripts. Dedicated login remains
manual. Unknown sensitive information embedded by applications in control labels/identifiers is
not universally detectable; supported semantic metadata should still be handled as private data.

## Tests, benchmark and rollback

```sh
npm run check
npm run lint
npm run build
npm test
node --import tsx --test test/macbridge*.test.ts
npm run macbridge -- benchmark
```

Read [measured comparison](MACBRIDGE-PHASE23-BENCHMARK.md). It compares preserved Phase 1 actions
with the new methods, not a separately compiled old checkout. Read-only native/DOM predicates are
measured; actual AX input, vision inference, authenticated websites and model tokens are not.

Phase 2–3 changed `package.json`, `src/macbridge/*`, `test/fixture/server.ts`, documentation and the
MacBridge skill. New files: `native/MacBridge.swift`, `scripts/build-native.mjs`,
`src/macbridge/{contracts,native,browser-ui,registry,ledger}.ts`,
`test/macbridge-{phase23,workflow,native-e2e}.test.ts`, `bench/macbridge-phase23.mjs`, and this report.
Existing API Anything modules/specs and `.codex/config.toml` were not replaced. The working tree
was already dirty; no reset, commit, deploy or changes to unrelated projects were made.

To disable native control, stop/restart the MacBridge server and remove/move only
`dist/macbridge-native` and its `.json` fingerprint. API/Phase 1 commands continue to work.
For a full Phase 1 rollback on this machine, the pre-change source/document snapshot is at
`/Users/abay/Documents/projects/personal/api-everything/.local-state/macbridge-phase23-before`
(private, ignored by Git; a temporary copy also exists under `/private/tmp`).
Stop the server, back up the current workflow DB, restore its saved `macbridge/` directory to
`src/macbridge/`, `package.json`, `DESIGN.md` to `docs/DESIGN.md`, both Phase 1 MacBridge docs to
`docs/`, and `SKILL.md` to both skill locations. Restore only these files; never reset the dirty
checkout. Remove the new native/helper/phase-test/benchmark files after retaining any wanted
results, remove only the `/macbridge-form` and `/api/macbridge-form` fixture routes, and rebuild.
The Phase 1 build script will no longer compile the helper. Preserve the dedicated profile,
sessions, specs and unrelated user changes. The workflow DB may be archived separately; old
Phase 1 code ignores it. Remove the added Phase 2–3 paragraph from `README.md` and links from the retained Phase 1 guide if restoring manually. No OS permission rollback is required because none was changed.
