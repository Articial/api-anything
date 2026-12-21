import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Adapter, Approvals, MacBridge, redact, type Task } from "../src/macbridge/core.js";
import { createRuntime } from "../src/macbridge/runtime.js";
import { saveSession } from "../src/session.js";

const root = mkdtempSync(join(tmpdir(), "macbridge-test-"));
after(() => rmSync(root, { recursive: true, force: true }));
const write: Task = {
  action: { kind: "operation", site: "fixture", operation: "publish", args: { text: "review me" } },
};
const read: Task = { action: { kind: "calculator.status" }, verify: { path: "running", equals: true } };
let calls = 0;
let revision = "original";
const adapter: Adapter = {
  plan: (action) => ({ backend: "api-anything", approvalRequired: action.kind === "operation", revision }),
  execute: async () => {
    calls++;
    return { ok: true, data: { running: true, cookie: "private", harmless: "abc-secret-value" } };
  },
  secrets: () => ["abc-secret-value"],
};

test("every write is denied before dispatch without a host-issued receipt; allowWrites cannot be supplied", async () => {
  const bridge = new MacBridge(adapter, new Approvals(root));
  const before = calls;
  assert.equal((await bridge.execute(write)).class, "approval_required");
  assert.equal(calls, before);
  await assert.rejects(() => bridge.execute({ ...write, allowWrites: true }));
});

test("approval is exact, five-minute, single-use, and bound to operation revision", async () => {
  let now = 100;
  const receipts = new Approvals(root, () => now);
  const bridge = new MacBridge(adapter, receipts);
  const approve = () => receipts.issue(write, adapter.plan(write.action));
  let id = approve();
  assert.equal((await bridge.execute({ ...write, approval: id })).ok, true);
  assert.equal((await bridge.execute({ ...write, approval: id })).class, "approval_required");
  id = approve();
  assert.equal(
    (await bridge.execute({ ...write, approval: id, action: { ...write.action, args: { text: "different" } } })).class,
    "approval_required",
  );
  id = approve();
  now += 300_001;
  assert.equal((await bridge.execute({ ...write, approval: id })).class, "approval_required");
  id = approve();
  revision = "changed";
  assert.equal((await bridge.execute({ ...write, approval: id })).class, "approval_required");
  revision = "original";
});

test("verification distinguishes missing/null and stops a batch, including ambiguous writes", async () => {
  const receipts = new Approvals(root);
  const bridge = new MacBridge(adapter, receipts);
  const task = { ...write, verify: { path: "missing", equals: null } };
  const approval = receipts.issue(task, adapter.plan(task.action));
  const before = calls;
  const result = await bridge.workflow({ tasks: [{ ...task, approval }, read] });
  assert.equal(result.ok, false);
  assert.equal(result.results[0].class, "verification_failed");
  assert.equal(calls - before, 1);
  assert.equal((await bridge.execute({ ...task, approval })).class, "approval_required");
});

test("workflows serialize concurrent calls, validate all actions first, and reject arbitrary code", async () => {
  const seen: string[] = [];
  const bridge = new MacBridge(
    {
      ...adapter,
      execute: async () => {
        seen.push("start");
        await new Promise((r) => setTimeout(r, 10));
        seen.push("end");
        return { ok: true };
      },
    },
    new Approvals(root),
  );
  await Promise.all([bridge.execute(read), bridge.execute(read)]);
  assert.deepEqual(seen, ["start", "end", "start", "end"]);
  await assert.rejects(() => bridge.execute({ action: { kind: "shell", command: "rm -rf /" } }));
  await assert.rejects(() => bridge.workflow({ tasks: Array.from({ length: 21 }, () => read) }));
});

test("credential values, encoded copies, keys, cookies and bearer tokens are redacted", async () => {
  const bridge = new MacBridge(adapter, new Approvals(root));
  const result = await bridge.execute(read);
  assert.equal(result.verified, true);
  assert.equal(JSON.stringify(result).includes("abc-secret-value"), false);
  assert.equal(JSON.stringify(result).includes("private"), false);
  const safe = JSON.stringify(
    redact(
      {
        authorization: "Bearer hidden",
        copy: "Bearer qwerty",
        storage: encodeURIComponent("a/b/secret"),
        nested: { password: "hidden" },
      },
      ["a/b/secret"],
    ),
  );
  assert.equal(safe.includes("hidden"), false);
  assert.equal(safe.includes("qwerty"), false);
  assert.equal(safe.includes("a%2Fb%2Fsecret"), false);
});

test("oversized responses are capped after verification, errors never echo credential-bearing exceptions", async () => {
  const bridge = new MacBridge(
    { ...adapter, execute: async () => ({ ok: true, data: { long: "x".repeat(9000) } }) },
    new Approvals(root),
  );
  const result = await bridge.execute({ action: { kind: "calculator.status" }, verify: { path: "long" } });
  assert.equal(result.verified, true);
  assert.equal(result.truncated, true);
  const broken = new MacBridge(
    {
      ...adapter,
      execute: async () => {
        throw new Error("https://example.com?token=hidden");
      },
    },
    new Approvals(root),
  );
  assert.equal(JSON.stringify(await broken.execute(read)).includes("hidden"), false);
});

test("dedicated runtime refuses nonempty foreign stores and browser-imported sessions", () => {
  const previous = process.env.MACBRIDGE_HOME;
  const legacy = process.env.API_ANYTHING_HOME;
  try {
    writeFileSync(join(root, "foreign"), "existing");
    process.env.MACBRIDGE_HOME = root;
    assert.throws(createRuntime, /empty dedicated/);
    process.env.MACBRIDGE_HOME = join(root, "dedicated");
    const bridge = createRuntime();
    saveSession("x", { cookies: [], values: {}, source: "chrome:Default" });
    assert.throws(
      () => bridge.adapter.plan({ kind: "operation", site: "x", operation: "getUser", args: { screen_name: "nasa" } }),
      /Imported sessions/,
    );
    assert.equal(JSON.parse(readFileSync(join(root, "dedicated/macbridge.json"), "utf8")).version, 1);
  } finally {
    if (previous === undefined) delete process.env.MACBRIDGE_HOME;
    else process.env.MACBRIDGE_HOME = previous;
    if (legacy === undefined) delete process.env.API_ANYTHING_HOME;
    else process.env.API_ANYTHING_HOME = legacy;
    delete process.env.API_ANYTHING_BROWSER_IDLE_MS;
  }
});
