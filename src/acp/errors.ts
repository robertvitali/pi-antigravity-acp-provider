export type AntigravityAcpErrorCode =
	| "aborted"
	| "auth"
	| "model"
	| "protocol"
	| "spawn"
	| "timeout"
	| "process_exit"
	| "invalid_input"
	| "version";

/** Why a request ended `aborted`. Closed, so it is safe to keep in a run record. */
export type AbortCause =
	| "caller-signal"
	| "provider-cancelled"
	| "deadline"
	| "tool-result-delivery-failed"
	| "binding-mismatch"
	| "liveness-lost"
	| "superseded"
	| "provider-shutdown"
	| "other";

/** Why the MCP bridge did not write a Pi tool result to the agent. */
export type DeliveryFailure = "request-closed" | "guard-rejected" | "not-written";

/** Diagnostic record of an abort: enums and a duration only, never content or identifiers. */
export interface AbortDiagnostics {
	cause: AbortCause;
	/** The reply's stop reason as first read by the runtime. `unread`: the reply came after a local cancellation and was discarded unread. */
	acpStopReason?: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | "other" | "unread";
	/** The prompt's last Pi tool result, as it stood when a cancellation was decided, otherwise at the report. */
	toolResultDelivery?: {
		/** `untracked`: handed to the bridge by a prompt without an ownership guard, which reports no outcome. */
		state: "pending" | "delivered" | "failed" | "untracked";
		/** Since the result was handed to the bridge. */
		msSinceSent: number;
		failure?: DeliveryFailure;
		/** With `guard-rejected`: which check refused the result. */
		rejectedBy?: "binding-mismatch" | "liveness-lost";
	};
}

export class AntigravityAcpError extends Error {
	constructor(
		readonly code: AntigravityAcpErrorCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "AntigravityAcpError";
	}
}

export function abortError(message = "Antigravity ACP request aborted"): AntigravityAcpError {
	return new AntigravityAcpError("aborted", message);
}

export function errorMessage(cause: unknown): string {
	if (cause instanceof Error && cause.message) return redact(cause.message);
	return redact(String(cause));
}

export function redact(text: string): string {
	return text
		.replace(/(?:AIza|sk-|npm_|gh[opurs]_)[A-Za-z0-9_-]{12,}/gu, "<redacted>")
		.replace(/\b(?:ya29\.|1\/\/)[A-Za-z0-9._~+/-]{12,}/gu, "<redacted>")
		.replace(/((?:authorization|cookie|set-cookie)\s*[:=]\s*(?:bearer\s+)?)[^\s,;]+/giu, "$1<redacted>")
		.replace(
			/((?:["']?(?:access_token|refresh_token|id_token|client_secret|api[-_]?key)["']?)\s*[:=]\s*["']?)[^"'\s,;&}]+/giu,
			"$1<redacted>",
		)
		.slice(0, 4_096);
}
