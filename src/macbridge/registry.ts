import { createHash, randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { credentialName, scanSecrets } from "../secrets.js";
import { ensureDir } from "../session.js";
import { type Action, type MacBridge, type Plan, Task, Workflow } from "./core.js";
import { BridgeFault, type Execution, inputLease, type NativeClient } from "./native.js";

const Parameter = z
  .object({
    type: z.enum(["string", "number", "boolean"]),
    pattern: z.string().max(200).optional(),
    maxLength: z.number().int().min(1).max(4000).default(4000),
  })
  .strict();
export const Definition = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().regex(/^[a-z][a-z0-9-]{0,60}$/),
    description: z.string().max(500),
    context: z
      .object({ bundleId: z.string().optional(), origin: z.string().url().optional(), site: z.string().optional() })
      .strict()
      .refine(
        (context) => Object.values(context).filter(Boolean).length === 1,
        "choose one application or website identity",
      ),
    parameters: z.record(z.string(), Parameter).default({}),
    preconditions: z.array(z.unknown()).max(10).default([]),
    steps: z.array(z.unknown()).min(1).max(20),
    postconditions: z.array(z.unknown()).min(1).max(10),
    risk: z.enum(["read", "mutation"]),
  })
  .strict();
export type Definition = z.infer<typeof Definition>;
export const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function resolveTemplate(value: unknown, params: Record<string, unknown>): unknown {
  if (Array.isArray(value)) return value.map((v) => resolveTemplate(v, params));
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 1 && entries[0][0] === "$param") {
      const name = String(entries[0][1]);
      if (!Object.hasOwn(params, name)) throw new BridgeFault("parameter_missing");
      return params[name];
    }
    return Object.fromEntries(entries.map(([k, v]) => [k, resolveTemplate(v, params)]));
  }
  return value;
}
function parameters(def: Definition, input: Record<string, unknown>) {
  if (Object.keys(input).some((k) => !Object.hasOwn(def.parameters, k))) throw new BridgeFault("parameter_unknown");
  for (const [key, p] of Object.entries(def.parameters)) {
    if (credentialName(key)) throw new BridgeFault("sensitive_parameter");
    const v = input[key];
    if (typeof v !== p.type) throw new BridgeFault("parameter_type");
    if (typeof v === "string" && (v.length > p.maxLength || (p.pattern && !new RegExp(`^(?:${p.pattern})$`).test(v))))
      throw new BridgeFault("parameter_pattern");
  }
}
function sensitiveTemplate(value: unknown, key = "", parent = ""): boolean {
  if (value && typeof value === "object") {
    if (Object.keys(value).length === 1 && "$param" in value) return false;
    if (
      key === "args" &&
      Object.values(value).some((v) => !v || typeof v !== "object" || Object.keys(v).length !== 1 || !("$param" in v))
    )
      return true;
    return Object.entries(value).some(([k, v]) => sensitiveTemplate(v, k, key));
  }
  return (
    typeof value === "string" &&
    ((credentialName(key) && !(parent === "action" && ["session", "key"].includes(key))) ||
      ["text", "windowTitle", "equals"].includes(key) ||
      (key === "path" && parent === "action") ||
      /^Bearer\s|eyJ[\w-]+\.[\w-]+\./.test(value))
  );
}
type Row = { id: string; revision: number; body: string; status: string; validated: number; hash: string };
export class WorkflowRegistry {
  readonly db: DatabaseSync;
  constructor(directory: string) {
    ensureDir(directory);
    const file = join(directory, "workflows.sqlite");
    const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    this.db = new sqlite.DatabaseSync(file);
    chmodSync(file, 0o600);
    if (Number((this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version) > 1)
      throw new BridgeFault("registry_version");
    this.db.exec(`PRAGMA busy_timeout=1000; PRAGMA user_version=1;
      CREATE TABLE IF NOT EXISTS revisions(id TEXT NOT NULL,revision INTEGER NOT NULL,body TEXT NOT NULL,hash TEXT NOT NULL,status TEXT NOT NULL,validated INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(id,revision));
      CREATE TABLE IF NOT EXISTS heads(id TEXT PRIMARY KEY,revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS runs(run_id TEXT PRIMARY KEY,id TEXT,revision INTEGER,ok INTEGER,ms INTEGER,completed INTEGER,code TEXT,rss INTEGER,retries INTEGER);
      CREATE TABLE IF NOT EXISTS idempotency(key TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,state TEXT NOT NULL,result TEXT);
    `);
  }
  close() {
    this.db.close();
  }
  candidate(input: unknown) {
    const def = Definition.parse(input);
    if (sensitiveTemplate(def)) throw new BridgeFault("sensitive_literal");
    for (const p of Object.values(def.parameters)) if (p.pattern) new RegExp(p.pattern);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const revision =
        Number(
          (this.db.prepare("SELECT MAX(revision) AS n FROM revisions WHERE id=?").get(def.id) as { n: number | null })
            .n ?? 0,
        ) + 1;
      this.db
        .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,0)")
        .run(def.id, revision, JSON.stringify(def), hash(def), "candidate");
      this.db.exec("COMMIT");
      return { id: def.id, revision, status: "candidate" };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  get(id: string, revision?: number) {
    const row = (
      revision
        ? this.db.prepare("SELECT * FROM revisions WHERE id=? AND revision=?").get(id, revision)
        : this.db
            .prepare("SELECT r.* FROM revisions r JOIN heads h ON r.id=h.id AND r.revision=h.revision WHERE r.id=?")
            .get(id)
    ) as Row | undefined;
    if (!row) throw new BridgeFault("workflow_missing");
    return { ...row, definition: Definition.parse(JSON.parse(row.body)) };
  }
  list() {
    return this.db
      .prepare(
        "SELECT r.id,r.revision,r.status,r.validated,r.body,COUNT(u.run_id) AS runs,COALESCE(SUM(u.ok),0) AS successes,AVG(u.ms) AS meanMs,AVG(u.rss) AS meanRssBytes,SUM(u.retries) AS retries FROM revisions r LEFT JOIN runs u ON r.id=u.id AND r.revision=u.revision GROUP BY r.id,r.revision ORDER BY r.id,r.revision LIMIT 50",
      )
      .all()
      .map((row) => {
        const { body, ...stats } = row as Record<string, unknown> & {
          id: string;
          revision: number;
          status: string;
          validated: number;
          runs: number;
          successes: number;
          meanMs: number | null;
          meanRssBytes: number | null;
          retries: number | null;
          body: string;
        };
        const definition = Definition.parse(JSON.parse(String(body)));
        return {
          ...stats,
          description: definition.description,
          context: definition.context,
          parameters: definition.parameters,
        };
      });
  }
  history(id: string) {
    return this.db
      .prepare("SELECT revision,status,validated,hash FROM revisions WHERE id=? ORDER BY revision DESC")
      .all(id);
  }
  promote(id: string, revision: number) {
    const row = this.get(id, revision);
    if (!row.validated) throw new BridgeFault("workflow_unverified");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE revisions SET status='trusted' WHERE id=? AND revision=?").run(id, revision);
      this.db
        .prepare("INSERT INTO heads VALUES(?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision")
        .run(id, revision);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { id, revision, status: "trusted" };
  }
  record(
    id: string,
    revision: number,
    result: { ok: boolean; ms: number; completed: number; retries?: number; results: { class?: string }[] },
  ) {
    this.db
      .prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,?,?,?)")
      .run(
        randomUUID(),
        id,
        revision,
        +result.ok,
        result.ms,
        result.completed,
        result.results.at(-1)?.class ?? "ok",
        process.memoryUsage().rss,
        result.retries ?? 0,
      );
    this.db.prepare("UPDATE revisions SET validated=? WHERE id=? AND revision=?").run(+result.ok, id, revision);
  }
}

export class WorkflowManager {
  private store?: WorkflowRegistry;
  constructor(
    private readonly directory: string,
    private readonly bridge: MacBridge,
  ) {}
  registry() {
    this.store ??= new WorkflowRegistry(this.directory);
    return this.store;
  }
  close() {
    this.store?.close();
    this.store = undefined;
  }
  private tasks(def: Definition, params: Record<string, unknown>) {
    parameters(def, params);
    const parse = (x: unknown) => Task.parse(resolveTemplate(x, params));
    const pre = def.preconditions.map(parse),
      steps = def.steps.map(parse),
      post = def.postconditions.map(parse);
    for (const task of [...pre, ...steps, ...post]) {
      if (task.action.kind.startsWith("workflow.")) throw new BridgeFault("recursive_workflow");
      const action = task.action;
      if (def.context.bundleId && (action.kind !== "native" || action.bundleId !== def.context.bundleId))
        throw new BridgeFault("app_identity_mismatch");
      if (def.context.origin && (action.kind !== "browser.ui" || new URL(action.url).origin !== def.context.origin))
        throw new BridgeFault("origin_mismatch");
      if (def.context.site && (!("site" in action) || action.site !== def.context.site))
        throw new BridgeFault("site_identity_mismatch");
      this.bridge.adapter.plan(action);
    }
    if ([...pre, ...post].some((t) => this.bridge.adapter.plan(t.action).approvalRequired || !t.verify))
      throw new BridgeFault("condition_must_be_verified_read");
    const risk = steps.some((t) => this.bridge.adapter.plan(t.action).approvalRequired) ? "mutation" : "read";
    if (risk !== def.risk) throw new BridgeFault("risk_mismatch");
    return [...pre, ...steps, ...post];
  }
  plan(action: Extract<Action, { id: string }>): Plan {
    const row = this.registry().get(action.id, action.revision);
    if (action.kind === "workflow.run" && row.status !== "trusted") throw new BridgeFault("workflow_unreviewed");
    if (["workflow.promote", "workflow.rollback"].includes(action.kind))
      return {
        backend: row.definition.context.bundleId ? "accessibility" : "playwright",
        approvalRequired: true,
        revision: row.hash,
        reason: "Human review of exact workflow revision",
        preview: { revision: row.revision, status: row.status, definition: row.definition },
      };
    const tasks = this.tasks(row.definition, action.params);
    return {
      backend: this.bridge.adapter.plan(tasks[row.definition.preconditions.length].action).backend,
      approvalRequired:
        row.definition.risk === "mutation" || ["workflow.promote", "workflow.rollback"].includes(action.kind),
      revision: hash({
        row: row.hash,
        revision: row.revision,
        plans: tasks.map((t) => this.bridge.adapter.plan(t.action)),
      }),
      reason: "Validated deterministic workflow with exact context and postconditions",
      preview: { revision: row.revision, status: row.status, definition: row.definition },
    };
  }
  async execute(action: Extract<Action, { id: string }>, options: Execution) {
    const row = this.registry().get(action.id, action.revision);
    if (action.kind === "workflow.promote" || action.kind === "workflow.rollback") {
      if (!options.authorized) throw new BridgeFault("approval_required");
      if (action.kind === "workflow.rollback" && row.status !== "trusted") throw new BridgeFault("workflow_unreviewed");
      return { ok: true, data: this.registry().promote(row.id, row.revision) };
    }
    const tasks = this.tasks(row.definition, action.params);
    const started = performance.now();
    const previousRetries = (this.bridge.adapter as unknown as { native?: NativeClient }).native?.stats.retries ?? 0;
    let result: {
      ok: boolean;
      results: { ok: boolean; class?: string; verified?: boolean; ms?: number }[];
      ms: number;
      completed: number;
      partial: boolean;
    };
    if (
      this.bridge.adapter.nativeBatch &&
      (options.authorized || tasks.every((task) => !this.bridge.adapter.plan(task.action).approvalRequired)) &&
      tasks.every(
        (task) => task.action.kind === "native" && (!task.verify || /^[A-Za-z][A-Za-z0-9]*$/.test(task.verify.path)),
      )
    ) {
      const release = await inputLease(options);
      try {
        const reply = await this.bridge.adapter.nativeBatch(tasks, options);
        const steps = (reply.data as { steps?: { ok: boolean; class?: string }[] } | undefined)?.steps ?? [
          { ok: false, class: reply.class ?? "error" },
        ];
        result = {
          ok: reply.ok,
          results: steps.map((step) => ({ ...step, verified: step.ok })),
          ms: 0,
          completed: steps.filter((s) => s.ok).length,
          partial: steps.some((s) => s.ok) && steps.some((s) => !s.ok),
        };
      } finally {
        release();
      }
    } else result = await this.bridge.runPrepared(Workflow.parse({ tasks }), options);
    result.ms = Math.round(performance.now() - started);
    this.registry().record(row.id, row.revision, {
      ...result,
      retries:
        ((this.bridge.adapter as unknown as { native?: NativeClient }).native?.stats.retries ?? 0) - previousRetries,
    });
    return {
      ok: result.ok,
      data: {
        id: row.id,
        revision: row.revision,
        completed: result.completed,
        partial: result.partial,
        ms: result.ms,
        steps: result.results.map((r) => ({ ok: r.ok, class: r.class, verified: r.verified, ms: r.ms })),
      },
      class: result.results.at(-1)?.class ?? "ok",
    };
  }
  async repair(id: string, revision: number | undefined, step: number, params: Record<string, unknown> = {}) {
    const row = this.registry().get(id, revision);
    parameters(row.definition, params);
    const task = Task.safeParse(resolveTemplate(row.definition.steps[step], params));
    if (task.success && task.data.action.kind === "browser.ui") {
      const action = task.data.action;
      const selector = action.selector;
      if (!selector?.role || !selector.identifier || !selector.name) throw new BridgeFault("repair_ambiguous");
      const observed = await this.bridge.execute({
        action: {
          ...action,
          command: "read",
          selector: { role: selector.role, identifier: selector.identifier },
          text: undefined,
          expect: undefined,
          write: undefined,
        },
      });
      const data = observed.data as { count?: number; metadata?: { identifier: string; label?: string } } | undefined;
      if (
        !observed.ok ||
        data?.count !== 1 ||
        data.metadata?.identifier !== selector.identifier ||
        !data.metadata.label
      )
        throw new BridgeFault("repair_ambiguous");
      const definition = JSON.parse(JSON.stringify(row.definition));
      const rename = (value: unknown) => {
        if (value && typeof value === "object") {
          const obj = value as Record<string, unknown>;
          if (obj.role === selector.role && obj.identifier === selector.identifier && obj.name === selector.name)
            obj.name = data.metadata!.label;
          for (const child of Object.values(obj)) rename(child);
        }
      };
      rename(definition);
      return this.registry().candidate(definition);
    }
    if (!task.success || task.data.action.kind !== "native")
      throw new BridgeFault("repair_requires_literal_native_selector");
    const action = task.data.action;
    const selector = action.selector;
    if (!selector?.identifier || !selector.role || !selector.label) throw new BridgeFault("repair_ambiguous");
    const observed = await this.bridge.execute({
      action: {
        kind: "native",
        command: "inspect",
        bundleId: action.bundleId,
        selector: { ...selector, label: undefined },
        depth: 12,
        limit: 400,
      },
    });
    const data = observed.data as { count?: number; truncated?: boolean; elements?: { label: string }[] } | undefined;
    if (
      !observed.ok ||
      data?.count !== 1 ||
      data.truncated ||
      !data.elements?.[0]?.label ||
      data.elements[0].label === "[private]"
    )
      throw new BridgeFault("repair_ambiguous");
    const definition = JSON.parse(JSON.stringify(row.definition));
    const rename = (value: unknown) => {
      if (value && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        if (
          obj.role === selector.role &&
          obj.identifier === selector.identifier &&
          obj.label === selector.label &&
          obj.windowTitle === selector.windowTitle &&
          obj.windowIdentifier === selector.windowIdentifier &&
          obj.scope === selector.scope
        )
          obj.label = data.elements![0].label;
        for (const child of Object.values(obj)) rename(child);
      }
    };
    rename(definition);
    delete definition.steps[step].action.evidence;
    return this.registry().candidate(definition);
  }
  learn(input: { traceId: string; definition: unknown; bindings?: Record<string, string> }) {
    const trace = this.bridge.traces.get(input.traceId);
    if (!trace?.ok || trace.results.some((r) => !r.verified)) throw new BridgeFault("trace_unverified");
    const { steps: ignoredSteps, ...fields } = z.record(z.string(), z.unknown()).parse(input.definition);
    void ignoredSteps;
    const metadata = Definition.omit({ steps: true }).parse(fields);
    const def = Definition.parse({ ...metadata, steps: trace.tasks });
    const bindings = input.bindings ?? {};
    if (Object.values(bindings).some((k) => !Object.hasOwn(def.parameters, k)))
      throw new BridgeFault("parameter_unknown");
    const copy = JSON.parse(JSON.stringify(trace.tasks.map(({ approval: _, idempotencyKey: __, ...task }) => task)));
    for (const task of copy) delete task.action.evidence;
    for (const [path, name] of Object.entries(bindings)) {
      const bits = path.split(".");
      let parent = copy;
      for (const bit of bits.slice(0, -1)) {
        parent = parent?.[bit];
        if (!parent) throw new BridgeFault("binding_missing");
      }
      const last = bits.at(-1)!;
      if (!Object.hasOwn(parent, last)) throw new BridgeFault("binding_missing");
      parent[last] = { $param: name };
    }
    const candidate = { ...def, steps: copy };
    // All variable user content and expected text must be parameterized, not retained from a trace.
    const privateValues = trace.tasks
      .flatMap((task) => [
        ...this.bridge.adapter.secrets(task.action),
        ...("args" in task.action
          ? Object.values(task.action.args).filter((value): value is string => typeof value === "string")
          : []),
        ...(task.action.kind === "native" || task.action.kind === "browser.ui" ? [task.action.text ?? ""] : []),
      ])
      .filter((v) => v.length >= 8);
    if (
      scanSecrets(candidate, {
        cookies: [],
        values: Object.fromEntries(privateValues.map((value, i) => [String(i), value])),
      }).secrets.length
    )
      throw new BridgeFault("sensitive_literal");
    if (sensitiveTemplate(candidate)) throw new BridgeFault("sensitive_literal");
    if (def.parameters && new Set(Object.values(bindings)).size !== Object.keys(def.parameters).length)
      throw new BridgeFault("binding_missing");
    return this.registry().candidate(candidate);
  }
}
