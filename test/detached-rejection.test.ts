import type { Context, Model, ToolCall } from "@earendil-works/pi-ai";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AntigravityAcpConnection } from "../src/acp/connection.js";
import { abortError, AntigravityAcpError } from "../src/acp/errors.js";
import { PiMcpBridge } from "../src/mcp/bridge.js";
import { AntigravityRuntime, type AntigravityRuntimeTuning, type AntigravityStreamOptions, MANAGED_AUTH_MARKER } from "../src/runtime.js";

// The reply that rejects an agent's own tool call while Pi is running a tool and no turn is open.
// The real runtime and the real bridge request handler, without a child process or a listening socket.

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
const opening: Context = { tools, messages: [{ role: "user", content: "question", timestamp: 1 }] };

beforeEach(() => {
	vi.spyOn(PiMcpBridge.prototype, "start").mockImplementation(async function (this: PiMcpBridge) {
		(this as any).url = "http://127.0.0.1:1/mcp";
		return { type: "http", name: "pi-bridge", url: "http://127.0.0.1:1/mcp", headers: [] };
	});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function harness(tuning: AntigravityRuntimeTuning = {}) {
	let finish!: (response: { stopReason: string }) => void;
	let fail!: (error: unknown) => void;
	const process: { alive: boolean; closeStarted?: boolean; exited: Promise<never>; generation: number } = { alive: true, exited: new Promise<never>(() => {}), generation: 1 };
	const prompt = vi.fn((_params: unknown, _signal?: AbortSignal, onDispatch?: () => void) => {
		onDispatch?.();
		return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
	});
	const session = { sessionId: "acp-test", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }, models: { currentModelId: model.id, availableModels: [] } };
	const cancel = vi.fn(async () => { finish({ stopReason: "cancelled" }); });
	const close = vi.fn(async () => { process.alive = false; });
	const runtime = new AntigravityRuntime(() => ({
		process, prompt, cancel, close,
		initialize: async () => ({ authMethods: [{ id: "oauth-personal" }], agentCapabilities: { mcpCapabilities: { http: true } } }),
		newSession: async () => session,
		setModel: async () => {},
	}) as unknown as AntigravityAcpConnection, "default", undefined, tuning);
	const binding = async () => (await [...(runtime as any).bindings.values()][0]) as any;
	return { runtime, process, prompt, cancel, close, binding, finish: (stopReason: string) => finish({ stopReason }), fail: (error: unknown) => fail(error) };
}
type Harness = ReturnType<typeof harness>;

/** Waits without timers, so that it also works while `setTimeout` is faked. */
async function until(condition: () => unknown): Promise<void> {
	for (let turn = 0; turn < 2_000; turn++) {
		if (condition()) return;
		await new Promise((resolve) => setImmediate(resolve));
	}
	throw new Error("condition not reached");
}

/** An HTTP response for the bridge that keeps every frame. `write` decides how each one is acknowledged. */
function httpResponse(write: (done: () => void) => void = (done) => done()) {
	const frames: any[] = [];
	const headers = new Map<string, string>();
	const response = Object.assign(new EventEmitter(), {
		frames,
		headers,
		destroyed: false,
		writableFinished: false,
		headersSent: false,
		statusCode: 200,
		setHeader: (name: string, value: string) => { headers.set(name.toLowerCase(), value); },
		writeHead: (status: number) => { response.statusCode = status; return response; },
		write: (value: Uint8Array, done: () => void) => {
			const data = /^data: (.*)$/mu.exec(new TextDecoder().decode(value))?.[1];
			if (data) frames.push(JSON.parse(data));
			write(done);
			return true;
		},
		end: () => { response.writableFinished = true; },
		destroy: () => { response.destroyed = true; response.emit("close"); },
	});
	return response;
}

interface PostOptions {
	response?: ReturnType<typeof httpResponse>;
	session?: string;
	method?: "POST" | "DELETE";
	/** Sends the body in two parts, the second once this resolves. */
	rest?: Promise<void>;
}

/** One request to the bridge handler. `done` settles when the handler has ended, so no later frame can follow. */
function post(bridge: any, body: unknown, { response = httpResponse(), session, method = "POST", rest }: PostOptions = {}) {
	const text = JSON.stringify(body);
	const chunks = rest
		? (async function* () { yield Buffer.from(text.slice(0, 10)); await rest; yield Buffer.from(text.slice(10)); })()
		: [Buffer.from(text)];
	const request = Object.assign(Readable.from(chunks), {
		url: "/mcp",
		method,
		headers: {
			authorization: `Bearer ${bridge.token}`,
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			...(session ? { "mcp-session-id": session } : {}),
		},
	});
	return { response, done: bridge.handle(request, response) as Promise<void> };
}

const call = (id: number, params: Record<string, unknown> = { name: "pi_echo", arguments: { text: "value" } }) =>
	({ jsonrpc: "2.0", id, method: "tools/call", params });
const badCall = (id: number) => call(id, { name: "pi_echo", arguments: { wrong: true } });

/** Checks that exactly one frame was written, rejecting the call `id` for its schema. */
const expectRejection = (frames: any[], id: number) => {
	expect(frames).toEqual([{ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "Arguments failed the original Pi tool schema" }], isError: true } }]);
};

/** Waits for the handler to end and checks that it ran to the end of its reply without writing a frame. */
async function expectSilence(request: ReturnType<typeof post>) {
	await request.done;
	expect(request.response.frames).toEqual([]);
	expect(request.response.writableFinished).toBe(true);
}

/** Holds the next request that reaches the MCP transport, after its body was read, until released. */
function delayDispatch() {
	const original = WebStandardStreamableHTTPServerTransport.prototype.handleRequest;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	let held = false;
	vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest").mockImplementationOnce(async function (this: WebStandardStreamableHTTPServerTransport, ...args) {
		held = true;
		await gate;
		return original.apply(this, args);
	});
	return { release, reached: () => until(() => held) };
}

function gate() {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => { open = resolve; });
	return { open, opened };
}

async function drain(writer: ReturnType<AntigravityRuntime["stream"]>) {
	for await (const event of writer.stream) void event;
	return writer.message;
}

type Message = Awaited<ReturnType<typeof drain>>;
const toolCalls = (message: Message) => message.content.filter((block): block is ToolCall => block.type === "toolCall");

/** The context of the Pi turn that returns a result for every call of the closed tool turn. */
function answered(context: Context, message: Message): Context {
	return {
		tools,
		messages: [...context.messages, message, ...toolCalls(message).map((toolCall) => (
			{ role: "toolResult" as const, toolCallId: toolCall.id, toolName: toolCall.name, content: [{ type: "text" as const, text: "result" }], isError: false, timestamp: 2 }
		))],
	};
}

const run = (h: Harness, context: Context, options: AntigravityStreamOptions) =>
	h.runtime.stream(model, context, { sessionId: "pi-test", apiKey: MANAGED_AUTH_MARKER, ...options });

/** Starts an owned prompt whose first Pi turn is open. */
async function openTurn(h: Harness, options: AntigravityStreamOptions = { ownedAssertLive: () => {} }) {
	const writer = run(h, opening, options);
	await until(() => h.prompt.mock.calls.length > 0);
	const binding = await h.binding();
	return { writer, binding, bridge: binding.bridge };
}

/** An owned prompt left detached: its first turn closed with one call, which Pi now runs. */
async function toolTurn(h: Harness, options: AntigravityStreamOptions = { ownedAssertLive: () => {} }, response = httpResponse()) {
	const open = await openTurn(h, options);
	const request = post(open.bridge, call(1), { response });
	const message = await drain(open.writer);
	expect(message.stopReason).toBe("toolUse");
	const context = answered(opening, message);
	const resume = (signal?: AbortSignal) => run(h, context, { ...options, ...(signal ? { signal } : {}) });
	return { ...open, request, message, context, resume, prompt: open.binding.prompt };
}

describe("a call rejected while Pi runs a tool", () => {
	it.each([
		["a schema mismatch", { name: "pi_echo", arguments: { wrong: true } }],
		["missing tool name, refused by the MCP SDK", { arguments: {} }],
	])("is answered at once: %s", async (_label, params) => {
		const h = harness();
		try {
			const open = await openTurn(h);
			const during = post(open.bridge, call(10, params));
			await during.done;
			const admitted = post(open.bridge, call(1));
			const message = await drain(open.writer);
			const rejected = post(open.bridge, call(20, params));
			await rejected.done;
			expect(during.response.frames).toHaveLength(1);
			expect(rejected.response.frames).toEqual([{ ...during.response.frames[0], id: 20 }]);
			expect(open.binding.prompt.phase).toBe("detached");
			expect(toolCalls(message)).toHaveLength(1);
			expect(open.binding.prompt.tools.size).toBe(1);
			expect(open.binding.prompt.shown).toHaveLength(1);
			await h.runtime.close();
			await admitted.done;
		} finally { await h.runtime.close(); }
	});

	it("is answered at once: too many calls waiting", async () => {
		const h = harness({ maxPendingPiTools: 1 });
		try {
			const open = await openTurn(h);
			// One POST, so the refusal is written while the turn of the admitted call is still open.
			const during = post(open.bridge, [call(1), call(2)]);
			const message = await drain(open.writer);
			const rejected = post(open.bridge, call(3));
			await rejected.done;
			expect(during.response.frames).toEqual([{ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "Too many Pi tool calls are already waiting in this turn" }], isError: true } }]);
			expect(rejected.response.frames).toEqual([{ ...during.response.frames[0], id: 3 }]);
			expect(open.binding.prompt.phase).toBe("detached");
			expect(toolCalls(message)).toHaveLength(1);
			expect(open.binding.prompt.tools.size).toBe(1);
			await h.runtime.close();
			await during.done;
		} finally { await h.runtime.close(); }
	});

	it("is answered when its MCP session ended during the body read", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h);
			const initialize = post(turn.bridge, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
			await initialize.done;
			const session = initialize.response.headers.get("mcp-session-id")!;
			const body = gate();
			const rejected = post(turn.bridge, call(2), { session, rest: body.opened });
			const ended = post(turn.bridge, {}, { session, method: "DELETE" });
			await ended.done;
			expect(ended.response.statusCode).toBe(200);
			body.open();
			await rejected.done;
			expect(rejected.response.frames).toHaveLength(1);
			expect(rejected.response.frames[0]).toMatchObject({ id: 2, error: { message: "Unknown session" } });
		} finally { await h.runtime.close(); }
	});

	it("goes out ahead of a valid call of the same batch, which waits for its Pi result", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h);
			const batch = post(turn.bridge, [badCall(2), call(3)]);
			await until(() => batch.response.frames.length > 0 && turn.prompt.tools.size === 2);
			expectRejection(batch.response.frames, 2);

			const second = await drain(turn.resume());
			expect(second.stopReason).toBe("toolUse");
			expect(toolCalls(second)).toHaveLength(1);
			expect(batch.response.frames).toHaveLength(1);

			run(h, answered(turn.context, second), { ownedAssertLive: () => {} });
			await batch.done;
			expect(batch.response.frames).toHaveLength(2);
			expect(batch.response.frames[1]).toEqual({ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "result" }], isError: false } });
		} finally { await h.runtime.close(); }
	});

	it("does not take an admitted call of the same batch with it", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h);
			const initialize = post(turn.bridge, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
			await initialize.done;
			const session = initialize.response.headers.get("mcp-session-id")!;
			const batch = post(turn.bridge, [badCall(2), call(3)], { session });
			await until(() => batch.response.frames.length > 0 && turn.prompt.tools.size === 2);
			// The agent gives up its held call: the runtime answers it with a failure bound to no turn.
			await post(turn.bridge, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } }, { session }).done;
			await batch.done;
			expect(turn.prompt.tools.size).toBe(1);
			expect(h.process.alive).toBe(true);
			expectRejection(batch.response.frames, 2);
		} finally { await h.runtime.close(); }
	});
});

describe("a rejection that meets an open turn", () => {
	/** A guard that records who it was called on, and can be made to refuse. */
	function grant() {
		const state = { receivers: [] as unknown[], expired: false, refusals: 0 };
		const ownedAssertLive = function (this: unknown) {
			state.receivers.push(this);
			if (state.refusals > 0) { state.refusals--; throw abortError(); }
			if (state.expired) throw abortError();
		};
		return { state, ownedAssertLive };
	}

	it.each([
		["live", false],
		["lost", true],
	])("is decided by that turn's grant, called bare: liveness %s", async (_label, expired) => {
		const h = harness();
		try {
			const { state, ownedAssertLive } = grant();
			const turn = await toolTurn(h, { ownedAssertLive });
			const dispatch = delayDispatch();
			const rejected = post(turn.bridge, badCall(2));
			await dispatch.reached();
			turn.resume();
			await turn.request.done;
			expect(turn.prompt.phase).toBe("attached");
			state.receivers.length = 0;
			state.expired = expired;
			dispatch.release();
			if (expired) await expectSilence(rejected);
			else {
				await rejected.done;
				expectRejection(rejected.response.frames, 2);
			}
			expect(state.receivers).toEqual([undefined]);
		} finally { await h.runtime.close(); }
	});

	it("is not offered to a grant that already refused it", async () => {
		const h = harness();
		try {
			const { state, ownedAssertLive } = grant();
			const turn = await toolTurn(h, { ownedAssertLive });
			const body = gate();
			const rejected = post(turn.bridge, badCall(2), { rest: body.opened });
			turn.resume();
			await turn.request.done;
			state.receivers.length = 0;
			state.refusals = 1;
			body.open();
			await expectSilence(rejected);
			expect(state.receivers).toHaveLength(1);
		} finally { await h.runtime.close(); }
	});
});

describe("a rejection of a stopped or replaced prompt", () => {
	it("is dropped after the caller aborts", async () => {
		const h = harness();
		try {
			// The agent has not ended the prompt yet, so it is still current.
			h.cancel.mockImplementation(async () => {});
			const controller = new AbortController();
			const turn = await toolTurn(h, { ownedAssertLive: () => {}, signal: controller.signal });
			const dispatch = delayDispatch();
			const rejected = post(turn.bridge, badCall(2));
			await dispatch.reached();
			controller.abort();
			expect(turn.binding.prompt).toBe(turn.prompt);
			expect(turn.prompt.phase).toBe("cancelling");
			dispatch.release();
			await expectSilence(rejected);
			h.finish("cancelled");
		} finally { await h.runtime.close(); }
	});

	it("is dropped after the owned tool wait expires", async () => {
		const h = harness({ toolTimeoutMs: 500 });
		try {
			h.cancel.mockImplementation(async () => {});
			const turn = await toolTurn(h);
			const dispatch = delayDispatch();
			const rejected = post(turn.bridge, badCall(2));
			// The POST began before the wait expired.
			expect(turn.prompt.phase).toBe("detached");
			await dispatch.reached();
			await vi.waitFor(() => expect(turn.prompt.phase).toBe("cancelling"), { timeout: 3_000 });
			expect(turn.binding.prompt).toBe(turn.prompt);
			dispatch.release();
			await expectSilence(rejected);
			h.finish("cancelled");
		} finally { await h.runtime.close(); }
	});

	/** A returning turn that is matched and then fails to attach, leaving the prompt as it was. */
	async function failedAttach(failure: "guard" | "content") {
		const h = harness();
		const controller = new AbortController();
		let expired = false;
		const ownedAssertLive = () => { if (expired) { controller.abort(); throw new Error("expired"); } };
		const turn = await toolTurn(h, { ownedAssertLive });
		const dispatch = delayDispatch();
		const delayed = post(turn.bridge, badCall(2));
		await dispatch.reached();
		// Matching does not read the result content, so its first read is on the way into the attach.
		const result = turn.context.messages.at(-1) as { content: unknown };
		const content = result.content;
		Object.defineProperty(result, "content", {
			get: () => {
				if (failure === "content") { controller.abort(); throw new Error("unreadable"); }
				expired = true;
				return content;
			},
		});
		const returning = await drain(turn.resume(controller.signal));
		expect(returning.stopReason).toBe("aborted");
		return { h, turn, dispatch, delayed };
	}

	it.each(["guard", "content"] as const)("is dropped after a returning turn failed to attach: %s", async (failure) => {
		const { h, turn, dispatch, delayed } = await failedAttach(failure);
		try {
			expect(turn.binding.prompt).toBe(turn.prompt);
			expect(turn.prompt.phase).toBe("detached");
			expect(h.process.alive).toBe(true);
			dispatch.release();
			await expectSilence(delayed);
			await expectSilence(post(turn.bridge, badCall(3)));
		} finally { await h.runtime.close(); }
	});

	it("is dropped on an empty tool turn closed by a stale batch timer", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const h = harness();
		const restart = vi.fn();
		const send = h.prompt.getMockImplementation()!;
		h.prompt.mockImplementation((params: unknown, signal?: AbortSignal, onDispatch?: () => void, onDeadline?: (restart: () => void) => void) => {
			onDeadline?.(restart);
			return send(params, signal, onDispatch);
		});
		try {
			const ownedAssertLive = () => {};
			const open = await openTurn(h, { ownedAssertLive });
			// Call A is shown and its turn closes; call H arrives while detached and is held.
			let release: (() => void) | undefined;
			const a = post(open.bridge, call(1), { response: httpResponse((done) => { release = done; }) });
			await until(() => toolCalls(open.writer.message).length === 1);
			vi.advanceTimersByTime(100);
			const first = await drain(open.writer);
			const prompt = open.binding.prompt;
			const held = post(open.bridge, call(2));
			await until(() => prompt.tools.size === 2);
			// Pi returns A's result, whose HTTP write is held; call C arrives in that open turn and arms the timer.
			const context = answered(opening, first);
			const second = run(h, context, { ownedAssertLive });
			await until(() => release);
			const c = post(open.bridge, call(3));
			await until(() => prompt.shown.length === 2);
			// The write ends, so the turn closes at once; Pi returns H and C before the timer fires.
			release!();
			const message = await drain(second);
			expect(toolCalls(message)).toHaveLength(2);
			const third = run(h, answered(context, message), { ownedAssertLive });
			await Promise.all([a.done, held.done, c.done]);
			expect([held.response.frames, c.response.frames].map((frames) => frames.length)).toEqual([1, 1]);
			vi.advanceTimersByTime(100);
			await drain(third);
			expect(prompt.phase).toBe("detached");
			expect(prompt.shown).toHaveLength(0);
			// Two closes with waiting calls and two handovers: the empty close does not restart the reply limit.
			expect(restart).toHaveBeenCalledTimes(4);
			await expectSilence(post(open.bridge, badCall(4)));
		} finally { await h.runtime.close(); }
	});

	it("is dropped once its prompt has ended", async () => {
		const h = harness();
		try {
			const turn = await toolTurn(h);
			const body = gate();
			const rejected = post(turn.bridge, badCall(2), { rest: body.opened });
			const second = turn.resume();
			await turn.request.done;
			h.finish("end_turn");
			expect((await drain(second)).stopReason).toBe("stop");
			await until(() => turn.binding.prompt === undefined);
			// The ended prompt still reads as attached, and its grant would still pass.
			expect(turn.prompt.phase).toBe("attached");
			expect(h.process.alive).toBe(true);
			body.open();
			await expectSilence(rejected);
		} finally { await h.runtime.close(); }
	});

	/** A rejection whose body is still arriving when a new prompt replaces the one it began in. */
	async function acrossReplacement() {
		const h = harness();
		const ownedAssertLive = () => {};
		const turn = await toolTurn(h, { ownedAssertLive });
		const body = gate();
		const rejected = post(turn.bridge, badCall(2), { rest: body.opened });
		const context: Context = { tools, messages: [...turn.context.messages, { role: "user", content: "next question", timestamp: 3 }] };
		const next = run(h, context, { ownedAssertLive });
		await until(() => h.prompt.mock.calls.length === 2);
		expect(await h.binding()).toBe(turn.binding);
		expect(turn.binding.prompt).not.toBe(turn.prompt);
		return { h, turn, body, rejected, next };
	}

	it("is dropped when the next prompt is running a tool of its own", async () => {
		const { h, turn, body, rejected, next } = await acrossReplacement();
		try {
			const own = post(turn.bridge, call(3));
			expect((await drain(next)).stopReason).toBe("toolUse");
			expect(turn.binding.prompt.phase).toBe("detached");
			body.open();
			await expectSilence(rejected);
			await h.runtime.close();
			await own.done;
		} finally { await h.runtime.close(); }
	});

	it("is still sent during the next prompt's open turn", async () => {
		const { h, turn, body, rejected } = await acrossReplacement();
		try {
			expect(turn.binding.prompt.phase).toBe("attached");
			body.open();
			await rejected.done;
			expectRejection(rejected.response.frames, 2);
		} finally { await h.runtime.close(); }
	});

	it.each([
		["closing but still alive", (h: Harness) => { h.process.closeStarted = true; }],
		["exited", (h: Harness) => { h.process.alive = false; }],
	])("is dropped for an agent that is %s", async (_label, stop) => {
		const h = harness();
		try {
			const turn = await toolTurn(h);
			stop(h);
			await expectSilence(post(turn.bridge, badCall(2)));
			expect(turn.binding.prompt).toBe(turn.prompt);
			expect(turn.prompt.phase).toBe("detached");
		} finally { await h.runtime.close(); }
	});

	it("is dropped while the agent is retired after the reply deadline", async () => {
		const h = harness();
		const closed = gate();
		try {
			const turn = await toolTurn(h);
			h.close.mockImplementation(async () => { await closed.opened; h.process.alive = false; });
			h.fail(new AntigravityAcpError("timeout", "Antigravity ACP request timed out"));
			await until(() => h.close.mock.calls.length > 0);
			expect(turn.binding.prompt).toBe(turn.prompt);
			expect(turn.prompt.phase).toBe("detached");
			await expectSilence(post(turn.bridge, badCall(2)));
		} finally { closed.open(); await h.runtime.close(); }
	});

	it("is checked before every write of a batch", async () => {
		const h = harness();
		try {
			h.cancel.mockImplementation(async () => {});
			const controller = new AbortController();
			const turn = await toolTurn(h, { ownedAssertLive: () => {}, signal: controller.signal });
			let release: (() => void) | undefined;
			const batch = post(turn.bridge, [badCall(2), badCall(3)], { response: httpResponse((done) => { release = done; }) });
			await until(() => release);
			controller.abort();
			release!();
			await batch.done;
			expectRejection(batch.response.frames, 2);
			h.finish("cancelled");
		} finally { await h.runtime.close(); }
	});

	it("is not covered when its POST began while the turn was open", async () => {
		const h = harness();
		try {
			const open = await openTurn(h);
			// A call is already shown, so only the phase keeps this POST from being covered.
			const admitted = post(open.bridge, call(1));
			await until(() => toolCalls(open.writer.message).length === 1);
			expect(open.binding.prompt.phase).toBe("attached");
			const dispatch = delayDispatch();
			const rejected = post(open.bridge, badCall(2));
			await dispatch.reached();
			expect((await drain(open.writer)).stopReason).toBe("toolUse");
			dispatch.release();
			await expectSilence(rejected);
			await h.runtime.close();
			await admitted.done;
		} finally { await h.runtime.close(); }
	});
});
