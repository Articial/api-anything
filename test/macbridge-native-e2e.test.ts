import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, type TestContext, test } from "node:test";
import type { LocalAdapter } from "../src/macbridge/adapter.js";
import { type Result, Task } from "../src/macbridge/core.js";
import { nativeBinary } from "../src/macbridge/native.js";
import { createRuntime, shutdown } from "../src/macbridge/runtime.js";

const root = mkdtempSync(join(tmpdir(), "macbridge-native-e2e-"));
process.env.MACBRIDGE_HOME = join(root, "bridge");
const bridge = createRuntime();
const adapter = bridge.adapter as LocalAdapter;
after(async () => {
  await shutdown();
  rmSync(root, { recursive: true, force: true });
});
async function allowed(t: TestContext) {
  if (process.platform !== "darwin" || !existsSync(nativeBinary())) {
    t.skip("BLOCKED: Swift helper unavailable");
    return false;
  }
  const result = await bridge.execute({ action: { kind: "native", command: "state" } });
  const state = result.data as { locked: boolean; accessibility: boolean; secureInput: boolean };
  if (!result.ok || state.locked || !state.accessibility || state.secureInput) {
    t.skip(
      `BLOCKED: locked=${state?.locked}, Accessibility=${state?.accessibility}, SecureInput=${state?.secureInput}`,
    );
    return false;
  }
  return true;
}
async function act(input: unknown): Promise<Result> {
  const task = Task.parse(input);
  const plan = adapter.plan(task.action);
  // Scope derives from the user's explicitly requested harmless acceptance scenarios, not external sites.
  if (plan.approvalRequired) task.approval = bridge.approvals.issue(task, plan);
  const result = await bridge.execute(task);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}
const init = async (bundleId: string) => {
  await act({ action: { kind: "native", command: "launch", bundleId } });
  await act({ action: { kind: "native", command: "activate", bundleId }, verify: { path: "active", equals: true } });
};

test("A: real Calculator accessible controls and calculation", async (t) => {
  if (!(await allowed(t))) return;
  const bundleId = "com.apple.calculator";
  await init(bundleId);
  const snapshot = await act({
    action: { kind: "native", command: "inspect", bundleId, selector: { role: "AXButton" }, depth: 12, limit: 400 },
  });
  const controls = (snapshot.data as { elements: { label: string; identifier: string }[] }).elements;
  const display = await act({
    action: { kind: "native", command: "inspect", bundleId, selector: { role: "AXStaticText" }, depth: 12, limit: 400 },
  });
  const outputs = (display.data as { elements: { identifier: string }[] }).elements.filter((e) => e.identifier);
  if (outputs.length !== 1) {
    t.skip("BLOCKED: Calculator version needs a reviewed display selector");
    return;
  }
  const expect = {
    selector: { role: "AXStaticText", identifier: outputs[0].identifier },
    attribute: "value",
    equals: "5",
  };
  for (const label of ["2", "+", "3", "="]) {
    const button = controls.find((c) => c.label === label);
    if (!button) {
      t.skip(`BLOCKED: Calculator control ${label} unavailable in this locale`);
      return;
    }
  }
  const clear = controls.find((c) => ["AC", "C", "All Clear", "Clear"].includes(c.label));
  if (!clear) {
    t.skip("BLOCKED: Calculator reset control needs a reviewed selector");
    return;
  }
  await act({
    action: {
      kind: "native",
      command: "press",
      bundleId,
      selector: { role: "AXButton", label: clear.label },
      expect: { ...expect, equals: "0" },
    },
  });
  for (const [i, label] of ["2", "+", "3", "="].entries())
    await act({
      action: {
        kind: "native",
        command: "press",
        bundleId,
        selector: { role: "AXButton", label },
        expect: i === 3 ? expect : { selector: { role: "AXButton", label }, attribute: "exists", equals: true },
      },
      verify: { path: "verified", equals: true },
    });
});

test("B: real TextEdit edits only a uniquely named temporary document", async (t) => {
  if (!(await allowed(t))) return;
  const bundleId = "com.apple.TextEdit";
  await init(bundleId);
  const file = join(root, `macbridge-${randomUUID()}.txt`);
  writeFileSync(file, "");
  const windowTitle = basename(file);
  await act({
    action: {
      kind: "native",
      command: "open",
      bundleId,
      path: file,
      expect: { selector: { role: "AXWindow", windowTitle }, attribute: "exists", equals: true },
    },
  });
  const selector = { role: "AXTextArea", windowTitle };
  for (const text of ["MacBridge test document", "MacBridge edited test document"])
    await act({
      action: {
        kind: "native",
        command: "setValue",
        bundleId,
        selector,
        text,
        expect: { selector, attribute: "value", equals: text },
      },
      verify: { path: "verified", equals: true },
    });
  await act({
    action: {
      kind: "native",
      command: "shortcut",
      bundleId,
      selector: { role: "AXWindow", windowTitle },
      key: "s",
      modifiers: ["command"],
      expect: { selector, attribute: "value", equals: "MacBridge edited test document" },
    },
  });
  assert.equal((await import("node:fs")).readFileSync(file, "utf8"), "MacBridge edited test document");
  await act({
    action: {
      kind: "native",
      command: "shortcut",
      bundleId,
      selector: { role: "AXWindow", windowTitle },
      key: "w",
      modifiers: ["command"],
      expect: { selector: { role: "AXWindow", windowTitle }, attribute: "count", equals: 0 },
    },
  });
  rmSync(file);
});

test("C: real Finder creates and removes only the scoped empty test folder", async (t) => {
  if (!(await allowed(t))) return;
  const bundleId = "com.apple.finder";
  await init(bundleId);
  const directory = mkdtempSync(join(root, "finder-"));
  const windowTitle = basename(directory);
  const name = `macbridge-${randomUUID()}`;
  const target = join(directory, name);
  await act({
    action: {
      kind: "native",
      command: "open",
      bundleId,
      path: directory,
      expect: { selector: { role: "AXWindow", windowTitle }, attribute: "exists", equals: true },
    },
  });
  const field = { role: "AXTextField", windowTitle };
  await act({
    action: {
      kind: "native",
      command: "shortcut",
      bundleId,
      selector: { role: "AXWindow", windowTitle },
      key: "n",
      modifiers: ["command", "shift"],
      expect: { selector: field, attribute: "exists", equals: true },
    },
  });
  await act({
    action: {
      kind: "native",
      command: "setValue",
      bundleId,
      selector: field,
      text: name,
      expect: { selector: field, attribute: "value", equals: name },
    },
  });
  await act({
    action: {
      kind: "native",
      command: "shortcut",
      bundleId,
      selector: field,
      key: "return",
      expect: { selector: field, attribute: "count", equals: 0 },
    },
  });
  assert.equal(existsSync(target), true);
  // Explicit scope: the directory created by this test, empty, underneath its private temporary root.
  // Prefer direct filesystem control to a delete key against an uncertain Finder selection.
  assert.equal((await import("node:fs")).readdirSync(target).length, 0);
  rmdirSync(target);
  assert.equal(existsSync(target), false);
  await act({
    action: {
      kind: "native",
      command: "shortcut",
      bundleId,
      selector: { role: "AXWindow", windowTitle },
      key: "w",
      modifiers: ["command"],
      expect: { selector: { role: "AXWindow", windowTitle }, attribute: "count", equals: 0 },
    },
  });
  rmdirSync(directory);
});
