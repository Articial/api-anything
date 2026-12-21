import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { closeBrowser } from "../browser.js";
import { ensureDir, writePrivate } from "../session.js";
import { LocalAdapter } from "./adapter.js";
import { Approvals, MacBridge } from "./core.js";
import { Ledger } from "./ledger.js";
import { WorkflowManager } from "./registry.js";

const adapters = new Set<LocalAdapter>();
/** A separate process/store prevents legacy auth recovery from importing everyday profiles. */
export function createRuntime() {
  let directory = resolve(process.env.MACBRIDGE_HOME || join(homedir(), ".macbridge"));
  const marker = join(directory, "macbridge.json");
  if (existsSync(directory) && !existsSync(marker) && readdirSync(directory).length)
    throw new Error("MacBridge needs an empty dedicated directory, not an existing API Anything or browser profile");
  if (existsSync(directory) && lstatSync(directory).isSymbolicLink())
    throw new Error("MacBridge state must not be a symlink");
  ensureDir(directory);
  if (lstatSync(directory).isSymbolicLink()) throw new Error("MacBridge state must not be a symlink");
  directory = realpathSync(directory);
  if (!existsSync(marker)) writePrivate(marker, JSON.stringify({ version: 1 }));
  process.env.API_ANYTHING_HOME = directory;
  process.env.API_ANYTHING_BROWSER_IDLE_MS = "60000";
  const adapter = new LocalAdapter(directory);
  adapters.add(adapter);
  const bridge = new MacBridge(adapter, new Approvals(join(directory, "approvals")));
  adapter.workflows = new WorkflowManager(directory, bridge);
  bridge.ledger = new Ledger(() => adapter.workflows!.registry());
  return bridge;
}
export async function shutdown() {
  for (const adapter of adapters) {
    adapter.native.close();
    adapter.workflows?.close();
  }
  adapters.clear();
  await closeBrowser();
}
