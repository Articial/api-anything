import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { browserChoice, runTrigger } from "../browser.js";
import { call } from "../execute.js";
import { fillTrigger, writeGuard } from "../heal.js";
import { buildRequest, withDefaults } from "../http.js";
import { home, loadSession } from "../session.js";
import { listSites, loadSite } from "../store.js";
import { BrowserSessions } from "./browser-ui.js";
import { browserMutation, nativeMutation, validateNative } from "./contracts.js";
import { type Action, type Adapter, type Outcome, type Plan, redact } from "./core.js";
import { type Execution, inputLease, NativeClient, nativeRevision } from "./native.js";
import type { WorkflowManager } from "./registry.js";

const exec = promisify(execFile);
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const CALCULATOR = `function run(argv) {
 ObjC.import('AppKit');
 const workspace = $.NSWorkspace.sharedWorkspace;
 const app = ObjC.unwrap(workspace.runningApplications).find(a => ObjC.unwrap(a.bundleIdentifier) === 'com.apple.calculator');
 const frontmost = ObjC.unwrap(workspace.frontmostApplication.bundleIdentifier);
 return JSON.stringify({running:!!app,frontmost:frontmost === 'com.apple.calculator',locked:frontmost === 'com.apple.loginwindow'});
}`;

export class LocalAdapter implements Adapter {
  workflows?: WorkflowManager;
  readonly native: NativeClient;
  readonly browserUI: BrowserSessions;
  constructor(private readonly directory: string) {
    this.native = new NativeClient(directory);
    this.browserUI = new BrowserSessions(directory);
  }
  nativeBatch(tasks: import("./core.js").Task[], options: Execution) {
    return this.native.batch(tasks, options);
  }
  async begin(tasks: import("./core.js").Task[], options: Execution) {
    return tasks.some((t) => t.action.kind === "native") ? inputLease(options) : () => {};
  }
  private isolated() {
    if (home() !== this.directory) throw new Error("MacBridge must run in its dedicated process");
    const profile = join(this.directory, "profile");
    if (existsSync(profile) && realpathSync(profile) !== profile) throw new Error("Profile symlinks are forbidden");
  }
  private operation(action: Extract<Action, { site: string }>) {
    this.isolated();
    const site = loadSite(action.site)?.site;
    const op = site?.operations.find((o) => o.name === action.operation);
    if (!site || !op) throw new Error("Unknown site or operation; use discover");
    const source = loadSession(site.name).source;
    if (source && source !== "window")
      throw new Error("Imported sessions are forbidden; sign in through MacBridge's dedicated window");
    return { site, op };
  }
  plan(action: Action): Plan {
    this.isolated();
    if ("id" in action) {
      if (!this.workflows) throw new Error("workflow unavailable");
      return this.workflows.plan(action);
    }
    if (action.kind === "native") {
      validateNative(action);
      return {
        backend:
          action.command === "shortcut"
            ? "coregraphics"
            : action.command === "screenshot"
              ? "screencapturekit"
              : ["apps", "state", "launch"].includes(action.command)
                ? "appkit"
                : "accessibility",
        approvalRequired: nativeMutation(action),
        revision: nativeRevision(),
        reason: ["apps", "state", "launch"].includes(action.command)
          ? "Native metadata/application API via NSWorkspace"
          : action.command === "screenshot"
            ? "Explicit minimal masked window capture"
            : "Semantic native target; resolve AX before authorized input",
      };
    }
    if (action.kind === "browser.ui")
      return {
        backend: "playwright",
        approvalRequired: browserMutation(action),
        revision: "browser-ui-v1",
        reason: "DOM task on the dedicated browser session",
      };
    if ("site" in action) {
      const { site, op } = this.operation(action);
      if (Object.keys(action.args).some((name) => !op.params.some((param) => param.name === name)))
        throw new Error("Unknown operation argument");
      buildRequest(op, withDefaults(op, action.args), loadSession(site.name));
      if (action.kind !== "operation" && !op.readOnly) throw new Error("Discovery only accepts stored read operations");
      return {
        backend: action.kind === "operation" ? "api-anything" : "playwright",
        approvalRequired: !op.readOnly,
        revision: fingerprint({ site: site.name, baseUrl: site.baseUrl, op }),
        reason:
          action.kind === "operation"
            ? "Existing learned operation; preserve the fast API path"
            : "Explicit structured browser observation",
      };
    }
    if (process.platform !== "darwin") throw new Error("Calculator requires macOS");
    return { backend: "applescript", approvalRequired: false, revision: fingerprint(CALCULATOR) };
  }
  secrets(action: Action): string[] {
    if (!("site" in action)) return [];
    const session = loadSession(action.site);
    return [...session.cookies.map((c) => c.value), ...Object.values(session.values)];
  }
  discover(siteName?: string) {
    this.isolated();
    return {
      priority: [
        "direct API / API Anything",
        "structured browser / DevTools",
        "Accessibility / AppleScript",
        "screenshot fallback",
      ],
      operations: (siteName ? [siteName] : listSites()).flatMap(
        (name) =>
          loadSite(name)?.site.operations.map((op) => ({
            site: name,
            operation: op.name,
            readOnly: op.readOnly,
            params: op.params.map((p) => ({ name: p.name, required: p.required, hint: p.hint })),
            returns: op.response.pick,
          })) ?? [],
      ),
      actions: [
        "operation",
        "browser.discover",
        "browser.read",
        "calculator.status",
        "calculator.launch",
        "native",
        "browser.ui",
      ],
      browser: browserChoice()?.name,
      workflows: existsSync(join(this.directory, "workflows.sqlite")) ? this.workflows?.registry().list() : [],
    };
  }
  async execute(action: Action, options: Execution = {}): Promise<Outcome> {
    this.plan(action);
    if ("id" in action) return this.workflows!.execute(action, options);
    if (action.kind === "native") return this.native.request(action, options);
    if (action.kind === "browser.ui") return this.browserUI.execute(action, options);
    if (action.kind === "operation") {
      const { op } = this.operation(action);
      const result = await call(action.site, action.operation, action.args, {
        allowWrites: !op.readOnly,
        timeoutMs: options.timeoutMs ?? 20_000,
        ...(options.signal
          ? {
              fetchImpl: (input, init) =>
                fetch(input, {
                  ...init,
                  signal: AbortSignal.any([options.signal!, ...(init?.signal ? [init.signal] : [])]),
                }),
            }
          : {}),
      });
      if (options.signal?.aborted)
        return {
          ok: false,
          class: "cancelled",
          next: "Check the external outcome before any new write approval; cancellation is not proof of non-execution.",
        };
      if (result.class === "auth")
        result.next = `Ask the user to run macbridge login ${action.site} in the dedicated profile; never import another browser's cookies.`;
      return result;
    }
    if (action.kind === "browser.discover" || action.kind === "browser.read") {
      const { op } = this.operation(action);
      const trigger = fillTrigger(op.trigger, withDefaults(op, action.args));
      const intercept = writeGuard(undefined, { url: trigger.url, args: action.args });
      const capture = await runTrigger({
        ...trigger,
        profileDir: join(this.directory, "profile"),
        timeoutMs: 20_000,
        ...(action.kind === "browser.read" ? { snapshot: action.selector } : {}),
        intercept: (e) => intercept(e, false),
      });
      const privateValues = [...capture.cookies.map((c) => c.value), ...Object.values(capture.storage ?? {})];
      if (action.kind === "browser.read")
        return {
          ok: !!capture.snapshot && capture.snapshot.count > 0,
          data: redact(capture.snapshot, privateValues),
          class: capture.snapshot?.count ? "ok" : "verification_failed",
        };
      // Discovery reveals only endpoint structure, never headers, bodies, queries or capture files.
      const endpoints = [
        ...new Map(
          capture.exchanges
            .filter((e) => ["xhr", "fetch", "document"].includes(e.resourceType))
            .map((e) => {
              const u = new URL(e.request.url);
              const endpoint = {
                method: e.request.method,
                host: u.hostname,
                path: u.pathname.replace(/[A-Za-z0-9_-]{16,}/g, ":opaque"),
                status: e.response?.status,
                aborted: e.aborted ?? false,
              };
              return [JSON.stringify(endpoint), endpoint];
            }),
        ).values(),
      ].slice(0, 20);
      const final = new URL(capture.finalUrl);
      return {
        ok: endpoints.some((e) => e.status !== undefined && e.status >= 200 && e.status < 300),
        data: redact({ host: final.hostname, endpoints }, privateValues),
        next: "Read-only observation; POSTs were aborted. Learn a reviewed request using API Anything's existing capture/add CLI in this dedicated store.",
      };
    }
    const status = async () => {
      const { stdout } = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", CALCULATOR], {
        timeout: 10_000,
        maxBuffer: 16_384,
      });
      return JSON.parse(stdout) as { running: boolean; frontmost: boolean; locked: boolean };
    };
    let data = await status();
    const reused = data.running;
    if (action.kind === "calculator.launch" && !reused) {
      await exec("/usr/bin/open", ["-g", "-a", "/System/Applications/Calculator.app"], { timeout: 10_000 });
      for (let i = 0; i < 30 && !data.running; i++) {
        await new Promise((r) => setTimeout(r, 100));
        data = await status();
      }
    }
    const ok = action.kind === "calculator.status" || data.running;
    return {
      ok,
      data: { ...data, reused },
      ...(ok
        ? {}
        : { class: "verification_failed", next: "Calculator did not launch. Check local application availability." }),
    };
  }
}

export async function doctor() {
  const version = await exec("/usr/bin/sw_vers", ["-productVersion"])
    .then((r) => r.stdout.trim())
    .catch(() => process.platform);
  const tools = Object.fromEntries(
    await Promise.all(
      ["peekaboo", "playwright-cli", "chrome-devtools-mcp", "osascript"].map(async (name) => {
        const found = (process.env.PATH ?? "")
          .split(":")
          .map((dir) => join(dir, name))
          .find((p) => existsSync(p));
        return [name, found ?? null];
      }),
    ),
  );
  return {
    platform: process.platform,
    arch: process.arch,
    macOS: version,
    node: process.version,
    browser: browserChoice(),
    tools,
    permissions: {
      accessibility: "not probed; host-specific",
      screenRecording: "not probed; unnecessary for default path",
      automation: "verified only by a successful native action; no settings changed",
    },
    profile: join(home(), "profile"),
  };
}
