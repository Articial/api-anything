import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { browserAvailable } from "../src/browser.js";
import type { LocalAdapter } from "../src/macbridge/adapter.js";
import { type Task, Task as TaskSchema } from "../src/macbridge/core.js";
import { createRuntime, shutdown } from "../src/macbridge/runtime.js";
import { startFixture } from "./fixture/server.js";

const root = mkdtempSync(join(tmpdir(), "macbridge-workflow-"));
process.env.MACBRIDGE_HOME = root;
const bridge = createRuntime();
const adapter = bridge.adapter as LocalAdapter;
after(async () => {
  await shutdown();
  rmSync(root, { recursive: true, force: true });
});
const approve = (task: Task) => ({ ...task, approval: bridge.approvals.issue(task, adapter.plan(task.action)) });

test("D/E: real local form, parameterized verified trace, reviewed replay and history", {
  skip: !browserAvailable(),
}, async () => {
  const fixture = await startFixture();
  const url = `${fixture.url}/macbridge-form`;
  const selector = { role: "textbox" as const, name: "Name", identifier: "name" };
  const text = "MacBridge test content";
  const open = TaskSchema.parse({
    action: { kind: "browser.ui", command: "open", session: "form", url },
    verify: { path: "origin", equals: fixture.url },
  });
  const fill = TaskSchema.parse({
    action: {
      kind: "browser.ui",
      command: "fill",
      session: "form",
      url,
      selector,
      text,
      expect: { selector, attribute: "value", equals: text },
    },
    verify: { path: "verified", equals: true },
  });
  const click = TaskSchema.parse({
    action: {
      kind: "browser.ui",
      command: "click",
      session: "form",
      url,
      selector: { role: "button", name: "Submit" },
      write: { method: "POST", path: "/api/macbridge-form" },
      expect: { selector: { css: "#result" }, attribute: "text", equals: text },
    },
    verify: { path: "verified", equals: true },
  });
  const post = {
    action: {
      kind: "browser.ui",
      command: "read",
      session: "form",
      url,
      selector: { css: "#result" },
      expect: { selector: { css: "#result" }, attribute: "text", equals: { $param: "content" } },
    },
    verify: { path: "verified", equals: true },
  };
  try {
    assert.equal((await bridge.execute(approve(open))).ok, true);
    const trace = await bridge.workflow({ tasks: [approve(fill), approve(click)] });
    assert.equal(trace.ok, true, JSON.stringify(trace));
    assert.equal(fixture.calls.filter((c) => c.path === "/api/macbridge-form").length, 1);
    const manager = adapter.workflows!;
    const candidate = manager.learn({
      traceId: trace.traceId,
      definition: {
        schemaVersion: 1,
        id: "local-form",
        description: "Fill and submit controlled localhost form",
        context: { origin: fixture.url },
        parameters: { content: { type: "string" } },
        preconditions: [],
        postconditions: [post],
        risk: "mutation",
      },
      bindings: {
        "0.action.text": "content",
        "0.action.expect.equals": "content",
        "1.action.expect.equals": "content",
      },
    });
    assert.equal(candidate.revision, 1);
    assert.ok(!readFileSync(join(process.env.API_ANYTHING_HOME!, "workflows.sqlite")).includes(Buffer.from(text)));
    const verify = TaskSchema.parse({
      action: { kind: "workflow.verify", id: "local-form", revision: 1, params: { content: "replayed" } },
      verify: { path: "completed", equals: 3 },
    });
    assert.equal((await bridge.execute(approve(verify))).ok, true);
    const promote = TaskSchema.parse({ action: { kind: "workflow.promote", id: "local-form", revision: 1 } });
    assert.equal((await bridge.execute(promote)).class, "approval_required");
    assert.equal((await bridge.execute(approve(promote))).ok, true);
    const replay = TaskSchema.parse({
      action: { kind: "workflow.run", id: "local-form", params: { content: "next run" } },
      verify: { path: "completed", equals: 3 },
    });
    assert.equal((await bridge.execute(approve(replay))).ok, true);
    assert.equal(fixture.calls.filter((c) => c.path === "/api/macbridge-form").length, 3);
    assert.equal(manager.registry().history("local-form")[0].status, "trusted");
    // Re-label the same DOM control in place; the old semantic selector must fail before input.
    const context = await (await import("../src/browser.js")).openBrowser({
      profileDir: join(process.env.API_ANYTHING_HOME!, "profile"),
    });
    const page = context.pages().find((p) => p.url() === url)!;
    await page.locator('label[for="name"]').evaluate((el) => {
      el.textContent = "Updated name";
    });
    const beforeRepair = fixture.calls.filter((c) => c.path === "/api/macbridge-form").length;
    assert.equal((await bridge.execute(approve(replay))).ok, false);
    assert.equal(fixture.calls.filter((c) => c.path === "/api/macbridge-form").length, beforeRepair);
    const revision = await manager.repair("local-form", 1, 0, { content: "repair run" });
    assert.equal(revision.revision, 2);
    assert.equal(manager.registry().get("local-form").revision, 1);
    const fixed = TaskSchema.parse({
      action: { kind: "workflow.verify", id: "local-form", revision: 2, params: { content: "repair run" } },
    });
    assert.equal((await bridge.execute(approve(fixed))).ok, true);
    const promote2 = TaskSchema.parse({ action: { kind: "workflow.promote", id: "local-form", revision: 2 } });
    assert.equal((await bridge.execute(approve(promote2))).ok, true);
    // Roll back to the reviewed first revision without executing either workflow.
    const rollback = TaskSchema.parse({ action: { kind: "workflow.rollback", id: "local-form", revision: 1 } });
    assert.equal((await bridge.execute(approve(rollback))).ok, false); // latest validation of revision 1 failed
    assert.equal(manager.registry().get("local-form").revision, 2);
    await page.locator('label[for="name"]').evaluate((el) => {
      el.textContent = "Name";
    });
    const revalidate = TaskSchema.parse({
      action: { kind: "workflow.verify", id: "local-form", revision: 1, params: { content: "rollback validation" } },
    });
    assert.equal((await bridge.execute(approve(revalidate))).ok, true);
    assert.equal((await bridge.execute(approve(rollback))).ok, true);
    assert.equal(manager.registry().get("local-form").revision, 1);

    // Context/label change fails before a submit, never against a similarly named control.
    const changed = { ...open, action: { ...open.action, url: `${url}?changed=1` } };
    assert.equal((await bridge.execute(approve(TaskSchema.parse(changed)))).ok, true);
    const failed = await bridge.execute(approve(replay));
    assert.equal(failed.ok, false);
    assert.equal(fixture.calls.filter((c) => c.path === "/api/macbridge-form").length, 5);
  } finally {
    await fixture.close();
  }
});
