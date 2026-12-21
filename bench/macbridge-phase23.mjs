import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Task } from "../src/macbridge/core.ts";
import { createRuntime, shutdown } from "../src/macbridge/runtime.ts";
import { parseSite } from "../src/spec.ts";
import { saveSite } from "../src/store.ts";
import { startFixture } from "../test/fixture/server.ts";

const directory = mkdtempSync(join(tmpdir(), "macbridge-phase23-bench-"));
process.env.MACBRIDGE_HOME = join(directory, "bridge");
const bridge = createRuntime();
const adapter = bridge.adapter;
const manager = adapter.workflows;
const samples = [];
const approve = (task) => ({ ...task, approval: bridge.approvals.issue(task, adapter.plan(task.action)) });
const measure = async (name, temperature, toolCalls, run) => {
  const start = performance.now();
  const before = adapter.native.stats.requests;
  const retries = adapter.native.stats.retries;
  const result = await run();
  const elapsed = performance.now() - start;
  assert.equal(result.ok, true, JSON.stringify({ name, class: result.class }));
  let treeRssBytes = null;
  try {
    const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number));
    const ids = new Set([process.pid]);
    for (let changed = true; changed; ) {
      changed = false;
      for (const [pid, parent] of rows)
        if (ids.has(parent) && !ids.has(pid)) {
          ids.add(pid);
          changed = true;
        }
    }
    treeRssBytes = rows.filter(([pid]) => ids.has(pid)).reduce((sum, row) => sum + row[2] * 1024, 0);
  } catch {}
  samples.push({
    name,
    temperature,
    wallMs: Math.round(elapsed * 100) / 100,
    toolCalls,
    modelCalls: 0,
    modelTokens: null,
    ok: true,
    verified: result.verified ?? result.results?.every((r) => r.verified) ?? true,
    retries: adapter.native.stats.retries - retries,
    helperRequests: temperature === "cold" ? null : adapter.native.stats.requests - before,
    nodeRssBytes: process.memoryUsage().rss,
    treeRssBytes,
    responseBytes: Buffer.byteLength(JSON.stringify(result)),
  });
};
const fixture = await startFixture();
try {
  await bridge.execute({ action: { kind: "calculator.launch" }, verify: { path: "running", equals: true } });
  const nativeRead = Task.parse({
    action: { kind: "native", command: "apps", bundleId: "com.apple.calculator" },
    verify: { path: "count", equals: 1 },
  });
  const trace = await bridge.workflow({ tasks: [nativeRead, nativeRead, nativeRead] });
  const native = manager.learn({
    traceId: trace.traceId,
    definition: {
      schemaVersion: 1,
      id: "app-state",
      description: "Check that Calculator is running",
      context: { bundleId: "com.apple.calculator" },
      parameters: {},
      preconditions: [],
      postconditions: [nativeRead],
      risk: "read",
    },
  });
  const verify = Task.parse({ action: { kind: "workflow.verify", id: "app-state", revision: native.revision } });
  assert.equal((await bridge.execute(verify)).ok, true);
  assert.equal(
    (await bridge.execute(approve(Task.parse({ action: { kind: "workflow.promote", id: "app-state", revision: 1 } }))))
      .ok,
    true,
  );
  const replay = Task.parse({
    action: { kind: "workflow.run", id: "app-state" },
    verify: { path: "completed", equals: 4 },
  });
  for (let n = 0; n < 7; n++) {
    await measure("Phase 1 Calculator JXA state x3", "warm", 3, async () => {
      const results = [];
      for (let i = 0; i < 3; i++)
        results.push(
          await bridge.execute({ action: { kind: "calculator.status" }, verify: { path: "running", equals: true } }),
        );
      return { ok: results.every((r) => r.ok), results };
    });
    await measure("Phases 2–3 native reviewed batch", "warm", 1, () => bridge.execute(replay));
  }
  // Cold CLI replay uses the exact same running-app predicate, in a fresh Node/helper process.
  const cli = (task) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["dist/macbridge/cli.js", "run"], {
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (x) => (output += x));
      child.stderr.resume();
      child.on("error", reject);
      child.on("close", () => {
        try {
          resolve(JSON.parse(output));
        } catch {
          reject(new Error("invalid benchmark output"));
        }
      });
      child.stdin.end(JSON.stringify(task));
    });
  for (let n = 0; n < 5; n++) {
    await measure("Phase 1 Calculator CLI state x3", "cold", 3, async () => {
      const results = [];
      for (let i = 0; i < 3; i++)
        results.push(await cli({ action: { kind: "calculator.status" }, verify: { path: "running", equals: true } }));
      return { ok: results.every((r) => r.ok), results };
    });
    await measure("Phases 2–3 reviewed CLI replay", "cold", 1, () => cli(replay));
  }
  saveSite(
    parseSite({
      name: "fixture",
      baseUrl: fixture.url,
      operations: [
        {
          name: "read",
          readOnly: true,
          request: { method: "GET", url: `${fixture.url}/api/scoped?q=books`, headers: {} },
          params: [],
          response: { format: "json" },
          trigger: { url: `${fixture.url}/macbridge?q=books` },
        },
      ],
    }),
  );
  const url = `${fixture.url}/macbridge?q=books`;
  const expected = '{"results":["books one","books two"]}';
  const open = Task.parse({ action: { kind: "browser.ui", command: "open", session: "bench", url } });
  assert.equal((await bridge.execute(approve(open))).ok, true);
  const read = Task.parse({
    action: {
      kind: "browser.ui",
      command: "read",
      session: "bench",
      url,
      selector: { css: "#results" },
      expect: { selector: { css: "#results" }, attribute: "text", equals: expected },
    },
    verify: { path: "verified", equals: true },
  });
  const observed = await bridge.workflow({ tasks: [read, read, read] });
  const browser = manager.learn({
    traceId: observed.traceId,
    definition: {
      schemaVersion: 1,
      id: "dom-state",
      description: "Verify controlled page text",
      context: { origin: fixture.url },
      parameters: { expected: { type: "string" } },
      preconditions: [],
      postconditions: [
        { ...read, action: { ...read.action, expect: { ...read.action.expect, equals: { $param: "expected" } } } },
      ],
      risk: "read",
    },
    bindings: {
      "0.action.expect.equals": "expected",
      "1.action.expect.equals": "expected",
      "2.action.expect.equals": "expected",
    },
  });
  const verifyDOM = Task.parse({
    action: { kind: "workflow.verify", id: "dom-state", revision: 1, params: { expected } },
  });
  assert.equal((await bridge.execute(verifyDOM)).ok, true);
  assert.equal(
    (
      await bridge.execute(
        approve(Task.parse({ action: { kind: "workflow.promote", id: "dom-state", revision: browser.revision } })),
      )
    ).ok,
    true,
  );
  const replayDOM = Task.parse({
    action: { kind: "workflow.run", id: "dom-state", params: { expected } },
    verify: { path: "completed", equals: 4 },
  });
  for (let n = 0; n < 5; n++) {
    await measure("Phase 1 guarded browser reads x3", "warm", 3, async () => {
      const results = [];
      for (let i = 0; i < 3; i++)
        results.push(
          await bridge.execute({
            action: { kind: "browser.read", site: "fixture", operation: "read", selector: "#results" },
            verify: { path: "texts[0]", equals: expected },
          }),
        );
      return { ok: results.every((r) => r.ok), results };
    });
    await measure("Phase 3 retained DOM workflow", "warm", 1, () => bridge.execute(replayDOM));
  }
  const start = performance.now();
  const failed = await bridge.execute({
    ...replayDOM,
    action: { ...replayDOM.action, params: { expected: "intentionally wrong" } },
    timeoutMs: 150,
  });
  assert.equal(failed.ok, false);
  const recoveryStart = performance.now();
  const recovered = await bridge.execute(replayDOM);
  assert.equal(recovered.ok, true);
  const report = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    baseline: "Preserved Phase 1 calculator.status/browser.read actions in this build; not a separate old binary",
    methodology:
      "Same running-app/text predicates; alternating runs; 7 warm and 5 cold native trials, 5 warm browser trials. Replay includes an extra postcondition. Native mutations were not timed because AX authorization is unavailable. Browser cold start is covered by Phase 1 report, not by this warm-session comparison. Actual CLI/helper invocations are counted; no LLM is invoked; tokens unavailable. treeRssBytes is a post-run process-tree snapshot, not peak RSS and not isolated per cold child. No UI values or screenshots are saved.",
    samples,
    recovery: {
      failureClass: failed.class,
      detectionMs: Math.round(recoveryStart - start),
      recoveryMs: Math.round(performance.now() - recoveryStart),
      retries: 0,
      sideEffects: 0,
    },
  };
  mkdirSync("bench/results/macbridge", { recursive: true });
  writeFileSync("bench/results/macbridge/phase23.json", `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await shutdown();
  await fixture.close();
  rmSync(directory, { recursive: true, force: true });
}
