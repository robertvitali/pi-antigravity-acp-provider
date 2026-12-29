import { ClientSideConnection, type RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { Context, Model } from "@earendil-works/pi-ai";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { boundedNdjsonStream } from "../src/acp/bounded-stream.js";
import type { AntigravityAcpConnection } from "../src/acp/connection.js";
import { abortError } from "../src/acp/errors.js";
import { assertOwnedDispatch } from "../src/acp/owned-dispatch.js";
import { PiMcpBridge } from "../src/mcp/bridge.js";
import { AntigravityRuntime, type AntigravityRuntimeTuning, type AntigravityStreamOptions, MANAGED_AUTH_MARKER } from "../src/runtime.js";

// The real runtime and the real bridge request handler, without a child process or a listening socket.

const MESSAGE = "Antigravity ACP request aborted";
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

beforeEach(() => {
	vi.spyOn(PiMcpBridge.prototype, "start").mockImplementation(async function (this: PiMcpBridge) {
		(this as any).url = "http://127.0.0.1:1/mcp";
		return { type: "http", name: "pi-bridge", url: "http://127.0.0.1:1/mcp", headers: [] };
	});
});
afterEach(() => { vi.restoreAllMocks(); });

function harness(tuning: AntigravityRuntimeTuning = {}) {
	let finish!: (response: { stopReason: string }) => void;
	let fail!: (error: unknown) => void;
	const process = { alive: true, exited: new Promise(() => {}), generation: 1 };
	const prompt = vi.fn((_params: unknown, _signal?: AbortSignal, onDispatch?: () => void) => {
		onDispatch?.();
		return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
	});
	const session = { sessionId: "PRIVATE-SESSION", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }, models: { currentModelId: model.id, availableModels: [] } };
	const cancel = vi.fn(async () => { finish({ stopReason: "cancelled" }); });
	const runtime = new AntigravityRuntime(() => ({
		process, prompt, cancel,
		initialize: async () => ({ authMethods: [{ id: "oauth-personal" }], agentCapabilities: { mcpCapabilities: { http: true } } }),
		newSession: async () => session,
		setModel: async () => {},
		close: async () => { process.alive = false; },
	}) as unknown as AntigravityAcpConnection, "default", undefined, tuning);
	const binding = async () => (await [...(runtime as any).bindings.values()][0]) as any;
	const dispatched = () => vi.waitFor(() => expect(prompt).toHaveBeenCalled());
	return { runtime, prompt, cancel, binding, dispatched, finish: (stopReason: string) => finish({ stopReason }), fail: (error: unknown) => fail(error), respond: (value: unknown) => finish(value as { stopReason: string }) };
}

/** An HTTP response for the bridge. `write` decides how each frame is acknowledged. */
function httpResponse(write: (done: (error?: Error) => void) => void = (done) => done()) {
	const response = Object.assign(new EventEmitter(), {
		destroyed: false,
		writableFinished: false,
		headersSent: false,
		statusCode: 200,
		setHeader: () => {},
		write: (_value: unknown, done: (error?: Error) => void) => { write(done); return true; },
		end: () => { response.writableFinished = true; },
		destroy: () => { response.destroyed = true; response.emit("close"); },
	});
	return response;
}

function mcpCall(bridge: any, response = httpResponse()): Promise<void> {
	const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pi_echo", arguments: { text: "PRIVATE-ARGUMENT" } } };
	const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
		url: "/mcp",
		method: "POST",
		headers: { authorization: `Bearer ${bridge.token}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
	});
	return (bridge.handle(request, response) as Promise<void>).catch(() => undefined);
}

async function drain(writer: ReturnType<AntigravityRuntime["stream"]>) {
	for await (const event of writer.stream) void event;
	return writer.message;
}

function expectAbort(message: Awaited<ReturnType<typeof drain>>, details: Record<string, unknown>) {
	expect(message.stopReason).toBe("aborted");
	expect(message.errorMessage).toBe(MESSAGE);
	expect(message.diagnostics).toEqual([{ type: "antigravity_abort", timestamp: expect.any(Number), details }]);
}

const delivery = (state: string, extra: Record<string, unknown> = {}) => ({ state, msSinceSent: expect.any(Number), ...extra });

/** A first Pi turn that closes with the agent's MCP call, leaving the prompt detached. */
async function toolTurn(h: ReturnType<typeof harness>, options: { ownedAssertLive?: () => void } = { ownedAssertLive: () => {} }, response = httpResponse()) {
	const first = h.runtime.stream(model, opening, { sessionId: "pi-test", apiKey: MANAGED_AUTH_MARKER, ...options });
	await h.dispatched();
	const binding = await h.binding();
	const request = mcpCall(binding.bridge, response);
	const message = await drain(first);
	const call = message.content.find((block) => block.type === "toolCall");
	if (message.stopReason !== "toolUse" || !call || call.type !== "toolCall") throw new Error("missing tool turn");
	const context: Context = {
		tools,
		messages: [...opening.messages, message, { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "PRIVATE-RESULT" }], isError: false, timestamp: 2 }],
	};
	const resume = (signal?: AbortSignal) => h.runtime.stream(model, context, { sessionId: "pi-test", apiKey: MANAGED_AUTH_MARKER, ...options, ...(signal ? { signal } : {}) });
	const pending = binding.prompt.tools.get(call.id);
	/** Runs `action` once the runtime has handed the result to the bridge, before the bridge writes it. */
	const onResult = (action: () => void) => {
		const resolve = pending.resolve;
		pending.resolve = (result: unknown) => { resolve(result); action(); };
	};
	return { binding, context, request, response, resume, onResult };
}

describe("abort cause", () => {
	it("records a provider cancelled reply", async () => {
		const h = harness();
		try {
			const writer = h.runtime.stream(model, opening, { sessionId: "pi-test" });
			await h.dispatched();
			h.finish("cancelled");
			const message = await drain(writer);
			expectAbort(message, { cause: "provider-cancelled", acpStopReason: "cancelled" });
			expect(message.rawStopReason).toBe("cancelled");
			expect(h.cancel).not.toHaveBeenCalled();
		} finally { await h.runtime.close(); }
	});

	it("records a caller abort signal", async () => {
		const h = harness();
		try {
			const controller = new AbortController();
			const writer = h.runtime.stream(model, opening, { sessionId: "pi-test", signal: controller.signal });
			await h.dispatched();
			controller.abort();
			const message = await drain(writer);
			expectAbort(message, { cause: "caller-signal", acpStopReason: "unread" });
			expect(message.rawStopReason).toBeUndefined();
		} finally { await h.runtime.close(); }
	});

	it("records a signal that was aborted before anything was sent", async () => {
		const h = harness();
		try {
			const message = await drain(h.runtime.stream(model, opening, { sessionId: "pi-test", signal: AbortSignal.abort() }));
			expect(message.stopReason).toBe("aborted");
			expect(message.diagnostics?.[0]?.details).toEqual({ cause: "caller-signal" });
			expect(h.prompt).not.toHaveBeenCalled();
		} finally { await h.runtime.close(); }
	});

	it("records an ownership guard that aborts", async () => {
		const h = harness();
		try {
			const message = await drain(h.runtime.stream(model, opening, { sessionId: "pi-test", ownedAssertLive: () => { throw abortError(); } }));
			expectAbort(message, { cause: "liveness-lost" });
		} finally { await h.runtime.close(); }
	});

	it("records an expired Pi tool deadline", async () => {
		const h = harness({ toolTimeoutMs: 10 });
		try {
			const writer = h.runtime.stream(model, opening, { sessionId: "pi-test", ownedAssertLive: () => {} });
			await h.dispatched();
			const request = mcpCall((await h.binding()).bridge);
			expectAbort(await drain(writer), { cause: "deadline", acpStopReason: "unread" });
			await request;
		} finally { await h.runtime.close(); }
	});

	it("keeps only protocol values of the ACP stop reason", async () => {
		const h = harness();
		try {
			// Read once for the raw value and once to classify, as before; only the first is reported.
			let reads = 0;
			const writer = h.runtime.stream(model, opening, { sessionId: "pi-test" });
			await h.dispatched();
			h.respond({ get stopReason() { return ++reads === 1 ? "PRIVATE-STOP-REASON" : "cancelled"; } });
			expectAbort(await drain(writer), { cause: "provider-cancelled", acpStopReason: "other" });
			expect(reads).toBe(2);
		} finally { await h.runtime.close(); }
	});
});

describe("abort cause around a Pi tool result", () => {
	it("records a result that could not be written, without any content", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h, { ownedAssertLive: () => {} }, httpResponse((done) => done(new Error("PRIVATE-WRITE-ERROR"))));
			const message = await drain(turn.resume());
			expectAbort(message, { cause: "tool-result-delivery-failed", acpStopReason: "unread", toolResultDelivery: delivery("failed", { failure: "not-written" }), agentOutput: { updates: 0 } });
			expect(JSON.stringify(message.diagnostics)).not.toMatch(/PRIVATE|pi-test|echo|127\.0\.0\.1/u);
			await turn.request;
		} finally { await h.runtime.close(); }
	});

	it("records a result whose MCP request had closed", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h);
			turn.response.destroy();
			expectAbort(await drain(turn.resume()), { cause: "tool-result-delivery-failed", acpStopReason: "unread", toolResultDelivery: delivery("failed", { failure: "request-closed" }), agentOutput: { updates: 0 } });
			await turn.request;
		} finally { await h.runtime.close(); }
	});

	it("records a result refused because liveness was lost", async () => {
		const h = harness();
		try {
			let expired = false;
			const turn = await toolTurn(h, { ownedAssertLive: () => { if (expired) throw new Error("expired"); } });
			turn.onResult(() => { expired = true; });
			expectAbort(await drain(turn.resume()), {
				cause: "tool-result-delivery-failed",
				acpStopReason: "unread",
				toolResultDelivery: delivery("failed", { failure: "guard-rejected", rejectedBy: "liveness-lost" }),
				agentOutput: { updates: 0 },
			});
			await turn.request;
		} finally { await h.runtime.close(); }
	});

	it("keeps the caller signal when the delivery then fails", async () => {
		const h = harness();
		try {
			const controller = new AbortController();
			// Unanswered until the delivery has failed too, so both decisions precede the report.
			h.cancel.mockImplementation(async () => {});
			const turn = await toolTurn(h);
			turn.onResult(() => { controller.abort(); });
			const writer = turn.resume(controller.signal);
			await turn.request;
			h.finish("cancelled");
			const message = await drain(writer);
			expectAbort(message, { cause: "caller-signal", acpStopReason: "unread", toolResultDelivery: delivery("pending"), agentOutput: { updates: 0 } });
		} finally { await h.runtime.close(); }
	});

	it("keeps the failed delivery when the caller aborts afterwards", async () => {
		const h = harness();
		try {
			const controller = new AbortController();
			h.cancel.mockImplementation(async () => {});
			const turn = await toolTurn(h, { ownedAssertLive: () => {} }, httpResponse((done) => done(new Error("closed"))));
			const writer = turn.resume(controller.signal);
			await vi.waitFor(() => expect(h.cancel).toHaveBeenCalled());
			controller.abort();
			h.finish("end_turn");
			expectAbort(await drain(writer), { cause: "tool-result-delivery-failed", acpStopReason: "unread", toolResultDelivery: delivery("failed", { failure: "not-written" }), agentOutput: { updates: 0 } });
			await turn.request;
		} finally { await h.runtime.close(); }
	});

	it("records a delivered result before a provider cancelled reply", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h);
			const writer = turn.resume();
			await turn.request;
			h.finish("cancelled");
			expectAbort(await drain(writer), { cause: "provider-cancelled", acpStopReason: "cancelled", toolResultDelivery: delivery("delivered"), agentOutput: { updates: 0 } });
		} finally { await h.runtime.close(); }
	});

	it("marks the delivery of an unowned prompt as untracked", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h, {});
			const writer = turn.resume();
			await turn.request;
			h.finish("cancelled");
			expectAbort(await drain(writer), { cause: "provider-cancelled", acpStopReason: "cancelled", toolResultDelivery: delivery("untracked"), agentOutput: { updates: 0 } });
		} finally { await h.runtime.close(); }
	});

	it("records a refused permission reply as a binding mismatch", async () => {
		const h = harness();
		try {
			let release!: () => void;
			const turn = await toolTurn(h, { ownedAssertLive: () => {} }, httpResponse((done) => { release = () => done(); }));
			// Asked while no Pi turn is open. The reply's guard runs where the connection writes it.
			const reply = await (h.runtime as any).requestPermission(turn.binding, {
				sessionId: "PRIVATE-SESSION",
				toolCall: { toolCallId: "native", _meta: { is_mcp_tool_call: true, mcp: { server: "pi-bridge", tool: "pi_echo" } } },
				options: [{ optionId: "once", name: "Once", kind: "allow_once" }],
			});
			let refused: unknown;
			try { assertOwnedDispatch({ jsonrpc: "2.0", id: "permission", result: reply }); } catch (error) { refused = error; }
			const writer = turn.resume();
			await vi.waitFor(() => expect(release).toBeTypeOf("function"));
			h.fail(refused);
			expectAbort(await drain(writer), { cause: "binding-mismatch", toolResultDelivery: delivery("pending"), agentOutput: { updates: 0 } });
			release();
			await turn.request;
		} finally { await h.runtime.close(); }
	});
});

const permission = {
	sessionId: "PRIVATE-SESSION",
	toolCall: { toolCallId: "native", _meta: { is_mcp_tool_call: true, mcp: { server: "pi-bridge", tool: "pi_echo" } } },
	options: [{ optionId: "once", name: "Once", kind: "allow_once" as const }],
};

/** Asks for a permission and returns what refusing to write the reply throws, if it is refused. */
const askPermission = async (h: ReturnType<typeof harness>, binding: unknown) => {
	const reply = await (h.runtime as any).requestPermission(binding, permission);
	return () => {
		try { assertOwnedDispatch({ jsonrpc: "2.0", id: "permission", result: reply }); } catch (error) { return error; }
		throw new Error("expected permission refusal");
	};
};

describe("abort cause decided first", () => {
	it.each(["binding-mismatch", "liveness-lost"])("keeps a refused permission reply (%s) when the caller aborts afterwards", async (cause) => {
		const h = harness();
		try {
			let release!: () => void;
			let expired = false;
			const controller = new AbortController();
			const turn = await toolTurn(h, { ownedAssertLive: () => { if (expired) throw abortError(); } }, httpResponse((done) => { release = () => done(); }));
			// Asked while no Pi turn is open, the reply is bound to none; asked during one, only liveness can refuse it.
			const early = cause === "binding-mismatch" ? await askPermission(h, turn.binding) : undefined;
			const writer = turn.resume(controller.signal);
			await vi.waitFor(() => expect(release).toBeTypeOf("function"));
			const refuse = early ?? await askPermission(h, turn.binding);
			expired = cause === "liveness-lost";
			const refused = refuse();
			h.fail(refused);
			controller.abort();
			expectAbort(await drain(writer), { cause, toolResultDelivery: delivery("pending"), agentOutput: { updates: 0 } });
			release();
			await turn.request;
		} finally { await h.runtime.close(); }
	});

	it.each([false, true])("keeps a permission send refused inside the ACP SDK, caller abort following: %s", async (race) => {
		const h = harness();
		let inbound!: ReadableStreamDefaultController<Uint8Array>;
		let reply: RequestPermissionResponse;
		let rejected = false;
		let release: (() => void) | undefined;
		const controller = new AbortController();
		const transport = boundedNdjsonStream(new WritableStream<Uint8Array>(), new ReadableStream<Uint8Array>({ start(c) { inbound = c; } }), {
			beforeWrite(message) {
				try { assertOwnedDispatch(message); }
				catch (error) {
					rejected = true;
					if (race) queueMicrotask(() => controller.abort());
					throw error;
				}
			},
		});
		const client = new ClientSideConnection(() => ({ requestPermission: async () => reply, sessionUpdate: async () => {} }), transport);
		h.prompt.mockImplementation((_params, _signal, onDispatch) => {
			onDispatch?.();
			return client.prompt({ sessionId: "PRIVATE-SESSION", prompt: [] });
		});
		h.cancel.mockImplementation(async () => {});
		try {
			const turn = await toolTurn(h, { ownedAssertLive: () => {} }, httpResponse((done) => { release = () => done(); }));
			reply = await (h.runtime as any).requestPermission(turn.binding, permission);
			const writer = turn.resume(controller.signal);
			await vi.waitFor(() => expect(release).toBeTypeOf("function"));
			inbound.enqueue(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", method: "session/request_permission", id: 42, params: permission })}\n`));
			const message = await drain(writer);
			expect(rejected).toBe(true);
			expect(controller.signal.aborted).toBe(race);
			expectAbort(message, { cause: "binding-mismatch", toolResultDelivery: delivery("pending"), agentOutput: { updates: 0 } });
		} finally { release?.(); inbound.close(); await h.runtime.close(); }
	});

	it("keeps lost liveness at the prompt send when the caller aborts afterwards", async () => {
		const h = harness();
		try {
			let expired = false;
			const controller = new AbortController();
			h.prompt.mockImplementation(async () => {
				expired = true;
				try { assertOwnedDispatch({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: {} }); }
				catch (error) { controller.abort(); throw error; }
				throw new Error("expected dispatch refusal");
			});
			const message = await drain(h.runtime.stream(model, opening, {
				sessionId: "pi-test",
				signal: controller.signal,
				ownedAssertLive: () => { if (expired) throw abortError(); },
			}));
			expectAbort(message, { cause: "liveness-lost" });
		} finally { await h.runtime.close(); }
	});

	it("keeps the caller signal when the ownership guard fails after it", async () => {
		const h = harness();
		try {
			const controller = new AbortController();
			const message = await drain(h.runtime.stream(model, opening, {
				sessionId: "pi-test",
				signal: controller.signal,
				ownedAssertLive: () => { controller.abort(); throw abortError(); },
			}));
			expectAbort(message, { cause: "caller-signal" });
		} finally { await h.runtime.close(); }
	});

	it("does not carry a cause into another request through a reused error", async () => {
		const h = harness();
		const error = abortError();
		try {
			const guarded = h.runtime.stream(model, opening, { ownedAssertLive: () => { throw error; } });
			expectAbort(await drain(guarded), { cause: "liveness-lost" });
			const other = h.runtime.stream(model, opening, { signal: AbortSignal.abort(error) });
			expectAbort(await drain(other), { cause: "caller-signal" });
			expect(h.prompt).not.toHaveBeenCalled();
		} finally { await h.runtime.close(); }
	});

	it("honors an inherited, already aborted signal on owned options", async () => {
		const h = harness();
		try {
			const options = Object.assign(Object.create({ signal: AbortSignal.abort() }), { ownedAssertLive: () => {} });
			const writer = h.runtime.stream(model, opening, options);
			await vi.waitFor(() => expect(writer.message.errorMessage !== undefined || h.prompt.mock.calls.length > 0).toBe(true));
			// Answer a wrongly sent prompt, so a regression fails here instead of timing out.
			if (h.prompt.mock.calls.length > 0) h.finish("end_turn");
			const message = await drain(writer);
			expect(h.prompt).not.toHaveBeenCalled();
			expect(message.stopReason).toBe("aborted");
			// The signal's own reason, not this adapter's abort text.
			expect(message.errorMessage).toBe("This operation was aborted");
			expect(message.diagnostics?.map((entry) => entry.details)).toEqual([{ cause: "caller-signal" }]);
		} finally { await h.runtime.close(); }
	});
});

describe("abort cause on the remaining paths", () => {
	it("records a returning turn that dropped the ownership guard", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h);
			const writer = h.runtime.stream(model, turn.context, { sessionId: "pi-test", apiKey: MANAGED_AUTH_MARKER });
			expectAbort(await drain(writer), { cause: "binding-mismatch" });
		} finally { await h.runtime.close(); }
	});

	it.each([
		[false, "liveness-lost"],
		[true, "binding-mismatch"],
	])("records a returning turn refused on attach, after an earlier refusal of the prompt: %s", async (earlier, cause) => {
		const h = harness();
		try {
			let expired = false;
			const turn = await toolTurn(h, { ownedAssertLive: () => { if (expired) throw abortError(); } });
			if (earlier) (await askPermission(h, turn.binding))();
			// The result is first read after the call's own checks, on the way into the attach.
			const result = turn.context.messages.at(-1) as { content: unknown };
			const content = result.content;
			Object.defineProperty(result, "content", { get: () => { expired = true; return content; } });
			expectAbort(await drain(turn.resume()), { cause });
		} finally { await h.runtime.close(); }
	});

	it("records a provider shutdown during an owned prompt", async () => {
		const h = harness();
		try {
			const writer = h.runtime.stream(model, opening, { sessionId: "pi-test", ownedAssertLive: () => {} });
			await h.dispatched();
			await h.runtime.close();
			expectAbort(await drain(writer), { cause: "provider-shutdown", acpStopReason: "unread" });
		} finally { await h.runtime.close(); }
	});

	it("records an abort nothing here decided as other", async () => {
		const h = harness();
		try {
			const writer = h.runtime.stream(model, opening, { sessionId: "pi-test" });
			await h.dispatched();
			h.fail(abortError());
			expectAbort(await drain(writer), { cause: "other" });
		} finally { await h.runtime.close(); }
	});
});

describe("diagnostics do not observe options on their own", () => {
	/** The message once the call ends, answering a prompt that a regression sends or leaves unsent. */
	const settle = async (h: ReturnType<typeof harness>, writer: ReturnType<AntigravityRuntime["stream"]>) => {
		await vi.waitFor(() => expect(writer.message.errorMessage !== undefined || h.prompt.mock.calls.length > 0).toBe(true));
		if (h.prompt.mock.calls.length > 0) h.finish("end_turn");
		return drain(writer);
	};

	it("honors a non-enumerable, already aborted signal on owned options", async () => {
		const h = harness();
		try {
			const options = Object.defineProperty({ ownedAssertLive: () => {} }, "signal", { value: AbortSignal.abort() });
			const message = await settle(h, h.runtime.stream(model, opening, options));
			expect(h.prompt).not.toHaveBeenCalled();
			expect(message.stopReason).toBe("aborted");
			expect(message.errorMessage).toBe("This operation was aborted");
		} finally { await h.runtime.close(); }
	});

	it("runs the first ownership check before reading a lazily initialized signal", async () => {
		const h = harness();
		let initialized = false;
		const signal = new AbortController().signal;
		try {
			const options = { sessionId: "pi-test", ownedAssertLive() { initialized = true; }, get signal() {
				if (!initialized) throw new Error("signal read before ownership guard");
				return signal;
			} };
			const message = await settle(h, h.runtime.stream(model, opening, options));
			expect({ outcome: message.stopReason, text: message.errorMessage, sends: h.prompt.mock.calls.length }).toEqual({ outcome: "stop", text: undefined, sends: 1 });
		} finally { await h.runtime.close(); }
	});

	it("does not read the signal when the dispatch ownership guard runs", async () => {
		const h = harness();
		let duringDispatch = false;
		let dispatchRead = false;
		try {
			h.prompt.mockImplementation(async (_params, _signal, onDispatch) => {
				duringDispatch = true;
				try { assertOwnedDispatch({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: {} }); }
				finally { duringDispatch = false; }
				onDispatch?.();
				return { stopReason: "end_turn" };
			});
			const options = { sessionId: "pi-test", ownedAssertLive() { if (duringDispatch && dispatchRead) throw abortError(); }, get signal(): AbortSignal | undefined {
				if (duringDispatch) dispatchRead = true;
				return undefined;
			} };
			const message = await drain(h.runtime.stream(model, opening, options as AntigravityStreamOptions));
			expect({ outcome: message.stopReason, text: message.errorMessage, dispatchRead }).toEqual({ outcome: "stop", text: undefined, dispatchRead: false });
		} finally { await h.runtime.close(); }
	});

	it("reports a prompt failure without reading the signal first", async () => {
		const h = harness();
		let writer!: ReturnType<AntigravityRuntime["stream"]>;
		let rejecting = false;
		let readEarly = false;
		try {
			const options = { sessionId: "pi-test", get signal(): AbortSignal | undefined {
				if (rejecting && !writer.message.errorMessage && !readEarly) {
					readEarly = true;
					throw abortError();
				}
				return undefined;
			} };
			writer = h.runtime.stream(model, opening, options as AntigravityStreamOptions);
			await h.dispatched();
			rejecting = true;
			h.fail(new Error("original prompt failure"));
			const message = await drain(writer);
			expect({ outcome: message.stopReason, text: message.errorMessage }).toEqual({ outcome: "error", text: "original prompt failure" });
		} finally { await h.runtime.close(); }
	});
});

describe("abort cause from what the runtime already knows", () => {
	/** Runs `action` when the message content is first read. */
	const whenRead = (message: unknown, action: () => void) => {
		const target = message as { content: unknown };
		const content = target.content;
		Object.defineProperty(target, "content", { configurable: true, get: () => { action(); return content; } });
	};

	it("keeps the caller signal when it fires before attach refuses a dropped guard", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h);
			const controller = new AbortController();
			whenRead(turn.context.messages.at(-1), () => controller.abort());
			const writer = h.runtime.stream(model, turn.context, { sessionId: "pi-test", apiKey: MANAGED_AUTH_MARKER, signal: controller.signal });
			expectAbort(await drain(writer), { cause: "caller-signal" });
		} finally { await h.runtime.close(); }
	});

	it.each([
		[false, "caller-signal"],
		[true, "binding-mismatch"],
	])("keeps the prompt's state when the guard and the signal fail an attach, after an earlier refusal: %s", async (earlier, cause) => {
		const h = harness();
		try {
			let expired = false;
			const controller = new AbortController();
			const ownedAssertLive = () => { if (expired) { controller.abort(); throw new Error("expired"); } };
			const turn = await toolTurn(h, { ownedAssertLive });
			// A second tool turn, so the waiting prompt holds a delivered result.
			const second = turn.resume();
			await turn.request;
			const request = mcpCall(turn.binding.bridge);
			const answer = await drain(second);
			const call = answer.content.find((block) => block.type === "toolCall");
			if (answer.stopReason !== "toolUse" || call?.type !== "toolCall") throw new Error("missing tool turn");
			const context: Context = { tools, messages: [...turn.context.messages, answer, { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "PRIVATE-RESULT" }], isError: false, timestamp: 3 }] };
			if (earlier) (await askPermission(h, turn.binding))();
			whenRead(context.messages.at(-1), () => { expired = true; });
			const message = await drain(h.runtime.stream(model, context, { sessionId: "pi-test", apiKey: MANAGED_AUTH_MARKER, ownedAssertLive, signal: controller.signal }));
			expect(message.stopReason).toBe("aborted");
			expect(message.errorMessage).toBe("expired");
			expect(message.diagnostics?.map((entry) => entry.details)).toEqual([{ cause, toolResultDelivery: delivery("delivered"), agentOutput: { updates: 0 } }]);
			await h.runtime.close();
			await request;
		} finally { await h.runtime.close(); }
	});

	it("records a signal that fires while the prompt is built", async () => {
		const h = harness();
		try {
			const controller = new AbortController();
			const context: Context = { tools, messages: [{ role: "user", content: "PRIVATE-PROMPT", timestamp: 1 }] };
			whenRead(context.messages[0], () => controller.abort());
			const message = await drain(h.runtime.stream(model, context, { sessionId: "pi-test", signal: controller.signal }));
			expectAbort(message, { cause: "caller-signal" });
			expect(h.prompt).not.toHaveBeenCalled();
		} finally { await h.runtime.close(); }
	});

	// The signal is not read when a model change fails, so its abort is never guessed to be the caller's.
	it.each(["fired", "live", "none"] as const)("does not guess a caller signal for an abort during a model change: signal %s", async (kind) => {
		const h = harness();
		try {
			const controller = new AbortController();
			const first = h.runtime.stream(model, opening, { sessionId: "pi-test" });
			await h.dispatched();
			h.finish("end_turn");
			const answer = await drain(first);
			(await h.binding()).connection.setModel = async () => { if (kind === "fired") controller.abort(); throw abortError(); };
			const context: Context = { tools, messages: [...opening.messages, answer, { role: "user", content: "again", timestamp: 3 }] };
			const message = await drain(h.runtime.stream({ ...model, id: "gemini-other" }, context, { sessionId: "pi-test", ...(kind === "none" ? {} : { signal: controller.signal }) }));
			expectAbort(message, { cause: "other" });
		} finally { await h.runtime.close(); }
	});

	it("records lost liveness when the guard refuses the model change", async () => {
		const h = harness();
		try {
			let expired = false;
			const options = { sessionId: "pi-test", ownedAssertLive: () => { if (expired) throw abortError(); } };
			const first = h.runtime.stream(model, opening, options);
			await h.dispatched();
			h.finish("end_turn");
			const answer = await drain(first);
			(await h.binding()).connection.setModel = async () => {
				expired = true;
				assertOwnedDispatch({ jsonrpc: "2.0", id: 1, method: "session/set_model", params: {} });
			};
			const context: Context = { tools, messages: [...opening.messages, answer, { role: "user", content: "again", timestamp: 3 }] };
			expectAbort(await drain(h.runtime.stream({ ...model, id: "gemini-other" }, context, options)), { cause: "liveness-lost" });
		} finally { await h.runtime.close(); }
	});

	it("reports the abort without an entry when the diagnostic itself fails", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h);
			const writer = turn.resume();
			await turn.request;
			const clock = vi.spyOn(performance, "now").mockImplementation(() => { throw new Error("no clock"); });
			h.finish("cancelled");
			const message = await drain(writer);
			clock.mockRestore();
			expect(message.stopReason).toBe("aborted");
			expect(message.errorMessage).toBe(MESSAGE);
			expect(message.diagnostics).toBeUndefined();
		} finally { await h.runtime.close(); }
	});
});

describe("abort diagnostics leave the ACP reply and a failed snapshot alone", () => {
	it("does not read a reply discarded after a local cancellation", async () => {
		const h = harness();
		try {
			const controller = new AbortController();
			const stopReason = vi.fn(() => { throw new Error("discarded reply was inspected"); });
			h.cancel.mockImplementation(async () => {});
			const writer = h.runtime.stream(model, opening, { sessionId: "temp", signal: controller.signal });
			await h.dispatched();
			controller.abort();
			h.respond({ get stopReason() { return stopReason(); } });
			expectAbort(await drain(writer), { cause: "caller-signal", acpStopReason: "unread" });
			expect(stopReason).not.toHaveBeenCalled();
		} finally { await h.runtime.close(); }
	});

	it("reads a successful reply's stop reason no more often than before", async () => {
		const h = harness();
		try {
			let reads = 0;
			const writer = h.runtime.stream(model, opening, { sessionId: "temp" });
			await h.dispatched();
			h.respond({ get stopReason() {
				if (++reads > 2) throw new Error("unexpected extra stopReason read");
				return "end_turn";
			} });
			const message = await drain(writer);
			expect({ stop: message.stopReason, error: message.errorMessage, reads }).toEqual({ stop: "stop", error: undefined, reads: 2 });
		} finally { await h.runtime.close(); }
	});

	it("drops the entry when the snapshot at cancellation could not be taken", async () => {
		const h = harness();
		try {
			const controller = new AbortController();
			const turn = await toolTurn(h);
			h.cancel.mockImplementation(async () => {});
			turn.onResult(() => {
				const realNow = performance.now.bind(performance);
				vi.spyOn(performance, "now").mockImplementation(realNow).mockImplementationOnce(() => { throw new Error("no clock"); });
				controller.abort();
			});
			const writer = turn.resume(controller.signal);
			await turn.request;
			h.finish("cancelled");
			const message = await drain(writer);
			expect(message.stopReason).toBe("aborted");
			expect(message.errorMessage).toBe(MESSAGE);
			expect(h.cancel).toHaveBeenCalledTimes(1);
			expect(message.diagnostics).toBeUndefined();
		} finally { await h.runtime.close(); }
	});

	it.each([false, true])("records a refused permission reply during a model change, not a caller signal (live signal given: %s)", async (withSignal) => {
		const h = harness();
		let inbound!: ReadableStreamDefaultController<Uint8Array>;
		let modelSent = false;
		let replyRefused = false;
		const transport = boundedNdjsonStream(new WritableStream<Uint8Array>(), new ReadableStream<Uint8Array>({ start(c) { inbound = c; } }), {
			beforeWrite(message) {
				if ("method" in message && message.method === "session/set_model") modelSent = true;
				try { assertOwnedDispatch(message); } catch (error) { replyRefused = true; throw error; }
			},
		});
		try {
			const options = { sessionId: "pi-test", ownedAssertLive: () => {}, ...(withSignal ? { signal: new AbortController().signal } : {}) };
			const first = h.runtime.stream(model, opening, options);
			await h.dispatched();
			h.finish("end_turn");
			const answer = await drain(first);
			const binding = await h.binding();
			const client = new ClientSideConnection(() => ({ requestPermission: async (permission) => (h.runtime as any).requestPermission(binding, permission), sessionUpdate: async () => {} }), transport);
			binding.connection.setModel = (sessionId: string, modelId: string, signal?: AbortSignal) => {
				expect(signal === undefined).toBe(!withSignal);
				return client.unstable_setSessionModel({ sessionId, modelId });
			};
			const context: Context = { tools, messages: [...opening.messages, answer, { role: "user", content: "again", timestamp: 3 }] };
			const writer = h.runtime.stream({ ...model, id: "gemini-other" }, context, options);
			await vi.waitFor(() => expect(modelSent).toBe(true));
			const params = { sessionId: binding.session.sessionId, toolCall: { toolCallId: "native" }, options: [{ optionId: "once", name: "Once", kind: "allow_once" }] };
			inbound.enqueue(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", method: "session/request_permission", id: 42, params }) + "\n"));
			const message = await drain(writer);
			expect(replyRefused).toBe(true);
			expectAbort(message, { cause: "binding-mismatch" });
		} finally { inbound.close(); await h.runtime.close(); }
	});

	it("does not report unread when the reply's own accessor aborts", async () => {
		const h = harness();
		try {
			const writer = h.runtime.stream(model, opening, { sessionId: "temp" });
			await h.dispatched();
			h.respond({ get stopReason(): string { throw abortError(); } });
			expectAbort(await drain(writer), { cause: "other" });
		} finally { await h.runtime.close(); }
	});

	it("still cancels and closes when the snapshot cannot be computed", async () => {
		const h = harness();
		try {
			const controller = new AbortController();
			const turn = await toolTurn(h);
			const writer = turn.resume(controller.signal);
			await turn.request;
			const round = vi.spyOn(Math, "round").mockImplementationOnce(() => { throw new Error("no rounding"); });
			controller.abort();
			round.mockRestore();
			const message = await drain(writer);
			expect(message.stopReason).toBe("aborted");
			expect(message.errorMessage).toBe(MESSAGE);
			expect(h.cancel).toHaveBeenCalledTimes(1);
			expect(message.diagnostics).toBeUndefined();
		} finally { await h.runtime.close(); }
	});
});
