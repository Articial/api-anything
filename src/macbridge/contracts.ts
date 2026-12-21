import { z } from "zod";
import { credentialName } from "../secrets.js";
export const Selector = z
  .object({
    role: z.string().max(80).optional(),
    scope: z.enum(["window", "menu"]).optional(),
    identifier: z.string().max(200).optional(),
    label: z.string().max(200).optional(),
    windowTitle: z.string().max(200).optional(),
    windowIdentifier: z.string().max(200).optional(),
  })
  .strict();
export const Condition = z
  .object({
    selector: Selector,
    attribute: z.enum(["exists", "count", "value", "title", "enabled", "selected"]).default("exists"),
    equals: z.union([z.string().max(4000), z.boolean(), z.number()]).default(true),
  })
  .strict();
export const NativeAction = z
  .object({
    kind: z.literal("native"),
    command: z.enum([
      "apps",
      "state",
      "inspect",
      "launch",
      "activate",
      "open",
      "press",
      "select",
      "setValue",
      "scroll",
      "shortcut",
      "wait",
      "screenshot",
    ]),
    bundleId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9.-]{1,150}$/)
      .optional(),
    selector: Selector.optional(),
    expect: Condition.optional(),
    text: z.string().max(4000).optional(),
    path: z.string().max(1000).optional(),
    evidence: z.string().max(500).optional(),
    includeWindows: z.boolean().optional(),
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    key: z
      .enum([
        "a",
        "c",
        "v",
        "x",
        "n",
        "s",
        "w",
        "f",
        "delete",
        "return",
        "escape",
        "tab",
        "left",
        "right",
        "up",
        "down",
      ])
      .optional(),
    modifiers: z
      .array(z.enum(["command", "shift", "option", "control"]))
      .max(4)
      .optional(),
    depth: z.number().int().min(1).max(12).default(4),
    limit: z.number().int().min(1).max(400).default(80),
    timeoutMs: z.number().int().min(100).max(30000).default(5000),
  })
  .strict();
export type NativeAction = z.infer<typeof NativeAction>;
export const nativeMutation = (action: NativeAction) => !["apps", "state", "inspect", "wait"].includes(action.command);
export function validateNative(action: NativeAction) {
  if (!["apps", "state"].includes(action.command) && !action.bundleId) throw new Error("bundleId required");
  if (["press", "select", "setValue", "scroll", "shortcut", "screenshot"].includes(action.command) && !action.selector)
    throw new Error("semantic selector required");
  if (["press", "select", "setValue", "scroll", "shortcut", "open", "wait"].includes(action.command) && !action.expect)
    throw new Error("postcondition required");
  if (action.command === "setValue" && action.text === undefined) throw new Error("text required");
  if (action.command === "shortcut" && !action.key) throw new Error("key required");
  if (action.command === "open" && !action.path?.startsWith("/")) throw new Error("absolute path required");
}
export const DOMSelector = z
  .object({
    css: z.string().min(1).max(400).optional(),
    role: z.enum(["button", "textbox", "heading", "link", "menuitem", "checkbox", "listbox", "option"]).optional(),
    name: z.string().max(200).optional(),
    identifier: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_-]{0,100}$/)
      .optional(),
  })
  .strict()
  .refine((s) => !!s.css !== !!s.role, "choose CSS or role");
export const BrowserUI = z
  .object({
    kind: z.literal("browser.ui"),
    command: z.enum(["open", "read", "fill", "click", "press", "wait", "close"]),
    session: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
    url: z
      .string()
      .url()
      .refine((value) => {
        const url = new URL(value);
        return !url.username && !url.password && [...url.searchParams.keys()].every((key) => !credentialName(key));
      }, "URLs must not contain credentials"),
    selector: DOMSelector.optional(),
    text: z.string().max(4000).optional(),
    key: z.enum(["Enter", "Tab", "Escape", "ArrowDown", "ArrowUp"]).optional(),
    expect: z
      .object({
        selector: DOMSelector,
        attribute: z.enum(["text", "value", "count"]).default("text"),
        equals: z.union([z.string(), z.number()]),
      })
      .strict()
      .optional(),
    write: z
      .object({ method: z.literal("POST"), path: z.string().regex(/^\/[^?#]*$/) })
      .strict()
      .optional(),
  })
  .strict();
export type BrowserUI = z.infer<typeof BrowserUI>;
export const browserMutation = (a: BrowserUI) => ["open", "fill", "click", "press", "close"].includes(a.command);
