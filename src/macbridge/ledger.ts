import type { Result } from "./core.js";
import { BridgeFault } from "./native.js";
import type { WorkflowRegistry } from "./registry.js";
export class Ledger {
  constructor(private readonly registry: () => WorkflowRegistry) {}
  cached(key: string, fingerprint: string): Result | undefined {
    const row = this.registry().db.prepare("SELECT * FROM idempotency WHERE key=?").get(key) as
      | { fingerprint: string; state: string; result: string }
      | undefined;
    if (!row) return;
    if (row.fingerprint !== fingerprint) throw new BridgeFault("idempotency_conflict");
    if (row.state !== "complete") throw new BridgeFault("ambiguous_prior_execution");
    return JSON.parse(row.result);
  }
  claim(key: string, fingerprint: string) {
    try {
      this.registry().db.prepare("INSERT INTO idempotency VALUES(?,?,'running',NULL)").run(key, fingerprint);
    } catch {
      throw new BridgeFault("idempotency_conflict");
    }
  }
  finish(key: string, result: Result) {
    const { data: _, ...metadata } = result;
    this.registry()
      .db.prepare("UPDATE idempotency SET state='complete',result=? WHERE key=?")
      .run(JSON.stringify(metadata), key);
  }
}
