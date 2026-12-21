import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { NativeAction, validateNative } from "../src/macbridge/contracts.js";
import { type Adapter, Approvals, MacBridge, Task } from "../src/macbridge/core.js";
import { Ledger } from "../src/macbridge/ledger.js";
import { inputLease, NativeClient, nativeBinary } from "../src/macbridge/native.js";
import { resolveTemplate, WorkflowManager } from "../src/macbridge/registry.js";

const root = mkdtempSync(join(tmpdir(), "macbridge-phase23-"));
after(() => rmSync(root, { recursive: true, force: true }));
let dispatches = 0;
const adapter: Adapter = {
  plan: (a) => ({
    backend: "accessibility",
    approvalRequired: a.kind === "native" && a.command === "press",
    revision: "1",
  }),
  execute: async () => {
    dispatches++;
    return { ok: true, data: { count: 1 } };
  },
  secrets: () => [],
};
const read = {
  action: {
    kind: "native" as const,
    command: "inspect" as const,
    bundleId: "com.example.fixture",
    selector: { role: "AXButton", identifier: "button" },
  },
  verify: { path: "count", equals: 1 },
};
const definition = {
  schemaVersion: 1,
  id: "fixture",
  description: "Read one stable control",
  context: { bundleId: "com.example.fixture" },
  parameters: {},
  steps: [],
  postconditions: [read],
  risk: "read",
};

test("native schemas enforce target identity and mutation verification", () => {
  assert.throws(
    () => validateNative(NativeAction.parse({ kind: "native", command: "press", bundleId: "com.example.fixture" })),
    /selector/,
  );
  assert.throws(
    () =>
      validateNative(
        NativeAction.parse({
          kind: "native",
          command: "setValue",
          bundleId: "com.example.fixture",
          selector: { role: "AXTextField" },
        }),
      ),
    /postcondition/,
  );
  assert.throws(() => Task.parse({ action: { kind: "native", command: "clickAt", x: 1, y: 2 } }));
});
test("single owner lease never steals a live owner's input; cancellation stops waiting", async () => {
  const path = join(root, "input.lock");
  const release = await inputLease({}, path);
  await assert.rejects(inputLease({ timeoutMs: 50 }, path), /input_busy/);
  await assert.rejects(inputLease({ signal: AbortSignal.abort() }, path), /cancelled/);
  release();
  const next = await inputLease({}, path);
  next();
});
test("workflow learning requires real successful trace, review, exact app and conditions", async () => {
  const bridge = new MacBridge(adapter, new Approvals(join(root, "approvals")));
  const manager = new WorkflowManager(join(root, "registry"), bridge);
  try {
    assert.throws(() => manager.learn({ traceId: "invented", definition }), /trace_unverified/);
    const trace = await bridge.workflow({ tasks: [read] });
    const candidate = manager.learn({ traceId: trace.traceId, definition });
    assert.equal(candidate.status, "candidate");
    assert.throws(
      () => manager.plan({ kind: "workflow.run", id: "fixture", revision: 1, params: {} }),
      /workflow_unreviewed/,
    );
    assert.throws(() => manager.registry().promote("fixture", 1), /workflow_unverified/);
    const action = { kind: "workflow.verify" as const, id: "fixture", revision: 1, params: {} };
    assert.equal((await manager.execute(action, {})).ok, true);
    manager.registry().promote("fixture", 1);
    assert.equal((await manager.execute({ kind: "workflow.run", id: "fixture", params: {} }, {})).ok, true);
    assert.equal(manager.registry().list()[0].successes, 2);
    const changed = { ...definition, id: "other", context: { bundleId: "com.other.app" }, steps: [read] };
    manager.registry().candidate(changed);
    assert.throws(
      () => manager.plan({ kind: "workflow.verify", id: "other", revision: 1, params: {} }),
      /identity_mismatch/,
    );
  } finally {
    manager.close();
  }
});
test("typed text, private paths, literal arguments and expected strings must not enter SQLite", async () => {
  const bridge = new MacBridge(adapter, new Approvals(join(root, "approvals-2")));
  const manager = new WorkflowManager(join(root, "private-registry"), bridge);
  try {
    const typed = {
      action: {
        kind: "native" as const,
        command: "setValue" as const,
        bundleId: "com.example.fixture",
        selector: { role: "AXTextField", identifier: "input" },
        text: "PRIVATE USER CONTENT",
        expect: {
          selector: { role: "AXTextField", identifier: "input" },
          attribute: "value" as const,
          equals: "PRIVATE USER CONTENT",
        },
      },
      verify: { path: "count", equals: 1 },
    };
    const trace = await bridge.workflow({ tasks: [typed] });
    assert.throws(() => manager.learn({ traceId: trace.traceId, definition }), /sensitive_literal/);
    const candidate = manager.learn({
      traceId: trace.traceId,
      definition: { ...definition, id: "parameterized", parameters: { content: { type: "string" } }, risk: "read" },
      bindings: { "0.action.text": "content", "0.action.expect.equals": "content" },
    });
    assert.equal(candidate.revision, 1);
    assert.ok(
      !readFileSync(join(root, "private-registry/workflows.sqlite")).includes(Buffer.from("PRIVATE USER CONTENT")),
    );
    assert.deepEqual(resolveTemplate({ text: { $param: "content" } }, { content: "next run" }), { text: "next run" });
  } finally {
    manager.close();
  }
});
test("durable idempotency returns metadata only and blocks uncertain or changed executions", async () => {
  const bridge = new MacBridge(adapter, new Approvals(join(root, "approvals-3")));
  const manager = new WorkflowManager(join(root, "ledger"), bridge);
  bridge.ledger = new Ledger(() => manager.registry());
  try {
    const idempotencyKey = randomUUID();
    const before = dispatches;
    assert.equal((await bridge.execute({ ...read, idempotencyKey })).ok, true);
    const cached = await bridge.execute({ ...read, idempotencyKey });
    assert.equal(cached.ok, true);
    assert.equal(cached.data, undefined);
    assert.equal(dispatches - before, 1);
    assert.equal(
      (await bridge.execute({ ...read, verify: { path: "count", equals: 2 }, idempotencyKey })).class,
      "idempotency_conflict",
    );
    manager.registry().db.prepare("INSERT INTO idempotency VALUES(?,?,'running',NULL)").run("pending", "hash");
    assert.throws(() => bridge.ledger!.cached("pending", "hash"), /ambiguous_prior_execution/);
  } finally {
    manager.close();
  }
});
test("real Swift helper reports permissions and refuses raw unauthorized mutation", {
  skip: process.platform !== "darwin" || !existsSync(nativeBinary()),
}, async () => {
  const client = new NativeClient(root);
  try {
    const state = await client.request(NativeAction.parse({ kind: "native", command: "state" }));
    assert.equal(state.ok, true);
    const raw = JSON.parse(
      execFileSync(nativeBinary(), [], {
        input: `${JSON.stringify({ version: 1, id: 99, action: { command: "press", bundleId: "com.apple.calculator" } })}\n`,
        encoding: "utf8",
      }),
    );
    assert.equal(raw.class, "approval_required");

    assert.equal(typeof (state.data as { accessibility: boolean }).accessibility, "boolean");
    await assert.rejects(
      client.request(NativeAction.parse({ kind: "native", command: "activate", bundleId: "com.apple.calculator" })),
      /approval_required/,
    );
  } finally {
    client.close();
  }
});

test("native read batching verifies intermediate states and returns partial progress safely", {
  skip: process.platform !== "darwin" || !existsSync(nativeBinary()),
}, async () => {
  const client = new NativeClient(root);
  try {
    const task = Task.parse({
      action: { kind: "native", command: "state" },
      verify: { path: "generation", equals: 0 },
    });
    const result = await client.batch([task, task], {});
    assert.equal(result.ok, true);
    const data = result.data as { steps: { ok: boolean }[] };
    assert.equal(data.steps.length, 2);
    const failed = await client.batch([task, { ...task, verify: { path: "generation", equals: -1 } }, task], {});
    assert.equal(failed.ok, false);
    assert.equal((failed.data as { steps: unknown[] }).steps.length, 2);
    await assert.rejects(
      client.request(NativeAction.parse({ kind: "native", command: "state" }), { signal: AbortSignal.abort() }),
      /cancelled/,
    );
  } finally {
    client.close();
  }
});

test("native repair proposals preserve identity, update matching conditions, and never execute input", async () => {
  let observed = 0;
  let ambiguous = false;
  const fixtureAdapter: Adapter = {
    ...adapter,
    execute: async (action) => {
      assert.equal(action.kind, "native");
      if (action.kind === "native") assert.equal(action.command, "inspect");
      observed++;
      return { ok: true, data: { count: ambiguous ? 2 : 1, truncated: false, elements: [{ label: "New label" }] } };
    },
  };
  const bridge = new MacBridge(fixtureAdapter, new Approvals(join(root, "repair-approvals")));
  const manager = new WorkflowManager(join(root, "repair-registry"), bridge);
  const selector = {
    role: "AXButton",
    identifier: "button",
    label: "Old label",
    windowIdentifier: "controlled-window",
  };
  try {
    manager.registry().candidate({
      ...definition,
      id: "native-repair",
      risk: "mutation",
      steps: [
        {
          action: {
            kind: "native",
            command: "press",
            bundleId: "com.example.fixture",
            selector,
            expect: { selector, attribute: "exists", equals: true },
          },
          verify: { path: "verified", equals: true },
        },
      ],
    });
    const repaired = await manager.repair("native-repair", 1, 0);
    assert.equal(repaired.revision, 2);
    const step = manager.registry().get("native-repair", 2).definition.steps[0] as {
      action: { selector: typeof selector; expect: { selector: typeof selector } };
    };
    assert.equal(step.action.selector.label, "New label");
    assert.equal(step.action.expect.selector.label, "New label");
    assert.equal(step.action.selector.identifier, "button");
    assert.equal(step.action.selector.windowIdentifier, "controlled-window");
    assert.throws(() => manager.registry().promote("native-repair", 2), /workflow_unverified/);
    ambiguous = true;
    await assert.rejects(manager.repair("native-repair", 1, 0), /repair_ambiguous/);
    assert.equal(manager.registry().history("native-repair").length, 2);
    assert.equal(observed, 2);
  } finally {
    manager.close();
  }
});
