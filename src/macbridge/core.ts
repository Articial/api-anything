import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { getPath } from "../extract.js";
import { credentialName } from "../secrets.js";
import { writePrivate } from "../session.js";
import { BrowserUI, NativeAction } from "./contracts.js";
import type { Ledger } from "./ledger.js";
import { BridgeFault, type Execution } from "./native.js";

const Args = z.record(z.string(), z.unknown()).default({});
export const Action = z.discriminatedUnion("kind", [
  NativeAction,
  BrowserUI,
  z
    .object({
      kind: z.enum(["workflow.run", "workflow.verify", "workflow.promote", "workflow.rollback"]),
      id: z.string().regex(/^[a-z][a-z0-9-]{0,60}$/),
      revision: z.number().int().positive().optional(),
      params: z.record(z.string(), z.unknown()).default({}),
    })
    .strict(),
  z
    .object({
      kind: z.literal("browser.read"),
      site: z.string(),
      operation: z.string(),
      args: Args,
      selector: z.string().min(1).max(500),
    })
    .strict(),
  z.object({ kind: z.literal("operation"), site: z.string(), operation: z.string(), args: Args }).strict(),
  z.object({ kind: z.literal("browser.discover"), site: z.string(), operation: z.string(), args: Args }).strict(),
  z.object({ kind: z.literal("calculator.status") }).strict(),
  z.object({ kind: z.literal("calculator.launch") }).strict(),
]);
export const Task = z
  .object({
    action: Action,
    verify: z.object({ path: z.string(), equals: z.unknown().optional() }).strict().optional(),
    approval: z.string().uuid().optional(),
    timeoutMs: z.number().int().min(100).max(60000).optional(),
    idempotencyKey: z.string().uuid().optional(),
  })
  .strict();
export const Workflow = z
  .object({ tasks: z.array(Task).min(1).max(20), timeoutMs: z.number().int().min(100).max(300000).optional() })
  .strict();
export type Action = z.infer<typeof Action>;
export type Task = z.infer<typeof Task>;
export type Plan = {
  backend:
    | "api-anything"
    | "playwright"
    | "applescript"
    | "accessibility"
    | "coregraphics"
    | "appkit"
    | "screencapturekit";
  approvalRequired: boolean;
  revision: string;
  reason?: string;
  preview?: unknown;
};
export type Outcome = { ok: boolean; data?: unknown; class?: string; next?: string };
export type Result = Outcome & {
  routeReason?: string;
  backend: Plan["backend"];
  ms: number;
  verified: boolean;
  truncated?: boolean;
};
export interface Adapter {
  plan(action: Action): Plan;
  execute(action: Action, options?: Execution): Promise<Outcome>;
  begin?(tasks: Task[], options: Execution): Promise<() => void>;
  nativeBatch?(tasks: Task[], options: Execution): Promise<Outcome>;
  secrets(action: Action): string[];
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
const digest = (task: Task, plan: Plan) =>
  createHash("sha256")
    .update(canonical({ action: task.action, verify: task.verify, plan }))
    .digest("hex");

/** Response hygiene, including copies of live credentials under unrelated field names. */
export function redact(value: unknown, secrets: string[] = []): unknown {
  const variants = [
    ...new Set(secrets.filter(Boolean).flatMap((s) => [s, encodeURIComponent(s), Buffer.from(s).toString("base64")])),
  ].sort((a, b) => b.length - a.length);
  const visit = (v: unknown, depth: number): unknown => {
    if (depth > 20) return "[depth limit]";
    if (typeof v === "string") {
      let s = v;
      for (const secret of variants) s = s.split(secret).join("[redacted]");
      return s
        .replace(/Bearer\s+[^\s"<>]+/gi, "Bearer [redacted]")
        .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]");
    }
    if (Array.isArray(v)) return v.slice(0, 100).map((x) => visit(x, depth + 1));
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v)
          .slice(0, 100)
          .map(([k, x]) => [
            String(visit(k, depth + 1)),
            credentialName(k) || /^cookies?$/i.test(k) ? "[redacted]" : visit(x, depth + 1),
          ]),
      );
    return v;
  };
  return visit(value, 0);
}

export class Approvals {
  constructor(
    private readonly directory: string,
    private readonly now = Date.now,
  ) {}
  review(task: Task, plan: Plan) {
    return {
      digest: digest(task, plan),
      action: redact(task.action),
      verify: task.verify,
      backend: plan.backend,
      approvalRequired: plan.approvalRequired,
      preview: plan.preview,
    };
  }
  /** Host-side only; the CLI calls this after an interactive human confirmation. Never exposed over MCP. */
  issue(task: Task, plan: Plan): string {
    const id = randomUUID();
    writePrivate(
      join(this.directory, `${id}.json`),
      JSON.stringify({ digest: digest(task, plan), expires: this.now() + 300_000 }),
    );
    return id;
  }
  consume(id: string | undefined, task: Task, plan: Plan): boolean {
    if (!id || !z.string().uuid().safeParse(id).success) return false;
    const file = join(this.directory, `${id}.json`);
    const claimed = `${file}.${randomUUID()}.claimed`;
    try {
      renameSync(file, claimed);
    } catch {
      return false;
    }
    try {
      const receipt = JSON.parse(readFileSync(claimed, "utf8")) as { digest: string; expires: number };
      return receipt.digest === digest(task, plan) && receipt.expires > this.now();
    } finally {
      rmSync(claimed, { force: true });
    }
  }
}

export class MacBridge {
  private pending: Promise<unknown> = Promise.resolve();
  readonly traces = new Map<string, { tasks: Task[]; results: Result[]; ok: boolean }>();
  private traceSequence = 0;
  ledger?: Ledger;
  constructor(
    readonly adapter: Adapter,
    readonly approvals: Approvals,
  ) {}
  review(input: unknown) {
    const task = Task.parse(input);
    const review = this.approvals.review(task, this.adapter.plan(task.action));
    const privateValues =
      task.action.kind === "native" || task.action.kind === "browser.ui"
        ? [task.action.text ?? "", typeof task.action.expect?.equals === "string" ? task.action.expect.equals : ""]
        : "params" in task.action
          ? Object.values(task.action.params).filter((v): v is string => typeof v === "string")
          : [];
    return redact(review, [...this.adapter.secrets(task.action), ...privateValues]) as ReturnType<Approvals["review"]>;
  }
  /** Serialize whole workflows so concurrent MCP calls cannot race the profile or native app. */
  async workflow(
    input: unknown,
    options: Execution = {},
  ): Promise<{ ok: boolean; results: Result[]; ms: number; completed: number; partial: boolean; traceId: string }> {
    const work = Workflow.parse(input);
    options = {
      ...options,
      signal: AbortSignal.any([
        ...(options.signal ? [options.signal] : []),
        AbortSignal.timeout(work.timeoutMs ?? 60000),
      ]),
    };
    const run = this.pending.then(() => this.runPrepared(work, options));
    this.pending = run.catch(() => undefined);
    return run;
  }
  /** Internal replay path: outer workflow dispatch already owns the queue. */
  async runPrepared(work: z.infer<typeof Workflow>, options: Execution = {}) {
    const started = performance.now();
    const results: Result[] = [];
    for (const task of work.tasks) this.adapter.plan(task.action);
    const release = await this.adapter.begin?.(work.tasks, options);
    try {
      for (const task of work.tasks) {
        const result = await this.run(task, options);
        results.push(result);
        if (!result.ok) break;
      }
      const ok = results.every((r) => r.ok) && results.length === work.tasks.length;
      const traceId = `trace-${++this.traceSequence}`;
      this.traces.set(traceId, { tasks: work.tasks, results, ok });
      if (this.traces.size > 20) this.traces.delete(this.traces.keys().next().value!);
      return {
        ok,
        results,
        ms: Math.round(performance.now() - started),
        completed: results.filter((r) => r.ok).length,
        partial: results.some((r) => r.ok) && results.some((r) => !r.ok),
        traceId,
      };
    } finally {
      release?.();
    }
  }
  async execute(input: unknown, options: Execution = {}): Promise<Result> {
    return (await this.workflow({ tasks: [Task.parse(input)] }, options)).results[0]!;
  }
  private async run(task: Task, options: Execution = {}): Promise<Result> {
    const started = performance.now();
    const plan = this.adapter.plan(task.action);
    let claimed = false;
    const done = (outcome: Outcome, verified = false): Result => {
      const safe = redact(outcome, this.adapter.secrets(task.action)) as Outcome;
      const data = JSON.stringify(safe.data);
      const result = {
        ...safe,
        ...(data && data.length > 8000 ? { data: undefined, truncated: true } : {}),
        backend: plan.backend,
        routeReason: plan.reason,
        verified,
        ms: Math.round(performance.now() - started),
      };
      if (claimed && task.idempotencyKey) this.ledger?.finish(task.idempotencyKey, result);
      return result;
    };
    try {
      const fingerprint = digest(task, plan);
      if (task.idempotencyKey && this.ledger) {
        const cached = this.ledger.cached(task.idempotencyKey, fingerprint);
        if (cached) return cached;
      }
      if (plan.approvalRequired && !options.authorized && !this.approvals.consume(task.approval, task, plan))
        return done({
          ok: false,
          class: "approval_required",
          next: "Have the user run macbridge approve <task.json> in a terminal; use its one-use receipt on this exact task within five minutes.",
        });
      if (task.idempotencyKey && this.ledger) {
        this.ledger.claim(task.idempotencyKey, fingerprint);
        claimed = true;
      }
      if (options.signal?.aborted) throw new BridgeFault("cancelled");
      const result = await this.adapter.execute(task.action, {
        ...options,
        timeoutMs: task.timeoutMs ?? options.timeoutMs ?? 15000,
        authorized: plan.approvalRequired,
      });
      if (!result.ok) return done(result);
      if (task.verify) {
        const actual = getPath(result.data, task.verify.path);
        const verified = Object.hasOwn(task.verify, "equals")
          ? isDeepStrictEqual(actual, task.verify.equals)
          : actual !== undefined;
        if (!verified)
          return done({
            ok: false,
            class: "verification_failed",
            next: "Inspect the state. Do not repeat a write: it may already have succeeded.",
          });
      }
      return done(result, true);
    } catch (error) {
      // Browser and fetch errors can contain signed URLs or request headers.
      return done({
        ok: false,
        class: error instanceof BridgeFault ? error.code : "error",
        next: "Check doctor and the local state; retry reads once after fixing the cause. Never automatically retry a write.",
      });
    }
  }
}
