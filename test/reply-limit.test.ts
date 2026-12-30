import type { Context, Model, ToolCall } from "@earendil-works/pi-ai";
import { EventEmitter } from "node:events";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { PiMcpBridge } from "../src/mcp/bridge.js";
import { AntigravityRuntime, type AntigravityStreamOptions, MANAGED_AUTH_MARKER } from "../src/runtime.js";
import { isolateOfflineNetwork } from "./fixtures/offline-network.js";

// The time limit of one model reply across the Pi turns of a prompt. The real runtime, connection and
// child process; the bridge request handler is called directly, without a listening socket.

// The only way to shorten the limit: replace the module that holds it.
vi.mock("../src/acp/prompt-limit.js", () => ({ PROMPT_TIMEOUT_MS: 2_000 }));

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
const opening: Context = { tools, messages: [{ role: "user", content: "question", timestamp: 1 }] };
const owned: AntigravityStreamOptions = { ownedAssertLive: () => {} };
const unowned: AntigravityStreamOptions = {};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sleepUntil = (time: number) => sleep(time - performance.now());

/** Each agent the runtime started, with when its prompt was sent and what it carried. */
let agents: Array<{ connection: AntigravityAcpConnection; sentAt?: number; request?: string }>;
let runtime: AntigravityRuntime;

beforeEach(() => {
	vi.spyOn(PiMcpBridge.prototype, "start").mockImplementation(async function (this: PiMcpBridge) {
		(this as any).url = "http://127.0.0.1:1/mcp";
		return { type: "http", name: "pi-bridge", url: "http://127.0.0.1:1/mcp", headers: [] };
	});
	agents = [];
	runtime = new AntigravityRuntime((options) => {
		const connection = new AntigravityAcpConnection({ ...options, cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "held-prompt"] });
		const agent: (typeof agents)[number] = { connection };
		const prompt = connection.prompt.bind(connection);
		connection.prompt = (...args) => {
			agent.sentAt = performance.now();
			agent.request = JSON.stringify(args[0]);
			return prompt(...args);
		};
		agents.push(agent);
		return connection;
	});
});
afterEach(async () => {
	await runtime.close();
	vi.restoreAllMocks();
});

const run = (context: Context, options: AntigravityStreamOptions) =>
	runtime.stream(model, context, { sessionId: "pi-test", apiKey: MANAGED_AUTH_MARKER, ...options });
type Writer = ReturnType<typeof run>;

async function drain(writer: Writer) {
	for await (const event of writer.stream) void event;
	return writer.message;
}

type Message = Awaited<ReturnType<typeof drain>>;

/** The context of the Pi turn that returns a result for every call of the closed tool turn. */
function answered(context: Context, message: Message): Context {
	const calls = message.content.filter((block): block is ToolCall => block.type === "toolCall");
	return {
		tools,
		messages: [...context.messages, message, ...calls.map((call) => (
			{ role: "toolResult" as const, toolCallId: call.id, toolName: call.name, content: [{ type: "text" as const, text: "result" }], isError: false, timestamp: 2 }
		))],
	};
}

/** Starts a prompt and returns once its agent has shown that it is running. */
async function start(context: Context, options: AntigravityStreamOptions) {
	const writer = run(context, options);
	await vi.waitFor(() => expect(writer.message.content.some((block) => block.type === "thinking")).toBe(true), { timeout: 5_000, interval: 10 });
	const agent = agents.at(-1)!;
	return { writer, agent, pid: agent.connection.process.pid!, sentAt: agent.sentAt! };
}

/** One tool call of the agent, sent to the bridge's request handler. */
async function callTool(id: number) {
	const [pending] = (runtime as any).bindings.values();
	const bridge = (await pending).bridge;
	const body = { jsonrpc: "2.0", id, method: "tools/call", params: { name: "pi_echo", arguments: { text: "value" } } };
	const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
		url: "/mcp",
		method: "POST",
		headers: { authorization: `Bearer ${bridge.token}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
	});
	const response = Object.assign(new EventEmitter(), {
		destroyed: false,
		writableFinished: false,
		headersSent: false,
		statusCode: 200,
		setHeader: () => {},
		writeHead: () => response,
		write: (_value: Uint8Array, done: () => void) => { done(); return true; },
		end: () => { response.writableFinished = true; },
		destroy: () => { response.destroyed = true; response.emit("close"); },
	});
	void bridge.handle(request, response);
}

/** A reply that ends in a tool call `ms` after `from`, the batch wait included. Returns the closed Pi turn. */
async function toolReply(writer: Writer, id: number, from: number, ms: number) {
	await sleepUntil(from + ms - 100);
	await callTool(id);
	const message = await drain(writer);
	expect(message.stopReason).toBe("toolUse");
	return message;
}

/** Pi runs the tool for `ms` and returns its result. */
async function toolResult(context: Context, message: Message, options: AntigravityStreamOptions, ms: number) {
	await sleep(ms);
	const next = answered(context, message);
	const returnedAt = performance.now();
	return { context: next, writer: run(next, options), returnedAt };
}

/** The agent ends the prompt, which must still be on the agent process it started on. */
async function finish(writer: Writer, pid: number) {
	expect(agents).toHaveLength(1);
	const agent = agents[0]!.connection.process;
	agent.child.kill("SIGUSR1");
	expect((await drain(writer)).stopReason).toBe("stop");
	expect(agent.pid).toBe(pid);
	expect(agent.alive).toBe(true);
}

describe("the time limit of one reply", () => {
	isolateOfflineNetwork();

	it("starts afresh with each returned result", async () => {
		const first = await start(opening, owned);
		const one = await toolReply(first.writer, 1, first.sentAt, 400);
		const second = await toolResult(opening, one, owned, 1_000);
		const two = await toolReply(second.writer, 2, second.returnedAt, 400);
		const third = await toolResult(second.context, two, owned, 1_000);
		await sleepUntil(third.returnedAt + 1_400);
		await finish(third.writer, first.pid);
	});

	it.each([
		["owned", owned],
		["unowned", unowned],
	])("ends a reply that hangs after a result: %s", async (_label, options) => {
		const first = await start(opening, options);
		const one = await toolReply(first.writer, 1, first.sentAt, 400);
		const second = await toolResult(opening, one, options, 1_000);
		let endedAt: number | undefined;
		const ended = drain(second.writer).finally(() => { endedAt = performance.now(); });
		await sleepUntil(second.returnedAt + 1_300);
		expect(endedAt).toBeUndefined();
		expect(first.agent.connection.process.alive).toBe(true);
		const message = await ended;
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("session/prompt timed out");
		expect(endedAt! - second.returnedAt).toBeGreaterThanOrEqual(1_950);
		expect(endedAt! - second.returnedAt).toBeLessThanOrEqual(3_000);
		await first.agent.connection.process.exited;
		expect(first.agent.connection.process.alive).toBe(false);
	});

	it("does not count the time Pi runs a tool of an owned prompt", async () => {
		const first = await start(opening, owned);
		const one = await toolReply(first.writer, 1, first.sentAt, 1_200);
		const second = await toolResult(opening, one, owned, 1_200);
		await finish(second.writer, first.pid);
	});

	it("counts the time Pi runs a tool of an unowned prompt", async () => {
		const first = await start(opening, unowned);
		const one = await toolReply(first.writer, 1, first.sentAt, 1_200);
		const closedAt = performance.now();
		// Pi has not returned the result, so the prompt is still detached when its agent exits.
		await first.agent.connection.process.exited;
		const exitedAt = performance.now();
		expect(exitedAt - first.sentAt).toBeGreaterThanOrEqual(1_950);
		expect(exitedAt - closedAt).toBeLessThanOrEqual(1_500);

		// The returned result goes to a new agent, which is sent the whole history.
		const next = await start(answered(opening, one), unowned);
		expect(agents).toHaveLength(2);
		expect(next.pid).not.toBe(first.pid);
		expect(next.agent.request).toContain("question");
		next.agent.connection.process.child.kill("SIGUSR1");
		expect((await drain(next.writer)).stopReason).toBe("stop");
	});
});
