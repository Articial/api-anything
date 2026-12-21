# MacBridge Phase 2–3 benchmark

Measured on macOS 27.0/arm64, Node v22.23.2, on 2026-10-14 (Asia/Jakarta).
Raw samples: [phase23.json](../bench/results/macbridge/phase23.json).

| Method | Runs | Median ms | Range ms | Interface calls | Success + verification | Parent Node RSS, median MiB |
|---|---:|---:|---:|---:|---:|---:|
| Phase 1 Calculator JXA state x3 | 7 | 193.93 | 191.97–357.57 | 3 | 7/7 | 114.8 |
| Phases 2–3 native reviewed batch | 7 | 4.15 | 3.76–10.87 | 1 | 7/7 | 114.9 |
| Phase 1 Calculator CLI state x3 | 5 | 505.39 | 500.51–524.38 | 3 | 5/5 | 119.2 |
| Phases 2–3 reviewed CLI replay | 5 | 126.18 | 124.58–134.17 | 1 | 5/5 | 119.8 |
| Phase 1 guarded browser reads x3 | 5 | 2846.28 | 2835.10–3060.46 | 3 | 5/5 | 108.8 |
| Phase 3 retained DOM workflow | 5 | 25.53 | 22.25–28.22 | 1 | 5/5 | 109.4 |

The native workload checks that Calculator is running three times. Both arms assert the same
running-app predicate; replay adds a fourth final postcondition. The baseline uses the preserved
Phase 1 JXA action. The new arm uses NSWorkspace via the compiled warm helper and one verified
JSON batch. It measures application metadata, **not AX input or calculation performance**.
Cold arms use three fresh CLI processes versus one fresh CLI/helper replay; warm arms reuse
the same Node/helper process. Native trials alternate, with seven warm and five cold samples.

The browser workload checks the same known text on a controlled localhost page three times.
Phase 1 uses guarded browser.read captures; Phase 3 reuses one DOM session, runs the selectors
locally and adds a final postcondition. Five alternating warm samples are reported. This
intentionally measures the recapture-to-session-replay optimization: warm retained-page reads
are not equivalent to cold navigation or an authenticated production-site interaction.

All timed runs succeeded and passed their stated predicates. There were no timed retries.
The report counts actual benchmark API/CLI interface invocations (3 versus 1); warm native
replay used one helper request. Cold-child helper counts are unobservable from the parent and
are null. **No model was called in either arm**, so model calls are 0 and model tokens are null.
There is no measured model-round-trip or token-savings claim. A real Codex/vision-agent race
would need separate instrumentation and an authorized, unlocked desktop.

An intentionally wrong read assertion failed with timeout in 180 ms.
A separate corrected read-only replay recovered in 32 ms, with zero retries
and zero side effects. The real changed-label test separately verified that the old selector
stopped before a POST, repair proposed a candidate with the same role/identifier, and fresh
validation/review preceded promotion. Earlier UI side effects are never automatically replayed.

Memory values are observed post-run RSS, not peak memory or isolated per-task allocation.
Parent Node RSS includes GC/cache effects. The raw report also contains process-tree RSS
(including the dedicated Chrome/helper children), where ps was available. The browser process
tree was approximately 1 GiB in this run; native-only parent/helper observations were much
smaller. Cold CLI children have already exited at sampling time. **No memory improvement is
claimed** from these measurements. The native binary adds no external runtime or daemon.

The baseline is the preserved Phase 1 action surface running in the final build, not an
independently compiled old checkout. Existing non-native API Anything behavior was not replaced.
This isolates method/session changes while including the current wrapper in both arms. Small
trial counts and host activity limit statistical confidence; ranges are descriptive, not
population tail-latency estimates. No screenshot generation or inference is timed here.

Native Calculator controls/calculation, TextEdit editing and Finder navigation were **blocked
by missing Accessibility** and are not counted as successes. Screen Recording was available;
event posting was not. No grants, locked-screen bypass, install, private field content,
cookies, tokens, response bodies or screenshot bytes were logged in the benchmark.

Reproduce after building, with no competing test suite running:

```sh
npm run build
npm run macbridge -- benchmark
# Equivalent benchmark-only entry:
node --import tsx bench/macbridge-phase23.mjs
```

The real native-input scenarios can be run after the human reviews and grants the required
permissions; see [implementation and permissions](MACBRIDGE-PHASE23.md).
