import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AGY_CLAUDE_SETTINGS, agyClaudeToolSchemaDir, agyCliLaunch, ensureAgyClaudeProfile, qualifiedRuntime, installQualifiedRuntime, resolveQualifiedRuntime } from "../src/acp/setup.js";

describe("qualified subscription runtime", () => {
 it("selects the verified Google release independently of upstream rolling manifests", () => {
  const release = qualifiedRuntime("darwin-aarch64");
  expect(release.version).toBe("1.5.2");
  expect(release.archiveSha256).toBe("123a16d5c40a8ac99e20f01a62b68dd860fd96b1c528dfb8eaa37ca8733d4845");
  expect(release.archiveBytes).toBe(100309778);
  expect(release.binaryBytes).toBe(179921328);
  expect(release.harnessBytes).toBe(129208672);
  expect(release.archive).toBe("https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.5.2-darwin-arm64.zip");
 });
 it("fails closed on unqualified platforms", () => {
  expect(() => qualifiedRuntime("linux-x86_64")).toThrow(/not qualified/);
 });
});

describe("agy CLI launch", () => {
 it("carries no version and is frozen", () => {
  const launch = agyCliLaunch("darwin-aarch64");
  expect(launch).toEqual({
   command: "/opt/homebrew/bin/agy",
   args: ["acp", "--disable-telemetry", "--include-default-customizations=false"],
   agentName: "Antigravity ACP Server",
  });
  expect(Object.isFrozen(launch) && Object.isFrozen(launch.args)).toBe(true);
 });
 it("fails closed on other platforms", () => {
  expect(() => agyCliLaunch("linux-x86_64")).toThrow("not supported");
 });
});

describe("agy Claude profile", () => {
 it("denies every built-in tool, asks for nothing and allows only Pi tools", () => {
  expect(AGY_CLAUDE_SETTINGS).toEqual({ permissions: {
   allow: ["mcp(pi-bridge/*)"], ask: [],
   deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)"],
  } });
 });
 it("writes, repairs and keeps the exact settings file", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-claude-profile-")), "profile");
  try {
   const file = path.join(dir, "settings.json");
   ensureAgyClaudeProfile(dir);
   expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(AGY_CLAUDE_SETTINGS);
   expect(fs.statSync(file).mode & 0o777).toBe(0o600);
   const first = fs.statSync(file).ino;
   ensureAgyClaudeProfile(dir);
   expect(fs.statSync(file).ino).toBe(first);
   fs.writeFileSync(file, "{}");
   ensureAgyClaudeProfile(dir);
   expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(AGY_CLAUDE_SETTINGS);
   fs.rmSync(file); fs.mkdirSync(file);
   expect(() => ensureAgyClaudeProfile(dir)).toThrow("not a regular file");
   expect(agyClaudeToolSchemaDir(dir)).toBe(path.join(dir, "mcp", "pi-bridge"));
  } finally { fs.rmSync(path.dirname(dir), { recursive: true, force: true }); }
 });
});

it("refuses an installed unqualified newer release without downloading", async () => {
 const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-qualified-"));
 const current = path.join(home, ".local/opt/agy-acp/current");
 fs.mkdirSync(current, { recursive: true });
 fs.writeFileSync(path.join(current, "agy_acp_server.par"), "fake", { mode: 0o700 });
 fs.writeFileSync(path.join(current, "install-integrity.json"), JSON.stringify({
  version: "9.0.0", platform: "darwin-aarch64", archiveSha256: "unqualified",
  binaryName: "agy_acp_server.par", binaryBytes: 4, harnessName: "localharness_external"
 }));
 const homeMock = vi.spyOn(os, "homedir").mockReturnValue(home);
 const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
 try {
  await expect(installQualifiedRuntime()).rejects.toThrow(/unqualified newer runtime/);
  expect(fetchMock).not.toHaveBeenCalled();
 } finally { homeMock.mockRestore(); vi.unstubAllGlobals(); fs.rmSync(home, { recursive: true, force: true }); }
});

it("upgrades past an older managed install and never resolves it as qualified", async () => {
 const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-older-"));
 const root = path.join(home, ".local/opt/agy-acp");
 const older = path.join(root, "versions", "older");
 fs.mkdirSync(older, { recursive: true });
 fs.writeFileSync(path.join(older, "agy_acp_server.par"), "fake", { mode: 0o700 });
 const record = JSON.stringify({
  version: "1.2.1", platform: "darwin-aarch64", archiveSha256: "older",
  binaryName: "agy_acp_server.par", binaryBytes: 4, harnessName: "localharness_external"
 });
 fs.writeFileSync(path.join(older, "install-integrity.json"), record);
 fs.symlinkSync(path.join("versions", "older"), path.join(root, "current"), "dir");
 const homeMock = vi.spyOn(os, "homedir").mockReturnValue(home);
 const fetchMock = vi.fn().mockRejectedValue(new Error("offline")); vi.stubGlobal("fetch", fetchMock);
 try {
  expect(() => resolveQualifiedRuntime()).toThrow(/qualified runtime is not installed/);
  await expect(installQualifiedRuntime()).rejects.toThrow(/setup failed: offline/);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[0]).toBe(qualifiedRuntime("darwin-aarch64").archive);
  // A failed upgrade leaves the older install and its pointer untouched.
  expect(fs.readFileSync(path.join(root, "current", "install-integrity.json"), "utf8")).toBe(record);
  expect(fs.readdirSync(path.join(root, "versions")).filter((name) => !name.startsWith("."))).toEqual(["older"]);
 } finally { homeMock.mockRestore(); vi.unstubAllGlobals(); fs.rmSync(home, { recursive: true, force: true }); }
});

it("resolves only the qualified immutable install, ignoring ambient binaries", () => {
 const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-resolve-"));
 const homeMock = vi.spyOn(os, "homedir").mockReturnValue(home);
 vi.stubEnv("AGY_ACP_BIN", process.execPath);
 try {
  expect(() => resolveQualifiedRuntime()).toThrow(/qualified runtime is not installed/);
 } finally { homeMock.mockRestore(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); }
});
