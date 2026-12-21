import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
if (process.platform === "darwin") {
  mkdirSync("dist", { recursive: true });
  execFileSync("/usr/bin/swiftc", ["-parse-as-library", "-O", "-module-cache-path", join(tmpdir(), "macbridge-swift-cache"), "native/MacBridge.swift", "-o", "dist/macbridge-native"], { stdio: "inherit" });
  writeFileSync("dist/macbridge-native.json", JSON.stringify({ protocol: 1, source: createHash("sha256").update(readFileSync("native/MacBridge.swift")).digest("hex") }));
}
