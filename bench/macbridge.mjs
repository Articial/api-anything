/** Local-only, repeatable comparison; --live adds logged-out X/Pinterest probes. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { chromium } from "playwright-core";
import { browserChoice, closeBrowser } from "../src/browser.ts";
import { call } from "../src/execute.ts";
import { createRuntime } from "../src/macbridge/runtime.ts";
import { parseSite } from "../src/spec.ts";
import { loadSite, saveSite } from "../src/store.ts";
import { startFixture } from "../test/fixture/server.ts";

const directory = mkdtempSync(join(tmpdir(), "macbridge-bench-"));
process.env.MACBRIDGE_HOME = join(directory, "bridge");
const bridge = createRuntime();
const fixture = await startFixture();
const observations = [];
const sample = async (name, toolCalls, run) => {
  const started = performance.now();
  const result = await run();
  const payload = JSON.stringify(result);
  observations.push({
    name,
    wallMs: Math.round(performance.now() - started),
    toolCalls,
    ok: result.ok === true,
    responseBytes: Buffer.byteLength(payload),
    measuredAgentTokens: null,
    agentCalls: null,
    ...result.metrics,
  });
  return result;
};
const task = {
  action: { kind: "operation", site: "fixture", operation: "search", args: { q: "books" } },
  verify: { path: "results[0]", equals: "books one" },
};
const browserTask = {
  action: { ...task.action, kind: "browser.read", selector: "#results" },
  verify: { path: "texts[0]", equals: '{"results":["books one","books two"]}' },
};
const runCli = (args, input) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (part) => {
      output += part;
    });
    child.stderr.resume();
    child.on("error", reject);
    child.on("close", () => {
      try {
        resolve(JSON.parse(output));
      } catch {
        reject(new Error("CLI did not return JSON"));
      }
    });
    child.stdin.end(input ? JSON.stringify(input) : undefined);
  });
try {
  saveSite(
    parseSite({
      name: "fixture",
      baseUrl: fixture.url,
      operations: [
        {
          name: "search",
          readOnly: true,
          request: { method: "GET", url: `${fixture.url}/api/scoped?q=books`, headers: {} },
          params: [{ name: "q", example: "books" }],
          slots: [{ param: "q", at: ["query:q"] }],
          response: { format: "json", extract: "data" },
          trigger: { url: `${fixture.url}/macbridge?q={q}` },
        },
      ],
    }),
  );
  for (let i = 0; i < 3; i++) {
    await sample("existing API Anything cold CLI", 1, async () => {
      const result = await runCli(["dist/cli.js", "call", "fixture", "search", "q=books"]);
      assert.deepEqual(result.data, { results: ["books one", "books two"] });
      return result;
    });
    await sample("MacBridge cold CLI", 1, async () => {
      const result = await runCli(["dist/macbridge/cli.js", "run"], task);
      assert.equal(result.verified, true);
      return result;
    });
  }
  // Screenshot baseline runs only against this localhost fixture in its own profile.
  for (let i = 0; i < 3; i++) {
    await sample("screenshot browser surrogate cold", 3, async () => {
      const ctx = await chromium.launchPersistentContext(join(directory, `screenshot-${i}`), {
        executablePath: browserChoice().bin,
        headless: true,
      });
      try {
        const page = await ctx.newPage();
        await page.goto(`${fixture.url}/macbridge?q=books`);
        await page.locator("#results").filter({ hasText: "books one" }).waitFor();
        const picture = await page.screenshot();
        // DOM oracle checks fixture readiness; no image-reading agent was run.
        assert.equal(await page.locator("#results").textContent(), '{"results":["books one","books two"]}');
        return {
          ok: true,
          metrics: {
            imageBytes: picture.length,
            reliabilityScope: "fixture rendering only; image interpretation unmeasured",
          },
        };
      } finally {
        await ctx.close();
      }
    });
  }
  for (let i = 0; i < 3; i++)
    await sample(i ? "MacBridge structured browser warm" : "MacBridge structured browser cold", 1, async () => {
      const result = await bridge.execute(browserTask);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result;
    });
  const tasks = Array.from({ length: 3 }, () => task);
  await sample("existing API Anything three separate reads", 3, async () => {
    const results = [];
    for (const t of tasks) results.push(await call(t.action.site, t.action.operation, t.action.args));
    assert.ok(results.every((r) => r.ok));
    return { ok: true, results };
  });
  await new Promise((r) => setTimeout(r, 1100));
  await sample("MacBridge three reads in one workflow", 1, async () => {
    const result = await bridge.workflow({ tasks });
    assert.equal(result.ok, true);
    return result;
  });
  await sample("MacBridge verification failure stops batch", 1, async () => {
    const before = fixture.calls.length;
    const result = await bridge.workflow({
      tasks: [{ ...task, verify: { path: "results[0]", equals: "wrong" } }, task],
    });
    assert.equal(result.ok, false);
    assert.equal(fixture.calls.length - before, 1);
    return { ok: true, metrics: { observedClass: result.results[0].class, requests: 1, subsequentTasksSkipped: 1 } };
  });
  await sample("MacBridge recovery with corrected assertion", 1, () => bridge.execute(task));
  if (process.platform === "darwin") {
    for (let i = 0; i < 3; i++)
      await sample("MacBridge native Calculator launch/reuse", 1, () =>
        bridge.execute({ action: { kind: "calculator.launch" }, verify: { path: "running", equals: true } }),
      );
  }
  if (process.argv.includes("--live")) {
    for (const site of ["x", "pinterest"]) {
      const op = loadSite(site).site.operations.find((o) => o.name === (site === "x" ? "getUser" : "searchPins"));
      const args = site === "x" ? { screen_name: "nasa" } : { query: "home library" };
      await sample(`live logged-out ${site} ${op.name}`, 1, async () => {
        const result = await bridge.execute({ action: { kind: "operation", site, operation: op.name, args } });
        // No account content or response bodies in the saved benchmark.
        return {
          ok: result.ok,
          metrics: {
            class: result.class,
            backend: result.backend,
            verified: result.verified,
            responseBytesBeforeSummary: Buffer.byteLength(JSON.stringify(result)),
          },
        };
      });
    }
  }
  const report = {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    architecture: process.arch,
    node: process.version,
    methodology:
      "Three cold CLI trials per arm; three screenshot generation trials; one cold/two warm structured browser trials; three reads use the existing 1000ms API pacing. toolCalls are interface invocation counts, not measured agent turns. Agent tokens, image interpretation and model inference were not measured. This is a localhost screenshot surrogate, not a real agent race. No screenshot bytes or site response bodies are saved.",
    observations,
  };
  mkdirSync("bench/results/macbridge", { recursive: true });
  writeFileSync("bench/results/macbridge/latest.json", `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await closeBrowser();
  await fixture.close();
  rmSync(directory, { recursive: true, force: true });
}
