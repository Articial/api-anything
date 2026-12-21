# MacBridge benchmark comparison

Recorded on this MacBook, macOS 27.0/arm64 and Node 22.23.2. Local benchmark timestamp:
2026-10-13 23:58:49 Asia/Jakarta. Raw observations are in
[`bench/results/macbridge/latest.json`](../bench/results/macbridge/latest.json);
logged-out live probes are in [`live-logged-out.json`](../bench/results/macbridge/live-logged-out.json),
and endpoint observations in [`live-discovery.json`](../bench/results/macbridge/live-discovery.json).
Run `npm run build` followed by `npm run bench:macbridge` to reproduce the local comparison.

## Results

| Task / approach | Wall time, ms | Interface invocations | Verified reliability in this run |
|---|---:|---:|---|
| Existing API Anything cold CLI read | median 124 (119–207), n=3 | 1 | 3/3 |
| MacBridge cold CLI read | median 119 (116–288), n=3 | 1 | 3/3, assertion passed |
| Cold screenshot browser surrogate | median 681 (629–1509), n=3 | 3 planned browser steps | 3/3 fixture rendering; vision interpretation unmeasured |
| MacBridge structured browser read, cold | 1963, n=1 | 1 | 1/1, exact DOM assertion |
| MacBridge structured browser read, warm | 939–942, n=2 | 1 | 2/2, exact DOM assertion |
| Existing API Anything, three separate reads | 2011, n=1 | 3 | 3/3 |
| MacBridge, three reads in one workflow | 2018, n=1 | 1 | 3/3, assertions passed |
| MacBridge Calculator launch/reuse | median 62 (61–205), n=3 | 1 | 3/3 running-state assertions; existing instance reused |
| X `getUser`, logged out | 393, n=1 | 1 | Success, existing classifier/extractor passed |
| Pinterest `searchPins`, logged out | 953, n=1 | 1 | Success, existing classifier/extractor passed |
| X guarded browser discovery, logged out | 10253, n=1 | 1 | 20 endpoint observations (output cap); unsafe sends aborted |
| Pinterest guarded browser discovery, logged out | 10232, n=1 | 1 | 16 endpoint observations; unsafe sends aborted |

Endpoint observation is successful discovery, not proof that every observed endpoint works. These
triggers can encounter login/challenge responses and aborted POST reads. No new specs were saved.

MacBridge preserves already-fast API Anything calls. The 5 ms median CLI difference is noise at this
sample size; the extra verification envelope also increases the small reply from 86 to 127 bytes.
The direct MacBridge CLI read took about one-sixth the screenshot surrogate's median time, but
API Anything already provides this fast path. MacBridge makes that path discoverable and consistent
with native/browser workflows rather than improving HTTP transport itself.

Batching reduces three interface invocations to one (67% fewer), while preserving the existing
one-second per-site API pacing. Wall time was essentially unchanged. Actual savings in agent round
trips depend on the client's/model's latency and were not measured here. Guarded structured browser
capture is slower than generating a screenshot on this tiny fixture: it observes network traffic,
settles the page and closes guarded tabs safely. It avoids image interpretation and returns verified
text; it does not claim a lower browser engine time.

The screenshot produced 7,729 image bytes per sample. That image encoding is not a token count.
Structured browser replies were about 197–198 bytes; Calculator replies about 129–130 bytes.
The live X reply was 691 bytes and Pinterest 4,000 bytes. These sizes describe output only, not
model input, reasoning or tool-schema overhead. Measured agent tokens and actual agent turns are
`null` in the saved report because no instrumented model agent was run. No token-savings percentage
is claimed.

## Method and recovery

- Cold CLI arms alternate for three trials, each in a fresh Node process. Both use the same
  dedicated test store, localhost operation, fixture response and existing pacing policy.
- The screenshot surrogate uses installed Chrome and three separate disposable profiles, navigates
  to the same localhost page, waits for its data, and generates a screenshot. A DOM oracle checks
  readiness, so this is **rendering reliability**, not a test of a vision agent. Its three steps are
  the planned navigate/observe/verify interface boundary, not measured Codex tool calls.
- MacBridge browser tests use the same fixture and guarded Playwright implementation: one cold
  call, then two warm calls. No screenshots are requested. Browser process reuse is also asserted
  after 3.1 seconds idle in the integration test; guarded tabs are still closed per run.
- Three-read comparisons preserve default API pacing. A 1.1 second gap outside the timer gives
  the MacBridge batch the same initial pacing state as the baseline arm.
- An intentionally incorrect assertion caused `verification_failed` after one request in 1,002 ms
  and skipped the second task. A separate read with the corrected assertion succeeded in 995 ms.
  Neither workflow replay nor write retry is implicit.
- Approval tests cover missing, changed, expired and already consumed receipts, and a real localhost
  write dispatched once. These are automated safety checks, not live destructive experiments.
- Calculator was already running during timed trials. Native state reported the desktop locked,
  so foreground verification and a cold native launch are not included in these timings. The
  installed Calculator was opened earlier during the reversible workflow validation.

The existing full-suite baseline had 603/605 passes, with two five-second tier-2 auth timeouts under
parallel load. Both passed in a standalone rerun (2/2, 2.84 s total). Final regression run: **616/616 tests passed**, including **11/11 MacBridge tests**. Typecheck,
lint and build passed.

## Boundaries

There is no real screenshot-agent-versus-MacBridge race, no authenticated site benchmark, and no
measured comparison with Peekaboo, DevTools MCP or Playwright CLI. Those tools were not installed,
and the user asked this run to stay logged out. The locked desktop also prevented meaningful
foreground computer-use timing. Small trial counts and concurrent host activity limit statistical
confidence. Remote site timings are single observations and can change with location, rate limits
and site behavior. The local screenshot comparison cannot establish production reliability.

A later benchmark can use the same task/assertions in two instrumented Codex sessions on an
unlocked desktop, with the dedicated profile manually signed in. Record actual model token totals,
agent/tool invocations and recovery attempts; never include cookies, headers, storage dumps or
account response bodies in shared benchmark artifacts.

Phase 2–3 measurements are available in the [replay comparison](MACBRIDGE-PHASE23-BENCHMARK.md).
The figures above remain the Phase 1 baseline rather than being rewritten as native UI gains.
