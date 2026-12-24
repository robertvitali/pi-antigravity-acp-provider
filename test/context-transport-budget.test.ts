import type { AssistantMessage, Context, ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";

import { AntigravityAcpError } from "../src/acp/errors.js";
import { contextUsageFromUpdate } from "../src/acp/events.js";
import {
	MAX_PROMPT_TEXT_BYTES,
	assertPromptFits,
	estimateTokens,
	promptTextBytes,
	sessionBudget,
	textBytes as bytes,
} from "../src/stream/budget.js";
import { buildPromptParts } from "../src/stream/context.js";
import { usageFromPrompt } from "../src/stream/usage.js";

const INSTRUCTIONS_HEADING = "# Pi session instructions\n\n";
const INSTRUCTIONS_ERROR = "Pi session instructions exceed the Antigravity ACP context budget";
const IMAGE = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "antigravity-acp",
		provider: "antigravity-acp",
		model: "auto",
		usage: usageFromPrompt({ stopReason: "end_turn" }),
		stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp: 2,
	};
}

function toolResult(text: string): ToolResultMessage {
	return { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 4 };
}

function resourceText(block: unknown): string {
	const resource = (block as { type: string; resource?: { text?: string } }).resource;
	if ((block as { type: string }).type !== "resource" || typeof resource?.text !== "string") throw new Error("expected a text resource block");
	return resource.text;
}

function failure(run: () => unknown): AntigravityAcpError {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(AntigravityAcpError);
		return error as AntigravityAcpError;
	}
	throw new Error("expected the call to throw");
}

function usageNotification(fields: Record<string, unknown>): SessionNotification {
	return { sessionId: "s", update: { sessionUpdate: "usage_update", ...fields } } as unknown as SessionNotification;
}

const single = (text: string): Context["messages"] => [{ role: "user", content: text, timestamp: 1 }];

describe("transport byte budget", () => {
	it("accepts content above the former 32,000-character cap and rejects an oversized prompt explicitly", () => {
		const accepted = buildPromptParts({ systemPrompt: "x".repeat(32_001), messages: single("check") }, true);
		expect(resourceText(accepted.prompt[0])).toBe(`${INSTRUCTIONS_HEADING}${"x".repeat(32_001)}`);
		const rejected = failure(() => buildPromptParts({ systemPrompt: "x".repeat(200_000), messages: single("check") }, true));
		expect(rejected.code).toBe("invalid_input");
		expect(rejected.message).toBe(INSTRUCTIONS_ERROR);
	});

	it("applies the production byte budget by default and never exceeds it", () => {
		expect(MAX_PROMPT_TEXT_BYTES).toBe(176_000);
		const total = (system: number) => promptTextBytes(buildPromptParts({ systemPrompt: "s".repeat(system), messages: single("new") }, true).prompt);
		const exact = MAX_PROMPT_TEXT_BYTES - bytes(INSTRUCTIONS_HEADING) - bytes("new");
		expect(total(exact)).toBe(MAX_PROMPT_TEXT_BYTES);
		expect(failure(() => total(exact + 1)).message).toBe(INSTRUCTIONS_ERROR);
	});

	it.each([
		["two-byte", "\u00e9", 2],
		["three-byte", "\u20ac", 3],
		["four-byte", "\u{1F600}", 4],
	])("fits instructions of %s characters to the exact byte and fails one byte over", (_label, char, width) => {
		const limit = 3_000;
		const count = Math.floor((limit - bytes(INSTRUCTIONS_HEADING) - bytes("new")) / width);
		const fit = buildPromptParts({ systemPrompt: char.repeat(count), messages: single("new") }, true, undefined, { transportBytes: limit });
		expect(promptTextBytes(fit.prompt)).toBeLessThanOrEqual(limit);
		expect(resourceText(fit.prompt[0])).toBe(`${INSTRUCTIONS_HEADING}${char.repeat(count)}`);
		// Padding with single bytes lands exactly on the limit, and one more byte fails.
		const pad = limit - bytes(INSTRUCTIONS_HEADING) - bytes("new") - count * width;
		const exact = buildPromptParts({ systemPrompt: `${char.repeat(count)}${"s".repeat(pad)}`, messages: single("new") }, true, undefined, { transportBytes: limit });
		expect(promptTextBytes(exact.prompt)).toBe(limit);
		const over = failure(() => buildPromptParts({ systemPrompt: `${char.repeat(count)}${"s".repeat(pad + 1)}`, messages: single("new") }, true, undefined, { transportBytes: limit }));
		expect(over.message).toBe(INSTRUCTIONS_ERROR);
	});

	it.each([
		["two-byte", "\u00e9"],
		["three-byte", "\u20ac"],
		["four-byte", "\u{1F600}"],
	])("truncates %s history on a character boundary at every byte offset", (_label, char) => {
		for (let limit = 3_000; limit < 3_008; limit += 1) {
			const context: Context = {
				messages: [
					{ role: "user", content: "old", timestamp: 1 },
					assistant([{ type: "text", text: `${char.repeat(5_000)}END` }]),
					{ role: "user", content: "new", timestamp: 3 },
				],
			};
			const { prompt } = buildPromptParts(context, true, undefined, { transportBytes: limit });
			const text = resourceText(prompt[0]);
			expect(promptTextBytes(prompt)).toBeLessThanOrEqual(limit);
			expect(text).toContain("[truncated older context]");
			expect(text).toContain(`${char}END`);
			expect(text).not.toContain("\uFFFD");
			expect(text).not.toMatch(/[\uD800-\uDFFF]/u);
		}
	});

	it("counts every text part of the request: resource, continuation label and current user text", () => {
		const context: Context = {
			systemPrompt: "s".repeat(2_000),
			messages: [
				{ role: "user", content: "CURRENT", timestamp: 1 },
				assistant([{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } }]),
				toolResult("r".repeat(50_000)),
			],
		};
		for (const limit of [4_000, 5_000, 20_000]) {
			const { prompt } = buildPromptParts(context, true, undefined, { transportBytes: limit });
			expect(promptTextBytes(prompt)).toBeLessThanOrEqual(limit);
			expect(prompt.at(-1)).toEqual({ type: "text", text: "CURRENT" });
			expect(prompt.some((block) => block.type === "text" && block.text.includes("Continue the current Pi user request"))).toBe(true);
		}
	});

	it("counts text the caller adds after the build (the Claude tool guide) against the same request", () => {
		const system = "s".repeat(1_000);
		const base = promptTextBytes(buildPromptParts({ systemPrompt: system, messages: single("new") }, true).prompt);
		const guide = 700;
		expect(() => buildPromptParts({ systemPrompt: system, messages: single("new") }, true, undefined, { transportBytes: base + guide, reservedTextBytes: guide })).not.toThrow();
		const over = failure(() => buildPromptParts({ systemPrompt: system, messages: single("new") }, true, undefined, { transportBytes: base + guide - 1, reservedTextBytes: guide }));
		expect(over.message).toBe(INSTRUCTIONS_ERROR);
		// History is fitted into what the guide leaves, not into the full allowance.
		const context: Context = { messages: [{ role: "user", content: "old", timestamp: 1 }, assistant([{ type: "text", text: "h".repeat(5_000) }]), { role: "user", content: "new", timestamp: 3 }] };
		const { prompt } = buildPromptParts(context, true, undefined, { transportBytes: 2_000, reservedTextBytes: 700 });
		expect(promptTextBytes(prompt) + 700).toBeLessThanOrEqual(2_000);
	});

	it("fails explicitly, without echoing content, when mandatory content does not fit", () => {
		const request = failure(() => buildPromptParts({ messages: single(`SECRET_REQUEST${"u".repeat(5_000)}`) }, true, undefined, { transportBytes: 1_000 }));
		expect(request.code).toBe("invalid_input");
		expect(request.message).not.toMatch(/SECRET_REQUEST|uuu/u);
		const withImage = failure(() => buildPromptParts({ messages: [{ role: "user", content: [{ type: "text", text: "u".repeat(2_000) }, IMAGE], timestamp: 1 }] }, true, undefined, { transportBytes: 1_000 }));
		expect(withImage.code).toBe("invalid_input");
		const instructions = failure(() => buildPromptParts({ systemPrompt: `SECRET_RULES${"r".repeat(5_000)}`, messages: single("new") }, true, undefined, { transportBytes: 1_000 }));
		expect(instructions.code).toBe("invalid_input");
		expect(instructions.message).toBe(INSTRUCTIONS_ERROR);
		const labels = failure(() => buildPromptParts({
			systemPrompt: "s".repeat(900),
			messages: [{ role: "user", content: "inspect", timestamp: 1 }, assistant([{ type: "toolCall", id: "call-1", name: "read", arguments: {} }]), toolResult("SECRET_RESULT")],
		}, true, undefined, { transportBytes: 1_000 }));
		expect(labels.code).toBe("invalid_input");
		expect(labels.message).not.toMatch(/SECRET_RESULT|sss/u);
		// A warm delta whose pinned labels cannot fit fails the same way.
		const delta = failure(() => buildPromptParts({
			messages: [{ role: "user", content: "owned", timestamp: 1 }, assistant([{ type: "toolCall", id: "call-1", name: "read", arguments: {} }]), toolResult("x")],
		}, false, 1, { transportBytes: 60 }));
		expect(delta.code).toBe("invalid_input");
	});

	it("keeps the pinned trailing tool turn while older history is dropped", () => {
		const context: Context = {
			messages: [
				{ role: "user", content: "first", timestamp: 1 },
				assistant([{ type: "text", text: `OLD_START${"o".repeat(10_000)}` }]),
				{ role: "user", content: "current", timestamp: 3 },
				assistant([{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } }]),
				toolResult(`${"r".repeat(10_000)}RESULT_TAIL`),
			],
		};
		const { prompt } = buildPromptParts(context, true, undefined, { transportBytes: 2_500 });
		const text = resourceText(prompt[0]);
		expect(promptTextBytes(prompt)).toBeLessThanOrEqual(2_500);
		expect(text).toContain("[truncated older context]");
		expect(text).toContain("[tool call read id=call-1]");
		expect(text).toContain("## Tool result (read id=call-1)");
		expect(text).toContain("RESULT_TAIL");
		expect(text).not.toContain("OLD_START");
	});
});

describe("model-window budget", () => {
	const base = { contextWindow: 1_000_000, maxOutputTokens: 65_536, tools: [] as unknown[], unreportedBytes: 0, reservedTextBytes: 0 };

	it("is separate from the transport budget and shrinks with resident warm usage", () => {
		const resident = sessionBudget({ ...base, usage: { size: 1_000_000, used: 900_000 } });
		// 1,000,000 - 65,536 - 32,768 - 900,000 = 1,696 tokens, i.e. 3,392 bytes at the conservative rate.
		const warm = (size: number, budget = resident) => buildPromptParts({ messages: single("u".repeat(size)) }, false, undefined, budget);
		expect(() => warm(3_392)).not.toThrow();
		expect(failure(() => warm(3_393)).code).toBe("invalid_input");
		const empty = sessionBudget({ ...base, usage: { size: 1_000_000, used: 0 } });
		expect(() => warm(100_000, empty)).not.toThrow();
	});

	it("fails a request past an exhausted window whatever its text size, images only included", () => {
		const imageOnly = [{ role: "user" as const, content: [IMAGE], timestamp: 1 }];
		// 40,000 - 0 max output - 32,768 overhead - 8,192 for the image = -960 tokens: no room at all.
		const exhausted = { contextWindowTokens: 40_000, maxOutputTokens: 0 };
		expect(failure(() => buildPromptParts({ messages: imageOnly }, false, undefined, exhausted)).code).toBe("invalid_input");
		expect(failure(() => assertPromptFits([IMAGE], exhausted)).code).toBe("invalid_input");
		// The same holds for text, however short, once the window is past exhausted (30,000 - 32,768 < 0).
		const belowOverhead = { contextWindowTokens: 30_000, maxOutputTokens: 0 };
		expect(failure(() => buildPromptParts({ messages: single("u") }, false, undefined, belowOverhead)).code).toBe("invalid_input");
		expect(failure(() => assertPromptFits([{ type: "text", text: "u" }], belowOverhead)).code).toBe("invalid_input");
		// Exactly zero room is not an error: an image-only request needs no text, one more byte of text does not fit.
		const exact = { contextWindowTokens: 40_960, maxOutputTokens: 0 };
		expect(() => buildPromptParts({ messages: imageOnly }, false, undefined, exact)).not.toThrow();
		expect(() => assertPromptFits([IMAGE], exact)).not.toThrow();
		expect(failure(() => assertPromptFits([IMAGE, { type: "text", text: "u" }], exact)).code).toBe("invalid_input");
	});

	it("gives every request a fresh transport allowance: no cumulative limit over a session", () => {
		const budget = sessionBudget({ ...base, usage: { size: 1_000_000, used: 400_000 } });
		for (let turn = 0; turn < 4; turn += 1) {
			const { prompt } = buildPromptParts({ messages: single("t".repeat(170_000)) }, false, undefined, budget);
			expect(promptTextBytes(prompt)).toBe(170_000);
		}
		// Not above one request's transport allowance, however much window is left.
		expect(failure(() => buildPromptParts({ messages: single("t".repeat(176_001)) }, false, undefined, budget)).code).toBe("invalid_input");
	});

	it("subtracts tool schemas, active images and a fixed overhead", () => {
		const plain = sessionBudget({ ...base, usage: { size: 100_000, used: 0 } });
		const tools = sessionBudget({ ...base, tools: [{ name: "t", parameters: { type: "object", description: "d".repeat(20_000) } }], usage: { size: 100_000, used: 0 } });
		expect(tools.toolSchemaTokens).toBeGreaterThanOrEqual(10_000);
		expect(plain.toolSchemaTokens).toBe(0);
		const limit = (budget: ReturnType<typeof sessionBudget>, images: number) => {
			let low = 0;
			let high = 400_000;
			while (low < high) {
				const mid = Math.ceil((low + high) / 2);
				try {
					buildPromptParts({ messages: [{ role: "user", content: [{ type: "text", text: "u".repeat(mid) }, ...Array.from({ length: images }, () => IMAGE)], timestamp: 1 }] }, false, undefined, budget);
					low = mid;
				} catch {
					high = mid - 1;
				}
			}
			return low;
		};
		// 100,000 - 65,536 - 32,768 leaves 1,696 tokens (3,392 bytes at the conservative rate).
		expect(limit(plain, 0)).toBe(3_392);
		// A window below max output plus overhead leaves no room at all.
		expect(limit(sessionBudget({ ...base, usage: { size: 90_000, used: 0 } }), 0)).toBe(0);
		const roomy = sessionBudget({ ...base, contextWindow: 150_000, usage: undefined });
		const withImage = limit(roomy, 1);
		const without = limit(roomy, 0);
		expect(without - withImage).toBe(8_192 * 2);
	});

	it("prefers a validated usage_update and otherwise estimates conservatively from bytes", () => {
		const reported = sessionBudget({ ...base, contextWindow: 500_000, usage: { size: 1_048_576, used: 1_000 }, unreportedBytes: 200 });
		expect(reported.contextWindowTokens).toBe(1_048_576);
		expect(reported.residentTokens).toBe(1_000 + 100);
		const estimated = sessionBudget({ ...base, contextWindow: 500_000, usage: undefined, unreportedBytes: 100_000 });
		expect(estimated.contextWindowTokens).toBe(500_000);
		expect(estimated.residentTokens).toBe(50_000);
		// One token per two bytes never undercounts code points of non-ASCII text.
		for (const char of ["\u00e9", "\u20ac", "\u{1F600}", "{"]) {
			const text = char.repeat(100);
			expect(estimateTokens(bytes(text))).toBeGreaterThanOrEqual([...text].length / 2);
			expect(estimateTokens(bytes(text))).toBeGreaterThanOrEqual(Math.ceil(bytes(text) / 2));
		}
		expect(estimateTokens(bytes("\u20ac".repeat(10)))).toBe(15);
	});
});

describe("usage_update validation", () => {
	it("accepts safe non-negative integers with used within size", () => {
		expect(contextUsageFromUpdate(usageNotification({ size: 1_000_000, used: 12_345 }))).toEqual({ size: 1_000_000, used: 12_345 });
		expect(contextUsageFromUpdate(usageNotification({ size: 1_048_576, used: 0 }))).toEqual({ size: 1_048_576, used: 0 });
		expect(contextUsageFromUpdate(usageNotification({ size: 5, used: 5 }))).toEqual({ size: 5, used: 5 });
	});

	it.each([
		["negative used", { size: 1_000, used: -1 }],
		["zero size", { size: 0, used: 0 }],
		["negative size", { size: -5, used: 0 }],
		["used above size", { size: 1_000, used: 1_001 }],
		["fractional used", { size: 1_000, used: 1.5 }],
		["fractional size", { size: 1_000.5, used: 1 }],
		["NaN", { size: Number.NaN, used: 1 }],
		["Infinity", { size: Number.POSITIVE_INFINITY, used: 1 }],
		["unsafe integer", { size: 2 ** 60, used: 1 }],
		["implausibly large window", { size: 1_000_000_000, used: 1 }],
		["string size", { size: "1000", used: 1 }],
		["missing used", { size: 1_000 }],
		["null", { size: null, used: null }],
	])("ignores %s", (_label, fields) => {
		expect(contextUsageFromUpdate(usageNotification(fields))).toBeUndefined();
	});

	it("ignores other session updates", () => {
		const notification = { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" }, size: 10, used: 1 } } as unknown as SessionNotification;
		expect(contextUsageFromUpdate(notification)).toBeUndefined();
	});
});
