import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type NativeAction, nativeMutation } from "./contracts.js";
import type { Outcome, Task } from "./core.js";

export class BridgeFault extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
export type Execution = { signal?: AbortSignal; timeoutMs?: number; authorized?: boolean };
export const nativeBinary = () => fileURLToPath(new URL("../../dist/macbridge-native", import.meta.url));
export const nativeRevision = () =>
  existsSync(`${nativeBinary()}.json`)
    ? createHash("sha256")
        .update(readFileSync(`${nativeBinary()}.json`))
        .digest("hex")
    : "unbuilt";

/** No lease expires while its owner is alive; losing it never authorizes competing input. */
export async function inputLease(
  options: Execution = {},
  path = join(
    process.platform === "darwin" ? "/private/tmp" : tmpdir(),
    `macbridge-input-${process.getuid?.() ?? "user"}.lock`,
  ),
) {
  const end = Date.now() + (options.timeoutMs ?? 15000);
  const token = randomUUID();
  for (;;) {
    if (options.signal?.aborted)
      throw new BridgeFault(options.signal?.reason?.name === "TimeoutError" ? "timeout" : "cancelled");
    try {
      mkdirSync(path, { mode: 0o700 });
      writeFileSync(join(path, "owner.json"), JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (lstatSync(path).isSymbolicLink()) throw new BridgeFault("unsafe_lock");
      try {
        const owner = JSON.parse(readFileSync(join(path, "owner.json"), "utf8"));
        try {
          process.kill(owner.pid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") {
            rmSync(join(path, "owner.json"));
            rmdirSync(path);
            continue;
          }
        }
      } catch {
        /* a creator may still be writing its owner record: never steal */
      }
      if (Date.now() >= end) throw new BridgeFault("input_busy");
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  return () => {
    try {
      if (JSON.parse(readFileSync(join(path, "owner.json"), "utf8")).token === token) {
        rmSync(join(path, "owner.json"));
        rmdirSync(path);
      }
    } catch {
      /* released or replaced */
    }
  };
}

export class NativeClient {
  private child?: ChildProcessWithoutNullStreams;
  private revision?: string;
  private pending = new Map<number, { resolve: (r: Outcome) => void; reject: (e: Error) => void }>();
  private serial: Promise<unknown> = Promise.resolve();
  readonly stats = { requests: 0, retries: 0 };
  private sequence = 0;
  private secret = randomUUID();
  private unavailable?: string;
  private cache?: { at: number; value: Outcome };
  private snapshots = new Map<string, { at: number; value: Outcome }>();
  constructor(private readonly directory: string) {}
  get pid() {
    return this.child?.pid;
  }
  close() {
    this.child?.kill("SIGKILL");
    this.child = undefined;
    this.cache = undefined;
    this.snapshots.clear();
  }
  private start() {
    if (this.unavailable) throw new BridgeFault(this.unavailable);
    if (this.child) return;
    if (process.platform !== "darwin" || !existsSync(nativeBinary())) {
      this.unavailable = "native_unavailable";
      throw new BridgeFault(this.unavailable);
    }
    const child = spawn(nativeBinary(), [], {
      env: { ...process.env, MACBRIDGE_CHANNEL_SECRET: this.secret, MACBRIDGE_SCREENSHOT_DIR: this.directory },
      stdio: "pipe",
    });
    this.child = child;
    this.revision = nativeRevision();
    let buffer = "";
    child.stderr.resume();
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 128000) {
        this.close();
        return;
      }
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        try {
          const reply = JSON.parse(line);
          const p = this.pending.get(reply.id);
          this.pending.delete(reply.id);
          if (reply.version !== 1) p?.reject(new BridgeFault("protocol_version"));
          else p?.resolve(reply);
        } catch {
          this.close();
        }
      }
    });
    const ended = () => {
      if (this.child && this.child !== child) return;
      if (this.child === child) this.child = undefined;
      for (const p of this.pending.values()) p.reject(new BridgeFault("helper_exited"));
      this.pending.clear();
      this.cache = undefined;
      this.snapshots.clear();
    };
    child.on("exit", ended);
    child.on("error", ended);
  }
  async request(action: NativeAction, options: Execution = {}): Promise<Outcome> {
    const call = this.serial.then(async () => {
      try {
        return await this.send(action, options);
      } catch (error) {
        if (
          !nativeMutation(action) &&
          error instanceof BridgeFault &&
          error.code === "helper_exited" &&
          !options.signal?.aborted
        ) {
          this.stats.retries++;
          return this.send(action, options);
        }
        throw error;
      }
    });
    this.serial = call.catch(() => undefined);
    return call;
  }
  async batch(tasks: Task[], options: Execution): Promise<Outcome> {
    const actions = tasks.map((task) => ({ ...task.action, verification: task.verify })) as NativeAction[];
    const call = this.serial.then(() => this.send(actions, options));
    this.serial = call.catch(() => undefined);
    return call;
  }
  private async send(action: NativeAction | NativeAction[], options: Execution): Promise<Outcome> {
    if (options.signal?.aborted)
      throw new BridgeFault(options.signal?.reason?.name === "TimeoutError" ? "timeout" : "cancelled");
    if ((Array.isArray(action) ? action.some(nativeMutation) : nativeMutation(action)) && !options.authorized)
      throw new BridgeFault("approval_required");
    if (!Array.isArray(action) && action.command === "state" && this.cache && Date.now() - this.cache.at < 100)
      return this.cache.value;
    if (this.child && this.revision !== nativeRevision()) this.close();
    const snapshotKey =
      !Array.isArray(action) && action.command === "inspect" && !action.expect ? JSON.stringify(action) : undefined;
    const saved = snapshotKey ? this.snapshots.get(snapshotKey) : undefined;
    if (saved && Date.now() - saved.at < 100)
      return { ...saved.value, data: { ...(saved.value.data as object), cached: true } };
    this.start();
    const id = ++this.sequence;
    this.stats.requests++;
    const result = await new Promise<Outcome>((resolve, reject) => {
      const stop = () => {
        clean();
        this.close();
        reject(
          new BridgeFault(
            options.signal?.aborted && options.signal.reason?.name !== "TimeoutError" ? "cancelled" : "timeout",
          ),
        );
      };
      const timer = setTimeout(stop, options.timeoutMs ?? 15000);
      options.signal?.addEventListener("abort", stop, { once: true });
      const clean = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", stop);
        this.pending.delete(id);
      };
      this.pending.set(id, {
        resolve: (r) => {
          clean();
          resolve(r);
        },
        reject: (e) => {
          clean();
          reject(e);
        },
      });
      const payload = JSON.stringify({
        version: 1,
        id,
        ...(Array.isArray(action) ? { actions: action } : { action }),
        ...(options.authorized ? { authorization: this.secret } : {}),
      });
      if (Buffer.byteLength(payload) > 65536) {
        clean();
        reject(new BridgeFault("request_limit"));
        return;
      }
      this.child!.stdin.write(`${payload}\n`);
    });
    if (Array.isArray(action) ? action.some(nativeMutation) : nativeMutation(action)) {
      this.cache = undefined;
      this.snapshots.clear();
    }
    if (!Array.isArray(action) && action.command === "state" && result.ok)
      this.cache = { at: Date.now(), value: result };
    if (snapshotKey && result.ok) {
      this.snapshots.set(snapshotKey, { at: Date.now(), value: result });
      if (this.snapshots.size > 8) this.snapshots.delete(this.snapshots.keys().next().value!);
    }
    return result;
  }
}
