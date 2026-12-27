import type { Context, Model } from "@earendil-works/pi-ai";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AntigravityAcpConnection } from "../src/acp/connection.js";
import { abortError } from "../src/acp/errors.js";
import { assertOwnedDispatch } from "../src/acp/owned-dispatch.js";
import { PiMcpBridge } from "../src/mcp/bridge.js";
import { AntigravityRuntime, type AntigravityRuntimeTuning, MANAGED_AUTH_MARKER } from "../src/runtime.js";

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
	return { runtime, prompt, cancel, binding, dispatched, finish: (stopReason: string) => finish({ stopReason }), fail: (error: unknown) => fail(error) };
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
	return { binding, request, response, resume, onResult };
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
			expectAbort(message, { cause: "caller-signal", acpStopReason: "cancelled" });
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
			expectAbort(await drain(writer), { cause: "deadline", acpStopReason: "cancelled" });
			await request;
		} finally { await h.runtime.close(); }
	});

	it("keeps only protocol values of the ACP stop reason", async () => {
		const h = harness();
		try {
			const controller = new AbortController();
			h.cancel.mockImplementation(async () => { h.finish("PRIVATE-STOP-REASON"); });
			const writer = h.runtime.stream(model, opening, { sessionId: "pi-test", signal: controller.signal });
			await h.dispatched();
			controller.abort();
			expectAbort(await drain(writer), { cause: "caller-signal", acpStopReason: "other" });
		} finally { await h.runtime.close(); }
	});
});

describe("abort cause around a Pi tool result", () => {
	it("records a result that could not be written, without any content", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h, { ownedAssertLive: () => {} }, httpResponse((done) => done(new Error("PRIVATE-WRITE-ERROR"))));
			const message = await drain(turn.resume());
			expectAbort(message, { cause: "tool-result-delivery-failed", acpStopReason: "cancelled", toolResultDelivery: delivery("failed", { failure: "not-written" }) });
			expect(JSON.stringify(message.diagnostics)).not.toMatch(/PRIVATE|pi-test|echo|127\.0\.0\.1/u);
			await turn.request;
		} finally { await h.runtime.close(); }
	});

	it("records a result whose MCP request had closed", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h);
			turn.response.destroy();
			expectAbort(await drain(turn.resume()), { cause: "tool-result-delivery-failed", acpStopReason: "cancelled", toolResultDelivery: delivery("failed", { failure: "request-closed" }) });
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
				acpStopReason: "cancelled",
				toolResultDelivery: delivery("failed", { failure: "guard-rejected", rejectedBy: "liveness-lost" }),
			});
			await turn.request;
		} finally { await h.runtime.close(); }
	});

	it("keeps the caller signal when the delivery then fails", async () => {
		const h = harness();
		try {
			const controller = new AbortController();
			const turn = await toolTurn(h);
			turn.onResult(() => { controller.abort(); });
			const message = await drain(turn.resume(controller.signal));
			await turn.request;
			expectAbort(message, { cause: "caller-signal", acpStopReason: "cancelled", toolResultDelivery: delivery("pending") });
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
			expectAbort(await drain(writer), { cause: "tool-result-delivery-failed", acpStopReason: "end_turn", toolResultDelivery: delivery("failed", { failure: "not-written" }) });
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
			expectAbort(await drain(writer), { cause: "provider-cancelled", acpStopReason: "cancelled", toolResultDelivery: delivery("delivered") });
		} finally { await h.runtime.close(); }
	});

	it("marks the delivery of an unowned prompt as untracked", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h, {});
			const writer = turn.resume();
			await turn.request;
			h.finish("cancelled");
			expectAbort(await drain(writer), { cause: "provider-cancelled", acpStopReason: "cancelled", toolResultDelivery: delivery("untracked") });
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
			expectAbort(await drain(writer), { cause: "binding-mismatch", toolResultDelivery: delivery("pending") });
			release();
			await turn.request;
		} finally { await h.runtime.close(); }
	});
});
