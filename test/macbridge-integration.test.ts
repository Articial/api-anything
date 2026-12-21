import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { browserAvailable, closeBrowser, openBrowser } from "../src/browser.js";
import { createMacBridgeServer } from "../src/macbridge/mcp.js";
import { createRuntime } from "../src/macbridge/runtime.js";
import { parseSite } from "../src/spec.js";
import { saveSite } from "../src/store.js";
import { startFixture } from "./fixture/server.js";

const root = mkdtempSync(join(tmpdir(), "macbridge-integration-"));
process.env.MACBRIDGE_HOME = root;
const bridge = createRuntime();
after(async () => {
  await closeBrowser();
  rmSync(root, { recursive: true, force: true });
});

test("MCP discovers and batches real localhost operations with structured verification", async () => {
  const fixture = await startFixture();
  const op = {
    name: "search",
    readOnly: true,
    request: { method: "GET", url: `${fixture.url}/api/scoped?q=books`, headers: {} },
    params: [{ name: "q", example: "books" }],
    slots: [{ param: "q", at: ["query:q"] }],
    response: { format: "json", extract: "data" },
    trigger: { url: `${fixture.url}/macbridge?q={q}` },
  };
  saveSite(parseSite({ name: "fixture", baseUrl: fixture.url, operations: [op] }));
  const server = createMacBridgeServer(bridge);
  const client = new Client({ name: "macbridge-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a);
    await client.connect(b);
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((t) => t.name),
      ["discover", "doctor", "review", "execute", "workflow"],
    );
    const reply = await client.callTool({
      name: "workflow",
      arguments: {
        tasks: [
          {
            action: { kind: "operation", site: "fixture", operation: "search", args: { q: "book & café" } },
            verify: { path: "results[0]", equals: "book & café one" },
          },
        ],
      },
    });
    const result = JSON.parse((reply.content as { text: string }[])[0].text);
    assert.equal(result.ok, true);
    assert.equal(result.results[0].backend, "api-anything");
    assert.equal(result.results[0].verified, true);
    assert.equal(fixture.calls.length, 1);
  } finally {
    await client.close();
    await server.close();
    await fixture.close();
  }
});

test("browser locator reads and endpoint discovery reuse dedicated Chrome beyond the old idle timeout", {
  skip: !browserAvailable(),
}, async () => {
  const fixture = await startFixture();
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
  try {
    const read = await bridge.execute({
      action: {
        kind: "browser.read",
        site: "fixture",
        operation: "search",
        args: { q: "books" },
        selector: "#results",
      },
      verify: { path: "texts[0]", equals: '{"results":["books one","books two"]}' },
    });
    assert.equal(read.ok, true, JSON.stringify(read));
    const profileDir = join(process.env.API_ANYTHING_HOME!, "profile");
    const before = await openBrowser({ profileDir });
    await new Promise((r) => setTimeout(r, 3100));
    assert.equal(await openBrowser({ profileDir }), before);
    const discovered = await bridge.execute({
      action: { kind: "browser.discover", site: "fixture", operation: "search", args: { q: "books" } },
      verify: { path: "endpoints" },
    });
    assert.equal(discovered.ok, true);
    assert.ok(!JSON.stringify(discovered).includes("?q="));
    assert.ok(!JSON.stringify(discovered).includes("Bearer"));
    const missing = await bridge.execute({
      action: { kind: "browser.read", site: "fixture", operation: "search", args: { q: "books" }, selector: "#absent" },
    });
    assert.equal(missing.class, "verification_failed");
  } finally {
    await closeBrowser();
    await fixture.close();
  }
});

test("Codex-compatible stdio transport discovers the compiled server without stdout noise", async () => {
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/macbridge/cli.ts", "mcp"],
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ),
      MACBRIDGE_HOME: join(root, "stdio"),
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "codex-stdio-test", version: "1" });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 5);
    const reply = await client.callTool({ name: "discover", arguments: { site: "x" } });
    assert.ok((reply.content as { text: string }[])[0].text.includes("getUser"));
    assert.ok(!tools.tools.some((tool) => tool.name === "approve"));
  } finally {
    await client.close();
  }
});

test("real localhost writes require one receipt and dispatch exactly once", async () => {
  const fixture = await startFixture();
  saveSite(
    parseSite({
      name: "write-fixture",
      baseUrl: fixture.url,
      operations: [
        {
          name: "publish",
          readOnly: false,
          request: {
            method: "POST",
            url: `${fixture.url}/api/macbridge-write`,
            headers: {},
            body: '{"text":"reviewed"}',
          },
          trigger: { url: fixture.url },
        },
      ],
    }),
  );
  const task = { action: { kind: "operation" as const, site: "write-fixture", operation: "publish", args: {} } };
  try {
    const denied = await bridge.execute(task);
    assert.equal(denied.class, "approval_required");
    assert.equal(fixture.calls.length, 0);
    const approval = bridge.approvals.issue(task, bridge.adapter.plan(task.action));
    assert.equal((await bridge.execute({ ...task, approval })).ok, true);
    assert.equal(fixture.calls.length, 1);
    assert.equal((await bridge.execute({ ...task, approval })).class, "approval_required");
    assert.equal(fixture.calls.length, 1);
  } finally {
    await fixture.close();
  }
});
