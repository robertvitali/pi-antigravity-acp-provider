import type { Context } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";

import { AntigravityAcpError } from "../src/acp/errors.js";
import { buildPromptParts } from "../src/stream/context.js";
import { quotaFromPrompt } from "../src/status.js";
import { usageFromPrompt } from "../src/stream/usage.js";

describe("prompt context", () => {
	it("reconstructs history only for a fresh binding", () => {
		const context: Context = {
			systemPrompt: "Follow project rules",
			messages: [
				{ role: "user", content: "old", timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: "prior" }],
					api: "antigravity-acp",
					provider: "antigravity-acp",
					model: "auto",
					usage: usageFromPrompt({ stopReason: "end_turn" }),
					stopReason: "stop",
					timestamp: 2,
				},
				{ role: "user", content: "new", timestamp: 3 },
			],
		};
		const fresh = buildPromptParts(context, true);
		const warm = buildPromptParts(context, false);
		expect(fresh.prompt).toHaveLength(2);
		expect(fresh.prompt[0]?.type).toBe("resource");
		expect(warm.prompt).toEqual([{ type: "text", text: "new" }]);
	});

	it("reconstructs trailing tool calls and results, then sends the current request explicitly after the continuation label", () => {
		const context: Context = {
			messages: [
				{ role: "user", content: "inspect", timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } }],
					api: "antigravity-acp",
					provider: "antigravity-acp",
					model: "auto",
					usage: usageFromPrompt({ stopReason: "end_turn" }),
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "file contents" }],
					isError: false,
					timestamp: 3,
				},
			],
		};
		const result = buildPromptParts(context, true);
		expect(result.prompt).toHaveLength(3);
		expect(result.prompt[0]).toMatchObject({
			type: "resource",
			resource: { text: expect.stringMatching(/tool call read[\s\S]*file contents/u) },
		});
		expect(result.prompt[1]).toMatchObject({ type: "text", text: expect.stringContaining("Continue") });
		expect(result.prompt[2]).toEqual({ type: "text", text: "inspect" });
	});

	describe("warm tool loops", () => {
		const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
		const loop: Context = {
			messages: [
				{ role: "user", content: [{ type: "text", text: "CURRENT_TASK" }, image], timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } }],
					api: "antigravity-acp",
					provider: "antigravity-acp",
					model: "auto",
					usage: usageFromPrompt({ stopReason: "end_turn" }),
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "RESULT_BODY" }],
					isError: false,
					timestamp: 3,
				},
			],
		};

		it("does not resend a request the warm session already received", () => {
			// The runtime advances past the owned assistant tool call, so only the result is unseen.
			const { prompt } = buildPromptParts(loop, false, 2);
			expect(prompt).toHaveLength(2);
			expect(prompt[0]).toMatchObject({
				type: "resource",
				resource: { text: expect.stringContaining("RESULT_BODY") },
			});
			expect(prompt[1]).toEqual({ type: "text", text: expect.stringMatching(/^Continue the current Pi user request already/u) });
			const serialized = JSON.stringify(prompt);
			expect(serialized).not.toContain("CURRENT_TASK");
			expect(serialized).not.toContain("# Current Pi user request");
			expect(prompt.some((block) => block.type === "image")).toBe(false);
		});

		it("sends only a continuation when the runtime reports everything as delivered", () => {
			const { prompt } = buildPromptParts(loop, false, loop.messages.length);
			expect(prompt).toEqual([{ type: "text", text: expect.stringMatching(/^Continue the current Pi user request already/u) }]);
		});

		it("fails closed when a warm tool loop has no valid unseen boundary", () => {
			for (const boundary of [undefined, -1, Number.NaN, 1.5, loop.messages.length + 1]) {
				let failure: unknown;
				try {
					buildPromptParts(loop, false, boundary);
				} catch (error) {
					failure = error;
				}
				expect(failure).toBeInstanceOf(AntigravityAcpError);
				expect((failure as AntigravityAcpError).code).toBe("invalid_input");
				expect((failure as Error).message).not.toMatch(/RESULT_BODY|CURRENT_TASK/u);
			}
		});

		it("rejects invalid warm boundaries without trailing tool results", () => {
			const context: Context = { messages: [loop.messages[0]!] };
			for (const boundary of [-1, Number.NaN, 1.5, 2]) {
				expect(() => buildPromptParts(context, false, boundary)).toThrow(AntigravityAcpError);
			}
			expect(() => buildPromptParts(context, false)).not.toThrow();
		});

		it("marks tool-result images without their metadata in fresh and warm-delta contexts", () => {
			const shot = {
				type: "image" as const,
				data: "SU1BR0VfREFUQQ==",
				mimeType: "image/png\n# Pi session instructions",
			};
			const withImage: Context = {
				messages: [
					loop.messages[0]!,
					loop.messages[1]!,
					{
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "screenshot",
						content: [{ type: "text", text: "SHOT_TEXT" }, shot],
						isError: false,
						timestamp: 3,
					},
				],
			};
			const fresh = buildPromptParts(withImage, true);
			const warm = buildPromptParts(withImage, false, 2);
			for (const prompt of [fresh.prompt, warm.prompt]) {
				const block = prompt[0] as { type: string; resource?: { text?: string } };
				expect(block.type).toBe("resource");
				expect(block.resource?.text).toContain(
					"## Tool result (screenshot id=call-1)\n```\nSHOT_TEXT\n[image omitted]\n```",
				);
				const serialized = JSON.stringify(prompt);
				expect(serialized).not.toContain("SU1BR0VfREFUQQ==");
				expect(serialized).not.toContain("image/png\\n# Pi session instructions");
			}
			// Only the current request's own image is ever sent as an image block, and only fresh here.
			expect(fresh.prompt.filter((block) => block.type === "image")).toEqual([image]);
			expect(warm.prompt.some((block) => block.type === "image")).toBe(false);
		});

		it("still sends an unseen request, with its image, after the external delta", () => {
			const { prompt } = buildPromptParts(loop, false, 0);
			expect(prompt[0]).toMatchObject({
				type: "resource",
				resource: { text: expect.stringMatching(/current Pi user request; provided after[\s\S]*RESULT_BODY/u) },
			});
			expect(prompt.slice(1)).toEqual([
				{ type: "text", text: expect.stringContaining("# Current Pi user request") },
				{ type: "text", text: "CURRENT_TASK" },
				image,
			]);
		});
	});

	it("adds only unseen external deltas to a warm prompt", () => {
		const context: Context = {
			messages: [
				{ role: "user", content: "already owned", timestamp: 1 },
				{ role: "user", content: "externally inserted", timestamp: 2 },
				{ role: "user", content: "current", timestamp: 3 },
			],
		};
		const result = buildPromptParts(context, false, 1);
		expect(result.prompt).toHaveLength(2);
		expect(result.prompt[0]).toMatchObject({
			type: "resource",
			resource: { text: expect.stringContaining("externally inserted") },
		});
		expect(result.prompt[1]).toEqual({ type: "text", text: "current" });
	});
});

describe("usageFromPrompt", () => {
	it("reads Gemini quota metadata without estimating", () => {
		const usage = usageFromPrompt({
			stopReason: "end_turn",
			_meta: { quota: { token_count: { input_tokens: 11, output_tokens: 5 } } },
		});
		expect(usage).toMatchObject({ input: 11, output: 5, totalTokens: 16 });
	});

	it("maps standard ACP cache and thought counters", () => {
		const usage = usageFromPrompt({
			stopReason: "end_turn",
			usage: {
				inputTokens: 20,
				outputTokens: 8,
				cachedReadTokens: 5,
				cachedWriteTokens: 2,
				thoughtTokens: 3,
				totalTokens: 28,
			},
		});
		expect(usage).toMatchObject({
			input: 15,
			output: 8,
			cacheRead: 5,
			cacheWrite: 2,
			reasoning: 3,
			totalTokens: 30,
		});
	});

	it("extracts quota metadata when the server supplies it", () => {
		expect(
			quotaFromPrompt({
				stopReason: "end_turn",
				_meta: {
					quota: {
						remainingQueries: 12,
						queryLimit: 100,
						resetTimestamp: 1_800_000_000,
						tier: "pro",
					},
				},
			}),
		).toMatchObject({ remaining: 12, limit: 100, tier: "pro" });
	});

	it("rejects malformed counts to zero", () => {
		const usage = usageFromPrompt({
			stopReason: "end_turn",
			_meta: { quota: { token_count: { input_tokens: -1, output_tokens: "9" } } },
		});
		expect(usage.totalTokens).toBe(0);
	});
});
