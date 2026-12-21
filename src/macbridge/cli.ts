#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { doctor, type LocalAdapter } from "./adapter.js";
import { redact, Task } from "./core.js";
import { BridgeFault } from "./native.js";
import { createRuntime, shutdown } from "./runtime.js";

async function main() {
  const [command, file, third, fourth] = process.argv.slice(2);
  const bridge = createRuntime();
  const input = () => JSON.parse(readFileSync(file ?? 0, "utf8"));
  let result: unknown;
  switch (command) {
    case "doctor":
      result = {
        ...(await doctor()),
        native: await (bridge.adapter as LocalAdapter).native
          .request({
            kind: "native",
            command: "state",
            depth: 4,
            limit: 80,
            timeoutMs: 5000,
          })
          .catch((error) => ({ ok: false, class: error instanceof BridgeFault ? error.code : "native_error" })),
      };
      break;
    case "discover":
      result = (bridge.adapter as LocalAdapter).discover(file);
      break;
    case "review":
      result = bridge.review(input());
      break;
    case "act":
    case "run":
      result = await bridge.execute(input());
      break;
    case "apps":
      result = await bridge.execute({
        action: { kind: "native", command: "apps", ...(file ? { bundleId: file, includeWindows: true } : {}) },
      });
      break;
    case "inspect": {
      const task = Task.parse(input());
      if (task.action.kind !== "native" || task.action.command !== "inspect")
        throw new BridgeFault("inspection_required");
      result = await bridge.execute(task);
      break;
    }
    case "workflow": {
      const manager = (bridge.adapter as LocalAdapter).workflows!;
      if (file === "list") result = manager.registry().list();
      else if (file === "history") result = manager.registry().history(third!);
      else if (file === "learn") {
        const request = JSON.parse(readFileSync(third!, "utf8"));
        const trace = request.execution ? await bridge.workflow(request.execution) : undefined;
        result = manager.learn({
          traceId: trace?.traceId ?? request.traceId,
          definition: request.definition,
          bindings: request.bindings,
        });
      } else if (file === "repair")
        result = await manager.repair(
          third!,
          undefined,
          Number(fourth),
          process.argv[6] ? JSON.parse(readFileSync(process.argv[6], "utf8")) : {},
        );
      else {
        const request = fourth ? JSON.parse(readFileSync(fourth, "utf8")) : {};
        result = await bridge.execute({
          action: { kind: `workflow.${file}`, id: third, revision: request.revision, params: request.params ?? {} },
          approval: request.approval,
          idempotencyKey: request.idempotencyKey,
        });
      }
      break;
    }
    case "benchmark": {
      const { spawn } = await import("node:child_process");
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "bench/macbridge-phase23.mjs"], { stdio: "inherit" });
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve() : reject(new BridgeFault("benchmark_failed"))));
      });
      await shutdown();
      return;
    }
    case "batch":
      result = await bridge.workflow(input());
      break;
    case "approve": {
      if (!process.stdin.isTTY || !process.stderr.isTTY || !file)
        throw new Error("Approval requires a human terminal and task file");
      const task = Task.parse(input());
      const plan = bridge.adapter.plan(task.action);
      const review = bridge.review(task);
      const safeTask = JSON.parse(JSON.stringify(task));
      if (safeTask.action.kind === "native" || safeTask.action.kind === "browser.ui") {
        if (safeTask.action.text !== undefined) safeTask.action.text = "[private value; review your task file]";
        if (safeTask.action.expect?.attribute === "value") safeTask.action.expect.equals = "[private expected value]";
      }
      if (safeTask.action.kind.startsWith("workflow."))
        safeTask.action.params = "[private parameters; review your task file]";
      const privateValues =
        task.action.kind === "native" || task.action.kind === "browser.ui"
          ? [task.action.text ?? "", task.action.expect?.attribute === "value" ? String(task.action.expect.equals) : ""]
          : "params" in task.action
            ? Object.values(task.action.params).filter((v): v is string => typeof v === "string")
            : [];
      // Exact arguments are shown only to the local human, never put in a transcript or log by MacBridge.
      process.stderr.write(
        `${JSON.stringify(redact({ action: safeTask.action, verify: safeTask.verify, review }, [...bridge.adapter.secrets(task.action), ...privateValues]), null, 2)}\n`,
      );
      const prompt = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = await prompt.question(`Approve this exact task by typing ${review.digest.slice(0, 12)}: `);
        if (answer !== review.digest.slice(0, 12)) throw new Error("Not approved");
        result = { approval: bridge.approvals.issue(task, plan), expiresInSeconds: 300 };
      } finally {
        prompt.close();
      }
      break;
    }
    case "login": {
      if (!file) throw new Error("Choose a stored site");
      // Only a manual window; there is deliberately no import or cookie-file mode.
      const { login } = await import("../browser.js");
      const { loadSite } = await import("../store.js");
      const { loadSession, saveSession, sessionFile, withLock } = await import("../session.js");
      const { join } = await import("node:path");
      const site = loadSite(file)?.site;
      if (!site) throw new Error("Choose a stored site");
      process.stderr.write(
        "Sign in manually in the dedicated MacBridge window, then close that window. Credentials are never printed.\n",
      );
      const cookies = await login({
        url: site.baseUrl,
        profileDir: join(process.env.API_ANYTHING_HOME!, "profile"),
        waitForEnter: false,
      });
      withLock(sessionFile(file), () => saveSession(file, { ...loadSession(file), cookies, source: "window" }));
      result = { ok: true, site: file, next: "Run the desired operation to verify authentication." };
      break;
    }
    case "mcp": {
      const { serveMacBridge } = await import("./mcp.js");
      await serveMacBridge(bridge);
      return;
    }
    default:
      result = {
        commands: [
          "doctor",
          "apps",
          "inspect task.json",
          "act task.json",
          "workflow list|learn|run|verify|history|promote|rollback|repair",
          "benchmark",
          "discover [site]",
          "review task.json",
          "run task.json",
          "batch workflow.json",
          "approve task.json",
          "login x|pinterest",
          "mcp",
        ],
        next: "JSON files may contain private arguments; keep them local.",
      };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result && typeof result === "object" && "ok" in result && !result.ok) process.exitCode = 1;
  await shutdown();
}
process.on("SIGTERM", () => {
  void shutdown().finally(() => process.exit(0));
});
process.on("SIGINT", () => {
  void shutdown().finally(() => process.exit(130));
});
main().catch(async (error) => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, class: error instanceof BridgeFault ? error.code : "input", next: "Check doctor, the JSON task, and the dedicated MACBRIDGE_HOME directory. Raw exceptions are suppressed to protect credentials." })}\n`,
  );
  await shutdown();
  process.exitCode = 1;
});
