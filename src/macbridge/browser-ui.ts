import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { openBrowser } from "../browser.js";
import type { BrowserUI } from "./contracts.js";
import type { Outcome } from "./core.js";
import { BridgeFault, type Execution } from "./native.js";

const local = (url: string) => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
export class BrowserSessions {
  private pages = new Map<string, Page>();
  private guarded = new WeakSet<Page>();
  constructor(private readonly directory: string) {}
  private permits = new WeakMap<Page, { method: string; path: string; origin: string; remaining: number }>();
  private locator(page: Page, selector: NonNullable<BrowserUI["selector"]>): Locator {
    const base = selector.css
      ? page.locator(selector.css)
      : page.getByRole(selector.role!, { ...(selector.name ? { name: selector.name, exact: true } : {}) });
    return selector.identifier ? base.and(page.locator(`[id=${JSON.stringify(selector.identifier)}]`)) : base;
  }
  async execute(action: BrowserUI, options: Execution): Promise<Outcome> {
    const timeout = options.timeoutMs ?? 15000;
    if (!["http:", "https:"].includes(new URL(action.url).protocol)) throw new BridgeFault("unsupported_url");
    let page = this.pages.get(action.session);
    if (page && !page.isClosed()) await openBrowser({ profileDir: join(this.directory, "profile") });
    if (action.command === "open") {
      if (!options.authorized) throw new BridgeFault("approval_required");
      const ctx = await openBrowser({ profileDir: join(this.directory, "profile") });
      if (!page || page.isClosed()) {
        if (this.pages.size >= 8) throw new BridgeFault("session_limit");
        page = await ctx.newPage();
        this.pages.set(action.session, page);
        const owned = page;
        page.once("close", () => {
          if (this.pages.get(action.session) === owned) this.pages.delete(action.session);
        });
      }
      // A single permanent guard avoids authorization gaps when replacing routes.
      if (!this.guarded.has(page)) {
        this.guarded.add(page);
        await page.route("**/*", (route) => {
          const r = route.request();
          const u = new URL(r.url());
          if (!["GET", "HEAD", "OPTIONS"].includes(r.method())) {
            const permit = this.permits.get(page!);
            if (
              permit?.remaining !== 1 ||
              r.method() !== permit.method ||
              u.origin !== permit.origin ||
              u.pathname !== permit.path
            )
              return route.abort();
            permit.remaining = 0;
          }
          return route.continue();
        });
      }
      const navigating = page;
      const cancelNavigation = () => {
        void navigating.close().catch(() => {});
      };
      options.signal?.addEventListener("abort", cancelNavigation, { once: true });
      try {
        if (options.signal?.aborted) throw new BridgeFault("cancelled");
        await navigating.goto(action.url, { waitUntil: "domcontentloaded", timeout });
      } finally {
        options.signal?.removeEventListener("abort", cancelNavigation);
      }
    } else {
      if (!page || page.isClosed()) throw new BridgeFault("session_missing");
      if (page.url() !== action.url) throw new BridgeFault("context_changed");
    }
    const current = page!;
    if (action.command === "close") {
      await current.close();
      this.pages.delete(action.session);
      return { ok: true, data: { closed: true } };
    }
    const target = action.selector ? this.locator(current, action.selector) : undefined;
    const mutation = ["fill", "click", "press"].includes(action.command);
    if (mutation && (!options.authorized || !target || !action.expect)) throw new BridgeFault("postcondition_required");
    if (target && action.command !== "wait" && (await target.count()) !== 1)
      throw new BridgeFault((await target.count()) === 0 ? "target_missing" : "ambiguous_target");
    const cancel = () => {
      void current.close().catch(() => {});
    };
    options.signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (action.write) {
        if (!local(action.url) || !options.authorized || !["click", "press"].includes(action.command))
          throw new BridgeFault("write_refused");
        this.permits.set(current, { ...action.write, origin: new URL(action.url).origin, remaining: 1 });
      }
      if (options.signal?.aborted) throw new BridgeFault("cancelled");
      if (mutation) {
        if (await target!.evaluate((el) => el instanceof HTMLInputElement && el.type === "password"))
          throw new BridgeFault("secure_field");
        const fingerprint = () =>
          target!.evaluate((el) =>
            JSON.stringify([el.tagName, el.id, el.getAttribute("role"), el.getAttribute("aria-label"), el.isConnected]),
          );
        const before = await fingerprint();
        if ((await fingerprint()) !== before) throw new BridgeFault("stale_target");
        if (action.command === "fill") await target!.fill(action.text ?? "", { timeout });
        if (action.command === "click") await target!.click({ timeout });
        if (action.command === "press") await target!.press(action.key ?? "Enter", { timeout });
      }
      if (action.expect) {
        const end = Date.now() + timeout;
        let verified = false;
        do {
          if (options.signal?.aborted) throw new BridgeFault("cancelled");
          const expected = this.locator(current, action.expect.selector);
          const count = await expected.count();
          const value =
            action.expect.attribute === "count"
              ? count
              : count === 1
                ? action.expect.attribute === "value"
                  ? await expected.inputValue({ timeout: 500 })
                  : await expected.textContent({ timeout: 500 })
                : undefined;
          if (value === action.expect.equals) {
            verified = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        } while (Date.now() < end);
        if (!verified) throw new BridgeFault(mutation ? "verification_failed_after_action" : "timeout");
      }
      const count = target ? await target.count() : undefined;
      const metadata =
        target && count === 1
          ? await target.evaluate((el) => ({
              identifier: el.id,
              role: el.getAttribute("role") ?? el.tagName.toLowerCase(),
              label:
                el.getAttribute("aria-label") ??
                (el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent : undefined),
            }))
          : undefined;
      return {
        ok: true,
        data: {
          count,
          metadata,
          verified: !!action.expect,
          origin: new URL(current.url()).origin,
          identity: target ? createHash("sha256").update(JSON.stringify(action.selector)).digest("hex") : undefined,
        },
      };
    } finally {
      options.signal?.removeEventListener("abort", cancel);
      this.permits.delete(current);
    }
  }
}
