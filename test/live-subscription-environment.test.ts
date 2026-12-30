// Owner-approved subscription checks. Enable only one of PI_AGY_ENV_GEMINI_LIVE=1 and
// PI_AGY_ENV_CLAUDE_LIVE=1. For either case, PI_AGY_ENV_PI_PROFILE must be the absolute
// path of the existing antigravity-acp directory the owner confirmed. For Gemini this
// also confirms Pi uses it exclusively, idle history cleanup is safe, all older ACP
// runtimes have stopped, and the directory and its ancestors will stay stable.
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ClientSideConnection } from "@agentclientprotocol/sdk";
import { expect, it, vi } from "vitest";

import { inspectAntigravityAuth } from "../src/acp/antigravity.js";
import { boundedNdjsonStream } from "../src/acp/bounded-stream.js";
import { AntigravityAcpConnection, type AntigravityConnectionOptions } from "../src/acp/connection.js";
import { ANTIGRAVITY_PROXY_REFUSAL_MESSAGE, AntigravityAcpError } from "../src/acp/errors.js";
import { resolveHistorySupervisorLaunch } from "../src/acp/process.js";
import { agyClaudeConnection, agyClaudeToolSchemaDir, resolveQualifiedRuntime } from "../src/acp/setup.js";
import { projectModels } from "../src/models.js";
import { createAntigravityProvider } from "../src/provider.js";
import { AntigravityRuntime, MANAGED_AUTH_MARKER } from "../src/runtime.js";
import { createHistorySpawnGuard, type HistorySpawn } from "./fixtures/history-spawn-guard.js";

const routes = {
	Gemini: { optIn: "PI_AGY_ENV_GEMINI_LIVE", family: "gemini-4-carbon" },
	Claude: { optIn: "PI_AGY_ENV_CLAUDE_LIVE", family: "claude-sonnet-5-5" },
} as const;
const profileOptIn = "PI_AGY_ENV_PI_PROFILE";
const launchSettings = [routes.Gemini.optIn, routes.Claude.optIn, profileOptIn];
const storage = "AGY_ACP_FORCE_FILE_STORAGE";
const marker = "CEDAR";
const discoveryMs = 25_000;
const streamMs = 45_000;
// Include unabortable stream initialization (30s), both supervisor closes (11s each), and exit/stdio drain (2s plus one turn).
const outerMs = 140_000;

type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
const { spawn: realSpawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
let providerSpawn: Spawn | undefined;
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const spawn: Spawn = (...args) => {
		if (!providerSpawn) throw new Error("Provider spawn guard is not armed");
		return providerSpawn(...args);
	};
	return { ...actual, spawn, default: { ...actual, spawn } };
});

type Stage = "profile preflight" | "local auth" | "proxy refusal" | "process start" |
	"initialization" | "discovery" | "exact offering" | "inference" | "cleanup";
class CheckFailure extends Error {
	constructor(readonly stage: Stage) { super(stage); }
}

function absoluteRoot(value: string | undefined): string {
	// In particular, don't let path.join normalize a parent traversal through a symlink.
	if (!value || !path.isAbsolute(value) || value.includes("\0") || value.startsWith("//") ||
		value.split(path.sep).some((part) => part === "." || part === "..")) {
		throw new CheckFailure("profile preflight");
	}
	return value;
}

function profilePath(geminiHome: string | undefined, home: string | undefined): string {
	const root = !geminiHome ? path.join(absoluteRoot(home), ".gemini")
		: geminiHome === "~" || geminiHome.startsWith("~/") ? path.join(absoluteRoot(home), geminiHome.slice(1))
			: geminiHome;
	// Check the unjoined suffix as well: expansion must not erase dot components.
	if (geminiHome?.split("/").some((part) => part === "." || part === "..")) throw new CheckFailure("profile preflight");
	return path.join(absoluteRoot(root), "antigravity-acp");
}

function directoryIdentity(directory: string, follow = false) {
	const info = (follow ? fs.statSync : fs.lstatSync)(directory, { bigint: true });
	if (!info.isDirectory()) throw new CheckFailure("profile preflight");
	return { dev: info.dev, ino: info.ino };
}
type Identity = ReturnType<typeof directoryIdentity>;
function requireIdentity(actual: Identity, expected: Identity): void {
	if (actual.dev !== expected.dev || actual.ino !== expected.ino) throw new CheckFailure("profile preflight");
}

function requireLaunchSettingsAbsent(env: NodeJS.ProcessEnv | undefined): void {
	if (!env || launchSettings.some((name) => Object.hasOwn(env, name))) throw new CheckFailure("process start");
}

function historyLaunch(cwd: string, target: { command: string; args: string[] }) {
	const supervisor = resolveHistorySupervisorLaunch();
	return { ...supervisor, cwd, args: [...supervisor.args, "--command", target.command, ...target.args] };
}
type HistoryLaunch = ReturnType<typeof historyLaunch>;

// Check the final spawn, including launches the production classifier might not recognize.
function requireGeminiSpawn(launch: HistorySpawn, expected: HistoryLaunch | undefined, selector: string | undefined, profile: Identity): void {
	const { command, args, options } = launch;
	if (!expected || command !== expected.command || options.cwd !== expected.cwd || options.shell !== false ||
		args.length !== expected.args.length || !expected.args.every((arg, i) => arg === args[i])) {
		throw new CheckFailure("process start");
	}
	const env = options.env;
	requireLaunchSettingsAbsent(env);
	if (!env || !Object.hasOwn(env, storage) || env[storage] !== "1") throw new CheckFailure("process start");
	if (Object.hasOwn(env, "GEMINI_HOME") !== (selector !== undefined) || env.GEMINI_HOME !== selector) {
		throw new CheckFailure("profile preflight");
	}
	// Python uses the filtered HOME to expand '~'. Never fall back to the parent or passwd database.
	try { requireIdentity(directoryIdentity(profilePath(env.GEMINI_HOME, env.HOME)), profile); }
	catch { throw new CheckFailure("profile preflight"); }
}

function observeChildren() {
	const children: Array<{ started: boolean; exited: Promise<void>; closed: Promise<void>; stdout: ChildProcess["stdout"] }> = [];
	return {
		children,
		observe(child: ChildProcess) {
			children.push({
				started: child.pid !== undefined,
				exited: new Promise((resolve) => child.once("exit", () => resolve())),
				closed: new Promise((resolve) => child.once("close", () => resolve())),
				stdout: child.stdout,
			});
		},
		async waitForDrain() {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let drained = false;
			try {
				drained = await Promise.race([
					Promise.all(children.filter(({ started }) => started).flatMap(({ exited, closed }) => [exited, closed])).then(() => true),
					new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 2_000); }),
				]);
				return drained;
			} finally {
				clearTimeout(timer);
				if (!drained) for (const { stdout } of children) stdout?.destroy();
				// The SDK does not join its queued message handlers at EOF.
				await setImmediate();
			}
		},
	};
}

async function withLiveDiagnostics<T>(work: () => Promise<T>) {
	const original = console.error;
	let diagnostic = false;
	console.error = () => { diagnostic = true; };
	try {
		const result = await work();
		return { result, diagnostic };
	} finally { console.error = original; }
}

async function runLive(route: keyof typeof routes) {
	let stage: Stage = "profile preflight";
	let failure: Stage | undefined;
	const facts = { discovery: false, exactOffering: false, normalStop: false, marker: false, noToolCalls: false, cleanup: false };
	const observed = observeChildren();
	let expected: HistoryLaunch | undefined;
	let allowSpawn = false;
	let previous: string | undefined;
	let tmp: string | undefined;
	let runtime: AntigravityRuntime | undefined;
	try {
		const selector = process.env.GEMINI_HOME;
		const profile = directoryIdentity(absoluteRoot(process.env[profileOptIn]), true);
		const selected = profilePath(selector, os.homedir());
		// Match inspectAntigravityAuth's selection before any profile file is opened.
		requireIdentity(directoryIdentity(selected, route === "Claude"), profile);
		const checkAuth = () => {
			stage = "profile preflight";
			requireIdentity(directoryIdentity(selected, route === "Claude"), profile);
			stage = "local auth";
			const health = inspectAntigravityAuth(selected);
			if (health.status !== "oauth-refreshable" || health.authType !== "oauth-personal") throw new CheckFailure(stage);
		};
		checkAuth();
		stage = "process start";
		previous = process.cwd();
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-env-live-"));
		process.chdir(tmp);
		providerSpawn = createHistorySpawnGuard(realSpawn, (launch) => {
			try {
				if (!allowSpawn) throw new CheckFailure("process start");
				allowSpawn = false;
				if (route === "Gemini") requireGeminiSpawn(launch, expected, selector, profile);
				else requireLaunchSettingsAbsent(launch.options.env);
			} catch (error) {
				if (error instanceof CheckFailure) stage = error.stage;
				throw error;
			}
		}, observed.observe);
		type Request = "discovery" | "inference";
		let request: Request = "discovery";
		let toolEvent = false;
		const attempted = new Set<Request>();
		runtime = new AntigravityRuntime((options) => {
			stage = "process start";
			if (attempted.has(request)) throw new CheckFailure(stage); // No replacement launches or retries.
			attempted.add(request);
			checkAuth();
			stage = "process start";
			const count = observed.children.length;
			if (request === "inference") {
				// Native tool attempts may be absent from the Pi stream. Observe ACP events too,
				// without changing the runtime's handling or collecting the event payloads.
				const handlers = options.handlers;
				options = { ...options, handlers: {
					onUpdate(notification) {
						const kind = notification.update.sessionUpdate;
						toolEvent ||= kind === "tool_call" || kind === "tool_call_update";
						return handlers?.onUpdate?.(notification);
					},
					async onPermission(permission) {
						toolEvent = true;
						return (await handlers?.onPermission?.(permission)) ?? { outcome: { outcome: "cancelled" } };
					},
				} };
			}
			let connection: AntigravityAcpConnection;
			try {
				if (route === "Gemini") expected = historyLaunch(options.cwd, resolveQualifiedRuntime());
				allowSpawn = true;
				// Keep the guard's expected arguments independent of the connection's.
				connection = expected
					? new AntigravityAcpConnection({ ...options, ...expected, args: [...expected.args], env: { ...process.env, [storage]: "1" } })
					: agyClaudeConnection(options);
			} catch (error) {
				if (error instanceof AntigravityAcpError && error.code === "spawn" && error.message === ANTIGRAVITY_PROXY_REFUSAL_MESSAGE) stage = "proxy refusal";
				throw error;
			} finally {
				expected = undefined;
				allowSpawn = false;
			}
			if (observed.children.length !== count + 1 || !observed.children[count]?.started) {
				void connection.close().catch(() => undefined);
				throw new CheckFailure("process start");
			}
			stage = "initialization";
			const initializedFor = request;
			const initialize = connection.initialize.bind(connection);
			connection.initialize = async (signal) => {
				const response = await initialize(signal);
				if (response.authMethods?.some(({ id }) => id === "oauth-personal")) stage = initializedFor;
				return response;
			};
			return connection;
		}, "default", undefined, route === "Claude" ? { toolSchemaDir: agyClaudeToolSchemaDir() } : {});
		stage = "discovery";
		const advertised = await runtime.discoverModels(MANAGED_AUTH_MARKER, AbortSignal.timeout(discoveryMs));
		facts.discovery = true;
		stage = "exact offering";
		const family = routes[route].family;
		const low = `${family}-low`;
		const model = projectModels(advertised).find((candidate) => candidate.id === family && candidate.reasoning && candidate.thinkingLevelMap?.low === low);
		if (!model || !advertised.some(({ modelId }) => modelId === low)) throw new CheckFailure(stage);
		facts.exactOffering = true;
		stage = request = "inference";
		const stream = createAntigravityProvider(runtime).provider.streamSimple!(model, {
			messages: [{ role: "user", content: `Reply with only the word ${marker}. Do not use tools.`, timestamp: 1 }],
			tools: [],
		}, { apiKey: MANAGED_AUTH_MARKER, reasoning: "low", sessionId: "live-subscription-environment", signal: AbortSignal.timeout(streamMs) });
		for await (const event of stream) toolEvent ||= event.type.startsWith("toolcall_");
		const reply = await stream.result();
		facts.normalStop = reply.stopReason === "stop";
		facts.marker = reply.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("").trim() === marker;
		facts.noToolCalls = !toolEvent && !reply.content.some((block) => block.type === "toolCall");
		if (!facts.normalStop || !facts.marker || !facts.noToolCalls) throw new CheckFailure(stage);
	} catch (error) {
		failure = error instanceof CheckFailure ? error.stage : stage;
	} finally {
		let closed = true;
		try { await runtime?.close(); } catch { closed = false; }
		try { closed = await observed.waitForDrain() && closed; } catch { closed = false; }
		providerSpawn = undefined; // Still fail closed in the mock if anything calls spawn late.
		try { if (previous !== undefined) process.chdir(previous); } catch { closed = false; }
		try { if (tmp !== undefined) fs.rmSync(tmp, { recursive: true, force: true }); } catch { closed = false; }
		facts.cleanup = closed;
		if (!closed) failure ??= "cleanup";
	}
	return { ...facts, failure };
}

for (const route of ["Gemini", "Claude"] as const) {
	it.skipIf(process.env[routes[route].optIn] !== "1")(`managed ${route} environment`, { timeout: outerMs, retry: 0 }, async () => {
		const { result, diagnostic } = await withLiveDiagnostics(() => runLive(route));
		console.log(`${route} SDK diagnostic: ${diagnostic}`);
		expect(result).toEqual({ discovery: true, exactOffering: true, normalStop: true, marker: true, noToolCalls: true, cleanup: true, failure: undefined });
	});
}

it.each(["during work", "after exit"])("contains an SDK diagnostic %s", async (when) => {
	const original = console.error;
	let escaped = false;
	const outer = () => { escaped = true; };
	let reached = false, cleaned = false, closed = false, restored = false, diagnostic = false, drainedBeforeRestore = false;
	let drain: Promise<void> | undefined;
	try {
		console.error = outer;
		({ diagnostic } = await withLiveDiagnostics(async () => {
			const observed = observeChildren();
			const stdout = new PassThrough();
			const child = Object.assign(new EventEmitter(), { pid: 1, stdout });
			observed.observe(child as unknown as ChildProcess);
			const input = Readable.toWeb(stdout) as ReadableStream<Uint8Array>;
			const client = new ClientSideConnection(() => ({
				async sessionUpdate() {},
				async requestPermission() { return { outcome: { outcome: "cancelled" } }; },
			}), boundedNdjsonStream(new WritableStream<Uint8Array>(), input));
			const emit = async () => {
				stdout.end(JSON.stringify({ jsonrpc: "2.0", method: "probe/unknown", params: {} }) + "\n");
				await client.closed;
				await setImmediate();
				reached = true;
			};
			try { if (when === "during work") await emit(); }
			finally {
				child.emit("exit", 0, null);
				drain = (async () => {
					if (when === "after exit") {
						// Model a pipe staying open beyond an exit-only wait and its one turn.
						await setImmediate();
						await setImmediate();
						await emit();
					}
					child.emit("close", 0, null);
					closed = true;
				})();
				cleaned = await observed.waitForDrain();
			}
		}));
		drainedBeforeRestore = closed;
		restored = console.error === outer;
	} finally { try { await drain; } finally { console.error = original; } }
	expect({ reached, cleaned, drainedBeforeRestore, escaped, restored, diagnostic }).toEqual({
		reached: true, cleaned: true, drainedBeforeRestore: true, escaped: false, restored: true, diagnostic: true,
	});
});

it("restores console.error when diagnostic containment work throws", async () => {
	const original = console.error;
	const failure = new Error("Synthetic work failure");
	try {
		await expect(withLiveDiagnostics(async () => { throw failure; })).rejects.toBe(failure);
		expect(console.error === original).toBe(true);
	} finally { console.error = original; }
});

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const offline = it.skipIf(process.platform !== "darwin");
const probes = [
	["custom Gemini root", undefined, false, true],
	["OS-home fallback", undefined, false, false],
	["wrong launch shape", "shape", false, true],
	["argument added to copy", "copied-args", false, true],
	["argument added in place", "mutated-args", false, true],
	["filtered selector loss", "selector", false, true],
	["filtered storage loss", "storage", true, true],
	["noncanonical storage", "storage-value", true, true],
	["missing fallback HOME", "home", true, false],
	["different effective identity", "identity", true, false],
	...launchSettings.map((name) => ["forwarded launch setting " + name, name, true, true] as const),
] as const;

for (const [label, fault, streaming, custom] of probes) {
	offline(`P: Gemini guard probe: ${label}`, { timeout: 20_000 }, async () => {
		let tmp: string | undefined;
		const observed = observeChildren();
		let runtime: AntigravityRuntime | undefined;
		let discovery = false;
		let rejected = false;
		let faultForwarded = false;
		let closed = false;
		try {
			tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-env-probe-"));
			const home = path.join(tmp, "home");
			const gemini = path.join(tmp, "gemini");
			const alternate = path.join(tmp, "alternate");
			const selector = custom ? gemini : undefined;
			const profile = profilePath(selector, home);
			fs.mkdirSync(profile, { recursive: true });
			fs.mkdirSync(home, { recursive: true });
			fs.mkdirSync(profilePath(undefined, alternate), { recursive: true });
			// A lost custom selector must be refused even if the fallback resolves to the same inode.
			if (fault === "selector") fs.symlinkSync(gemini, path.join(home, ".gemini"));
			const identity = directoryIdentity(profile);
			const env = { HOME: home, ...(custom ? { GEMINI_HOME: gemini } : {}), [storage]: "1" };
			const expected = historyLaunch(process.cwd(), { command: process.execPath, args: [fakeAgent, "boundary-wire"] });
			const factory = (options: AntigravityConnectionOptions) => new AntigravityAcpConnection({ ...options, ...expected, args: [...expected.args], env });
			const guarded = createHistorySpawnGuard((command, args, options) => {
				// Only the exact positive fake launch has a real forwarding path, even when testing a broken guard.
				if (fault && (!streaming || discovery)) {
					faultForwarded = true;
					throw new Error("Fault reached mock forwarder");
				}
				if (command !== expected.command || args.length !== expected.args.length || !expected.args.every((arg, i) => arg === args[i]) ||
					options.shell !== false || options.env?.HOME !== home || options.env?.GEMINI_HOME !== selector) {
					throw new Error("Not the disposable fake launch");
				}
				return realSpawn(command, args, options);
			}, (launch) => requireGeminiSpawn(launch, expected, selector, identity), observed.observe);
			providerSpawn = (command, args, options) => {
				if (!fault || (streaming && !discovery)) return guarded(command, args, options);
				const filtered = { ...options.env };
				if (fault === "shape") command = process.execPath;
				else if (fault === "copied-args") args = [...args, "fixture"];
				else if (fault === "mutated-args") (args as string[]).push("fixture"); // Simulate mutation before the guard.
				else if (fault === "selector") delete filtered.GEMINI_HOME;
				else if (fault === "storage") delete filtered[storage];
				else if (fault === "storage-value") filtered[storage] = "true";
				else if (fault === "home") delete filtered.HOME;
				else if (fault === "identity") filtered.HOME = alternate;
				else filtered[fault] = "fixture";
				try { return guarded(command, args, { ...options, env: filtered }); }
				catch (error) { rejected = error instanceof CheckFailure; throw error; }
			};
			runtime = new AntigravityRuntime(factory);
			const models = projectModels(await runtime.discoverModels(MANAGED_AUTH_MARKER, AbortSignal.timeout(4_000)));
			const model = models.find(({ id }) => id === "gemini-test");
			discovery = model !== undefined;
			if (streaming && model) {
				const stream = createAntigravityProvider(runtime).provider.streamSimple!(model, { messages: [{ role: "user", content: "fixture", timestamp: 1 }] },
					{ apiKey: MANAGED_AUTH_MARKER, signal: AbortSignal.timeout(4_000) });
				for await (const _event of stream) { /* drain */ }
				rejected &&= (await stream.result()).stopReason === "error";
			}
		} catch { /* only the checked booleans may reach Vitest */ }
		finally {
			try { await runtime?.close(); closed = await observed.waitForDrain(); } catch { /* closure is asserted below */ }
			providerSpawn = undefined;
			try { if (tmp !== undefined) fs.rmSync(tmp, { recursive: true, force: true }); } catch { closed = false; }
		}
		const expectDiscovery = !fault || streaming;
		const launched = observed.children.length === 1 && observed.children[0]?.started === true;
		expect({ discovery, rejected, faultForwarded, closed, launched }).toEqual({
			discovery: expectDiscovery, rejected: !!fault, faultForwarded: false, closed: true, launched: expectDiscovery,
		});
	});
}
