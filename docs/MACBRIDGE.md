# MacBridge

Phases 2–3 now add general AX actions and reviewed workflow memory. See
[implementation, permissions and feature matrix](MACBRIDGE-PHASE23.md) and
[measured replay comparison](MACBRIDGE-PHASE23-BENCHMARK.md). The sections below retain
the Phase 1 setup/contracts; its original limitations are superseded where the new matrix says so.

MacBridge is an additive, local MCP/CLI interface over API Anything, installed Chrome via
`playwright-core`, and a fixed native macOS workflow. It adds no dependencies, hosted services,
daemons, remote debugging ports, or background login imports. Existing API Anything commands,
stores, write rules and default browser lifetime stay intact.

## Audit and decisions

Audited this checkout before editing it on 2026-10-13, continuing into 2026-10-14 (Asia/Jakarta).
The checkout already contained a local HTTP API, Pinterest specs/tests, and developer guidelines;
those changes were preserved. `docs/DESIGN.md` and its research describe the upstream invariants.

| Area | Observed | Decision |
|---|---|---|
| Mac | macOS 27.0, build 26A428, Apple Silicon | Use existing platform APIs; no security settings changed |
| Runtime | Node 22.23.2; npm/npx, Homebrew, osascript and Swift present | Reuse Node, SDK, zod and Playwright dependencies already installed |
| Browser | Chrome 155.0.8059.40; Chrome and Brave running | MacBridge launches installed Chrome only with its own profile; never attaches to everyday Chrome |
| Permissions | Probe reported Accessibility false, Screen Recording true | Grants are execution-host-specific, not proof that another app has them |
| Desktop | Native AppKit probe reported frontmost `com.apple.loginwindow` | Background launch/status verified; foreground control requires an unlocked desktop |
| AppleEvents | Finder requests timed out; permission preflight did not provide a usable answer | Treat Finder automation as unverified; do not grant permissions or continue probing interactively |
| MCP config | Explicit `node_repl`; old `computer-use` entry disabled | Added project-local MacBridge stdio server; no global configuration replaced |
| Bundled MCP | Codex app tools, code review, unified computer use; cached Figma config | Keep existing tools available for unsupported fallback work |
| Browser engine | Existing capture/learning, classifier/healing, byte-preserving codec, persistent profile and write guards | Reuse rather than replace them |
| Lifetime | API Anything releases Chrome after 3 s idle | MacBridge opts into 60 s; ordinary API Anything remains at 3 s |
| Auth recovery | Existing imported sources can trigger everyday-profile re-import | Separate MacBridge store; reject any session source except manual `window` or absent |
| Initial operations | X `getUser`/`getProfile`; Pinterest `searchPins`/`getPin` already present | Discover/reuse before recapture; no site-specific runtime adapter |

Configured MCP names were inspected without printing arguments, environment values or credentials.
CLI availability checks were PATH checks, not installs or an exhaustive inventory of npm caches.
The baseline passed typecheck/lint. Full tests initially had 603 passes and two tier-2 auth timeouts;
both failing tests passed in an isolated rerun. The sandbox itself initially denied localhost binds,
so tests and benchmarks used approved execution outside that sandbox.

### Tool evaluation

| Mature implementation | Fit | Use in this proof of concept |
|---|---|---|
| [Peekaboo](https://github.com/openclaw/Peekaboo) | Native Accessibility inspection, application control and visual fallback; screen capture needs Screen Recording, UI control needs appropriate permissions | Absent from PATH. Evaluated documentation; not installed or benchmarked. Optional next step after reviewing install and permission scope |
| [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) | Network/debugging/performance inspection and structured browser control | Absent from PATH/config. Not installed. Existing Playwright capture covers initial discovery without another server. If added, use a dedicated profile, disable usage statistics/CrUX access, and never auto-connect to everyday Chrome |
| [Playwright CLI](https://github.com/microsoft/playwright-cli) | Mature selector control and named persistent sessions with `--profile` | Absent from PATH. Its npx wrapper would download software, so it was not run. Reused already installed `playwright-core` and API Anything's browser implementation instead |

These are documentation-based evaluations of the three optional tools, not measured claims about
their relative performance. No install is necessary for MacBridge. Do not use the same profile
concurrently in MacBridge and another tool: Chrome locks it to one process.

## Architecture and interface

Order: direct API/existing operation → structured browser/DevTools → native
Accessibility/AppleScript → screenshots only when structural tools cannot locate or verify a target.
The skill chooses the route. An `operation` action delegates to API Anything's existing internal
tier ladder, including stored-template-first execution, classification and reactive healing.

The five fixed MCP tools remain `discover`, `doctor`, `review`, `execute`, and `workflow`.
The CLI accepts the same task/workflow JSON. No model SDK or vendor-specific transport is required,
so OpenCode/Hermes can invoke the CLI or standard stdio MCP later. Those clients have not been tested.

| Action | Purpose | Verification |
|---|---|---|
| `operation` | Execute an existing learned read/write | Existing classifier/extractor, plus optional explicit assertion |
| `browser.discover` | Run a stored read trigger and observe request endpoints | Observation produced document/XHR/fetch response metadata |
| `browser.read` | Run a stored read trigger and read a locator | At least one match, plus optional assertion on title/count/text |
| `calculator.status` | Read native application state | AppKit state read completed |
| `calculator.launch` | Launch in background if absent; otherwise reuse | Calculator is running; frontmost and locked state reported separately |

Every task supports `verify: {path, equals?}`. Paths use API Anything's extraction syntax.
With no `equals`, the path must exist. With `equals`, compare exact JSON values. Missing and null
are different. A successful operation without an explicit assertion means the backend's own success
check passed; it does not establish an unstated business outcome.

Workflows serialize at the server, stop at the first failure, and accept at most 20 tasks. They do
not roll back earlier actions. Browser reads return at most five texts of 500 characters; endpoint
discovery returns at most 20 entries with no queries, headers, bodies or raw capture files. Long
opaque path segments are masked. Result data above 8,000 serialized characters is suppressed after
verification. Array/object redaction bounds are 100 entries and 20 levels. These are response bounds,
not limits on the existing capture engine's internal memory use.

## Setup on this Mac

Dependencies are already installed in this checkout. Build without installing anything:

```sh
npm run build
export MACBRIDGE_HOME="$PWD/.local-state/macbridge"
npm run macbridge -- doctor
npm run macbridge -- discover x
```

Adapt the [Codex configuration example](../examples/macbridge-codex.toml) to your machine and
merge it into the project’s `.codex/config.toml`. The requested skill is in `.agents/skills/macbridge/SKILL.md`, with its distributable
source in `skills/macbridge/SKILL.md`. Trust/reopen this project in Codex if the server is not shown;
the current chat's already loaded tool inventory is not hot-reloaded by a file write. CLI use works
immediately. See [official Codex MCP setup](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
and [skill discovery](https://learn.chatgpt.com/docs/build-skills).

For another checkout/client, adapt `examples/macbridge-codex.toml` paths. Generic MCP configuration:

```json
{
  "mcpServers": {
    "macbridge": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/api-everything/dist/macbridge/cli.js", "mcp"],
      "env": {"MACBRIDGE_HOME": "/absolute/path/to/a/new/dedicated/macbridge-store"}
    }
  }
}
```

There is no HTTP listener. Stdio is the portable boundary. Outside this checkout the default store
is `~/.macbridge`; a nonempty directory without the ownership marker is refused. Do not repoint it
at API Anything's normal home, an everyday browser profile, or a symlinked profile.

### Example tasks

`examples/macbridge-x.json` executes and verifies the public X profile operation:

```sh
npm run macbridge -- run examples/macbridge-x.json
npm run macbridge -- run examples/macbridge-native.json
npm run macbridge -- run examples/macbridge-discovery.json
```

The browser discovery example uses the existing X trigger. If your dedicated store has a Pinterest spec, use its
`searchPins` operation with `{ "query": "home library" }`. The optional
`examples/macbridge-workflow.json` batch also requires that spec. A `browser.read` task adds a `selector`:

```json
{
  "action": {
    "kind": "browser.read", "site": "x", "operation": "getProfile",
    "args": {"screen_name": "nasa"}, "selector": "title"
  },
  "verify": {"path": "count", "equals": 1}
}
```

Use a visible text selector for `texts`; the title is separately available as `data.title`.
Selectors must match the live page, including login/challenge states. These are trusted stored
read navigation recipes, not an unrestricted URL opener or arbitrary JavaScript executor.

### Dedicated authentication and API learning

As requested, this implementation run remained logged out. To validate authentication later:

```sh
export MACBRIDGE_HOME="$PWD/.local-state/macbridge"
npm run macbridge -- login x
npm run macbridge -- login pinterest
```

The user signs in and completes 2FA manually in the dedicated Chrome window, then closes it. Keep
the MacBridge MCP server idle or stop it during login, since a second process cannot own the profile.
A closed window is not proof of login: call the operation and verify the needed data afterwards.
No cookies are imported from any other profile. Private session files are 0600; directories are 0700.
Responses remove live cookie/session values and sensitive fields. Do not print session files,
request headers, browser storage, or signed URLs while debugging.

MacBridge observes metadata for API discovery; API Anything remains the single learner. To learn a
new read, use its existing CLI in the dedicated store, inspect compact outlines, and retain its
credential checks:

```sh
export API_ANYTHING_HOME="$MACBRIDGE_HOME"
# Replace this with an already reviewed read-only trigger URL:
npm run cli -- capture https://x.com/nasa --outline --example screen_name=nasa
# Use the resulting capture id and selected request with API Anything add --from.
```

Normal `capture` can let page traffic run. MacBridge's `browser.discover`/`browser.read` are stricter:
all unsafe HTTP methods and socket sends are aborted through the existing capture guards, including
POST reads and some anti-bot verification requests. They may therefore fail on sites that need those
requests. Do not relax this guard to allow writes just to make discovery succeed. Authenticated read
replay through a vetted API Anything operation uses the normal upstream policy. Learning writes is
outside the MacBridge POC; API Anything's intercept-and-abort write learning remains intact.

### Approval for external mutations

Every `readOnly:false` operation requires an exact, one-use receipt. This covers messages, posts,
purchases, deletion and other writes expressed as operations. There is no `allowWrites` MCP argument,
MCP approval issuer, arbitrary shell command, raw AppleScript, or unrestricted browser click action.
The CLI requires a human TTY and typing the preview's digest:

```sh
npm run macbridge -- review /private/path/write-task.json
# The human runs this, reviews the action and arguments, and types the displayed digest:
npm run macbridge -- approve /private/path/write-task.json
# Add the returned approval UUID to that unchanged task and run it within five minutes.
```

The receipt binds the action, arguments, verification and current operation spec revision. It is
consumed before dispatch, including on ambiguous failure. API Anything retains its write-once rules
and retries only on definite 400/401/403/404 non-execution. No MacBridge-level retries occur. Never
resubmit a write after timeout or failed verification without checking its external outcome and
obtaining new approval. Fallback tools require the same explicit human approval before mutations.

This is a host-trust safeguard, not a sandbox against another process with access to this user's
files and terminal. Trusted local code can call the receipt issuer or change specs; a misleading
`readOnly:true` spec or side-effectful GET is not made safe by HTTP method checks. Review community
specs/trigger steps before use. Redaction is defense in depth, not a guarantee for unknown credentials
hidden in arbitrary page text or unusual encodings. Never put credentials in operation arguments.

## Tests and benchmarks

```sh
npm run check
npm run lint
npm test
node --import tsx --test test/macbridge.test.ts test/macbridge-integration.test.ts
npm run bench:macbridge
# Optional, explicit logged-out external reads:
npm run bench:macbridge -- --live
```

Tests cover exact/expired/replayed/changed-spec approvals, no dispatch without consent, a real local
write sent once, stopping after failed verification, response redaction/capping, foreign-store and
imported-session refusal, workflow serialization, localhost operation execution, SDK MCP transports,
structured DOM reads, missing locators and Chrome reuse beyond three idle seconds. They use localhost
only and never sign into real sites. Final validation: **616/616 full-suite tests passed**, including
**11/11 MacBridge tests**; typecheck, lint, build, whitespace check and skill metadata validation
passed. See [benchmark comparison](MACBRIDGE-BENCHMARK.md) and saved JSON.

## Remaining limits

- General native AX trees, clicks/typing, arbitrary native scripts and screenshot actions are not
  exposed by MacBridge. The skill routes unsupported tasks to mature existing tools. Peekaboo,
  DevTools MCP and Playwright CLI installation would require user review first.
- Browser triggers reuse the Chrome process/profile; guarded capture tabs are closed after each run.
  This is not a long-lived interactive DOM session or a universal multi-tab browser controller.
- Finder/foreground automation and authenticated account behavior remain unverified. The desktop
  was locked during native validation; Calculator running-state verification succeeded.
- Real model/vision agent races and token usage were not measured. The screenshot comparison is a
  deterministic rendering surrogate. Its reliability cannot predict image interpretation.
- No new X/Pinterest specs were learned: existing operations were reused, logged-out calls verified,
  and live guarded discovery observed 20 X endpoints (the output cap) and 16 Pinterest endpoints.
  Discovery/learning paths are documented. X tweets and other login-only features are not validated.
- Approval receipts survive CLI processes for five minutes; the workflow queue is per MCP process.
  Chrome's existing profile lock still handles competing processes. No distributed coordination,
  scheduling, remote deployment, or client-specific OpenCode/Hermes integration was added.
