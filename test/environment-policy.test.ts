import type { SpawnOptions } from "node:child_process";
import { expect, it, vi } from "vitest";
import * as errors from "../src/acp/errors.js";
import { AntigravityProcess, type AntigravityProcessOptions } from "../src/acp/process.js";

const { spawn, reachedSpawn } = vi.hoisted(() => {
 const reachedSpawn = new Error("fixture spawn boundary");
 return { reachedSpawn, spawn: vi.fn((_command: string, _args: string[], _options: SpawnOptions) => { throw reachedSpawn; }) };
});
vi.mock("node:child_process", () => ({ spawn }));

const capture = "PI_ANTIGRAVITY_OAUTH_CAPTURE_FILE";
const proxyRefusal = "Antigravity did not start because a proxy setting contains credentials or is unclear. Use a proxy address without credentials and check the proxy settings.";

// The mock cannot start a process, even if selection wrongly accepts the input.
function attempt(options: Partial<AntigravityProcessOptions>, ambient: NodeJS.ProcessEnv = {}) {
 const previous = process.env;
 process.env = ambient;
 spawn.mockClear();
 let error: unknown;
 try { new AntigravityProcess({ cwd: process.cwd(), command: process.execPath, ...options }); }
 catch (cause) { error = cause; }
 finally { process.env = previous; }
 return { error, calls: spawn.mock.calls.length, env: spawn.mock.calls[0]?.[2].env };
}

function expectRefusal(error: unknown) {
 expect(error instanceof errors.AntigravityAcpError, "ACP error").toBe(true);
 if (error instanceof errors.AntigravityAcpError) expect(error.code === "spawn").toBe(true);
 expect(error instanceof Error && !("cause" in error), "no cause").toBe(true);
}

const mapCases: Array<[string, NodeJS.ProcessEnv, string[]]> = [
 ["empty", {}, []],
 ["undefined-valued", { HOME: undefined }, []],
 ["partial with inherited names", Object.assign(Object.create({ USER: "fixture", SSH_AUTH_SOCK: "fixture" }), { PATH: "" }), ["PATH"]],
];
it.each(mapCases)("P: %s explicit map neither inherits nor fills missing entries", (_label, env, names) => {
 const result = attempt({ env: Object.freeze(env) }, { HOME: "fixture", LANG: "fixture" });
 expect(result.error === reachedSpawn).toBe(true);
 // Node does not pass undefined-valued entries even if present in its options.
 expect(Object.keys(result.env ?? {}).filter(name => typeof result.env?.[name] === "string")).toEqual(names);
 expect(names.every(name => result.env?.[name] === env[name])).toBe(true);
});

it("R/P: selects a fresh map from the complete POSIX basics without granting unknown own names", () => {
 const tempNames = ["TMPDIR", "TMP", "TEMP"];
 const localeNames = ["LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_COLLATE", "LC_NUMERIC", "LC_TIME", "LC_MONETARY"];
 const names = ["HOME", "PATH", ...tempNames, "USER", "LOGNAME", "SHELL", ...localeNames, "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE"];
 const denied = ["LD_PRELOAD", "PYTHONHOME", "XDG_CONFIG_HOME", "SSLKEYLOGFILE", "PATHEXT", "COMSPEC", "PI_FUTURE_TOKEN",
  ...(process.platform === "win32" ? [] : ["USERPROFILE", "SystemRoot", "home"])];
 const source = Object.freeze(Object.fromEntries([...names, ...denied].map((name, index) => [name, index % 2 ? "fixture" : ""])));
 const result = attempt({ env: source });
 expect(result.error === reachedSpawn).toBe(true);
 expect(result.env !== source).toBe(true);
 expect(names.every(name => result.env?.[name] === source[name])).toBe(true);
 expect(Object.keys(result.env ?? {}).sort()).toEqual([...names].sort());
 expect(Object.getPrototypeOf(result.env!) === null, "null prototype").toBe(true);
});

const required = ["BROWSER", capture, "PATH"];
const manual = { BROWSER: "/fixture-browser", [capture]: "/fixture-capture", PATH: "/fixture-path" };
const manualCases: Array<[string, NodeJS.ProcessEnv | undefined]> = [
 ["omitted map", undefined],
 ...required.flatMap<[string, NodeJS.ProcessEnv]>(name => {
  const missing: NodeJS.ProcessEnv = { ...manual }; delete missing[name];
  return [
   [`missing ${name}`, missing],
   [`empty ${name}`, { ...manual, [name]: "" }],
   [`non-string ${name}`, { ...manual, [name]: 1 as unknown as string }],
  ];
 }),
 ["inherited BROWSER", Object.assign(Object.create({ BROWSER: manual.BROWSER }), { [capture]: manual[capture], PATH: manual.PATH })],
];
it.each(manualCases)("R: manual login refuses %s even with matching ambient inputs", (_label, env) => {
 const options: Partial<AntigravityProcessOptions> = { googleLogin: "manual", ...(env === undefined ? {} : { env }) };
 const result = attempt(options, manual);
 expect(result.calls).toBe(0);
 expectRefusal(result.error);
});

it.each([
 ["bare DNS with port", "HTTP_PROXY", "proxy.example:8080"],
 ["bare IPv4", "http_proxy", "192.0.2.1"],
 ["HTTPS with root slash", "HTTPS_PROXY", "https://Proxy.example:443/"],
 ["bracketed IPv6", "https_proxy", "[2001:db8::1]:3128"],
 ["SOCKS address", "ALL_PROXY", "socks5h://proxy.example:1080"],
 ["empty proxy", "all_proxy", ""],
 ["bypass path, opaque and encoded entries", "NO_PROXY", " localhost, .example.test , *.example.test, 192.0.2.0/24, [2001:db8::1], https://example.test/user@path, ?opaque=fixture, https://%65xample.test, opaque%20entry "],
 ["empty bypass", "no_proxy", ""],
])("P: forwards %s unchanged (%s)", (_label, name, value) => {
 const result = attempt({ env: { [name]: value } });
 expect(result.error === reachedSpawn).toBe(true);
 expect(result.env?.[name] === value, "unchanged").toBe(true);
});

// Built from parts so that no credential-shaped address is stored in the repository.
const userInfo = ["name", "placeholder"].join(":");
const refused: Array<[string, NodeJS.ProcessEnv]> = [
 ["userinfo and password", { HTTPS_PROXY: `https://${userInfo}@proxy.example` }],
 ["username-only beside valid alias", { http_proxy: "http://name@proxy.example", HTTP_PROXY: "http://proxy.example" }],
 ["empty userinfo", { HTTP_PROXY: "http://@proxy.example" }],
 ["malformed brackets", { HTTP_PROXY: "http://[2001:db8::1" }],
 ["ambiguous numeric host", { HTTP_PROXY: "http://127.1" }],
 ["invalid DNS label", { HTTP_PROXY: "http://-proxy.example" }],
 ["invalid port", { HTTP_PROXY: "http://proxy.example:65536" }],
 ["unsupported scheme", { HTTP_PROXY: "ftp://proxy.example" }],
 ["non-root path", { HTTP_PROXY: "http://proxy.example/path" }],
 ["multiple addresses", { HTTP_PROXY: "proxy.example,another.example" }],
 ["whitespace", { HTTP_PROXY: " http://proxy.example" }],
 ["control character", { HTTP_PROXY: "http://pro\txy.example" }],
 ["backslash", { HTTP_PROXY: "http://proxy.example\\" }],
 ["query", { HTTP_PROXY: "http://proxy.example/?setting=fixture" }],
 ["fragment", { HTTP_PROXY: "http://proxy.example/#fixture" }],
 ["encoded host syntax", { HTTP_PROXY: "http://%70roxy.example" }],
 ["bypass scheme authority", { NO_PROXY: "localhost, https://name@host.example/path" }],
 ["bypass scheme-relative authority", { NO_PROXY: "//name@host.example" }],
 ["bypass bare authority", { NO_PROXY: "name@host.example" }],
 ["bypass initial assignment", { NO_PROXY: "localhost, ToKeN \t=fixture" }],
 ["bypass query assignment", { NO_PROXY: "host.example/path? Password=fixture" }],
 ["bypass ampersand assignment", { NO_PROXY: "host.example/path?site=local&\tAPI_KEY =fixture" }],
 ["bypass fragment assignment", { NO_PROXY: "host.example#access_token=fixture" }],
 ["bypass semicolon assignment", { no_proxy: "host.example/path;passwd=fixture" }],
 ["bypass NUL", { no_proxy: "host.example/path\0" }],
];
it.each(refused)("R: refuses %s before spawn with the fixed proxy error", (_label, env) => {
 const result = attempt({ env });
 expect(result.calls).toBe(0);
 expectRefusal(result.error);
 expect(result.error instanceof Error && result.error.message === proxyRefusal, "exact message").toBe(true);
 expect(result.error instanceof Error && Reflect.ownKeys(result.error).every(key => ["name", "message", "stack", "code"].includes(String(key))), "no extra diagnostic").toBe(true);
 expect(errors.ANTIGRAVITY_PROXY_REFUSAL_MESSAGE === proxyRefusal, "public message constant").toBe(true);
});

it("P/R: Windows selects the first eligible alias and rejects an invalid lower-priority alias", async () => {
 // Import locally: absence of this future module cannot block old-boundary evidence above.
 const { selectSubscriptionEnvironment } = await import("../src/acp/subscription-environment.js");
 const launch = { kind: "generic", explicit: true } as const;
 const windowsNames = ["UserProfile", "SystemRoot", "WinDir", "AppData", "LocalAppData", "HomeDrive", "HomePath", "UserName"];
 const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(windowsNames.map(name => [name, "fixture"])),
  HOME: "first", Home: "second", PATH: undefined, Path: "eligible", HTTP_PROXY: "http://proxy.example", Http_Proxy: "proxy.example:8080",
  No_Proxy: "localhost", NO_PROXY: "example.test", SSH_AUTH_SOCK: "fixture", NODE_OPTIONS: "fixture",
 };
 const selected = selectSubscriptionEnvironment(env, launch, "win32");
 const expected = [...windowsNames, "HOME", "Path", "HTTP_PROXY", "NO_PROXY"] as const;
 expect(Object.keys(selected).sort()).toEqual([...expected].sort());
 expect(expected.every(name => selected[name] === env[name]), "original keys and values").toBe(true);
 let error: unknown;
 try { selectSubscriptionEnvironment({ ...env, Http_Proxy: "http://name@proxy.example" }, launch, "win32"); }
 catch (cause) { error = cause; }
 expectRefusal(error);
 expect(error instanceof Error && error.message === proxyRefusal, "exact message").toBe(true);
});
