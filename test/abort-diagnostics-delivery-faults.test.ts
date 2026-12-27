import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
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





it.each(["state", "failure"] as const)("an injected diagnostic delivery %s setter cannot skip cancel or bridge closure after a write failure", async field => {
 const h = harness();
 try {
  const serverClose = vi.spyOn(Server.prototype, "close");
  const transportClose = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "close");
  h.cancel.mockImplementation(async () => {});
  const turn = await toolTurn(h, { ownedAssertLive: () => {} }, httpResponse(done => done(new Error("mock write failure"))));
  let hit = false;
  turn.onResult(() => {
   const entry = turn.binding.prompt.delivery;
   if (entry) Object.defineProperty(entry, field, { set() { hit = true; throw new Error(`injected delivery ${field} setter`); } });
  });
  const writer = turn.resume();
  await turn.request;
  const closes = { server: serverClose.mock.calls.length, transport: transportClose.mock.calls.length };
  h.finish("end_turn");
  const message = await drain(writer);
  if (process.env.EXPECT_DIAGNOSTICS === "1") expect(hit).toBe(true);
  expect({ stop: message.stopReason, error: message.errorMessage, cancels: h.cancel.mock.calls.length, closes }).toEqual({ stop: "aborted", error: MESSAGE, cancels: 1, closes: {server: 1, transport: 1} });
 } finally { await h.runtime.close(); }
});

it("an injected delivered-state setter cannot skip the existing delivery accounting", async () => {
 const h = harness();
 try {
  const turn = await toolTurn(h);
  const heldRequest = mcpCall(turn.binding.bridge);
  await vi.waitFor(() => expect(turn.binding.prompt.tools.size).toBe(2));
  let hit = false;
  turn.onResult(() => {
   const entry = turn.binding.prompt.delivery;
   if (entry) Object.defineProperty(entry, "state", { set() { hit = true; throw new Error("injected delivered-state setter"); } });
  });
  const writer = turn.resume();
  await turn.request;
  const { pendingDeliveries: pending, phase } = turn.binding.prompt;
  h.finish("end_turn");
  const message = await drain(writer);
  if (process.env.EXPECT_DIAGNOSTICS === "1") expect(hit).toBe(true);
  await heldRequest;
  expect({ pending, phase, stop: message.stopReason }).toEqual({ pending: 0, phase: "detached", stop: "toolUse" });
 } finally { await h.runtime.close(); }
});

it("the outer failure method is resolved before classifying against the signal", async () => {
 const h = harness();
 try {
  const reads: string[] = [];
  let consideredAborted = false;
  const writer = h.runtime.stream(model, opening, {
   ownedAssertLive: () => { throw new Error("guard failed"); },
   get signal() {
    reads.push("signal");
    return consideredAborted ? AbortSignal.abort() : undefined;
   },
  } as unknown as AntigravityStreamOptions);
  const originalFail = writer.fail;
  Object.defineProperty(writer, "fail", { get() { reads.push("fail"); consideredAborted = true; return originalFail; } });
  const message = await drain(writer);
  expect({ reads, stop: message.stopReason, error: message.errorMessage }).toEqual({ reads: ["fail", "signal"], stop: "aborted", error: "guard failed" });
 } finally { await h.runtime.close(); }
});

it("the prompt failure method is resolved before classifying the original error", async () => {
 const h = harness();
 try {
  const reads: string[] = [];
  let consideredAborted = false;
  const writer = h.runtime.stream(model, opening, { sessionId: "pi-test" });
  await h.dispatched();
  const originalFail = writer.fail;
  Object.defineProperty(writer, "fail", { get() { reads.push("fail"); consideredAborted = true; return originalFail; } });
  const error = abortError();
  Object.defineProperty(error, "code", { get() { reads.push("code"); return consideredAborted ? "aborted" : "protocol"; } });
  h.fail(error);
  const message = await drain(writer);
  expect({ reads, stop: message.stopReason, error: message.errorMessage }).toEqual({ reads: ["code", "fail", "code", "fail", "code"], stop: "aborted", error: MESSAGE });
 } finally { await h.runtime.close(); }
});

it("a rejectedBy setter fault does not change the bridge refusal outcome", async () => {
 const h = harness();
 try {
  let expired = false;
  const turn = await toolTurn(h, { ownedAssertLive: () => { if (expired) throw abortError(); } });
  let hit = false;
  turn.onResult(() => {
   const entry = turn.binding.prompt.delivery;
   if (entry) Object.defineProperty(entry, "rejectedBy", { set() { hit = true; throw new Error("injected rejectedBy setter"); } });
   expired = true;
  });
  const writer = turn.resume();
  await turn.request;
  const message = await drain(writer);
  if (process.env.EXPECT_DIAGNOSTICS === "1") expect(hit).toBe(true);
  expect({ stop: message.stopReason, error: message.errorMessage, cancels: h.cancel.mock.calls.length }).toEqual({ stop: "aborted", error: MESSAGE, cancels: 1 });
 } finally { await h.runtime.close(); }
});

it("a throwing prompt.abort argument does not replace ACP provider cancellation", async () => {
 const h = harness();
 try {
  const writer = h.runtime.stream(model, opening, { sessionId: "pi-test" });
  await h.dispatched();
  const prompt = (await h.binding()).prompt;
  Object.defineProperty(prompt, "abort", { get() { throw new Error("injected provider-abort record argument"); } });
  h.finish("cancelled");
  const message = await drain(writer);
  expect({ stop: message.stopReason, error: message.errorMessage }).toEqual({ stop: "aborted", error: MESSAGE });
 } finally { await h.runtime.close(); }
});
