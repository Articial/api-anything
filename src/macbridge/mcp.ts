import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { VERSION } from "../mcp.js";
import { doctor, type LocalAdapter } from "./adapter.js";
import { type MacBridge, Task, Workflow } from "./core.js";
import { BridgeFault } from "./native.js";

export function createMacBridgeServer(bridge: MacBridge) {
  const server = new McpServer({ name: "macbridge", version: VERSION });
  const reply = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
  const guarded = async (run: () => unknown) => {
    try {
      return reply(await run());
    } catch (error) {
      return {
        ...reply({
          ok: false,
          class: error instanceof BridgeFault ? error.code : "input",
          next: "Check the action schema and discover available operations. No raw exception details are returned.",
        }),
        isError: true,
      };
    }
  };
  server.registerTool(
    "discover",
    {
      description:
        "Find the fastest local backend and existing API Anything operations. No screenshots or browser launches.",
      inputSchema: { site: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ site }) => guarded(() => (bridge.adapter as LocalAdapter).discover(site)),
  );
  server.registerTool(
    "doctor",
    {
      description: "Read-only platform, tool and browser availability; never installs or changes permissions.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => ({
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
      })),
  );
  server.registerTool(
    "review",
    {
      description: "Preview an exact task for human approval. This tool cannot issue approval receipts.",
      inputSchema: { task: Task },
      annotations: { readOnlyHint: true },
    },
    ({ task }) => guarded(() => bridge.review(task)),
  );
  server.registerTool(
    "execute",
    {
      description:
        "Run and verify one task. Prefer operation over browser.discover. Writes require a human-issued receipt; never retry ambiguous writes.",
      inputSchema: { task: Task },
    },
    ({ task }, extra) => guarded(() => bridge.execute(task, { signal: extra.signal })),
  );
  server.registerTool(
    "workflow",
    {
      description:
        "Run up to 20 tasks sequentially in one call, stop on first failure, reuse the browser. Every write requires its own receipt.",
      inputSchema: {
        ...Workflow.shape,
        tasks: Workflow.shape.tasks.optional(),
        command: z.enum(["list", "learn", "run", "verify", "history", "promote", "rollback", "repair"]).optional(),
        id: z.string().optional(),
        revision: z.number().int().positive().optional(),
        params: z.record(z.string(), z.unknown()).optional(),
        traceId: z.string().optional(),
        definition: z.unknown().optional(),
        bindings: z.record(z.string(), z.string()).optional(),
        approval: z.string().uuid().optional(),
        step: z.number().int().nonnegative().optional(),
      },
    },
    (work, extra) =>
      guarded(async () => {
        const manager = (bridge.adapter as LocalAdapter).workflows!;
        if (!work.command)
          return bridge.workflow({ tasks: work.tasks, timeoutMs: work.timeoutMs }, { signal: extra.signal });
        if (work.command === "list") return manager.registry().list();
        if (work.command === "history") return manager.registry().history(work.id!);
        if (work.command === "learn")
          return manager.learn({ traceId: work.traceId!, definition: work.definition, bindings: work.bindings });
        if (work.command === "repair") return manager.repair(work.id!, work.revision, work.step!, work.params ?? {});
        return bridge.execute(
          {
            action: {
              kind: `workflow.${work.command}`,
              id: work.id,
              revision: work.revision,
              params: work.params ?? {},
            },
            approval: work.approval,
          },
          { signal: extra.signal },
        );
      }),
  );
  return server;
}
export async function serveMacBridge(bridge: MacBridge) {
  const server = createMacBridgeServer(bridge);
  const transport = new StdioServerTransport();
  transport.onclose = () => {
    void import("./runtime.js").then((runtime) => runtime.shutdown());
  };
  await server.connect(transport);
  return server;
}
