import type { Context, Model } from "@earendil-works/pi-ai";
import { EventEmitter } from "node:events";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection, type AntigravityConnectionOptions } from "../src/acp/connection.js";
import { abortError } from "../src/acp/errors.js";
import { assertOwnedDispatch } from "../src/acp/owned-dispatch.js";
import { PiMcpBridge } from "../src/mcp/bridge.js";
import { AntigravityRuntime, type AntigravityStreamOptions, MANAGED_AUTH_MARKER } from "../src/runtime.js";
import { isolateOfflineNetwork } from "./fixtures/offline-network.js";

// What the abort entry records of the agent's output. The real runtime and the real bridge request handler,
// without a listening socket; with a mock connection, or with the real connection and a child process.

const MESSAGE = "Antigravity ACP request aborted";
const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = {
	id: "gemini-test",
	name: "Gemini Test",
	api: "antigravity-acp",
	provider: "antigravity-acp",
	baseUrl: "",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 8_192,
};
const tools = [{ name: "echo", description: "Echo text", parameters: Type.Object({ text: Type.String() }) }];
const opening: Context = { tools, messages: [{ role: "user", content: "PRIVATE-PROMPT", timestamp: 1 }] };

const chunk = (sessionUpdate: "agent_message_chunk" | "agent_thought_chunk", text: string) => ({ sessionUpdate, content: { type: "text", text } });
const thought = (text: string) => chunk("agent_thought_chunk", text);
const usage = { sessionUpdate: "usage_update", size: 1_000_000, used: 10 };
const commands = { sessionUpdate: "available_commands_update", availableCommands: [] };

beforeEach(() => {
	vi.spyOn(PiMcpBridge.prototype, "start").mockImplementation(async function (this: PiMcpBridge) {
		(this as any).url = "http://127.0.0.1:1/mcp";
		return { type: "http", name: "pi-bridge", url: "http://127.0.0.1:1/mcp", headers: [] };
	});
});
afterEach(() => { vi.restoreAllMocks(); });

/** `process` is the mock agent process as far as stderr goes; without `stderrWrites` it has no such information. */
function harness(stderr: { stderrWrites?: number } = { stderrWrites: 0 }) {
	let finish!: (response: { stopReason: string }) => void;
	let handlers!: NonNullable<AntigravityConnectionOptions["handlers"]>;
	const process = Object.assign(stderr, { alive: true, exited: new Promise(() => {}), generation: 1 });
	const prompt = vi.fn((_params: unknown, _signal?: AbortSignal, onDispatch?: () => void) => {
		onDispatch?.();
		return new Promise((resolve) => { finish = resolve; });
	});
	const session = { sessionId: "PRIVATE-SESSION", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }, models: { currentModelId: model.id, availableModels: [] } };
	const cancel = vi.fn(async () => { finish({ stopReason: "cancelled" }); });
	const runtime = new AntigravityRuntime((options) => {
		handlers = options.handlers!;
		return {
			process, prompt, cancel,
			initialize: async () => ({ authMethods: [{ id: "oauth-personal" }], agentCapabilities: { mcpCapabilities: { http: true } } }),
			newSession: async () => session,
			setModel: async () => {},
			close: async () => { process.alive = false; },
		} as unknown as AntigravityAcpConnection;
	});
	return {
		runtime, process, prompt, cancel,
		/** One session update of the agent. */
		emit: (update: object) => { void handlers.onUpdate?.({ sessionId: "PRIVATE-SESSION", update } as never); },
		finish: (stopReason: string) => finish({ stopReason }),
	};
}

const run = (runtime: AntigravityRuntime, context: Context, options: AntigravityStreamOptions = { ownedAssertLive: () => {} }) =>
	runtime.stream(model, context, { sessionId: "pi-test", apiKey: MANAGED_AUTH_MARKER, ...options });
type Writer = ReturnType<typeof run>;

async function drain(writer: Writer) {
	for await (const event of writer.stream) void event;
	return writer.message;
}

function httpResponse() {
	const response = Object.assign(new EventEmitter(), {
		writes: 0,
		destroyed: false,
		writableFinished: false,
		headersSent: false,
		statusCode: 200,
		setHeader: () => {},
		writeHead: () => response,
		write: (_value: unknown, done: () => void) => { response.writes += 1; done(); return true; },
		end: () => { response.writableFinished = true; },
		destroy: () => { response.destroyed = true; response.emit("close"); },
	});
	return response;
}

/** One tool call of the agent, sent to the bridge's request handler. */
function mcpCall(bridge: any, response = httpResponse(), name = "pi_echo"): Promise<void> {
	const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { text: "PRIVATE-ARGUMENT" } } };
	const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
		url: "/mcp",
		method: "POST",
		headers: { authorization: `Bearer ${bridge.token}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
	});
	return (bridge.handle(request, response) as Promise<void>).catch(() => undefined);
}

const bindingOf = async (runtime: AntigravityRuntime) => (await [...(runtime as any).bindings.values()][0]) as any;

/** The agent calls a tool in the open turn. `context` is that of the Pi turn that returns the result. */
async function callAndClose(binding: any, writer: Writer, previous: Context) {
	const request = mcpCall(binding.bridge);
	const message = await drain(writer);
	const call = message.content.find((block) => block.type === "toolCall");
	if (message.stopReason !== "toolUse" || call?.type !== "toolCall") throw new Error("missing tool turn");
	const context: Context = {
		tools,
		messages: [...previous.messages, message, { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "PRIVATE-RESULT" }], isError: false, timestamp: 2 }],
	};
	return { request, context };
}

/** A prompt that has been sent: its first Pi turn is open. */
async function start(h: ReturnType<typeof harness>, options?: AntigravityStreamOptions) {
	const writer = run(h.runtime, opening, options);
	await vi.waitFor(() => expect(h.prompt).toHaveBeenCalled());
	return { writer, binding: await bindingOf(h.runtime) };
}

/** A prompt whose first tool result has been handed over and written: its second Pi turn is open. */
async function afterResult(h: ReturnType<typeof harness>, options?: AntigravityStreamOptions) {
	const first = await start(h, options);
	const one = await callAndClose(first.binding, first.writer, opening);
	const writer = run(h.runtime, one.context, options);
	await one.request;
	return { binding: first.binding, writer, context: one.context };
}

/** The details of the one abort entry of a turn that ended aborted. */
async function abortDetails(writer: Writer) {
	const message = await drain(writer);
	expect(message.stopReason).toBe("aborted");
	expect(message.errorMessage).toBe(MESSAGE);
	expect(message.diagnostics?.map((entry) => entry.type)).toEqual(["antigravity_abort"]);
	return message.diagnostics![0]!.details;
}

const delivered = { state: "delivered", msSinceSent: expect.any(Number) };
const cancelledReply = { cause: "provider-cancelled", acpStopReason: "cancelled" };
const last = (type: string) => ({ type, msAgo: expect.any(Number) });

describe("updates after a tool result", () => {
	it("records that a silent agent sent none", async () => {
		const h = harness();
		try {
			const turn = await afterResult(h);
			h.finish("cancelled");
			expect(await abortDetails(turn.writer)).toEqual({ ...cancelledReply, toolResultDelivery: delivered, agentOutput: { updates: 0, stderr: "none" } });
		} finally { await h.runtime.close(); }
	});

	it("counts updates that Pi is never shown", async () => {
		const h = harness();
		try {
			const turn = await afterResult(h);
			for (const update of [usage, thought(""), chunk("agent_message_chunk", "")]) h.emit(update);
			h.finish("cancelled");
			expect(await abortDetails(turn.writer)).toEqual({ ...cancelledReply, toolResultDelivery: delivered, agentOutput: { updates: 3, lastUpdate: last("agent_message_chunk"), stderr: "none" } });
		} finally { await h.runtime.close(); }
	});

	it.each([
		["usage_update", usage],
		["available_commands_update", commands],
		["agent_message_chunk", chunk("agent_message_chunk", "")],
	])("names the last update: %s", async (type, update) => {
		const h = harness();
		try {
			const turn = await afterResult(h);
			h.emit(thought("first"));
			h.emit(update);
			h.finish("cancelled");
			expect(await abortDetails(turn.writer)).toEqual({ ...cancelledReply, toolResultDelivery: delivered, agentOutput: { updates: 2, lastUpdate: last(type), stderr: "none" } });
		} finally { await h.runtime.close(); }
	});

	it("measures the last update's age to the cancellation", async () => {
		const h = harness();
		try {
			let time = 500;
			vi.spyOn(performance, "now").mockImplementation(() => time);
			const controller = new AbortController();
			const turn = await afterResult(h, { ownedAssertLive: () => {}, signal: controller.signal });
			time = 1_000;
			h.emit(thought("first"));
			time = 1_750;
			controller.abort();
			time = 9_000;
			expect(await abortDetails(turn.writer)).toEqual({
				cause: "caller-signal",
				acpStopReason: "unread",
				toolResultDelivery: { state: "delivered", msSinceSent: 1_250 },
				agentOutput: { updates: 1, lastUpdate: { type: "agent_thought_chunk", msAgo: 750 }, stderr: "none" },
			});
		} finally { await h.runtime.close(); }
	});

	it("starts a new count with each returned result, not with an immediate error reply", async () => {
		const h = harness();
		try {
			const turn = await afterResult(h);
			h.emit(thought("one"));
			h.emit(thought("two"));
			const two = await callAndClose(turn.binding, turn.writer, turn.context);
			h.emit(thought("while Pi runs the tool"));
			const rejected = httpResponse();
			await mcpCall(turn.binding.bridge, rejected, "pi_missing");
			expect(rejected.writes).toBe(1);
			h.emit(thought("after the error reply"));
			// A returning turn without the ownership guard is refused before anything is handed over, and
			// reports the waiting prompt.
			expect(await abortDetails(run(h.runtime, two.context, {}))).toEqual({
				cause: "binding-mismatch",
				toolResultDelivery: delivered,
				agentOutput: { updates: 4, lastUpdate: last("agent_thought_chunk"), stderr: "none" },
			});

			const third = run(h.runtime, two.context);
			await two.request;
			h.emit(usage);
			h.finish("cancelled");
			expect(await abortDetails(third)).toEqual({ ...cancelledReply, toolResultDelivery: delivered, agentOutput: { updates: 1, lastUpdate: last("usage_update"), stderr: "none" } });
		} finally { await h.runtime.close(); }
	});

	it("does not count updates that arrive after cancellation", async () => {
		const h = harness();
		try {
			let expired = false;
			const controller = new AbortController();
			h.cancel.mockImplementation(async () => {});
			const turn = await afterResult(h, { ownedAssertLive: () => { if (expired) throw abortError(); }, signal: controller.signal });
			h.emit(thought("before"));
			// A refused permission reply records the cause and no snapshot, so the report takes it, later.
			const reply = await (h.runtime as any).requestPermission(turn.binding, {
				sessionId: "PRIVATE-SESSION",
				toolCall: { toolCallId: "native", _meta: { is_mcp_tool_call: true, mcp: { server: "pi-bridge", tool: "pi_echo" } } },
				options: [{ optionId: "once", name: "Once", kind: "allow_once" }],
			});
			expired = true;
			expect(() => assertOwnedDispatch({ jsonrpc: "2.0", id: "permission", result: reply })).toThrow(MESSAGE);
			expired = false;
			controller.abort();
			expect(h.cancel).toHaveBeenCalledTimes(1);
			h.emit(usage);
			h.emit(thought("after"));
			h.finish("cancelled");
			expect(await abortDetails(turn.writer)).toEqual({
				cause: "liveness-lost",
				acpStopReason: "unread",
				toolResultDelivery: delivered,
				agentOutput: { updates: 1, lastUpdate: last("agent_thought_chunk"), stderr: "none" },
			});
		} finally { await h.runtime.close(); }
	});

	it("has no count before the first result, although updates arrived", async () => {
		const h = harness();
		try {
			const first = await start(h);
			h.emit(thought("first reply"));
			h.emit(usage);
			h.finish("cancelled");
			expect(await abortDetails(first.writer)).toEqual({ ...cancelledReply, agentOutput: { stderr: "none" } });
		} finally { await h.runtime.close(); }
	});
});

describe("when stderr was last received", () => {
	it.each<{ name: string; atDispatch: number; afterDispatch?: number; returned: boolean; afterHandover?: number; expected: string }>([
		{ name: "no result, never written", atDispatch: 0, returned: false, expected: "none" },
		{ name: "no result, written before dispatch only", atDispatch: 3, returned: false, expected: "earlier" },
		{ name: "no result, written after dispatch", atDispatch: 0, afterDispatch: 1, returned: false, expected: "since" },
		{ name: "result returned, never written", atDispatch: 0, returned: true, expected: "none" },
		{ name: "written between dispatch and the handover only", atDispatch: 0, afterDispatch: 1, returned: true, expected: "earlier" },
		{ name: "written after the handover", atDispatch: 0, returned: true, afterHandover: 1, expected: "since" },
	])("$name: $expected", async ({ atDispatch, afterDispatch, returned, afterHandover, expected }) => {
		const h = harness({ stderrWrites: atDispatch });
		try {
			let { writer, binding } = await start(h);
			if (returned) {
				const one = await callAndClose(binding, writer, opening);
				// While detached, before the result is returned.
				if (afterDispatch !== undefined) h.process.stderrWrites = afterDispatch;
				writer = run(h.runtime, one.context);
				await one.request;
				if (afterHandover !== undefined) h.process.stderrWrites = afterHandover;
			} else if (afterDispatch !== undefined) h.process.stderrWrites = afterDispatch;
			h.finish("cancelled");
			expect(await abortDetails(writer)).toEqual({
				...cancelledReply,
				...(returned ? { toolResultDelivery: delivered } : {}),
				agentOutput: { ...(returned ? { updates: 0 } : {}), stderr: expected },
			});
		} finally { await h.runtime.close(); }
	});

	it("is absent for a process without that information", async () => {
		const h = harness({});
		try {
			const turn = await afterResult(h);
			h.finish("cancelled");
			expect(await abortDetails(turn.writer)).toEqual({ ...cancelledReply, toolResultDelivery: delivered, agentOutput: { updates: 0 } });
		} finally { await h.runtime.close(); }
	});
});

describe("a failing diagnostic step", () => {
	it("drops only the entry when the clock fails as an update arrives", async () => {
		const h = harness();
		try {
			const controller = new AbortController();
			const turn = await afterResult(h, { ownedAssertLive: () => {}, signal: controller.signal });
			const now = vi.spyOn(performance, "now").mockImplementationOnce(() => { throw new Error("no clock"); });
			h.emit(chunk("agent_message_chunk", "visible"));
			expect(now).toHaveBeenCalledTimes(1);
			now.mockRestore();
			controller.abort();
			const message = await drain(turn.writer);
			expect(message.stopReason).toBe("aborted");
			expect(message.errorMessage).toBe(MESSAGE);
			expect(message.content).toEqual([{ type: "text", text: "visible" }]);
			expect(h.cancel).toHaveBeenCalledTimes(1);
			expect(message.diagnostics).toBeUndefined();
		} finally { await h.runtime.close(); }
	});

	// The count is read when the prompt is sent, at the handover and at the snapshot, in that order.
	it.each([
		["dispatch", 1, [{ toolResultDelivery: delivered }]],
		["handover", 2, [{ toolResultDelivery: delivered, agentOutput: { stderr: "none" } }]],
		["snapshot", 3, []],
	])("keeps the turns and the abort when the stderr count cannot be read at %s", async (_step, failing, entries) => {
		let reads = 0;
		const h = harness(Object.defineProperty({}, "stderrWrites", { get: () => { if (++reads === failing) throw new Error("no count"); return 0; } }));
		try {
			const controller = new AbortController();
			const turn = await afterResult(h, { ownedAssertLive: () => {}, signal: controller.signal });
			controller.abort();
			const message = await drain(turn.writer);
			expect(reads).toBeGreaterThanOrEqual(failing);
			expect(message.stopReason).toBe("aborted");
			expect(message.errorMessage).toBe(MESSAGE);
			expect(h.cancel).toHaveBeenCalledTimes(1);
			expect(message.diagnostics?.map((entry) => entry.details) ?? []).toEqual(entries.map((entry) => ({ cause: "caller-signal", acpStopReason: "unread", ...entry })));
		} finally { await h.runtime.close(); }
	});
});

describe.skipIf(process.platform === "win32")("output of a real agent process", () => {
	isolateOfflineNetwork();

	/**
	 * A sent prompt on a `held-prompt` child behind the real connection. Each `signal()` makes the child send
	 * `output`.
	 */
	async function realAgent(output: { updates?: object[]; stderr?: string }) {
		const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({ ...options, cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "held-prompt", JSON.stringify(output)] }));
		const controller = new AbortController();
		const options: AntigravityStreamOptions = { ownedAssertLive: () => {}, signal: controller.signal };
		const first = run(runtime, opening, options);
		// The child has installed its signal handlers once its thought arrives.
		await vi.waitFor(() => expect(first.message.content.some((block) => block.type === "thinking")).toBe(true), { timeout: 5_000, interval: 10 });
		const binding = await bindingOf(runtime);
		const agent = (binding.connection as AntigravityAcpConnection).process;
		return {
			runtime,
			agent,
			signal: () => agent.child.kill("SIGUSR2"),
			/** Takes the first tool result through the handover; returns the second Pi turn. */
			async returnResult() {
				const one = await callAndClose(binding, first, opening);
				const writer = run(runtime, one.context, options);
				await one.request;
				return writer;
			},
			async abort(writer: Writer) {
				controller.abort();
				return abortDetails(writer);
			},
		};
	}
	const aborted = { cause: "caller-signal", acpStopReason: "unread", toolResultDelivery: delivered };
	const shows = (writer: Writer, text: string) => vi.waitFor(() => expect(writer.message.content).toContainEqual({ type: "text", text }), { timeout: 4_000, interval: 10 });

	it("records stderr received since the handover", async () => {
		const h = await realAgent({ stderr: "note\n" });
		try {
			h.signal();
			await vi.waitFor(() => expect(h.agent.stderrWrites).toBeGreaterThan(0), { timeout: 4_000, interval: 10 });
			const writer = await h.returnResult();
			const before = h.agent.stderrWrites;
			h.signal();
			await vi.waitFor(() => expect(h.agent.stderrWrites).toBeGreaterThan(before), { timeout: 4_000, interval: 10 });
			expect(await h.abort(writer)).toEqual({ ...aborted, agentOutput: { updates: 0, stderr: "since" } });
		} finally { await h.runtime.close(); }
	});

	it("keeps no content, identifier or path of the output", async () => {
		const h = await realAgent({
			updates: [
				thought("PRIVATE-THOUGHT"),
				{ sessionUpdate: "tool_call", toolCallId: "PRIVATE-ID", title: "PRIVATE-TITLE", locations: [{ path: "/PRIVATE/PATH" }] },
				{ sessionUpdate: "plan", entries: [{ content: "PRIVATE-PLAN", priority: "medium", status: "pending" }] },
				{ sessionUpdate: "available_commands_update", availableCommands: [{ name: "PRIVATE-COMMAND", description: "PRIVATE-DESCRIPTION" }] },
				chunk("agent_message_chunk", "PRIVATE-TEXT"),
			],
			stderr: "PRIVATE-STDERR\n",
		});
		try {
			const writer = await h.returnResult();
			h.signal();
			await vi.waitFor(() => expect(h.agent.stderrWrites).toBeGreaterThan(0), { timeout: 4_000, interval: 10 });
			await vi.waitFor(() => expect(writer.message.content.some((block) => block.type === "text" && block.text.endsWith("PRIVATE-TEXT"))).toBe(true), { timeout: 4_000, interval: 10 });
			const details = await h.abort(writer);
			expect(details).toEqual({ ...aborted, agentOutput: { updates: 5, lastUpdate: last("agent_message_chunk"), stderr: "since" } });
			expect(JSON.stringify(details)).not.toMatch(/PRIVATE|fake-session|pi-test/u);
		} finally { await h.runtime.close(); }
	});

	it("does not count an update type the SDK rejects", async () => {
		const rejected = vi.spyOn(console, "error").mockImplementation(() => {});
		const h = await realAgent({ updates: [{ sessionUpdate: "private_future_update" }, chunk("agent_message_chunk", "known")] });
		try {
			const writer = await h.returnResult();
			h.signal();
			await shows(writer, "known");
			expect(rejected).toHaveBeenCalled();
			expect(await h.abort(writer)).toEqual({ ...aborted, agentOutput: { updates: 1, lastUpdate: last("agent_message_chunk"), stderr: "none" } });
		} finally { await h.runtime.close(); }
	});
});
