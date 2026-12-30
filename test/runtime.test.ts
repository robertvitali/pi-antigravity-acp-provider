import { RequestError } from "@agentclientprotocol/sdk";
import type { SpawnOptions } from "node:child_process";
import type { AssistantMessage, Context, Message, Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

import { PiMcpBridge } from "../src/mcp/bridge.js";
import { promptTextBytes } from "../src/stream/budget.js";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import * as errors from "../src/acp/errors.js";
import { HeadlessOAuthRelay } from "../src/acp/headless-oauth.js";
import { AcpSessionStore } from "../src/acp/session-store.js";
import {
	AntigravityRuntime,
	MANAGED_AUTH_MARKER,
	type ManualGoogleLoginInteraction,
} from "../src/runtime.js";
import { isolateOfflineNetwork } from "./fixtures/offline-network.js";

let inspectRuntimeSpawn: ((command: string, args: readonly string[], options: SpawnOptions) => void) | undefined;
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const spawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
		inspectRuntimeSpawn?.(command, args, options);
		return actual.spawn(command, args, options);
	}) as typeof actual.spawn;
	return { ...actual, spawn, default: { ...actual, spawn } };
});

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = {
	id: "gemini-test",
	name: "Gemini Test",
	api: "antigravity-acp",
	provider: "antigravity-acp",
	baseUrl: "",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 8_192,
};

// In-process ACP harness: notifications are delivered synchronously under test control.
function budgetHarness(options: {
	store?: AcpSessionStore;
	load?: boolean;
	http?: boolean;
	onRestore?: (emit: (notification: any) => void) => void;
	onPrompt?: (emit: (notification: any) => void, count: number) => void;
} = {}) {
	let emit!: (notification: any) => void;
	let count = 0;
	const session = { sessionId: "fake-session", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }, models: { currentModelId: model.id, availableModels: [] } };
	const process = { alive: true, exited: new Promise(() => {}) };
	// Like the real connection, reports the dispatch before the agent can answer it.
	const prompt = vi.fn(async (_params: { prompt: any[] }, _signal?: AbortSignal, onDispatch?: () => void) => { onDispatch?.(); options.onPrompt?.(emit, ++count); return { stopReason: "end_turn" }; });
	const restore = vi.fn(async () => { options.onRestore?.(emit); return session; });
	const runtime = new AntigravityRuntime((params) => {
		emit = (notification) => { void params.handlers!.onUpdate!(notification); };
		return {
			process, prompt, initialize: async () => ({ authMethods: [{ id: "oauth-personal" }], agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true }, mcpCapabilities: { http: options.http === true }, sessionCapabilities: options.load ? {} : { resume: {} }, loadSession: true } }),
			newSession: async () => session, loadSession: restore, resumeSession: restore,
			setModel: async () => {}, close: async () => { process.alive = false; },
		} as unknown as AntigravityAcpConnection;
	}, "default", options.store);
	return { runtime, prompt, restore, emit: (notification: any) => emit(notification) };
}

function memoryBudgetStore(): AcpSessionStore {
	const values = new Map<string, any>();
	return { get: (id: string) => values.get(id), save: (value: any) => values.set(value.piSessionId, value), remove: (id: string) => values.delete(id) } as unknown as AcpSessionStore;
}

const budgetModel = { ...model, contextWindow: 150_000, maxTokens: 8_192 };
const smallBudgetModel = { ...model, contextWindow: 50_000, maxTokens: 1_000 };
const budgetText = (content: string, timestamp = 1): Message => ({ role: "user", content, timestamp });
const budgetImage = (timestamp: number): Message => ({ role: "user", content: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }], timestamp });
const budgetUsage = (size: number, used: number, sessionId = "fake-session") => ({ sessionId, update: { sessionUpdate: "usage_update", size, used } });
async function budgetTurn(harness: ReturnType<typeof budgetHarness>, messages: Message[], selected = budgetModel, tools?: Context["tools"]) {
	const writer = harness.runtime.stream(selected, { messages, ...(tools ? { tools } : {}) }, { sessionId: "pi-test" });
	for await (const event of writer.stream) { void event; }
	return writer.message;
}

describe("subscription launch policy in AntigravityRuntime", () => {
	isolateOfflineNetwork();
	const captureName = "PI_ANTIGRAVITY_OAUTH_CAPTURE_FILE";
	const noInteraction = {
		showAuthorizationUrl: () => { throw new Error("unexpected authorization URL"); },
		promptForCallback: async () => { throw new Error("unexpected callback request"); },
	};
	function withAmbient<T>(env: NodeJS.ProcessEnv, start: () => T): T {
		const previous = process.env;
		process.env = env;
		try { return start(); }
		finally { process.env = previous; }
	}

	it.each(["browser", "manual", "discovery"] as const)("R/P: %s admits only its own login settings", async (route) => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "acp-login-boundary-"));
		const ambient = {
			HOME: directory, GEMINI_HOME: path.join(directory, "gemini"), PATH: "/usr/bin:/bin",
			PI_ANTIGRAVITY_ACP_OAUTH_MODE: route, BROWSER: "/fixture-browser", [captureName]: "/spoofed-capture",
			DISPLAY: ":7", WAYLAND_DISPLAY: "fixture-display", XDG_RUNTIME_DIR: "/fixture-runtime",
			SSH_CONNECTION: "fixture", XAUTHORITY: "/fixture-xauth", UNRELATED_RELAY_INPUT: "fixture",
		};
		const runtime = new AntigravityRuntime(options => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }));
		let observed: { home: boolean; browser: boolean; gui: boolean; relay: boolean; unrelated: string[]; loginOnly: string[] } | undefined;
		let relayDirectory: string | undefined;
		inspectRuntimeSpawn = (command, args, { env = {} }) => {
			if (command !== process.execPath || args[0] !== fakeAgent) throw new Error("refusing non-fixture spawn");
			const browser = env.BROWSER;
			if (browser && browser !== ambient.BROWSER) relayDirectory = path.dirname(browser);
			observed = {
				home: env.HOME === ambient.HOME && (route === "discovery" || env.GEMINI_HOME === ambient.GEMINI_HOME),
				browser: browser === ambient.BROWSER,
				gui: (["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"] as const).every(name => env[name] === ambient[name]),
				relay: !!relayDirectory && !!browser && !!env[captureName] && env[captureName] !== ambient[captureName] &&
					path.dirname(env[captureName]) === relayDirectory && env.PATH === `${relayDirectory}${path.delimiter}${ambient.PATH}` &&
					fs.existsSync(browser) && fs.existsSync(path.join(relayDirectory, "xdg-open")),
				unrelated: ["PI_ANTIGRAVITY_ACP_OAUTH_MODE", "SSH_CONNECTION", "XAUTHORITY", "UNRELATED_RELAY_INPUT"].filter(name => Object.hasOwn(env, name)),
				loginOnly: ["GEMINI_HOME", "BROWSER", captureName, "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"].filter(name => Object.hasOwn(env, name)),
			};
		};
		try {
			await withAmbient(ambient, () => route === "discovery"
				? runtime.discoverModels(MANAGED_AUTH_MARKER)
				: runtime.loginGoogle(undefined, undefined, noInteraction));
			expect(observed?.home).toBe(true);
			expect(observed?.browser).toBe(route === "browser");
			expect(observed?.gui).toBe(route === "browser");
			expect(observed?.relay).toBe(route === "manual");
			if (route === "manual") expect(relayDirectory !== undefined && !fs.existsSync(relayDirectory), "relay disposed").toBe(true);
			expect(observed?.loginOnly).toEqual(route === "browser"
				? ["GEMINI_HOME", "BROWSER", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"]
				: route === "manual" ? ["GEMINI_HOME", "BROWSER", captureName] : []);
			expect(observed?.unrelated).toEqual([]);
		} finally { inspectRuntimeSpawn = undefined; await runtime.close(); fs.rmSync(directory, { recursive: true, force: true }); }
	});

	it.each(["P: supplied constructor error", "R: genuine proxy refusal"] as const)("%s reaches discovery and one stream", async (label) => {
		const supplied = label.startsWith("P:");
		const marker = new Error("fixture construction failure");
		let spawnCount = 0;
		inspectRuntimeSpawn = () => { spawnCount++; throw new Error("fixture spawn boundary"); };
		const prompt = vi.spyOn(AntigravityAcpConnection.prototype, "prompt");
		const runtime = new AntigravityRuntime(options => {
			if (supplied) throw marker;
			return new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent], env: { HTTPS_PROXY: "http://name@proxy.example" } });
		});
		try {
			const discoveryError: unknown = await runtime.discoverModels(MANAGED_AUTH_MARKER).catch((error: unknown) => error);
			const writer = runtime.stream(model, { messages: [budgetText("fixture")] }, { sessionId: "proxy-policy", apiKey: MANAGED_AUTH_MARKER });
			const events: string[] = [];
			for await (const event of writer.stream) events.push(event.type);
			expect(events.filter(type => type === "done" || type === "error")).toEqual(["error"]);
			expect(events.at(-1)).toBe("error");
			expect(prompt.mock.calls.length).toBe(0);
			expect((await runtime.snapshot()).bindings).toBe(0);
			expect(spawnCount).toBe(0);
			if (supplied) expect(discoveryError === marker).toBe(true);
			else {
				expect(discoveryError instanceof errors.AntigravityAcpError && discoveryError.code === "spawn", "discovery spawn error").toBe(true);
				expect(discoveryError instanceof Error && !("cause" in discoveryError) && discoveryError.message === errors.ANTIGRAVITY_PROXY_REFUSAL_MESSAGE, "undecorated refusal").toBe(true);
			}
			expect(writer.message.errorMessage === (supplied ? marker.message : errors.ANTIGRAVITY_PROXY_REFUSAL_MESSAGE), "stream message preserved").toBe(true);
		} finally { inspectRuntimeSpawn = undefined; prompt.mockRestore(); await runtime.close(); }
	});

	it.each([false, true])("R: disposes the manual relay on synchronous refusal (disposal also throws: %s)", async (disposeThrows) => {
		let relayDirectory: string | undefined;
		let refused: unknown;
		let spawnCount = 0;
		inspectRuntimeSpawn = () => { spawnCount++; throw new Error("fixture spawn boundary"); };
		const dispose = HeadlessOAuthRelay.prototype.dispose;
		const disposal = vi.spyOn(HeadlessOAuthRelay.prototype, "dispose").mockImplementation(function (this: HeadlessOAuthRelay) {
			dispose.call(this);
			if (disposeThrows) throw new Error("fixture disposal failure");
		});
		const runtime = new AntigravityRuntime(options => {
			relayDirectory = options.env?.BROWSER ? path.dirname(options.env.BROWSER) : undefined;
			try {
				return new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] });
			} catch (error) { refused = error; throw error; }
		});
		try {
			const error = await withAmbient({ PI_ANTIGRAVITY_ACP_OAUTH_MODE: "manual", HTTPS_PROXY: "http://name@proxy.example" },
				() => runtime.loginGoogle(undefined, undefined, noInteraction)).catch((cause: unknown) => cause);
			expect(disposal.mock.calls.length).toBe(1);
			expect(relayDirectory !== undefined && !fs.existsSync(relayDirectory), "relay disposed").toBe(true);
			expect(spawnCount).toBe(0);
			expect(error instanceof errors.AntigravityAcpError && error.code === "spawn" && error === refused, "original refusal").toBe(true);
			expect(error instanceof Error && !("cause" in error) && error.message === errors.ANTIGRAVITY_PROXY_REFUSAL_MESSAGE, "exact refusal").toBe(true);
		} finally {
			inspectRuntimeSpawn = undefined; disposal.mockRestore(); await runtime.close();
			// Clean the fixture's own relay on the old code, which never calls dispose here.
			if (relayDirectory && path.dirname(relayDirectory) === os.tmpdir() && path.basename(relayDirectory).startsWith("pi-antigravity-oauth-")) {
				fs.rmSync(relayDirectory, { recursive: true, force: true });
			}
		}
	});

	it.each([false, true])("P/R: closes the completed login connection even if relay disposal throws (%s)", async (disposeThrows) => {
		const dispose = HeadlessOAuthRelay.prototype.dispose;
		const disposal = vi.spyOn(HeadlessOAuthRelay.prototype, "dispose").mockImplementation(function (this: HeadlessOAuthRelay) {
			dispose.call(this);
			if (disposeThrows) throw new Error("fixture disposal failure");
		});
		const close = vi.fn(async () => {});
		const newSession = vi.fn(async () => {});
		const runtime = new AntigravityRuntime(() => ({
			initialize: async () => ({ authMethods: [{ id: "oauth-personal" }] }), authenticate: async () => {}, newSession, close,
		} as unknown as AntigravityAcpConnection));
		try {
			const error = await withAmbient({ PI_ANTIGRAVITY_ACP_OAUTH_MODE: "manual" },
				() => runtime.loginGoogle(undefined, undefined, noInteraction)).catch((cause: unknown) => cause);
			if (!disposeThrows) expect(error === undefined, "normal login succeeds").toBe(true);
			expect(newSession.mock.calls.length).toBe(1);
			expect(disposal.mock.calls.length).toBe(1);
			expect(close.mock.calls.length).toBe(1);
		} finally { disposal.mockRestore(); await runtime.close(); }
	});

	it.each([
		["initialization", "disposal"], ["authentication", "disposal"], ["callback", "disposal"],
		["session creation", "disposal"], ["session creation", "close"],
		["successful sign-in", "disposal"], ["successful sign-in", "close"],
	] as const)("reports the right error after %s when %s fails", async (stage, cleanup) => {
		const primary = new Error("fixture sign-in failure");
		const cleanupError = new Error("fixture cleanup failure");
		const pending = new Promise<never>(() => {});
		const wait = vi.spyOn(HeadlessOAuthRelay.prototype, "waitForAuthorization").mockImplementation(() => pending);
		const forward = vi.spyOn(HeadlessOAuthRelay.prototype, "forwardCallback").mockRejectedValue(primary);
		const dispose = HeadlessOAuthRelay.prototype.dispose;
		const disposal = vi.spyOn(HeadlessOAuthRelay.prototype, "dispose").mockImplementation(function (this: HeadlessOAuthRelay) {
			dispose.call(this);
			if (cleanup === "disposal") throw cleanupError;
		});
		const close = vi.fn(async () => { if (cleanup === "close") throw cleanupError; });
		const runtime = new AntigravityRuntime(() => ({
			initialize: async () => {
				if (stage === "initialization") throw primary;
				return { authMethods: [{ id: "oauth-personal" }] };
			},
			authenticate: async () => {
				if (stage === "authentication") throw primary;
				if (stage === "callback") return pending;
			},
			newSession: async () => { if (stage === "session creation") throw primary; },
			close,
		} as unknown as AntigravityAcpConnection));
		let interaction: ManualGoogleLoginInteraction = noInteraction;
		if (stage === "callback") {
			const redirectUrl = new URL("http://127.0.0.1:1/callback");
			wait.mockResolvedValue({ url: "https://example.test/authorize", redirectUrl, state: "fixture" });
			interaction = { showAuthorizationUrl: () => {}, promptForCallback: async () => redirectUrl.href };
		}
		try {
			const error: unknown = await withAmbient({ SSH_TTY: "fixture" },
				() => runtime.loginGoogle(undefined, undefined, interaction)).catch((cause: unknown) => cause);
			expect(disposal).toHaveBeenCalledTimes(1);
			expect(close).toHaveBeenCalledTimes(1);
			if (stage === "callback") expect(forward).toHaveBeenCalledTimes(1);
			expect(error).toBe(stage === "successful sign-in" ? cleanupError : primary);
		} finally { wait.mockRestore(); forward.mockRestore(); disposal.mockRestore(); await runtime.close(); }
	});
});

describe("AntigravityRuntime", () => {
	isolateOfflineNetwork();

	it.each([false, true])("reserves only tool descriptors actually advertised (HTTP: %s)", async (http) => {
		const start = vi.spyOn(PiMcpBridge.prototype, "start").mockImplementation(async function (this: PiMcpBridge) {
			return this.empty ? undefined : { type: "http", name: "pi-bridge", url: "http://127.0.0.1:1/mcp", headers: [] };
		});
		const h = budgetHarness({ http });
		try {
			const tools = [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }, { examples: ["x".repeat(40_000)] }) }];
			expect((await budgetTurn(h, [budgetText("hi")], smallBudgetModel, tools)).errorMessage).toBeUndefined();
			expect(h.prompt).toHaveBeenCalledTimes(1);
		} finally { await h.runtime.close(); start.mockRestore(); }
	});
	it("reserves retained tool descriptions but not unsupported schemas", async () => {
		const start = vi.spyOn(PiMcpBridge.prototype, "start").mockImplementation(async function (this: PiMcpBridge) {
			return this.empty ? undefined : { type: "http", name: "pi-bridge", url: "http://127.0.0.1:1/mcp", headers: [] };
		});
		const large = budgetHarness({ http: true }), unsupported = budgetHarness({ http: true });
		try {
			expect((await budgetTurn(large, [budgetText("hi")], smallBudgetModel, [{ name: "echo", description: "y".repeat(40_000), parameters: Type.Object({}) }])).errorMessage).toMatch(/budget/u);
			expect((await budgetTurn(unsupported, [budgetText("hi")], smallBudgetModel, [{ name: "echo", description: "Echo", parameters: Type.String({ examples: ["x".repeat(40_000)] }) }])).errorMessage).toBeUndefined();
		} finally { await large.runtime.close(); await unsupported.runtime.close(); start.mockRestore(); }
	});
	it("charges previously sent images only to the model budget", async () => {
		const h = budgetHarness();
		try {
			const opening = [budgetImage(1)], reply = await budgetTurn(h, opening, smallBudgetModel);
			expect(reply.errorMessage).toBeUndefined();
			expect((await budgetTurn(h, [...opening, reply, budgetImage(2)], smallBudgetModel)).errorMessage).toMatch(/budget/u);
			expect(h.prompt).toHaveBeenCalledTimes(1);
		} finally { await h.runtime.close(); }
	});
	it("charges an image delivered in an MCP tool result", async () => {
		const h = budgetHarness();
		try {
			// Resolve the same pending call used by the bridge, then check the next-turn admission.
			const opening = [budgetText("hi")], reply = await budgetTurn(h, opening, smallBudgetModel);
			const runtime = h.runtime as any;
			const binding = await [...runtime.bindings.values()][0] as any;
			const pending = { phase: "detached", tools: new Map(), shown: [] };
			binding.prompt = pending;
			const result = runtime.requestPiTool(binding, { id: "call", name: "echo", arguments: {} });
			pending.tools.get("call").resolve({ content: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }] });
			await result;
			binding.prompt = undefined;
			expect((await budgetTurn(h, [...opening, reply, budgetImage(2)], smallBudgetModel)).errorMessage).toMatch(/budget/u);
			expect(h.prompt).toHaveBeenCalledTimes(1);
		} finally { await h.runtime.close(); }
	});
	it.each(["thinking", "image"])("counts resident restore %s without rendering history", async (kind) => {
		const store = memoryBudgetStore();
		const first = budgetHarness({ store, onPrompt: (emit) => { if (kind === "thinking") emit({ sessionId: "fake-session", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "x".repeat(30_000) } } }); } });
		const restored = budgetHarness({ store });
		try {
			const opening = [kind === "image" ? budgetImage(1) : budgetText("hello")];
			const reply = await budgetTurn(first, opening, smallBudgetModel);
			await first.runtime.close();
			const result = await budgetTurn(restored, [...opening, reply, kind === "image" ? budgetImage(2) : budgetText("z".repeat(5_000), 2)], smallBudgetModel);
			expect(result.errorMessage).toMatch(/budget/u);
			expect(result.content).toEqual([]);
			expect(restored.prompt).not.toHaveBeenCalled();
		} finally { await first.runtime.close(); await restored.runtime.close(); }
	});
	it("does not charge before the final ownership guard", async () => {
		const h = budgetHarness();
		try {
			let guard = 0;
			const writer = h.runtime.stream(budgetModel, { messages: [budgetText("a".repeat(170_000))] }, { sessionId: "pi-test", ownedAssertLive: () => { if (++guard === 6) throw new Error("no dispatch"); } });
			for await (const event of writer.stream) { void event; }
			expect(writer.message.errorMessage).toContain("no dispatch");
			expect(h.prompt).not.toHaveBeenCalled();
			expect((await budgetTurn(h, [budgetText("b".repeat(100_000))])).errorMessage).toBeUndefined();
		} finally { await h.runtime.close(); }
	});
	it.each(["ambiguous", "new report"])("keeps accounting on rejection with %s", async (kind) => {
		const h = budgetHarness({ onPrompt: (emit, count) => {
			if (count !== 1) return;
			if (kind === "new report") {
				// The retry fits the report alone; only the thinking received after it makes the retry too large.
				emit(budgetUsage(150_000, 50_000));
				emit({ sessionId: "fake-session", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "x".repeat(25_000) } } });
				throw RequestError.invalidParams();
			}
			throw new Error("invalid params");
		} });
		try {
			expect((await budgetTurn(h, [budgetText("a".repeat(170_000))])).errorMessage).toBeDefined();
			expect((await budgetTurn(h, [budgetText("b".repeat(100_000))])).errorMessage).toMatch(/budget/u);
			expect(h.prompt).toHaveBeenCalledTimes(1);
		} finally { await h.runtime.close(); }
	});
	it("does not charge a definitive invalid-params rejection", async () => {
		const h = budgetHarness({ onPrompt: (_emit, count) => { if (count === 1) throw RequestError.invalidParams(); } });
		try {
			expect((await budgetTurn(h, [budgetText("a".repeat(170_000))])).errorMessage).toBeDefined();
			expect((await budgetTurn(h, [budgetText("b".repeat(100_000))])).errorMessage).toBeUndefined();
			expect(h.prompt).toHaveBeenCalledTimes(2);
		} finally { await h.runtime.close(); }
	});
	it.each([false, true])("restores truncated history without charging omitted Pi bytes (load: %s)", async (load) => {
		const store = memoryBudgetStore(), first = budgetHarness({ store }), restored = budgetHarness({ store, load });
		try {
			const opening = [budgetText("x".repeat(300_000)), budgetText("open", 2)];
			const reply = await budgetTurn(first, opening);
			expect(reply.errorMessage).toBeUndefined();
			expect(promptTextBytes(first.prompt.mock.calls[0]![0].prompt)).toBeLessThanOrEqual(176_000);
			expect(promptTextBytes(first.prompt.mock.calls[0]![0].prompt)).toBeGreaterThan(170_000);
			await first.runtime.close();
			const result = await budgetTurn(restored, [...opening, reply, budgetText("x", 3)]);
			expect(restored.restore).toHaveBeenCalledTimes(1);
			expect(result.errorMessage).toBeUndefined();
		} finally { await first.runtime.close(); await restored.runtime.close(); }
	});
	it("does not treat an opaque restore as empty", async () => {
		const store = memoryBudgetStore(), first = budgetHarness({ store }), restored = budgetHarness({ store });
		try {
			const opening = [budgetText("x".repeat(300_000)), budgetText("open", 2)];
			const reply = await budgetTurn(first, opening);
			await first.runtime.close();
			const result = await budgetTurn(restored, [...opening, reply, budgetText("y".repeat(50_000), 3)]);
			expect(result.errorMessage).toMatch(/budget/u);
			expect(restored.prompt).not.toHaveBeenCalled();
		} finally { await first.runtime.close(); await restored.runtime.close(); }
	});
	it.each([false, true])("uses current-session usage during restore (load: %s)", async (load) => {
		const store = memoryBudgetStore(), first = budgetHarness({ store });
		const restored = budgetHarness({ store, load, onRestore: (emit) => emit(budgetUsage(150_000, 1_000)) });
		try {
			const opening = [budgetText("x".repeat(300_000)), budgetText("open", 2)];
			const reply = await budgetTurn(first, opening);
			await first.runtime.close();
			const result = await budgetTurn(restored, [...opening, reply, budgetText("y".repeat(50_000), 3)]);
			expect(result.errorMessage).toBeUndefined();
			expect(restored.prompt).toHaveBeenCalledTimes(1);
		} finally { await first.runtime.close(); await restored.runtime.close(); }
	});
	it("uses current-session usage after settling and ignores another session", async () => {
		const h = budgetHarness();
		try {
			const opening = [budgetText("x".repeat(170_000))], reply = await budgetTurn(h, opening);
			h.emit(budgetUsage(150_000, 1_000, "other"));
			expect((await budgetTurn(h, [...opening, reply, budgetText("y".repeat(100_000), 2)])).errorMessage).toMatch(/budget/u);
			h.emit(budgetUsage(150_000, 1_000));
			expect((await budgetTurn(h, [...opening, reply, budgetText("y".repeat(100_000), 2)])).errorMessage).toBeUndefined();
			expect(h.prompt).toHaveBeenCalledTimes(2);
		} finally { await h.runtime.close(); }
	});
	it("retains a prior image under the text estimate cap on a silent restore", async () => {
		const store = memoryBudgetStore(), first = budgetHarness({ store }), restored = budgetHarness({ store });
		try {
			const opening: Message = { role: "user", content: [{ type: "text", text: "x".repeat(15_000) }, { type: "image", mimeType: "image/png", data: "aGVsbG8=" }], timestamp: 1 };
			const reply = await budgetTurn(first, [opening], smallBudgetModel);
			expect(reply.errorMessage).toBeUndefined();
			await first.runtime.close();
			expect((await budgetTurn(restored, [opening, reply, budgetImage(2)], smallBudgetModel)).errorMessage).toMatch(/budget/u);
			expect(restored.prompt).not.toHaveBeenCalled();
			// The headroom still lets a small request through.
			expect((await budgetTurn(restored, [opening, reply, budgetText("ok", 2)], smallBudgetModel)).errorMessage).toBeUndefined();
			expect(restored.prompt).toHaveBeenCalledTimes(1);
		} finally { await first.runtime.close(); await restored.runtime.close(); }
	});
	it("lets an idle report supersede the estimate of a restored session not yet prompted", async () => {
		const store = memoryBudgetStore(), first = budgetHarness({ store }), restored = budgetHarness({ store });
		try {
			const opening = budgetText("p".repeat(170_000)), reply = await budgetTurn(first, [opening]);
			await first.runtime.close();
			const messages = [opening, reply, budgetText("b".repeat(100_000), 2)];
			const lost = restored.runtime.stream(budgetModel, { messages }, { sessionId: "pi-test", ownedAssertLive: () => { if (restored.restore.mock.calls.length > 0) throw new Error("caller gone"); } });
			for await (const event of lost.stream) { void event; }
			expect(lost.message.errorMessage).toContain("caller gone");
			expect(restored.prompt).not.toHaveBeenCalled();
			restored.emit(budgetUsage(150_000, 1_000));
			expect((await budgetTurn(restored, messages)).errorMessage).toBeUndefined();
			expect(restored.restore).toHaveBeenCalledTimes(1);
			expect(restored.prompt).toHaveBeenCalledTimes(1);
		} finally { await first.runtime.close(); await restored.runtime.close(); }
	});
	it("charges a prompt when its frame is written, not when it is queued behind another", async () => {
		let entered!: () => void, invoked!: () => void, release!: () => void;
		const held = new Promise<void>((resolve) => { entered = resolve; });
		const queued = new Promise<void>((resolve) => { invoked = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		let connection!: AntigravityAcpConnection, emit!: (notification: any) => void;
		let written = 0, holding = false;
		const runtime = new AntigravityRuntime((options) => {
			emit = (notification) => { void options.handlers!.onUpdate!(notification); };
			connection = new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, "report-bytes"] });
			// The real SDK write queue, with the frame ahead of the prompt held at the process pipe.
			const output = connection.process.output, getWriter = output.getWriter.bind(output), send = connection.prompt.bind(connection);
			vi.spyOn(output, "getWriter").mockImplementation(() => {
				const writer = getWriter(), write = writer.write.bind(writer);
				vi.spyOn(writer, "write").mockImplementation(async (bytes) => {
					const { method } = JSON.parse(Buffer.from(bytes!).toString());
					if (method === "session/cancel") { entered(); await gate; }
					if (method === "session/prompt") written += 1;
					return write(bytes);
				});
				return writer;
			});
			vi.spyOn(connection, "prompt").mockImplementation((...args) => { const pending = send(...args); if (holding) invoked(); return pending; });
			return connection;
		});
		const turn = (messages: Message[]) => budgetTurn({ runtime } as ReturnType<typeof budgetHarness>, messages, { ...model, maxTokens: 65_536 });
		try {
			const first = budgetText("hi"), reply = await turn([first]);
			expect(reply.errorMessage).toBeUndefined();
			holding = true;
			const ahead = connection.cancel("fake-session");
			await held;
			const large = budgetText("x".repeat(170_000), 2), pending = turn([first, reply, large]);
			await queued;
			expect(written).toBe(1);
			emit(budgetUsage(1_000_000, 792_656));
			release();
			await ahead;
			const second = await pending;
			expect(second.content).toEqual([{ type: "text", text: "Bytes: 170000" }]);
			expect((await turn([first, reply, large, second, budgetText("y".repeat(100_000), 3)])).errorMessage).toMatch(/budget/u);
			expect(written).toBe(2);
		} finally { release(); await runtime.close(); }
	});
	it("charges a prompt after the connection's identity check, not before it", async () => {
		let entered!: () => void, release!: () => void;
		const waiting = new Promise<void>((resolve) => { entered = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		let emit!: (notification: any) => void, sending = false;
		const runtime = new AntigravityRuntime((options) => {
			emit = (notification) => { void options.handlers!.onUpdate!(notification); };
			const connection = new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, "report-bytes"], expectedIdentity: { name: "fake-gemini", version: "1.0.0" } });
			const initialize = connection.initialize.bind(connection), send = connection.prompt.bind(connection);
			vi.spyOn(connection, "initialize").mockImplementation(async (signal) => { if (sending) { entered(); await gate; } return initialize(signal); });
			vi.spyOn(connection, "prompt").mockImplementation((...args) => { sending = true; return send(...args).finally(() => { sending = false; }); });
			return connection;
		});
		const turn = (messages: Message[]) => budgetTurn({ runtime } as ReturnType<typeof budgetHarness>, messages);
		try {
			const opening = budgetText("x".repeat(170_000)), first = turn([opening]);
			await waiting;
			emit(budgetUsage(150_000, 1_000));
			release();
			const reply = await first;
			expect(reply.content).toEqual([{ type: "text", text: "Bytes: 170000" }]);
			expect((await turn([opening, reply, budgetText("y".repeat(100_000), 2)])).errorMessage).toMatch(/budget/u);
		} finally { release(); await runtime.close(); }
	});
	it.each([false, true])("reports bounded omission notices without tool text (supported tool: %s)", async (supported) => {
		let servers: unknown;
		const runtime = new AntigravityRuntime((options) => {
			const connection = new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] });
			const newSession = connection.newSession.bind(connection);
			vi.spyOn(connection, "newSession").mockImplementation(async (...args) => {
				servers = args[2];
				return newSession(...args);
			});
			return connection;
		});
		try {
			const writer = runtime.stream(model, {
				tools: [
					{ name: "secret-tool-name", description: "secret-description", parameters: Type.String() },
					...(supported ? [{ name: "echo", description: "Echo", parameters: Type.Object({}) }] : []),
				],
				messages: [{ role: "user", content: "hello", timestamp: 1 }],
			}, { sessionId: "omissions" });
			for await (const event of writer.stream) { void event; }
			expect(writer.message.errorMessage).toBeUndefined();
			const snapshot = await runtime.snapshot();
			expect(snapshot.processes[0]?.toolOmissionNotices).toBe(1);
			expect(JSON.stringify(snapshot)).not.toContain("secret-");
			expect(servers).toHaveLength(supported ? 1 : 0);
			expect((await runtime.snapshot()).processes[0]?.toolOmissionNotices).toBe(1);
		} finally { await runtime.close(); }
	});
	it("selects personal OAuth by exact ID when business login is advertised first", async () => {
		const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({
			...options, command: process.execPath, args: [fakeAgent, "business-first"],
		}));
		try { await expect(runtime.loginGoogle()).resolves.toBeUndefined(); }
		finally { await runtime.close(); }
	});
	it("does not prompt when closed during session creation", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		let ready!: () => void;
		const created = new Promise<void>((resolve) => { ready = resolve; });
		let connection!: AntigravityAcpConnection;
		let bridgeUrl: string | undefined;
		const runtime = new AntigravityRuntime((options) => {
			connection = new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] });
			const newSession = connection.newSession.bind(connection);
			vi.spyOn(connection, "newSession").mockImplementation(async (...args) => {
				const session = await newSession(...args);
				const server = args[2]?.[0];
				if (server && "url" in server) bridgeUrl = server.url;
				ready();
				await gate;
				return session;
			});
			vi.spyOn(connection, "prompt");
			return connection;
		});
		const writer = runtime.stream(model, {
			tools: [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }],
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		}, { sessionId: "closing" });
		await created;
		const closing = runtime.close();
		release();
		await closing;
		for await (const event of writer.stream) { void event; }
		expect(connection.prompt).not.toHaveBeenCalled();
		expect(connection.process.alive).toBe(false);
		expect((await runtime.snapshot()).bindings).toBe(0);
		expect(bridgeUrl).toBeDefined();
		await expect(fetch(bridgeUrl!)).rejects.toThrow();
	});
	it.each(["orphan-tool"])("retires orphaned tool timers when their ACP prompt settles: %s", async (scenario) => {
		const timers: ReturnType<typeof setTimeout>[] = [];
		let admitted!: () => void;
		const admission = new Promise<void>((resolve) => { admitted = resolve; });
		const originalSetTimeout = globalThis.setTimeout;
		const setTimer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args: Parameters<typeof setTimeout>) => {
			const timer = originalSetTimeout(...args);
			if (args[1] === 300_000) { timers.push(timer); admitted(); }
			return timer;
		}) as typeof setTimeout);
		const clearTimer = vi.spyOn(globalThis, "clearTimeout");
		let connection!: AntigravityAcpConnection;
		const runtime = new AntigravityRuntime((options) => (connection = new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, scenario] })));
		try {
			const writer = runtime.stream(model, {
				tools: [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }],
				messages: [{ role: "user", content: scenario === "orphan-tool" ? "use bridge" : "permission", timestamp: 1 }],
			}, { sessionId: "orphan" });
			const draining = (async () => { for await (const event of writer.stream) { void event; } })();
			await admission;
			connection.process.child.kill("SIGUSR1");
			await draining;
			const allCleared = () => timers.every((timer) => clearTimer.mock.calls.some(([cleared]) => cleared === timer));
			expect(timers.length).toBeGreaterThan(0);
			// The agent ends its prompt while the call is outstanding; the call must not outlive it.
			for (let waited = 0; !allCleared() && waited < 2_000; waited += 10) {
				await new Promise((resolve) => originalSetTimeout(resolve, 10));
			}
			expect(allCleared()).toBe(true);
			expect(connection.process.alive).toBe(true);
			expect((await runtime.snapshot()).bindings).toBe(1);
		} finally { await runtime.close(); setTimer.mockRestore(); clearTimer.mockRestore(); }
	});
	it("rejects API keys even when reusing an existing session", async () => {
		const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }));
		try {
			const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };
			const first = runtime.stream(model, context, { sessionId: "auth-reuse" });
			for await (const event of first.stream) { void event; }
			const next = runtime.stream(model, context, { sessionId: "auth-reuse", apiKey: "paid-key" });
			for await (const event of next.stream) { void event; }
			expect(next.message.errorMessage).toContain("subscription OAuth");
		} finally { await runtime.close(); }
	});
	it("requires the personal OAuth method without initiating login", async () => {
		const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, "no-personal-oauth"] }));
		try { await expect(runtime.discoverModels(MANAGED_AUTH_MARKER)).rejects.toThrow("personal OAuth"); }
		finally { await runtime.close(); }
	});
	it("rejects API-key verification before starting a process", async () => {
		let spawned = false;
		const runtime = new AntigravityRuntime(() => { spawned = true; throw new Error("must not spawn"); });
		await expect(runtime.verifyApiKey("paid-key")).rejects.toThrow("subscription OAuth");
		expect(spawned).toBe(false);
	});
	it("rejects API-key streaming and discovery", async () => {
		const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }));
		try {
			await expect(runtime.discoverModels("paid-key")).rejects.toThrow("subscription OAuth");
			const writer = runtime.stream(model, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }, { apiKey: "paid-key" });
			for await (const event of writer.stream) { void event; }
			expect(writer.message.errorMessage).toContain("subscription OAuth");
		} finally { await runtime.close(); }
	});
	it("rejects mode changes that an active session did not advertise", async () => {
		const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, "default-mode-only"] }));
		try {
			const writer = runtime.stream(model, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }, { sessionId: "mode-test" });
			for await (const event of writer.stream) { void event; }
			await expect(runtime.setPermissionMode("yolo")).rejects.toThrow("mode yolo");
			expect((await runtime.snapshot()).permissionMode).toBe("default");
		} finally { await runtime.close(); }
	});
	it("rejects native permissions without offering a Pi approval", async () => {
		const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }));
		try {
			const writer = runtime.stream(model, { messages: [{ role: "user", content: "permission", timestamp: 1 }] });
			const events = [];
			for await (const event of writer.stream) events.push(event);
			expect(events.some((event) => event.type === "toolcall_start")).toBe(false);
			expect(writer.message.content).toEqual([{ type: "text", text: "Decision: cancelled" }]);
		} finally { await runtime.close(); }
	});
	it("fails closed and cleans up when the requested mode is unavailable", async () => {
		let connection: AntigravityAcpConnection | undefined;
		const runtime = new AntigravityRuntime((options) => (connection = new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, "missing-mode"] })));
		try {
			const writer = runtime.stream(model, { messages: [{ role: "user", content: "hello", timestamp: 1 }] });
			const events = [];
			for await (const event of writer.stream) events.push(event);
			expect(events.at(-1)?.type).toBe("error");
			expect(writer.message.errorMessage).toContain("mode default");
			expect(connection?.process.alive).toBe(false);
		} finally { await runtime.close(); }
	});
	it("recognizes Gemini CLI's advertised Google login method", async () => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
		);
		try {
			await expect(runtime.loginGoogle()).resolves.toBeUndefined();
		} finally {
			await runtime.close();
		}
	});

	// P: existing fake loopback callback, including the actual capture helper.
	it("relays Google login through Pi on a headless host", async () => {
		const previousMode = process.env.PI_ANTIGRAVITY_ACP_OAUTH_MODE;
		process.env.PI_ANTIGRAVITY_ACP_OAUTH_MODE = "manual";
		const runtime = new AntigravityRuntime(
			(options) =>
				new AntigravityAcpConnection({
					...options,
					command: process.execPath,
					args: [fakeAgent, "headless-auth"],
				}),
		);
		let shownUrl: string | undefined;
		try {
			await runtime.loginGoogle(undefined, undefined, {
				showAuthorizationUrl(url) {
					shownUrl = url;
				},
				promptForCallback: async () => {
					if (!shownUrl) throw new Error("authorization URL was not shown");
					const authorization = new URL(shownUrl);
					const redirect = authorization.searchParams.get("redirect_uri");
					const state = authorization.searchParams.get("state");
					if (!redirect || !state) throw new Error("authorization URL is incomplete");
					return `${redirect}?state=${encodeURIComponent(state)}&code=fake-code`;
				},
			});
			expect(shownUrl).toMatch(/^https:\/\/accounts\.google\.com\//u);
		} finally {
			await runtime.close();
			if (previousMode === undefined) delete process.env.PI_ANTIGRAVITY_ACP_OAUTH_MODE;
			else process.env.PI_ANTIGRAVITY_ACP_OAUTH_MODE = previousMode;
		}
	});

	// P: existing cached login completes with no user interaction.
	it("does not prompt when headless login reuses cached authentication", async () => {
		const previousMode = process.env.PI_ANTIGRAVITY_ACP_OAUTH_MODE;
		process.env.PI_ANTIGRAVITY_ACP_OAUTH_MODE = "manual";
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
		);
		const progress: string[] = [];
		try {
			await runtime.loginGoogle(undefined, (message) => progress.push(message), {
				showAuthorizationUrl() {
					throw new Error("cached authentication unexpectedly showed a URL");
				},
				promptForCallback: async () => {
					throw new Error("cached authentication unexpectedly prompted");
				},
			});
			expect(progress).toContain("Antigravity reused the saved Google login.");
		} finally {
			await runtime.close();
			if (previousMode === undefined) delete process.env.PI_ANTIGRAVITY_ACP_OAUTH_MODE;
			else process.env.PI_ANTIGRAVITY_ACP_OAUTH_MODE = previousMode;
		}
	});

	it("maps a complete ACP turn into balanced Pi events", async () => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
		);
		try {
			const context: Context = {
				systemPrompt: "Be useful",
				messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
			};
			const writer = runtime.stream(model, context, { sessionId: "pi-session", apiKey: MANAGED_AUTH_MARKER });
			const events = [];
			for await (const event of writer.stream) events.push(event);
			expect(events.map((event) => event.type)).toEqual([
				"start",
				"thinking_start",
				"thinking_delta",
				"thinking_end",
				"text_start",
				"text_delta",
				"text_end",
				"done",
			]);
			const done = events.at(-1);
			expect(done).toMatchObject({
				type: "done",
				message: { usage: { input: 7, output: 3, totalTokens: 10 }, rawStopReason: "end_turn" },
			});
			const snapshot = await runtime.snapshot();
			expect(snapshot.bindings).toBe(1);
			expect(snapshot.permissionMode).toBe("default");
			expect(snapshot.processes[0]).toMatchObject({ modelId: "gemini-test", alive: true });
			await runtime.setPermissionMode("default");
			expect((await runtime.snapshot()).permissionMode).toBe("default");
			if (done?.type !== "done") throw new Error("missing first turn");
			const switchedModel = { ...model, id: "auto", name: "Auto" };
			const second = runtime.stream(
				switchedModel,
				{
					messages: [
						...context.messages,
						done.message,
						{ role: "user", content: "second turn", timestamp: Date.now() },
					],
				},
				{ sessionId: "pi-session", apiKey: MANAGED_AUTH_MARKER },
			);
			for await (const _event of second.stream) void _event;
			const switched = await runtime.snapshot();
			expect(switched.processes[0]).toMatchObject({
				generation: snapshot.processes[0]?.generation,
				modelId: "auto",
			});
		} finally {
			await runtime.close();
		}
	});

	it("restores a persisted ACP session across runtime restarts", async () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-runtime-session-"));
		const store = new AcpSessionStore(path.join(directory, "sessions.json"));
		const factory = (options: ConstructorParameters<typeof AntigravityAcpConnection>[0]) =>
			new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] });
		const firstRuntime = new AntigravityRuntime(factory, "yolo", store);
		try {
			const firstContext: Context = {
				messages: [{ role: "user", content: "first", timestamp: 1 }],
			};
			const first = firstRuntime.stream(model, firstContext, { sessionId: "persisted", apiKey: MANAGED_AUTH_MARKER });
			const firstEvents = [];
			for await (const event of first.stream) firstEvents.push(event);
			const done = firstEvents.at(-1);
			if (done?.type !== "done") throw new Error("first turn did not complete");
			await firstRuntime.close();

			const secondRuntime = new AntigravityRuntime(factory, "yolo", store);
			try {
				const second = secondRuntime.stream(
					model,
					{
						messages: [
							...firstContext.messages,
							done.message,
							{ role: "user", content: "second", timestamp: 2 },
						],
					},
					{ sessionId: "persisted", apiKey: MANAGED_AUTH_MARKER },
				);
				for await (const _event of second.stream) void _event;
				expect((await secondRuntime.snapshot()).processes[0]?.restored).toBe(true);
			} finally {
				await secondRuntime.close();
			}
		} finally {
			await firstRuntime.close();
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	it("recreates the ACP session when the owned Pi prefix changes", async () => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
		);
		try {
			const first = runtime.stream(
				model,
				{ messages: [{ role: "user", content: "original", timestamp: 1 }] },
				{ sessionId: "rewind-session", apiKey: MANAGED_AUTH_MARKER },
			);
			for await (const _event of first.stream) void _event;
			const firstGeneration = (await runtime.snapshot()).processes[0]?.generation;

			const second = runtime.stream(
				model,
				{
					messages: [
						{ role: "user", content: "changed", timestamp: 1 },
						{ role: "user", content: "continue", timestamp: 2 },
					],
				},
				{ sessionId: "rewind-session", apiKey: MANAGED_AUTH_MARKER },
			);
			for await (const _event of second.stream) void _event;
			const secondGeneration = (await runtime.snapshot()).processes[0]?.generation;
			expect(secondGeneration).not.toBe(firstGeneration);
		} finally {
			await runtime.close();
		}
	});

	it.each([
		["bridge-permission", "Decision: selected:allow-once"],
		["bridge-permission-always", "Decision: cancelled"],
		["bridge-permission-unknown", "Decision: cancelled"],
	])("handles exact bridge permission without an extra Pi tool: %s", async (scenario, expected) => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, scenario] }),
		);
		try {
			const writer = runtime.stream(model, {
				tools: [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }],
				messages: [{ role: "user", content: "permission", timestamp: 1 }],
			}, { sessionId: "permission-session", apiKey: MANAGED_AUTH_MARKER });
			const events = [];
			for await (const event of writer.stream) events.push(event);
			expect(events.some((event) => event.type === "toolcall_start")).toBe(false);
			expect(writer.message.content).toEqual([{ type: "text", text: expected }]);
		} finally { await runtime.close(); }
	});

	const schemaDir = "/profile/mcp/pi-bridge";
	it.each([[schemaDir, true], [undefined, false]])("prepends the tool guide only on the agy CLI route (dir %s)", async (directory, expected) => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, "report-guide"] }),
			"default", undefined, directory === undefined ? {} : { toolSchemaDir: directory },
		);
		try {
			const writer = runtime.stream(model, {
				tools: [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }],
				messages: [{ role: "user", content: "hello", timestamp: 1 }],
			}, { sessionId: "guide-session", apiKey: MANAGED_AUTH_MARKER });
			for await (const _event of writer.stream) { /* drain */ }
			expect(writer.message.content).toEqual([{ type: "text", text: `Guide: ${expected}` }]);
		} finally { await runtime.close(); }
	});
	it.each([
		["schema-read", `${schemaDir}/pi_echo.json`, schemaDir, "Decision: selected:allow-once"],
		["schema-read", `${schemaDir}/pi_other.json`, schemaDir, "Decision: cancelled"],
		["schema-read", `${schemaDir}/sub/pi_echo.json`, schemaDir, "Decision: cancelled"],
		["schema-read", `${schemaDir}/../pi-bridge/pi_echo.json`, schemaDir, "Decision: cancelled"],
		["schema-read", "mcp/pi-bridge/pi_echo.json", schemaDir, "Decision: cancelled"],
		["schema-read", "/elsewhere/pi_echo.json", schemaDir, "Decision: cancelled"],
		["schema-read-extra", `${schemaDir}/pi_echo.json`, schemaDir, "Decision: cancelled"],
		["schema-read-execute", `${schemaDir}/pi_echo.json`, schemaDir, "Decision: cancelled"],
		["schema-read", `${schemaDir}/pi_echo.json`, undefined, "Decision: cancelled"],
	])("allows a native read only of a registered Pi tool description: %s %s (dir %s)", async (scenario, file, directory, expected) => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, scenario, file] }),
			"default", undefined, directory === undefined ? {} : { toolSchemaDir: directory },
		);
		try {
			const writer = runtime.stream(model, {
				tools: [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }],
				messages: [{ role: "user", content: "permission", timestamp: 1 }],
			}, { sessionId: "schema-session", apiKey: MANAGED_AUTH_MARKER });
			for await (const _event of writer.stream) { /* drain */ }
			expect(writer.message.content).toEqual([{ type: "text", text: expected }]);
		} finally { await runtime.close(); }
	});

	it("round-trips an MCP call through a genuine Pi tool call", async () => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
		);
		try {
			const tools = [
				{ name: "echo", description: "Echo text", parameters: Type.Object({ text: Type.String() }) },
			];
			const firstContext: Context = {
				messages: [{ role: "user", content: "use bridge", timestamp: 1 }],
				tools,
			};
			const firstWriter = runtime.stream(model, firstContext, { apiKey: MANAGED_AUTH_MARKER });
			const firstEvents = [];
			for await (const event of firstWriter.stream) firstEvents.push(event);
			const firstDone = firstEvents.at(-1);
			if (firstDone?.type !== "done") throw new Error("missing bridged tool turn");
			expect(firstDone.reason).toBe("toolUse");
			const call = firstDone.message.content.find((block) => block.type === "toolCall");
			if (!call || call.type !== "toolCall") throw new Error("missing bridged tool call");
			expect(call).toMatchObject({ name: "echo", arguments: { text: "from gemini" } });

			const secondWriter = runtime.stream(
				model,
				{
					tools,
					messages: [
						...firstContext.messages,
						firstDone.message,
						{
							role: "toolResult",
							toolCallId: call.id,
							toolName: call.name,
							content: [{ type: "text", text: "echo result" }],
							isError: false,
							timestamp: 2,
						},
					],
				},
				{ apiKey: MANAGED_AUTH_MARKER },
			);
			const secondEvents = [];
			for await (const event of secondWriter.stream) secondEvents.push(event);
			expect(secondWriter.message.content).toEqual([{ type: "text", text: "echo result" }]);
			expect(secondEvents.at(-1)?.type).toBe("done");
		} finally {
			await runtime.close();
		}
	});

	it("batches staggered parallel MCP calls into one Pi tool turn", async () => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
		);
		try {
			const tools = [
				{ name: "echo", description: "Echo text", parameters: Type.Object({ text: Type.String() }) },
			];
			const firstContext: Context = {
				tools,
				messages: [{ role: "user", content: "use bridge parallel", timestamp: 1 }],
			};
			const first = runtime.stream(model, firstContext, {
				sessionId: "parallel-session",
				apiKey: MANAGED_AUTH_MARKER,
			});
			const firstEvents = [];
			for await (const event of first.stream) firstEvents.push(event);
			const firstDone = firstEvents.at(-1);
			if (firstDone?.type !== "done") throw new Error("missing parallel tool turn");
			const calls = firstDone.message.content.filter((block) => block.type === "toolCall");
			expect(calls.map((call) => call.arguments.text)).toEqual(["first", "second"]);

			const toolResults = calls.map((call, index) => ({
				role: "toolResult" as const,
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text" as const, text: `result-${index + 1}` }],
				isError: false,
				timestamp: index + 2,
			}));
			const second = runtime.stream(
				model,
				{
					tools,
					messages: [...firstContext.messages, firstDone.message, ...toolResults],
				},
				{ sessionId: "parallel-session", apiKey: MANAGED_AUTH_MARKER },
			);
			for await (const _event of second.stream) void _event;
			expect(second.message.content).toEqual([{ type: "text", text: "result-1,result-2" }]);
		} finally {
			await runtime.close();
		}
	});

	it("honors cancellation on an MCP continuation stream", async () => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
		);
		try {
			const tools = [
				{ name: "echo", description: "Echo text", parameters: Type.Object({ text: Type.String() }) },
			];
			const firstContext: Context = {
				tools,
				messages: [{ role: "user", content: "use bridge delayed", timestamp: 1 }],
			};
			const first = runtime.stream(model, firstContext, {
				sessionId: "continuation-abort",
				apiKey: MANAGED_AUTH_MARKER,
			});
			const firstEvents = [];
			for await (const event of first.stream) firstEvents.push(event);
			const firstDone = firstEvents.at(-1);
			if (firstDone?.type !== "done") throw new Error("missing tool call turn");
			const call = firstDone.message.content.find((block) => block.type === "toolCall");
			if (!call || call.type !== "toolCall") throw new Error("missing tool call");

			const controller = new AbortController();
			const second = runtime.stream(
				model,
				{
					tools,
					messages: [
						...firstContext.messages,
						firstDone.message,
						{
							role: "toolResult",
							toolCallId: call.id,
							toolName: call.name,
							content: [{ type: "text", text: "result" }],
							isError: false,
							timestamp: 2,
						},
					],
				},
				{ sessionId: "continuation-abort", apiKey: MANAGED_AUTH_MARKER, signal: controller.signal },
			);
			setTimeout(() => controller.abort(), 30);
			const secondEvents = [];
			for await (const event of second.stream) secondEvents.push(event);
			expect(secondEvents.at(-1)).toMatchObject({ type: "error", reason: "aborted" });
			expect((await runtime.snapshot()).processes[0]?.alive).toBe(true);
		} finally {
			await runtime.close();
		}
	});

	describe("tool round-trip stalls", () => {
		const tools = [
			{ name: "echo", description: "Echo text", parameters: Type.Object({ text: Type.String() }) },
		];
		const drain = async (writer: ReturnType<AntigravityRuntime["stream"]>) => {
			const events = [];
			for await (const event of writer.stream) events.push(event);
			return events;
		};
		const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
		const toolTurn = async (runtime: AntigravityRuntime, prompt: string, sessionId: string, ownedAssertLive?: () => void) => {
			const context: Context = { tools, messages: [{ role: "user", content: prompt, timestamp: 1 }] };
			const done = (await drain(runtime.stream(model, context, { sessionId, apiKey: MANAGED_AUTH_MARKER, ...(ownedAssertLive ? {ownedAssertLive} : {}) }))).at(-1);
			if (done?.type !== "done" || done.reason !== "toolUse") throw new Error("missing tool turn");
			const call = done.message.content.find((block) => block.type === "toolCall");
			if (!call || call.type !== "toolCall") throw new Error("missing tool call");
			return { context, message: done.message, call };
		};
		const result = (call: { id: string; name: string }, text: string, timestamp: number) => ({
			role: "toolResult" as const,
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text" as const, text }],
			isError: false,
			timestamp,
		});

		it.each([
			["an agent that honors cancel", "use bridge stall"],
			["an agent that ignores cancel", "use bridge wedge"],
		])("delivers a Pi tool result that arrives after the tool wait expired: %s", async (_label, prompt) => {
			const runtime = new AntigravityRuntime(
				(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
				"default",
				undefined,
				{ toolTimeoutMs: 200 },
			);
			try {
				const first = await toolTurn(runtime, prompt, "late-result");
				await sleep(400);
				const late = runtime.stream(
					model,
					{ tools, messages: [...first.context.messages, first.message, result(first.call, "late-result", 2)] },
					{ sessionId: "late-result", apiKey: MANAGED_AUTH_MARKER },
				);
				const events = await drain(late);
				expect(late.message.errorMessage).toBeUndefined();
				expect(events.at(-1)).toMatchObject({ type: "done", reason: "stop" });
				expect(late.message.content.filter((block) => block.type === "text")).toEqual([
					{ type: "text", text: "late result delivered" },
				]);
			} finally {
				await runtime.close();
			}
		}, 5_000);

		it.each([false, true])("carries a staggered tool call into the next turn (owned=%s)", async (owned) => {
			const runtime = new AntigravityRuntime(
				(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
			);
			try {
				const guard = owned ? () => {} : undefined;
				const first = await toolTurn(runtime, "use bridge staggered", "late-call", guard);
				expect(first.call.arguments).toEqual({ text: "first" });
				const deadline = Date.now() + 2_000;
				while (Date.now() < deadline && (await runtime.snapshot()).processes[0]?.waitingForTools !== 2) await sleep(20);

				const firstResults = [...first.context.messages, first.message, result(first.call, "result-1", 2)];
				const second = runtime.stream(model, { tools, messages: firstResults }, { sessionId: "late-call", apiKey: MANAGED_AUTH_MARKER, ...(guard ? { ownedAssertLive: guard } : {}) });
				const secondDone = (await drain(second)).at(-1);
				expect(secondDone).toMatchObject({ type: "done", reason: "toolUse" });
				// Output the agent sent while no Pi turn was open is kept for this turn.
				expect(second.message.content[0]).toMatchObject({ type: "thinking", thinking: "between calls" });
				const lateCall = second.message.content.find((block) => block.type === "toolCall");
				if (!lateCall || lateCall.type !== "toolCall") throw new Error("late tool call was not carried forward");
				expect(lateCall.arguments).toEqual({ text: "second" });

				const third = runtime.stream(
					model,
					{ tools, messages: [...firstResults, second.message, result(lateCall, "result-2", 3)] },
					{ sessionId: "late-call", apiKey: MANAGED_AUTH_MARKER, ...(guard ? { ownedAssertLive: guard } : {}) },
				);
				await drain(third);
				expect(third.message.content).toEqual([{ type: "text", text: "result-1,result-2" }]);
			} finally {
				await runtime.close();
			}
		}, 5_000);

		const waitFor = async (runtime: AntigravityRuntime, check: (waiting: number | undefined) => boolean) => {
			const deadline = Date.now() + 2_000;
			while (!check((await runtime.snapshot()).processes[0]?.waitingForTools)) {
				if (Date.now() >= deadline) throw new Error("expected held-call state was not observed");
				await sleep(20);
			}
		};

		it("releases a held tool call the agent abandons before Pi sees it", async () => {
			const runtime = new AntigravityRuntime(
				(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
			);
			try {
				const first = await toolTurn(runtime, "use bridge staggered abandon", "abandon-call");
				await waitFor(runtime, (waiting) => waiting === 2);
				await waitFor(runtime, (waiting) => waiting === 1);
				expect((await runtime.snapshot()).processes[0]?.waitingForTools).toBe(1);
				const next = runtime.stream(
					model,
					{ tools, messages: [...first.context.messages, first.message, result(first.call, "result-1", 2)] },
					{ sessionId: "abandon-call", apiKey: MANAGED_AUTH_MARKER },
				);
				expect((await drain(next)).at(-1)).toMatchObject({ type: "done", reason: "stop" });
				expect(next.message.content.filter((block) => block.type === "toolCall")).toEqual([]);
				expect(next.message.content.at(-1)).toEqual({ type: "text", text: "result-1,abandoned" });
			} finally {
				await runtime.close();
			}
		}, 8_000);

		it("bounds the tool calls an agent can hold while no Pi turn is open", async () => {
			const runtime = new AntigravityRuntime(
				(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
				"default",
				undefined,
				{ maxPendingPiTools: 1 },
			);
			try {
				const first = await toolTurn(runtime, "use bridge staggered", "bounded-calls");
				// The late call arrives at 250 ms and is refused while the first is outstanding.
				await sleep(400);
				expect((await runtime.snapshot()).processes[0]?.waitingForTools).toBe(1);
				const next = runtime.stream(
					model,
					{ tools, messages: [...first.context.messages, first.message, result(first.call, "result-1", 2)] },
					{ sessionId: "bounded-calls", apiKey: MANAGED_AUTH_MARKER },
				);
				expect((await drain(next)).at(-1)).toMatchObject({ type: "done", reason: "stop" });
				expect(next.message.content.at(-1)).toEqual({
					type: "text",
					text: "result-1,Too many Pi tool calls are already waiting in this turn",
				});
			} finally {
				await runtime.close();
			}
		}, 5_000);

		it("does not feed held calls into a continuation with changed tools", async () => {
			const runtime = new AntigravityRuntime(
				(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
			);
			try {
				const first = await toolTurn(runtime, "use bridge staggered", "changed-tools");
				await waitFor(runtime, (waiting) => waiting === 2);
				const generation = (await runtime.snapshot()).processes[0]?.generation;
				const changed = [...tools, { name: "other", description: "Other", parameters: Type.Object({}) }];
				const next = runtime.stream(
					model,
					{ tools: changed, messages: [...first.context.messages, first.message, result(first.call, "result-1", 2)] },
					{ sessionId: "changed-tools", apiKey: MANAGED_AUTH_MARKER },
				);
				await drain(next);
				const calls = next.message.content.filter((block) => block.type === "toolCall");
				expect(calls.some((call) => call.type === "toolCall" && call.arguments.text === "second")).toBe(false);
				// The held prompt was dropped and a replacement prompt started on a new process.
				expect((await runtime.snapshot()).processes[0]?.generation).not.toBe(generation);
			} finally {
				await runtime.close();
			}
		}, 5_000);

		it("a detached owned timeout cancels the ACP prompt before returning the tool error", async () => {
			const runtime = new AntigravityRuntime(options => new AntigravityAcpConnection({
				...options, command:process.execPath, args:[fakeAgent],
			}), "default", undefined, {toolTimeoutMs:150});
			try {
				const first = await toolTurn(runtime, "use bridge stall", "owned-late", () => {});
				const generation = (await runtime.snapshot()).processes[0]?.generation;
				await waitFor(runtime, n => n === 0);
				const next = runtime.stream(model, {tools, messages:[...first.context.messages,first.message,result(first.call,"late-result",2)]},
					{sessionId:"owned-late", apiKey:MANAGED_AUTH_MARKER, ownedAssertLive:()=>{}});
				expect((await drain(next)).at(-1)).toMatchObject({type:"done",reason:"stop"});
				expect((await runtime.snapshot()).processes[0]?.generation).toBe(generation);
			} finally { await runtime.close(); }
		}, 5000);

		it.each(["copy", "original"] as const)("does not resume when the closed assistant turn was changed (%s)", async (mode) => {
			const runtime = new AntigravityRuntime(
				(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
			);
			try {
				const first = await toolTurn(runtime, "use bridge stall", "replaced-turn");
				const generation = (await runtime.snapshot()).processes[0]?.generation;
				const replaced = mode === "original" ? first.message : {...first.message};
				replaced.content = first.message.content.map((block) =>
					block.type === "toolCall" ? { ...block, arguments: { text: "changed" } } : block);
				const next = runtime.stream(model, {
					tools, messages: [...first.context.messages, replaced, result(first.call, "late-result", 2)],
				}, { sessionId: "replaced-turn", apiKey: MANAGED_AUTH_MARKER });
				expect((await drain(next)).at(-1)).toMatchObject({ type: "done", reason: "stop" });
				expect(next.message.content).toEqual([{ type: "thinking", thinking: "Checking" }, { type: "text", text: "late result delivered" }]);
				// This fixture honors cancellation. The new prompt runs on its surviving agent;
				// resuming the old (stall) prompt would not produce a completion.
				expect((await runtime.snapshot()).processes[0]?.generation).toBe(generation);
			} finally { await runtime.close(); }
		}, 5_000);

		it("releases a queued competitor when the active ACP prompt detaches", async () => {
			let entered!: () => void, release!: () => void;
			const ready = new Promise<void>(resolve => {entered = resolve;});
			const gate = new Promise<void>(resolve => {release = resolve;});
			const runtime = new AntigravityRuntime(options => {
				const acp = new AntigravityAcpConnection({...options, command:process.execPath,args:[fakeAgent]});
				const send = acp.prompt.bind(acp);
				vi.spyOn(acp,"prompt").mockImplementationOnce(async (...args) => {
					entered(); await gate; return send(...args);
				});
				return acp;
			});
			const opts = {sessionId:"queued-before-detach", apiKey:MANAGED_AUTH_MARKER};
			try {
				const a = runtime.stream(model,{tools,messages:[{role:"user",content:"use bridge stall",timestamp:1}]},opts);
				await ready;
				const b = runtime.stream(model,{tools,messages:[{role:"user",content:"next request",timestamp:2}]},opts);
				await new Promise<void>(resolve => setImmediate(resolve));
				release();
				expect((await drain(a)).at(-1)).toMatchObject({type:"done",reason:"toolUse"});
				expect((await drain(b)).at(-1)).toMatchObject({type:"done",reason:"stop"});
			} finally { release(); await runtime.close(); }
		}, 5000);

		it("does not resume a held prompt from a transcript that moved past its tool turn", async () => {
			const runtime = new AntigravityRuntime(
				(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
			);
			try {
				const first = await toolTurn(runtime, "use bridge stall", "moved-on");
				const other = { ...result(first.call, "unrelated", 4), toolCallId: "other-call" };
				const next = runtime.stream(
					model,
					{
						tools,
						messages: [
							...first.context.messages, first.message, result(first.call, "late-result", 2),
							{ role: "user", content: "newer request", timestamp: 3 }, other,
						],
					},
					{ sessionId: "moved-on", apiKey: MANAGED_AUTH_MARKER },
				);
				// Resuming the held prompt would hang (the agent keeps it open); a new prompt answers.
				expect((await drain(next)).at(-1)).toMatchObject({ type: "done", reason: "stop" });
				expect(next.message.content.filter((block) => block.type === "text")).toEqual([
					{ type: "text", text: "late result delivered" },
				]);
			} finally {
				await runtime.close();
			}
		}, 5_000);

		it("refuses calls from a prompt whose Pi request was aborted while it keeps running", async () => {
			const runtime = new AntigravityRuntime(
				(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
			);
			try {
				const controller = new AbortController();
				const context: Context = { tools, messages: [{ role: "user", content: "use bridge staggered ignore cancel", timestamp: 1 }] };
				const writer = runtime.stream(model, context, { sessionId: "aborted-held", apiKey: MANAGED_AUTH_MARKER, signal: controller.signal });
				expect((await drain(writer)).at(-1)).toMatchObject({ type: "done", reason: "toolUse" });
				controller.abort();
				// The agent ignores cancel and makes its late call during the close grace.
				await sleep(400);
				expect((await runtime.snapshot()).processes[0]?.waitingForTools).toBe(0);
			} finally {
				await runtime.close();
			}
		}, 5_000);

		it("bounds buffered output by entries and ignores empty chunks", async () => {
			const runtime = new AntigravityRuntime(
				(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
			);
			try {
				const first = await toolTurn(runtime, "use bridge staggered flood", "flood");
				await waitFor(runtime, (waiting) => waiting === 2);
				const second = runtime.stream(
					model,
					{ tools, messages: [...first.context.messages, first.message, result(first.call, "result-1", 2)] },
					{ sessionId: "flood", apiKey: MANAGED_AUTH_MARKER },
				);
				await drain(second);
				expect(second.message.content[0]).toMatchObject({ type: "thinking", thinking: "x".repeat(1_024) });
			} finally {
				await runtime.close();
			}
		}, 5_000);

		it("answers only the expired call when a tool wait runs out, keeping the agent and its saved session", async () => {
			const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-runtime-timeout-"));
			const store = new AcpSessionStore(path.join(directory, "sessions.json"));
			const runtime = new AntigravityRuntime(
				(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
				"default",
				store,
				{ toolTimeoutMs: 200 },
			);
			try {
				const first = await toolTurn(runtime, "use bridge stall", "timeout-kept");
				const generation = (await runtime.snapshot()).processes[0]?.generation;
				await waitFor(runtime, (waiting) => waiting === 0);
				// Well past the wait: the prompt is still running and nothing was torn down.
				await sleep(300);
				const idle = await runtime.snapshot();
				expect(idle.bindings).toBe(1);
				expect(idle.processes[0]).toMatchObject({ alive: true, generation, waitingForTools: 0 });
				expect(store.get("timeout-kept")).toBeDefined();

				// Pi's result for the expired call ends that prompt and a new one carries it, on the same agent.
				const late = runtime.stream(
					model,
					{ tools, messages: [...first.context.messages, first.message, result(first.call, "late-result", 2)] },
					{ sessionId: "timeout-kept", apiKey: MANAGED_AUTH_MARKER },
				);
				expect((await drain(late)).at(-1)).toMatchObject({ type: "done", reason: "stop" });
				expect(late.message.content.filter((block) => block.type === "text")).toEqual([
					{ type: "text", text: "late result delivered" },
				]);
				const after = await runtime.snapshot();
				expect(after.processes[0]).toMatchObject({ alive: true, generation });
				expect(store.get("timeout-kept")).toBeDefined();
			} finally {
				await runtime.close();
				fs.rmSync(directory, { recursive: true, force: true });
			}
		}, 8_000);
	});

	it("cancels an ACP prompt while preserving a healthy warm binding", async () => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
		);
		try {
			const controller = new AbortController();
			const writer = runtime.stream(
				model,
				{ messages: [{ role: "user", content: "hang", timestamp: 1 }] },
				{ sessionId: "abort-session", apiKey: MANAGED_AUTH_MARKER, signal: controller.signal },
			);
			await runtime.snapshot();
			controller.abort();
			const events = [];
			for await (const event of writer.stream) events.push(event);
			expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted" });
			const snapshot = await runtime.snapshot();
			expect(snapshot.bindings).toBe(1);
			expect(snapshot.processes[0]?.alive).toBe(true);
		} finally {
			await runtime.close();
		}
	});

	describe("prompt budgets", () => {
		const reportBytes = (usage?: Record<string, unknown>) => (options: ConstructorParameters<typeof AntigravityAcpConnection>[0]) =>
			new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, "report-bytes", ...(usage ? [JSON.stringify(usage)] : [])] });
		const sent = (writer: { message: { content: Array<{ type: string; text?: string }> } }) =>
			Number(/Bytes: (\d+)/u.exec(writer.message.content.map((block) => block.text ?? "").join(""))?.[1]);
		const run = async (runtime: AntigravityRuntime, context: Context, sessionId: string, target = model) => {
			const writer = runtime.stream(target, context, { sessionId, apiKey: MANAGED_AUTH_MARKER });
			for await (const _event of writer.stream) { /* drain */ }
			return writer;
		};

		it("sends instructions above the former 32,000-character cap and fails oversized ones without resetting the session", async () => {
			const runtime = new AntigravityRuntime(reportBytes());
			try {
				const big = await run(runtime, { systemPrompt: "s".repeat(40_000), messages: [{ role: "user", content: "hi", timestamp: 1 }] }, "budget-big");
				expect(big.message.errorMessage).toBeUndefined();
				expect(sent(big)).toBe(Buffer.byteLength("# Pi session instructions\n\n", "utf8") + 40_000 + 2);
				const generation = (await runtime.snapshot()).processes[0]?.generation;
				const rejected = await run(runtime, { systemPrompt: "s".repeat(200_000), messages: [{ role: "user", content: "hi", timestamp: 1 }] }, "budget-over");
				expect(rejected.message.errorMessage).toBe("Pi session instructions exceed the Antigravity ACP context budget");
				expect(rejected.message.errorMessage).not.toContain("sss");
				expect((await runtime.snapshot()).processes.find((process) => process.generation === generation)?.alive).toBe(true);
			} finally { await runtime.close(); }
		});

		it("gives every warm request a fresh transport allowance while resident usage only reduces the window", async () => {
			const runtime = new AntigravityRuntime(reportBytes({ size: 1_000_000, used: 900_000 }));
			try {
				const first = await run(runtime, { messages: [{ role: "user", content: "a".repeat(100), timestamp: 1 }] }, "budget-warm");
				expect(sent(first)).toBe(100);
				const generation = (await runtime.snapshot()).processes[0]?.generation;
				const messages: Context["messages"] = [{ role: "user", content: "a".repeat(100), timestamp: 1 }, first.message];
				// Window 1,000,000 - 8,192 max output - 32,768 overhead - 900,000 resident leaves about 59,000
				// tokens (~118,000 bytes at the conservative rate), so 150,000 bytes fits the transport but not the window.
				const tooBig = await run(runtime, { messages: [...messages, { role: "user", content: "b".repeat(150_000), timestamp: 2 }] }, "budget-warm");
				expect(tooBig.message.errorMessage).toMatch(/budget/u);
				expect(tooBig.message.errorMessage).not.toContain("bbb");
				const next = await run(runtime, { messages: [...messages, { role: "user", content: "c".repeat(2_000), timestamp: 3 }] }, "budget-warm");
				expect(next.message.errorMessage).toBeUndefined();
				expect(sent(next)).toBe(2_000);
				expect((await runtime.snapshot()).processes[0]?.generation).toBe(generation);
			} finally { await runtime.close(); }
		});

		it("lets several requests each use their own 176,000-byte allowance", async () => {
			const runtime = new AntigravityRuntime(reportBytes({ size: 1_000_000, used: 1_000 }));
			try {
				let messages: Context["messages"] = [];
				for (let turn = 0; turn < 3; turn += 1) {
					messages = [...messages, { role: "user", content: `${turn}`.repeat(170_000), timestamp: turn }];
					const writer = await run(runtime, { messages }, "budget-turns");
					expect(writer.message.errorMessage).toBeUndefined();
					expect(sent(writer)).toBe(170_000);
					messages = [...messages, writer.message];
				}
			} finally { await runtime.close(); }
		});

		it("stops trusting the previous model's reported window after a warm model switch, keeping its resident usage", async () => {
			const runtime = new AntigravityRuntime(reportBytes({ size: 1_000_000, used: 10_000 }));
			try {
				const first = await run(runtime, { messages: [{ role: "user", content: "a".repeat(100), timestamp: 1 }] }, "budget-switch");
				expect(first.message.errorMessage).toBeUndefined();
				const messages: Context["messages"] = [{ role: "user", content: "a".repeat(100), timestamp: 1 }, first.message];
				// 50,000 - 1,000 max output - 32,768 overhead - 10,000 resident leaves 6,232 tokens (12,464 bytes).
				// 20,000 bytes is refused only because both hold: the old model's reported 1,000,000-token window
				// would have allowed it, and so would forgetting the resident usage (16,232 tokens, 32,464 bytes).
				const small = { ...model, id: "gemini-small", contextWindow: 50_000, maxTokens: 1_000 };
				const tooBig = await run(runtime, { messages: [...messages, { role: "user", content: "b".repeat(20_000), timestamp: 2 }] }, "budget-switch", small);
				expect(tooBig.message.errorMessage).toMatch(/budget/u);
				const next = await run(runtime, { messages: [...messages, { role: "user", content: "c".repeat(10_000), timestamp: 3 }] }, "budget-switch", small);
				expect(next.message.errorMessage).toBeUndefined();
				expect(sent(next)).toBe(10_000);
			} finally { await runtime.close(); }
		});

		it("counts the Pi instructions of a restored session as resident", async () => {
			const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-runtime-resident-"));
			const store = new AcpSessionStore(path.join(directory, "sessions.json"));
			const instructions = "p".repeat(100_000);
			// 150,000 - 8,192 max output - 32,768 overhead leaves 109,040 tokens; the instructions use 50,000 of them.
			const target = { ...model, contextWindow: 150_000 };
			const first = new AntigravityRuntime(reportBytes(), "default", store);
			const second = new AntigravityRuntime(reportBytes(), "default", store);
			try {
				const opening = await run(first, { systemPrompt: instructions, messages: [{ role: "user", content: "hi", timestamp: 1 }] }, "budget-restored", target);
				expect(opening.message.errorMessage).toBeUndefined();
				await first.close();
				const messages: Context["messages"] = [{ role: "user", content: "hi", timestamp: 1 }, opening.message];
				const tooBig = await run(second, { systemPrompt: instructions, messages: [...messages, { role: "user", content: "b".repeat(130_000), timestamp: 2 }] }, "budget-restored", target);
				expect((await second.snapshot()).processes[0]?.restored).toBe(true);
				expect(tooBig.message.errorMessage).toMatch(/budget/u);
				const next = await run(second, { systemPrompt: instructions, messages: [...messages, { role: "user", content: "c".repeat(100_000), timestamp: 3 }] }, "budget-restored", target);
				expect(next.message.errorMessage).toBeUndefined();
				expect(sent(next)).toBe(100_000);
			} finally {
				await Promise.allSettled([first.close(), second.close()]);
				fs.rmSync(directory, { recursive: true, force: true });
			}
		});

		it("counts the arguments and results of a Pi MCP call as resident text", async () => {
			// Driven through the call path directly: the real bridge needs a loopback socket.
			const runtime = new AntigravityRuntime(reportBytes());
			try {
				const internals = runtime as unknown as { requestPiTool(binding: unknown, call: unknown): Promise<unknown> };
				const prompt = { phase: "detached", tools: new Map<string, { resolve(result: unknown): void }>(), shown: [] };
				const binding = { unreportedBytes: 0, permission: undefined, prompt };
				const answered = internals.requestPiTool(binding, { id: "call-1", name: "echo", arguments: { text: "x".repeat(1_000) } });
				const argumentBytes = Buffer.byteLength(JSON.stringify({ text: "x".repeat(1_000) }), "utf8");
				expect(binding.unreportedBytes).toBe(argumentBytes);
				prompt.tools.get("call-1")!.resolve({ content: [{ type: "text", text: "r".repeat(72_000) }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }] });
				await answered;
				expect(binding.unreportedBytes).toBe(argumentBytes + 72_000);
			} finally { await runtime.close(); }
		});

		it("counts the Claude tool guide against the same request", async () => {
			const runtime = new AntigravityRuntime(reportBytes(), "default", undefined, { toolSchemaDir: "/profile/mcp/pi-bridge" });
			try {
				const writer = runtime.stream(model, {
					systemPrompt: "rules",
					tools: [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }],
					messages: [
						{ role: "user", content: "old", timestamp: 1 },
						{ role: "assistant", content: [{ type: "text", text: "h".repeat(300_000) }], api: "antigravity-acp", provider: "antigravity-acp", model: "auto", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 },
						{ role: "user", content: "new", timestamp: 3 },
					],
				}, { sessionId: "budget-guide", apiKey: MANAGED_AUTH_MARKER });
				for await (const _event of writer.stream) { /* drain */ }
				expect(writer.message.errorMessage).toBeUndefined();
				// History fills what the guide and instructions leave, so the whole request lands just under the budget.
				expect(sent(writer)).toBeLessThanOrEqual(176_000);
				expect(sent(writer)).toBeGreaterThan(170_000);
			} finally { await runtime.close(); }
		});

		it.each([[-32602, true], [-32603, false]])("undoes the charge through the real connection only for invalid params (code %s)", async (code, undone) => {
			const runtime = new AntigravityRuntime((options) =>
				new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, "reject-bytes", JSON.stringify({ threshold: 150_000, code })] }));
			try {
				const refused = await run(runtime, { messages: [{ role: "user", content: "a".repeat(170_000), timestamp: 1 }] }, "budget-reject", budgetModel);
				expect(refused.message.errorMessage).toContain(`${code}`);
				const next = await run(runtime, { messages: [{ role: "user", content: "b".repeat(100_000), timestamp: 1 }] }, "budget-reject", budgetModel);
				if (undone) {
					expect(next.message.errorMessage).toBeUndefined();
					expect(sent(next)).toBeGreaterThanOrEqual(100_000);
				} else expect(next.message.errorMessage).toMatch(/budget/u);
			} finally { await runtime.close(); }
		});
	});
});
