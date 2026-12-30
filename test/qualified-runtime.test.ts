import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { AntigravityAcpConnection, type AntigravityConnectionOptions } from "../src/acp/connection.js";
import * as errors from "../src/acp/errors.js";
import { AGY_CLAUDE_PROFILE, AGY_CLAUDE_QUALIFIED_VERSION, AGY_CLAUDE_SETTINGS, agyClaudeConnection, agyClaudeToolSchemaDir, agyCliLaunch, ensureAgyClaudeProfile, qualifiedRuntime, installQualifiedRuntime, resolveQualifiedRuntime } from "../src/acp/setup.js";

const spawn = vi.hoisted(() => vi.fn((_command: string, _args: readonly string[], _options: SpawnOptions): unknown => {
 throw new Error("fixture spawn blocked");
}));
vi.mock("node:child_process", async (importOriginal) => ({ ...await importOriginal<typeof import("node:child_process")>(), spawn }));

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

function putOlderInstall(home: string) {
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
 return { root, record };
}

// P: the unrelated offline failure still uses the general setup wrapper.
it("upgrades past an older managed install and never resolves it as qualified", async () => {
 const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-older-"));
 const { root, record } = putOlderInstall(home);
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

it("R/P: installer preserves a genuine validation-shaped refusal and cleans up", async () => {
 const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-refusal-"));
 const { root, record } = putOlderInstall(home);
 const homeMock = vi.spyOn(os, "homedir").mockReturnValue(home);
 const before = fs.readlinkSync(path.join(root, "current"));
 let validationError: unknown;
 let underStaging = false;
 const fetchMock = vi.fn(async () => {
  const versions = path.join(root, "versions");
  const staging = fs.readdirSync(versions).find(name => name.startsWith(".install-"));
  if (!staging) throw new Error("fixture staging missing");
  underStaging = fs.existsSync(path.join(root, ".update-lock"));
  const release = qualifiedRuntime();
  const cwd = path.join(versions, staging, "runtime");
  const previous = process.env;
  process.env = { HOME: home, HTTPS_PROXY: "http://name@proxy.example" };
  try {
   new AntigravityAcpConnection({ cwd, command: path.join(cwd, release.binaryName), args: release.args });
  } catch (error) { validationError = error; throw error; }
  finally { process.env = previous; }
  throw new Error("fixture validation unexpectedly constructed a connection");
 });
 vi.stubGlobal("fetch", fetchMock);
 spawn.mockClear();
 try {
  const error: unknown = await installQualifiedRuntime().catch((cause: unknown) => cause);
  expect(fetchMock.mock.calls.length).toBe(1);
  expect(underStaging, "update lock acquired").toBe(true);
  expect(fs.readlinkSync(path.join(root, "current")) === before, "old pointer intact").toBe(true);
  expect(fs.readFileSync(path.join(root, "current", "install-integrity.json"), "utf8") === record, "old record intact").toBe(true);
  expect(fs.readdirSync(path.join(root, "versions"))).toEqual(["older"]);
  expect(fs.existsSync(path.join(root, ".update-lock")), "update lock released").toBe(false);
  expect(error instanceof errors.AntigravityAcpError && error.code === "spawn" && error === validationError, "original validation refusal").toBe(true);
  expect(spawn.mock.calls.length).toBe(0);
  expect(error instanceof Error && !("cause" in error) && error.message === errors.ANTIGRAVITY_PROXY_REFUSAL_MESSAGE, "undecorated refusal").toBe(true);
 } finally { homeMock.mockRestore(); vi.unstubAllGlobals(); fs.rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")
.each(["ordinary ambient", "explicit override"] as const)("R/P: Claude preserves its fixed launch and profile with %s settings", async (mode) => {
 const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-claude-boundary-"));
 const homeMock = vi.spyOn(os, "homedir").mockReturnValue(home);
 const launch = agyCliLaunch("darwin-aarch64");
 const capture = "PI_ANTIGRAVITY_OAUTH_CAPTURE_FILE";
 const env = { HOME: home, PATH: "/fixture-path", GEMINI_HOME: "/fixture-gemini", BROWSER: "/fixture-browser", [capture]: "/fixture-capture", AGY_ACP_FORCE_FILE_STORAGE: "1", GH_TOKEN: "fixture" };
 const overrides: Partial<AntigravityConnectionOptions> = mode === "explicit override" ? {
  env, googleLogin: "manual", command: process.execPath, args: ["fixture"], expectedIdentity: { name: "fixture", version: "0.0.0" },
 } : {};
 let fixedLaunch = false;
 let basic = false;
 let extras: string[] = [];
 const child = Object.assign(new EventEmitter(), {
  stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null,
  kill: () => child.emit("exit", 0, null),
 });
 spawn.mockImplementation((command, args, options) => {
  const expected = [...launch.args, "--app-data-dir", AGY_CLAUDE_PROFILE];
  fixedLaunch = command === launch.command && args.length === expected.length && expected.every((arg, i) => arg === args[i]);
  basic = options.env?.HOME === env.HOME && options.env?.PATH === env.PATH;
  extras = ["GEMINI_HOME", "BROWSER", capture, "AGY_ACP_FORCE_FILE_STORAGE", "GH_TOKEN"].filter(name => Object.hasOwn(options.env ?? {}, name));
  return child;
 });
 child.stdin.once("data", chunk => {
  const { id } = JSON.parse(chunk.toString());
  child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {
   protocolVersion: 1, agentInfo: { name: launch.agentName, version: AGY_CLAUDE_QUALIFIED_VERSION },
  } }) + "\n");
 });
 let connection: AntigravityAcpConnection | undefined;
 try {
  const previous = process.env;
  process.env = env;
  try { connection = agyClaudeConnection({ cwd: home, ...overrides }); }
  finally { process.env = previous; }
  const initialized = await connection.initialize();
  expect(initialized.agentInfo?.name === launch.agentName && initialized.agentInfo?.version === AGY_CLAUDE_QUALIFIED_VERSION).toBe(true);
  expect(fixedLaunch).toBe(true);
  const settings = fs.readFileSync(path.join(home, ".gemini", AGY_CLAUDE_PROFILE, "settings.json"), "utf8");
  expect(settings === `${JSON.stringify(AGY_CLAUDE_SETTINGS, null, 2)}\n`, "fixed disposable profile settings").toBe(true);
  expect(basic).toBe(true);
  expect(extras).toEqual([]);
 } finally {
  await connection?.close();
  child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
  spawn.mockReset(); homeMock.mockRestore(); fs.rmSync(home, { recursive: true, force: true });
 }
});

it("resolves only the qualified immutable install, ignoring ambient binaries", () => {
 const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-resolve-"));
 const homeMock = vi.spyOn(os, "homedir").mockReturnValue(home);
 vi.stubEnv("AGY_ACP_BIN", process.execPath);
 try {
  expect(() => resolveQualifiedRuntime()).toThrow(/qualified runtime is not installed/);
 } finally { homeMock.mockRestore(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); }
});
