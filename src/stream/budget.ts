import type { ContentBlock } from "@agentclientprotocol/sdk";
import type { Message } from "@earendil-works/pi-ai";

import { AntigravityAcpError } from "../acp/errors.js";
import type { AcpContextUsage } from "../acp/events.js";

/**
 * Per-request transport budget: UTF-8 bytes of text (text blocks plus embedded resource text) in one
 * `session/prompt`. The agy transport was observed to drop the tail of a request near 192,000 bytes
 * of text, however the text is split over blocks, so this leaves a margin. It is an observed bound,
 * not a documented guarantee. Every request gets a fresh allowance; nothing accumulates over a session.
 */
export const MAX_PROMPT_TEXT_BYTES = 176_000;
/** Observed `usage_update` sizes were 1,000,000 (Claude) and 1,048,576 (Gemini). */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 1_000_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 65_536;
/** Fixed allowance for the agent's own system prompt and built-in tool descriptions. */
export const WINDOW_OVERHEAD_TOKENS = 32_768;
/** Flat allowance per active input image. Image data is not text for the transport budget. */
export const IMAGE_TOKEN_ESTIMATE = 8_192;
/** Conservative fallback: one token per two UTF-8 bytes, so code and non-ASCII text are not undercounted. */
export const FALLBACK_BYTES_PER_TOKEN = 2;
/** Window left free of any estimate of a restored session's unreported content. */
const RESTORED_HEADROOM_TOKENS = 1_024;

/** Every field is optional; an absent or invalid value takes the production default. */
export interface PromptBudget {
	/** Text bytes allowed in the whole request (never above MAX_PROMPT_TEXT_BYTES). */
	transportBytes?: number;
	/** Model context window in tokens; prefer the validated `usage_update` size. */
	contextWindowTokens?: number;
	maxOutputTokens?: number;
	/** Estimated tokens of the tool schemas the agent holds. */
	toolSchemaTokens?: number;
	/** Tokens already resident in the warm ACP session. */
	residentTokens?: number;
	/** Text the caller adds after the build (the Claude tool guide); counted against the request. */
	reservedTextBytes?: number;
}

const BUDGET_ERROR = "The Antigravity ACP request exceeds the transport or model-window budget";

export function textBytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

export function estimateTokens(bytes: number): number {
	return Math.ceil(bytes / FALLBACK_BYTES_PER_TOKEN);
}

function count(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/** UTF-8 bytes of every text-bearing part: text blocks and embedded text resources. */
export function promptTextBytes(prompt: readonly ContentBlock[]): number {
	let total = 0;
	for (const block of prompt) {
		if (block.type === "text") total += textBytes(block.text);
		else if (block.type === "resource" && "text" in block.resource) total += textBytes(block.resource.text);
	}
	return total;
}

/**
 * UTF-8 bytes of the text in Pi messages (user and result text, assistant text, tool-call arguments).
 * Thinking counts only for assistant messages of `thinkingProvider`: this session produced it and holds
 * it, while history rendering never sends thinking, so another provider's is not resident.
 */
export function messagesTextBytes(messages: readonly Message[], thinkingProvider?: string): number {
	let total = 0;
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "text") total += textBytes(block.text);
				else if (block.type === "toolCall") total += textBytes(safeJson(block.arguments));
				else if (block.type === "thinking" && message.provider === thinkingProvider) total += textBytes(block.thinking);
			}
		} else if (typeof message.content === "string") {
			total += textBytes(message.content);
		} else {
			for (const block of message.content) if (block.type === "text") total += textBytes(block.text);
		}
	}
	return total;
}

export function promptImageCount(prompt: readonly ContentBlock[]): number {
	return prompt.filter((block) => block.type === "image").length;
}

/**
 * The most text bytes one request may carry: the lesser of the transport budget and the room left in
 * the model window (window minus max output, tool schemas, fixed overhead, active images and the
 * usage already resident), the latter converted at the conservative fallback rate. Reserved text is
 * not subtracted here. A window with less than no room (negative, before any text) fails the request
 * whatever its text size, so a request of images only cannot slip through; exactly zero room is valid.
 */
export function textLimitBytes(budget: PromptBudget = {}, imageCount = 0): number {
	const transport = Math.min(count(budget.transportBytes, MAX_PROMPT_TEXT_BYTES), MAX_PROMPT_TEXT_BYTES);
	const roomTokens = windowRoomTokens(budget, imageCount);
	if (roomTokens < 0) throw new AntigravityAcpError("invalid_input", BUDGET_ERROR);
	return Math.min(transport, roomTokens * FALLBACK_BYTES_PER_TOKEN);
}

/** Tokens left in the model window; negative when over. */
function windowRoomTokens(budget: PromptBudget, imageCount: number): number {
	return (
		count(budget.contextWindowTokens, DEFAULT_CONTEXT_WINDOW_TOKENS) -
		count(budget.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS) -
		count(budget.toolSchemaTokens, 0) -
		WINDOW_OVERHEAD_TOKENS -
		imageCount * IMAGE_TOKEN_ESTIMATE -
		count(budget.residentTokens, 0)
	);
}

/** What one request may carry once the reserved text (added by the caller) is set aside. */
export function availableTextBytes(budget: PromptBudget = {}, imageCount = 0): number {
	return Math.max(0, textLimitBytes(budget, imageCount) - count(budget.reservedTextBytes, 0));
}

/** Throws when the text of `prompt` plus the reserved text exceeds either budget. Never echoes content. */
export function assertPromptFits(prompt: readonly ContentBlock[], budget: PromptBudget = {}): void {
	if (promptTextBytes(prompt) > availableTextBytes(budget, promptImageCount(prompt))) {
		throw new AntigravityAcpError("invalid_input", BUDGET_ERROR);
	}
}

export interface ResidentEstimate {
	/** UTF-8 bytes of text, charged at the conservative fallback rate. */
	bytes: number;
	/** Images, charged at a flat model-token allowance each. */
	images: number;
}

/**
 * What a restored session that has reported nothing is estimated to hold. The Pi transcript is not the
 * ACP transcript: history was truncated to fit each earlier request, so what the session received is
 * capped at one request's allowance per request it ran, and the whole at the room the window had. The
 * session's own replies (text, tool-call arguments, thinking) are what it produced and are added on top.
 * Images count only for the user message each request carried (history renders them as a marker), and
 * are reserved before the text, so the cap trims the approximate text rather than dropping an image.
 * `seen` is what the session has seen, up to and including its last reply; `instructionBytes` are the
 * Pi instructions and tool guide; `empty` is the budget of a session holding nothing.
 */
export function restoredResident(input: {
	seen: readonly Message[];
	provider: string;
	instructionBytes: number;
	empty: PromptBudget;
}): ResidentEstimate {
	// An estimate never fills the window: a small first prompt must still reach the session, so that its
	// usage report can replace the estimate.
	const roomTokens = Math.max(0, windowRoomTokens(input.empty, 0) - RESTORED_HEADROOM_TOKENS);
	const perRequest = Math.min(count(input.empty.transportBytes, MAX_PROMPT_TEXT_BYTES), MAX_PROMPT_TEXT_BYTES);
	const own = (message: Message | undefined): boolean => message?.role === "assistant" && message.provider === input.provider;
	const replies = input.seen.filter(own);
	// One request per reply, plus the last one when its reply is not among the messages seen.
	const requests = replies.length + (own(input.seen.at(-1)) ? 0 : 1);
	const received = messagesTextBytes(input.seen.filter((message) => !own(message))) + input.instructionBytes;
	const text = Math.min(received, requests * perRequest) + messagesTextBytes(replies, input.provider);
	// The user message that was the latest at each request is the one whose images were sent.
	const requested = new Set<number>();
	let latestUser = -1;
	for (let index = 0; index < input.seen.length; index += 1) {
		const message = input.seen[index]!;
		if (message.role === "user") latestUser = index;
		else if (own(message) && latestUser >= 0) requested.add(latestUser);
	}
	if (!own(input.seen.at(-1)) && latestUser >= 0) requested.add(latestUser);
	let images = 0;
	for (const index of requested) {
		const message = input.seen[index];
		if (message?.role === "user" && typeof message.content !== "string") {
			for (const block of message.content) if (block.type === "image") images += 1;
		}
	}
	const charged = Math.min(images, Math.floor(roomTokens / IMAGE_TOKEN_ESTIMATE));
	return { bytes: Math.min(text, (roomTokens - charged * IMAGE_TOKEN_ESTIMATE) * FALLBACK_BYTES_PER_TOKEN), images: charged };
}

/**
 * The budget for one request on a session. A validated `usage_update` wins over the model's advertised
 * window. Resident usage is the last validated report plus an estimate of the bytes exchanged since
 * (or of everything, while the session has reported nothing), so it only ever reduces the window budget.
 * `tools` are the descriptors the agent is actually given: none when no MCP server is advertised.
 */
export function sessionBudget(input: {
	contextWindow: number;
	maxOutputTokens: number;
	tools: readonly unknown[];
	usage: AcpContextUsage | undefined;
	unreportedBytes: number;
	/** Images sent to or received from the session since the last report, one flat allowance each. */
	unreportedImages?: number;
	reservedTextBytes: number;
}): PromptBudget {
	return {
		contextWindowTokens: input.usage?.size ?? (input.contextWindow > 0 ? input.contextWindow : DEFAULT_CONTEXT_WINDOW_TOKENS),
		maxOutputTokens: input.maxOutputTokens,
		toolSchemaTokens: input.tools.length === 0 ? 0 : estimateTokens(textBytes(safeJson(input.tools))),
		residentTokens:
			(input.usage?.used ?? 0) + estimateTokens(input.unreportedBytes) + count(input.unreportedImages, 0) * IMAGE_TOKEN_ESTIMATE,
		reservedTextBytes: input.reservedTextBytes,
	};
}

function safeJson(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		// Unserializable schemas cannot be measured; assume a generous size rather than none.
		return "x".repeat(64 * 1024);
	}
}
