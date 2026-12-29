import type { SessionNotification } from "@agentclientprotocol/sdk";

export type AcpActivity =
	| { type: "text"; delta: string }
	| { type: "thought"; delta: string }
	| { type: "tool"; text: string }
	| { type: "plan"; text: string }
	| { type: "unknown"; updateType: string };

/** Context usage reported by the agent: tokens in context (`used`) of the window (`size`). */
export interface AcpContextUsage {
	size: number;
	used: number;
}

type AcpUpdateType = SessionNotification["update"]["sessionUpdate"];

/** A content-free name for an update: its ACP type, or `other`. */
export type AcpUpdateLabel = AcpUpdateType | "other";

// Typed over the SDK's union, so that an SDK change to the update types fails type-checking.
const UPDATE_TYPES: Record<AcpUpdateType, true> = {
	user_message_chunk: true,
	agent_message_chunk: true,
	agent_thought_chunk: true,
	tool_call: true,
	tool_call_update: true,
	plan: true,
	available_commands_update: true,
	current_mode_update: true,
	config_option_update: true,
	session_info_update: true,
	usage_update: true,
};

/** The label of a notification's update, safe to keep in a run record. */
export function updateLabel(notification: SessionNotification): AcpUpdateLabel {
	const type = notification.update.sessionUpdate;
	return Object.hasOwn(UPDATE_TYPES, type) ? type : "other";
}

// Far above any real window; a larger report is treated as garbage, not as capacity.
const MAX_REPORTED_WINDOW_TOKENS = 100_000_000;

/** The validated `usage_update` of a notification, or undefined for anything else or anything implausible. */
export function contextUsageFromUpdate(notification: SessionNotification): AcpContextUsage | undefined {
	const update = notification.update as { sessionUpdate?: unknown; size?: unknown; used?: unknown };
	if (update.sessionUpdate !== "usage_update") return undefined;
	const { size, used } = update;
	if (typeof size !== "number" || typeof used !== "number") return undefined;
	if (!Number.isSafeInteger(size) || !Number.isSafeInteger(used)) return undefined;
	if (size <= 0 || size > MAX_REPORTED_WINDOW_TOKENS || used < 0 || used > size) return undefined;
	return { size, used };
}

export function mapSessionUpdate(notification: SessionNotification): AcpActivity[] {
	const update = notification.update;
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
			return update.content.type === "text"
				? [{ type: "text", delta: update.content.text }]
				: [{ type: "unknown", updateType: `agent_message:${update.content.type}` }];
		case "agent_thought_chunk":
			return update.content.type === "text"
				? [{ type: "thought", delta: update.content.text }]
				: [{ type: "unknown", updateType: `agent_thought:${update.content.type}` }];
		case "tool_call": {
			const status = update.status ? ` — ${update.status}` : "";
			return [{ type: "tool", text: `\n[Antigravity tool: ${clean(update.title)}${status}]\n` }];
		}
		case "tool_call_update": {
			const label = update.title ? clean(update.title) : clean(update.toolCallId);
			const status = update.status ? ` — ${update.status}` : "";
			const details = toolContentText(update.content);
			return [
				{
					type: "tool",
					text: `\n[Antigravity tool update: ${label}${status}]${details ? `\n${details}\n` : "\n"}`,
				},
			];
		}
		case "plan": {
			const lines = update.entries.map((entry) => `- [${entry.status}] ${clean(entry.content)}`);
			return lines.length ? [{ type: "plan", text: `\n[Antigravity plan]\n${lines.join("\n")}\n` }] : [];
		}
		default:
			return [{ type: "unknown", updateType: update.sessionUpdate }];
	}
}

function toolContentText(content: SessionNotification["update"] extends infer _T ? unknown : never): string {
	if (!Array.isArray(content)) return "";
	const output: string[] = [];
	for (const item of content.slice(0, 8)) {
		if (!item || typeof item !== "object") continue;
		const record = item as Record<string, unknown>;
		if (record.type === "diff") {
			const path = typeof record.path === "string" ? clean(record.path) : "file";
			output.push(`[diff: ${path}]`);
		} else if (record.type === "content") {
			const block = record.content as Record<string, unknown> | undefined;
			if (block?.type === "text" && typeof block.text === "string") {
				output.push(clean(block.text).slice(0, 2_000));
			}
		}
	}
	return output.join("\n").slice(0, 4_000);
}

function clean(value: string): string {
	return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "").slice(0, 2_000);
}
