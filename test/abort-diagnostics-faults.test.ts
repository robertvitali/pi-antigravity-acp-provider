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




it("diagnostic snapshot argument getter cannot replace the provider abort", async () => {
 const h = harness();
 try {
  const writer = h.runtime.stream(model, opening, { sessionId: "pi-test", ownedAssertLive: () => {} });
  await h.dispatched();
  const prompt = (await h.binding()).prompt;
  Object.defineProperty(prompt, "delivery", { get() { throw new Error("injected report snapshot read"); } });
  h.finish("cancelled");
  const message = await drain(writer);
  expect({ stop: message.stopReason, error: message.errorMessage, cancels: h.cancel.mock.calls.length }).toEqual({ stop: "aborted", error: MESSAGE, cancels: 0 });
 } finally { await h.runtime.close(); }
});

it("diagnostic cancel snapshot argument getter cannot bypass cancel and closes", async () => {
 const h = harness();
 try {
  h.cancel.mockImplementation(async () => {});
  const turn = await toolTurn(h);
  const writer = turn.resume();
  await turn.request;
  const prompt = turn.binding.prompt;
  const previous = prompt.delivery;
  let first = true;
  Object.defineProperty(prompt, "delivery", { get() { if (first) { first = false; throw new Error("injected cancellation snapshot read"); } return previous; } });
  const failure = await h.runtime.close().catch((error: Error) => error.message);
  const alive = turn.binding.connection.process.alive;
  h.finish("end_turn");
  if (alive) await turn.binding.connection.close();
  await drain(writer);
  expect({ failure, alive, cancel: h.cancel.mock.calls.length }).toEqual({ failure: undefined, alive: false, cancel: 1 });
 } finally { await h.runtime.close(); }
});

it.each(["set", "clear"] as const)("diagnostic modelChange %s cannot replace the original abort", async phase => {
 const h = harness();
 try {
  const options = { sessionId: "pi-test", ownedAssertLive: () => {} };
  const first = h.runtime.stream(model, opening, options);
  await h.dispatched();
  h.finish("end_turn");
  const answer = await drain(first);
  const binding = await h.binding();
  const setModel = vi.fn(async () => { throw abortError(); });
  binding.connection.setModel = setModel;
  Object.defineProperty(binding, "modelChange", { set(value) { if ((value === undefined) === (phase === "clear")) throw new Error(`injected modelChange ${phase} failure`); } });
  const context: Context = { tools, messages: [...opening.messages, answer, { role: "user", content: "next", timestamp: 3 }] };
  const message = await drain(h.runtime.stream({ ...model, id: "gemini-next" }, context, options));
  expect({ stop: message.stopReason, error: message.errorMessage, attempts: setModel.mock.calls.length }).toEqual({ stop: "aborted", error: MESSAGE, attempts: 1 });
 } finally { await h.runtime.close(); }
});

it("diagnostic modelChange read cannot replace a refused permission reply abort", async () => {
 const h = harness();
 let inbound!: ReadableStreamDefaultController<Uint8Array>;
 const transport = boundedNdjsonStream(new WritableStream<Uint8Array>(), new ReadableStream<Uint8Array>({ start(c) { inbound = c; } }), { beforeWrite: assertOwnedDispatch });
 try {
  const first = h.runtime.stream(model, opening, { sessionId: "pi-test", ownedAssertLive: () => {} });
  await h.dispatched();
  h.finish("end_turn");
  await drain(first);
  const binding = await h.binding();
  await vi.waitFor(() => expect(binding.prompt).toBeUndefined());
  Object.defineProperty(binding, "modelChange", { get() { throw new Error("injected permission snapshot read"); } });
  const client = new ClientSideConnection(() => ({ requestPermission: async permission => (h.runtime as any).requestPermission(binding, permission), sessionUpdate: async () => {} }), transport);
  const params = { sessionId: binding.session.sessionId, toolCall: { toolCallId: "native" }, options: [{ optionId: "once", name: "Once", kind: "allow_once" }] };
  inbound.enqueue(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", method: "session/request_permission", id: 42, params }) + "\n"));
  await client.closed;
  const failure = client.signal.reason;
  expect({ code: failure.code, error: failure.message }).toEqual({ code: "aborted", error: MESSAGE });
 } finally { inbound.close(); await h.runtime.close(); }
});

it.each(["read", "write", "timestamp"] as const)("keeps terminal abort intact when writer diagnostics %s throws", async fault => {
 const h = harness();
 let hit = false;
 try {
  const writer = h.runtime.stream(model, opening, { sessionId: "pi-test" });
  await h.dispatched();
  const fail = () => { hit = true; throw new Error(`injected ${fault} throw`); };
  if (fault === "read") Object.defineProperty(writer.message, "diagnostics", { get: fail });
  if (fault === "write") Object.defineProperty(writer.message, "diagnostics", { set: fail });
  const restore = fault === "timestamp" ? vi.spyOn(Date, "now").mockImplementation(() => {
    if (new Error().stack?.includes("PiEventWriter.fail")) fail();
    return +new Date();
  }) : undefined;
  h.finish("cancelled");
  const msg = await drain(writer);
  restore?.mockRestore();
  expect({ stop: msg.stopReason, error: msg.errorMessage }).toEqual({ stop: "aborted", error: MESSAGE });
  expect(hit).toBe(true);
 } finally { await h.runtime.close(); }
});


it("recording a refusal cannot replace the liveness guard error", async () => {
 const h = harness();
 try {
  const controller = new AbortController();
  const add = controller.signal.addEventListener.bind(controller.signal);
  let refuse = false;
  vi.spyOn(controller.signal, "addEventListener").mockImplementation((...args: Parameters<AbortSignal["addEventListener"]>) => {
   const b = [...(h.runtime as any).resolvedBindings][0];
   if (b?.prompt) {
    refuse = true;
    if (b.prompt.abort) Object.defineProperty(b.prompt.abort, "cause", { get() { throw new Error("injected refusal record read"); } });
   }
   add(...args);
  });
  const opts = { sessionId: "pi-test", signal: controller.signal, ownedAssertLive: () => { if (refuse) throw abortError(); } };
  const msg = await drain(h.runtime.stream(model, opening, opts));
  expect({ stop: msg.stopReason, error: msg.errorMessage, sends: h.prompt.mock.calls.length, refuse }).toEqual({ stop: "aborted", error: MESSAGE, sends: 0, refuse: true });
 } finally { await h.runtime.close(); }
});

it("bridge cleanup survives a fault in its diagnostic map size read", async () => {
 const h = harness();
 const size = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!;
 let spy: ReturnType<typeof vi.spyOn> | undefined;
 let hit = false;
 try {
  const response = httpResponse(done => {
   spy = vi.spyOn(Map.prototype, "size", "get").mockImplementation(function(this: Map<unknown, unknown>) {
    if (new Error().stack?.split("\n").find(line => line.includes("PiMcpBridge.handle") && line.includes("bridge.ts"))) {
     spy?.mockRestore();
     hit = true;
     throw new Error("injected finally map size fault");
    }
    return size.call(this);
   });
   done(new Error("write failed"));
  });
  h.cancel.mockImplementation(async () => {});
  const turn = await toolTurn(h, { ownedAssertLive: () => {} }, response);
  const writer = turn.resume();
  await turn.request;
  spy?.mockRestore();
  h.finish("end_turn");
  const msg = await drain(writer);
  expect(hit).toBe(true);
  expect({ stop: msg.stopReason, error: msg.errorMessage, cancels: h.cancel.mock.calls.length }).toEqual({ stop: "aborted", error: MESSAGE, cancels: 1 });
 } finally { spy?.mockRestore(); await h.runtime.close(); }
});
