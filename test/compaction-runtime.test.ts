import type { Context, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AntigravityAcpConnection, AntigravityConnectionOptions } from "../src/acp/connection.js";
import type { AcpSessionStore } from "../src/acp/session-store.js";
import { PiMcpBridge, type PiToolInvocation } from "../src/mcp/bridge.js";
import { AntigravityRuntime, type AntigravityStreamOptions } from "../src/runtime.js";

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
const tools = [{ name: "echo", description: "Echo text", parameters: Type.Object({ text: Type.String() }) }];
// The text Pi puts around a compaction summary (pi-coding-agent, dist/core/messages.js).
const PREFIX = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const summaryText = (body: string): string => `${PREFIX}${body}\n</summary>`;
const CONTINUE = /^Continue the current task/u;
const user = (content: string, timestamp = 1): Message => ({ role: "user", content, timestamp });
const oneOff = { sessionId: "summary-1", cacheRetention: "none" } as const;

const drain = async (writer: ReturnType<AntigravityRuntime["stream"]>) => {
	const events = [];
	for await (const event of writer.stream) events.push(event);
	return events;
};

interface AgentTurn {
	text: string;
	blocks: any[];
	callTool: (id?: string) => Promise<string>;
	say: (text: string) => void;
	cancelled: Promise<void>;
}

/** Calls the Pi tool on "use bridge" requests; "stall" keeps the prompt open afterwards until cancelled. */
async function scriptedAgent({ text, blocks, callTool, say, cancelled }: AgentTurn): Promise<{ stopReason: string }> {
	const late = JSON.stringify(blocks).includes("late-result");
	if (text.includes("use bridge") && !late) {
		const result = await callTool();
		if (text.includes("stall")) {
			await cancelled;
			return { stopReason: "cancelled" };
		}
		say(result);
	} else say(late ? "late result delivered" : "Hello");
	return { stopReason: "end_turn" };
}

/**
 * In-process ACP harness, one fake process per connection. The loopback MCP server is replaced, so a
 * tool call goes straight to the handler the runtime gave the bridge.
 */
function harness(options: {
	store?: AcpSessionStore;
	onNewSession?: () => void;
	agent?: (turn: AgentTurn) => Promise<{ stopReason: string }>;
	toolTimeoutMs?: number;
} = {}) {
	const bridges: PiMcpBridge[] = [];
	const openBridges = new Set<PiMcpBridge>();
	vi.spyOn(PiMcpBridge.prototype, "start").mockImplementation(async function (this: PiMcpBridge) {
		openBridges.add(this);
		return { type: "http", name: "pi-bridge", url: `http://127.0.0.1:1/${bridges.push(this) - 1}`, headers: [] };
	});
	vi.spyOn(PiMcpBridge.prototype, "close").mockImplementation(async function (this: PiMcpBridge) { openBridges.delete(this); });

	const processes: Array<{ alive: boolean; exited: Promise<never> }> = [];
	const prompts: any[][] = [];
	const session = { sessionId: "fake-session", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }, models: { currentModelId: model.id, availableModels: [] } };
	const runtime = new AntigravityRuntime((params: AntigravityConnectionOptions) => {
		const process = { alive: true, exited: new Promise<never>(() => {}) };
		processes.push(process);
		let bridge: PiMcpBridge | undefined;
		let cancel!: () => void, drop!: (error: Error) => void;
		const cancelled = new Promise<void>((resolve) => { cancel = resolve; });
		const dropped = new Promise<never>((_resolve, reject) => { drop = reject; });
		void dropped.catch(() => undefined);
		return {
			process,
			initialize: async () => ({ authMethods: [{ id: "oauth-personal" }], agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true }, mcpCapabilities: { http: true } } }),
			newSession: async (_cwd: string, _signal?: AbortSignal, servers: Array<{ url: string }> = []) => {
				if (servers[0]) bridge = bridges[Number(servers[0].url.split("/").at(-1))];
				options.onNewSession?.();
				return session;
			},
			setModel: async () => {}, setMode: async () => {},
			cancel: async () => { cancel(); },
			close: async () => { process.alive = false; drop(new Error("connection closed")); },
			prompt: async (request: { prompt: any[] }, _signal?: AbortSignal, onDispatch?: () => void) => {
				onDispatch?.();
				prompts.push(request.prompt);
				const turn: AgentTurn = {
					text: request.prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"),
					blocks: request.prompt,
					callTool: async (id = "call-1") => {
						const onCall = (bridge as unknown as { options: { onCall: (call: PiToolInvocation) => Promise<{ content: Array<{ text: string }> }> } }).options.onCall;
						return (await onCall({ id, name: "echo", arguments: { text: "from agent" } })).content[0]!.text;
					},
					say: (text) => { void params.handlers!.onUpdate!({ sessionId: "fake-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } }); },
					cancelled,
				};
				return Promise.race([(options.agent ?? scriptedAgent)(turn), dropped]);
			},
		} as unknown as AntigravityAcpConnection;
	}, "default", options.store, options.toolTimeoutMs === undefined ? {} : { toolTimeoutMs: options.toolTimeoutMs });

	const turn = async (messages: Message[], streamOptions: AntigravityStreamOptions, extra: Partial<Context> = {}) => {
		const writer = runtime.stream(model, { messages, ...extra }, streamOptions);
		await drain(writer);
		return writer.message;
	};
	const toolTurn = async (prompt: string, streamOptions: AntigravityStreamOptions) => {
		const messages = [user(prompt)];
		const done = (await drain(runtime.stream(model, { tools, messages }, streamOptions))).at(-1);
		if (done?.type !== "done" || done.reason !== "toolUse") throw new Error("missing tool turn");
		const call = done.message.content.find((block) => block.type === "toolCall");
		if (!call || call.type !== "toolCall") throw new Error("missing tool call");
		const result = (text: string): Message => ({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text }], isError: false, timestamp: 2 });
		return { messages, message: done.message, result };
	};
	const open = () => processes.filter((process) => process.alive).length;
	/** Every process and bridge is gone. */
	const closed = () => vi.waitFor(() => expect([open(), openBridges.size]).toEqual([0, 0]));
	return { runtime, processes, prompts, turn, toolTurn, open, openBridges, closed };
}

function memoryStore() {
	const values = new Map<string, unknown>();
	const save = vi.fn((value: { piSessionId: string }) => { values.set(value.piSessionId, value); });
	const remove = vi.fn((id: string) => { values.delete(id); });
	return { save, remove, store: { get: (id: string) => values.get(id), save, remove } as unknown as AcpSessionStore };
}

const both = [["with a session ID", oneOff], ["without a session ID", {}]] as const;

afterEach(() => { vi.restoreAllMocks(); });

describe("one-off requests", () => {
	it.each([
		["success", "hi", undefined, undefined],
		["a refusal of the request", "s".repeat(200_000), undefined, /context budget/u],
		["an agent error", "hi", async () => { throw new Error("agent failed"); }, /agent failed/u],
		["an agent that reports cancellation", "hi", async () => ({ stopReason: "cancelled" }), /abort/iu],
	])("closes the process and bridge after %s", async (_name, content, agent, failure) => {
		const { store, save } = memoryStore();
		const h = harness({ store, ...(agent ? { agent } : {}) });
		try {
			const message = await h.turn([user(content)], oneOff, { tools });
			if (failure) expect(message.errorMessage).toMatch(failure);
			else expect(message.errorMessage).toBeUndefined();
			await h.closed();
			expect(h.processes).toHaveLength(1);
			expect((await h.runtime.snapshot()).bindings).toBe(0);
			expect(save).not.toHaveBeenCalled();
		} finally { await h.runtime.close(); }
	});

	it.each(both)("closes the process when aborted after it was created and before the prompt (%s)", async (_name, base) => {
		const controller = new AbortController();
		const h = harness({ onNewSession: () => controller.abort() });
		try {
			const message = await h.turn([user("hi")], { ...base, signal: controller.signal }, { tools });
			expect(message.stopReason).toBe("aborted");
			await h.closed();
			expect(h.processes).toHaveLength(1);
			expect(h.prompts).toHaveLength(0);
		} finally { await h.runtime.close(); }
	});

	it.each(both)("closes the process when the caller loses liveness before the prompt (%s)", async (_name, base) => {
		let lost = false;
		const h = harness({ onNewSession: () => { lost = true; } });
		try {
			const message = await h.turn([user("hi")], { ...base, ownedAssertLive: () => { if (lost) throw new Error("caller gone"); } }, { tools });
			expect(message.errorMessage).toContain("caller gone");
			await h.closed();
			expect(h.prompts).toHaveLength(0);
		} finally { await h.runtime.close(); }
	});

	it("closes the process when aborted during the prompt", async () => {
		const controller = new AbortController();
		const h = harness({ agent: async ({ cancelled }) => { controller.abort(); await cancelled; return { stopReason: "cancelled" }; } });
		try {
			expect((await h.turn([user("hi")], { ...oneOff, signal: controller.signal })).stopReason).toBe("aborted");
			await h.closed();
		} finally { await h.runtime.close(); }
	});

	it("closes the process when aborted while Pi runs its tool", async () => {
		const h = harness();
		try {
			const controller = new AbortController();
			await h.toolTurn("use bridge stall", { ...oneOff, signal: controller.signal });
			controller.abort();
			await h.closed();
		} finally { await h.runtime.close(); }
	});

	it("leaves the normal session with the same ID and its saved record alone", async () => {
		const { store, save, remove } = memoryStore();
		const h = harness({ store });
		try {
			const opening = [user("hello")];
			const reply = await h.turn(opening, { sessionId: "main" });
			const saves = save.mock.calls.length;
			expect((await h.turn([user("summarise")], { sessionId: "main", cacheRetention: "none" })).errorMessage).toBeUndefined();
			await vi.waitFor(() => expect(h.processes.map((process) => process.alive)).toEqual([true, false]));
			expect(save).toHaveBeenCalledTimes(saves);
			expect(remove).not.toHaveBeenCalled();
			// The normal session is still warm: its next turn needs no new process.
			expect((await h.turn([...opening, reply, user("again", 2)], { sessionId: "main" })).errorMessage).toBeUndefined();
			expect(h.processes).toHaveLength(2);
		} finally { await h.runtime.close(); }
	});

	it.each([undefined, "short", "long"] as const)("keeps the process of a session with cacheRetention %s", async (cacheRetention) => {
		const h = harness();
		try {
			const streamOptions: SimpleStreamOptions = { sessionId: "main", ...(cacheRetention ? { cacheRetention } : {}) };
			await h.turn([user("hello")], streamOptions);
			expect(h.open()).toBe(1);
			expect((await h.runtime.snapshot()).bindings).toBe(1);
		} finally { await h.runtime.close(); }
	});

	it.each(both)("completes a tool round trip and then closes the process (%s)", async (_name, streamOptions) => {
		const h = harness();
		try {
			const first = await h.toolTurn("use bridge", streamOptions);
			const next = await h.turn([...first.messages, first.message, first.result("echo result")], streamOptions, { tools });
			expect(next.content).toEqual([{ type: "text", text: "echo result" }]);
			expect(h.processes).toHaveLength(1);
			await h.closed();
		} finally { await h.runtime.close(); }
	});

	it.each(both)("moves a late tool result to a new process, not the one being closed (%s)", async (_name, streamOptions) => {
		const h = harness({ toolTimeoutMs: 20 });
		try {
			const first = await h.toolTurn("use bridge stall", streamOptions);
			await vi.waitFor(async () => expect((await h.runtime.snapshot()).processes[0]?.waitingForTools).toBe(0));
			const next = await h.turn([...first.messages, first.message, first.result("late-result")], streamOptions, { tools });
			expect(next.errorMessage).toBeUndefined();
			expect(next.content).toEqual([{ type: "text", text: "late result delivered" }]);
			expect(h.processes).toHaveLength(2);
			await h.closed();
		} finally { await h.runtime.close(); }
	});

	it("does not close an agent that another turn of the same one-off is attached to", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const h = harness({ agent: async ({ callTool, say }) => {
			const result = await callTool();
			await gate;
			say(result);
			return { stopReason: "end_turn" };
		} });
		try {
			const first = await h.toolTurn("use bridge", oneOff);
			const messages = [...first.messages, first.message, first.result("echo result")];
			// Both turns find the waiting prompt; the second loses liveness once the first has attached.
			let checks = 0;
			const kept = h.turn(messages, oneOff, { tools });
			const refused = await h.turn(messages, { ...oneOff, ownedAssertLive: () => { if (++checks >= 3) throw new Error("caller gone"); } }, { tools });
			expect(refused.errorMessage).toContain("caller gone");
			release();
			expect((await kept).content).toEqual([{ type: "text", text: "echo result" }]);
			await h.closed();
		} finally { release(); await h.runtime.close(); }
	});

	// Calls a second tool while Pi runs the first, so the turn that attaches closes another tool turn at once.
	async function twoToolCalls(streamOptions: AntigravityStreamOptions) {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const h = harness({ agent: async ({ callTool, say }) => {
			const one = callTool("call-1");
			await gate;
			const two = callTool("call-2");
			say(`done:${await one}|${await two}`);
			return { stopReason: "end_turn" };
		} });
		const first = await h.toolTurn("use bridge", streamOptions);
		release();
		await vi.waitFor(async () => expect((await h.runtime.snapshot()).processes[0]?.waitingForTools).toBe(2));
		const messages = [...first.messages, first.message, first.result("r1")];
		/** A returning turn that loses liveness right after it has found the waiting prompt. */
		const failing = () => {
			let checks = 0;
			return h.turn(messages, { ...streamOptions, ownedAssertLive: () => { if (++checks >= 3) throw new Error("caller gone"); } }, { tools });
		};
		return { h, messages, failing };
	}

	it.each(both.flatMap(([name, streamOptions]) => [[name, "after", streamOptions], [name, "before", streamOptions]] as const))(
		"does not close an agent that another turn took over and left waiting (%s, failing turn started %s it)",
		async (_name, order, streamOptions) => {
			const { h, messages, failing } = await twoToolCalls(streamOptions);
			try {
				const winning = () => h.turn(messages, streamOptions, { tools });
				const [kept, refused] = order === "after"
					? await Promise.all([winning(), failing()])
					: await Promise.all([failing(), winning()]).then(([lost, won]) => [won, lost] as const);
				expect(refused.errorMessage).toContain("caller gone");
				expect(kept.stopReason).toBe("toolUse");
				expect(h.open()).toBe(1);
				const call = kept.content.find((block) => block.type === "toolCall");
				if (call?.type !== "toolCall") throw new Error("missing second tool call");
				const result: Message = { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "r2" }], isError: false, timestamp: 3 };
				const next = await h.turn([...messages, kept, result], streamOptions, { tools });
				expect(next.content).toEqual([{ type: "text", text: "done:r1|r2" }]);
				expect(h.processes).toHaveLength(1);
				await h.closed();
			} finally { await h.runtime.close(); }
		},
	);

	it.each(both)("closes the process when every returning turn fails (%s)", async (_name, streamOptions) => {
		const { h, failing } = await twoToolCalls(streamOptions);
		try {
			for (const message of await Promise.all([failing(), failing()])) expect(message.errorMessage).toContain("caller gone");
			await h.closed();
			expect(h.processes).toHaveLength(1);
		} finally { await h.runtime.close(); }
	});

	it.each([
		["another session ID", oneOff, { sessionId: "summary-2", cacheRetention: "none" }],
		["a session ID while the waiting one has none", {}, oneOff],
		["no session ID while the waiting one has one", oneOff, {}],
	] as const)("never resumes or cancels another one-off's waiting prompt (%s)", async (_name, waiting, other) => {
		const { store, save } = memoryStore();
		const h = harness({ store });
		try {
			const first = await h.toolTurn("use bridge", waiting);
			const stranger = await h.turn([...first.messages, first.message, first.result("late-result")], other, { tools });
			expect(stranger.content).toEqual([{ type: "text", text: "late result delivered" }]);
			await vi.waitFor(() => expect(h.processes.map((process) => process.alive)).toEqual([true, false]));
			expect((await h.runtime.snapshot()).processes[0]?.waitingForTools).toBe(1);
			// Its own returning turn still resumes it.
			const own = await h.turn([...first.messages, first.message, first.result("echo result")], waiting, { tools });
			expect(own.content).toEqual([{ type: "text", text: "echo result" }]);
			expect(h.processes).toHaveLength(2);
			expect(save).not.toHaveBeenCalled();
			await h.closed();
		} finally { await h.runtime.close(); }
	});

	it("reports why a returning turn failed, not the close that follows it", async () => {
		const h = harness();
		try {
			const first = await h.toolTurn("use bridge stall", { ...oneOff, ownedAssertLive: () => {} });
			// The fifth check is the one made once the turn has attached, before its result is delivered.
			let checks = 0;
			const next = await h.turn([...first.messages, first.message, first.result("echo result")],
				{ ...oneOff, ownedAssertLive: () => { if (++checks === 5) throw new Error("caller gone"); } }, { tools });
			expect(next.errorMessage).toContain("caller gone");
			await h.closed();
		} finally { await h.runtime.close(); }
	});

	it("closes the process when the returning turn is refused", async () => {
		const h = harness();
		try {
			const first = await h.toolTurn("use bridge stall", { ...oneOff, ownedAssertLive: () => {} });
			// The prompt was owned, so a returning turn without a fresh grant is refused.
			const next = await h.turn([...first.messages, first.message, first.result("echo result")], oneOff, { tools });
			expect(next.stopReason).toBe("aborted");
			await h.closed();
		} finally { await h.runtime.close(); }
	});

	it.each([["the same session ID", { sessionId: "normal", cacheRetention: "none" }], ["no session ID", {}]] as const)(
		"never resumes or cancels a normal session's waiting prompt (%s)",
		async (_name, streamOptions) => {
			const h = harness();
			try {
				const first = await h.toolTurn("use bridge", { sessionId: "normal" });
				const next = await h.turn([...first.messages, first.message, first.result("late-result")], streamOptions, { tools });
				expect(next.content).toEqual([{ type: "text", text: "late result delivered" }]);
				await vi.waitFor(() => expect(h.processes.map((process) => process.alive)).toEqual([true, false]));
				expect((await h.runtime.snapshot()).processes[0]?.waitingForTools).toBe(1);
			} finally { await h.runtime.close(); }
		},
	);
});

describe("compaction of a warm session", () => {
	it.each([["no user message kept", false], ["a user message kept", true]])(
		"replaces a waiting prompt with a fresh session when Pi compacts (%s)",
		async (_name, kept) => {
			const h = harness();
			try {
				const first = await h.toolTurn("use bridge stall", { sessionId: "compact-waiting" });
				const summary = summaryText(`SUMMARY_START ${"s".repeat(40_000)} SUMMARY_END`);
				const messages = [user(summary, 0), ...(kept ? [user("kept request")] : []), first.message, first.result("echo result")];
				expect((await h.turn(messages, { sessionId: "compact-waiting" }, { tools })).errorMessage).toBeUndefined();
				await vi.waitFor(() => expect(h.processes.map((process) => process.alive)).toEqual([false, true]));
				expect(h.openBridges.size).toBe(1);
				expect((await h.runtime.snapshot()).bindings).toBe(1);
				const sent = h.prompts[1]!;
				expect(sent.find((block) => block.type === "resource").resource.text).toContain(summary);
				const texts = sent.flatMap((block) => (block.type === "text" ? [block.text] : []));
				if (kept) expect(texts.at(-1)).toBe("kept request");
				else expect(texts).toEqual([expect.stringMatching(CONTINUE)]);
			} finally { await h.runtime.close(); }
		},
	);

	it("is not blocked by an oversized summary, and stays warm for the turns that follow", async () => {
		const h = harness();
		try {
			const messages: Message[] = [user(summaryText("s".repeat(250_000)), 0)];
			const first = await h.turn(messages, { sessionId: "main" });
			expect(first.errorMessage).toBeUndefined();
			const texts = (index: number) => h.prompts[index]!.flatMap((block) => (block.type === "text" ? [block.text] : []));
			expect(texts(0)).toEqual([expect.stringMatching(CONTINUE)]);

			// A later tool turn on the warm session sends only what is new.
			messages.push(first, { ...first, content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }], stopReason: "toolUse" },
				{ role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "RESULT_TAIL" }], isError: false, timestamp: 2 });
			const second = await h.turn(messages, { sessionId: "main" });
			expect(second.errorMessage).toBeUndefined();
			expect(texts(1)).toEqual([expect.stringMatching(CONTINUE)]);
			expect(JSON.stringify(h.prompts[1])).toContain("RESULT_TAIL");
			expect(JSON.stringify(h.prompts[1])).not.toContain("sssss");

			// And a new user request travels as itself.
			messages.push(second, user("next request", 3));
			expect((await h.turn(messages, { sessionId: "main" })).errorMessage).toBeUndefined();
			expect(h.prompts[2]).toEqual([{ type: "text", text: "next request" }]);
			expect(h.processes).toHaveLength(1);
		} finally { await h.runtime.close(); }
	});
});
