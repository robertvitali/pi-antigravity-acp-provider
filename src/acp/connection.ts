import {
	ClientSideConnection,
	PROTOCOL_VERSION,
	RequestError,
	type AuthenticateRequest,
	type InitializeResponse,
	type LoadSessionResponse,
	type McpServer,
	type NewSessionResponse,
	type ResumeSessionResponse,
	type PromptRequest,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionNotification,
} from "@agentclientprotocol/sdk";

import { PACKAGE_VERSION } from "../constants.js";
import { boundedNdjsonStream } from "./bounded-stream.js";
import { assertOwnedDispatch } from "./owned-dispatch.js";
import { abortError, AntigravityAcpError, redact } from "./errors.js";
import { AntigravityProcess, type AntigravityProcessOptions } from "./process.js";
import { PROMPT_TIMEOUT_MS } from "./prompt-limit.js";

const DEFAULT_OPERATION_TIMEOUT_MS = 120_000;

export interface AntigravityConnectionHandlers {
	onUpdate?: (notification: SessionNotification) => void | Promise<void>;
	onPermission?: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
}

export interface AntigravityConnectionOptions extends AntigravityProcessOptions {
	handlers?: AntigravityConnectionHandlers;
	initializeTimeoutMs?: number;
	operationTimeoutMs?: number;
	maxFrameBytes?: number;
	/** Exact agent name and version the handshake must report. When set, any
	 * other identity (including a missing agentInfo) closes the process and
	 * fails initialize() with code "version", before authentication or any
	 * session; prompt, setModel and setMode are refused the same way. A present
	 * option must be valid: an explicit undefined is rejected, never treated as
	 * "no check". A drift detector for self-updating runtimes, not an integrity
	 * control. */
	expectedIdentity?: AntigravityExpectedIdentity;
	/** With expectedIdentity: when the agent reports the expected name but a
	 * different version string, call this once with the reported version and
	 * carry on instead of failing. The value is untrusted; the receiver must
	 * sanitise it. A wrong name, or a missing name or version, still fails. */
	onVersionDrift?: (reportedVersion: string) => void;
}

export interface AntigravityExpectedIdentity {
	name: string;
	version: string;
}

export class AntigravityAcpConnection {
	readonly process: AntigravityProcess;
	readonly initialized: Promise<InitializeResponse>;
	private readonly connection: ClientSideConnection;
	private readonly operationTimeoutMs: number;
	private readonly protocolFailure: Promise<never>;
	private readonly processFailure: Promise<never>;
	private handlers: AntigravityConnectionHandlers;
	private closePromise?: Promise<void>;
	private readonly expectedIdentity?: AntigravityExpectedIdentity;
	private readonly onVersionDrift?: (reportedVersion: string) => void;
	private driftReported = false;
	/** Keyed by a copy of the request made for one submission, which the SDK hands to the transport unchanged. */
	private readonly promptDispatch = new WeakMap<object, () => void>();

	constructor(options: AntigravityConnectionOptions) {
		// Validate before spawning: an absent or empty expected value must never
		// compare equal to an absent reported one.
		// A present option (own or inherited, even undefined) is always validated,
		// and each value is read exactly once so the stored copy is the checked one.
		if ("expectedIdentity" in options) {
			const expected: unknown = options.expectedIdentity;
			const fields = expected !== null && typeof expected === "object" ? (expected as { name?: unknown; version?: unknown }) : {};
			const name = fields.name;
			const version = fields.version;
			if (typeof name !== "string" || name.length === 0 || typeof version !== "string" || version.length === 0) {
				throw new AntigravityAcpError("invalid_input", "Expected ACP identity needs a non-empty name and version");
			}
			this.expectedIdentity = Object.freeze({ name, version });
		}
		if (typeof options.onVersionDrift === "function") this.onVersionDrift = options.onVersionDrift;
		this.handlers = options.handlers ?? {};
		this.operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
		this.process = new AntigravityProcess(options);
		let rejectProtocolFailure!: (error: Error) => void;
		this.protocolFailure = new Promise<never>((_resolve, reject) => {
			rejectProtocolFailure = reject;
		});
		// Keep the rejection observed even if output fails while no request is
		// active. Individual operations still race against the original promise.
		void this.protocolFailure.catch(() => undefined);
		this.processFailure = this.process.exited.then(({ code, signal, stderrTail }) => {
			const status = signal ? `signal ${signal}` : `code ${String(code)}`;
			const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : "";
			throw new AntigravityAcpError(
				"process_exit",
				`Antigravity ACP process exited with ${status}${detail}`,
			);
		});
		// Process exit is expected during close; observe it here while active
		// operations race against the original rejecting promise below.
		void this.processFailure.catch(() => undefined);
		const stream = boundedNdjsonStream(this.process.output, this.process.input, {
			...(options.maxFrameBytes === undefined ? {} : { maxFrameBytes: options.maxFrameBytes }),
			beforeWrite: message => {
				try { assertOwnedDispatch(message); }
				catch (error) { void this.process.close(); throw error; }
				if ("method" in message && message.method === "session/prompt") this.promptDispatch.get(message.params as object)?.();
			},
			onCompatibilityNoise: () => this.process.recordCompatibilityNoise(),
			onProtocolError: (error) => {
				rejectProtocolFailure(error);
				void this.process.close();
			},
			closeOnProtocolError: true,
		});
		this.connection = new ClientSideConnection(
			() => ({
				requestPermission: async (request) =>
					this.handlers.onPermission?.(request) ?? { outcome: { outcome: "cancelled" } },
				sessionUpdate: async (notification) => {
					await this.handlers.onUpdate?.(notification);
				},
			}),
			stream,
		);
		this.initialized = this.withDeadline(
			this.connection.initialize({
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
				},
				clientInfo: {
					name: "pi-antigravity-acp-provider",
					title: "Pi Antigravity ACP Provider",
					version: PACKAGE_VERSION,
				},
			}),
			options.initializeTimeoutMs ?? 30_000,
			"initialize",
		);
		// Initialization can outlive a cancelled catalog refresh.
		void this.initialized.catch(() => undefined);
	}

	setHandlers(handlers: AntigravityConnectionHandlers): void {
		this.handlers = handlers;
	}

	async initialize(signal?: AbortSignal): Promise<InitializeResponse> {
		const response = await this.withAbort(this.initialized, signal);
		if (response.protocolVersion !== PROTOCOL_VERSION) {
			await this.close();
			throw new AntigravityAcpError(
				"protocol",
				`Unsupported ACP protocol version ${String(response.protocolVersion)}`,
			);
		}
		const expected = this.expectedIdentity;
		const reported = response.agentInfo?.version;
		if (expected && this.onVersionDrift && response.agentInfo?.name === expected.name
				&& typeof reported === "string" && reported.length > 0 && reported !== expected.version) {
			// Warn, do not block: a self-updating agent changes version often.
			if (!this.driftReported) {
				this.driftReported = true;
				try { this.onVersionDrift(reported); } catch { /* a failing listener never blocks the session */ }
			}
			return response;
		}
		if (expected && (response.agentInfo?.name !== expected.name || response.agentInfo?.version !== expected.version)) {
			await this.close();
			// Fixed message: the reported value is untrusted and is not echoed.
			throw new AntigravityAcpError("version", "ACP agent identity differs from the expected name and version");
		}
		return response;
	}

	async authenticate(
		request: AuthenticateRequest,
		signal?: AbortSignal,
		timeoutMs = 180_000,
	): Promise<void> {
		await this.initialize();
		await this.withAbort(
			this.withDeadline(this.connection.authenticate(request), timeoutMs, "authenticate"),
			signal,
		);
	}

	async newSession(
		cwd: string,
		signal?: AbortSignal,
		mcpServers: McpServer[] = [],
	): Promise<NewSessionResponse> {
		await this.initialize();
		return this.withAbort(
			this.withDeadline(
				this.connection.newSession({ cwd, mcpServers, _meta: { agy: { enabledTools: [] } } }),
				this.operationTimeoutMs,
				"session/new",
			),
			signal,
		);
	}

	async loadSession(
		sessionId: string,
		cwd: string,
		mcpServers: McpServer[] = [],
		signal?: AbortSignal,
	): Promise<LoadSessionResponse> {
		await this.initialize();
		return this.withAbort(
			this.withDeadline(
				this.connection.loadSession({ sessionId, cwd, mcpServers, _meta: { agy: { enabledTools: [] } } }),
				this.operationTimeoutMs,
				"session/load",
			),
			signal,
		);
	}

	async resumeSession(
		sessionId: string,
		cwd: string,
		mcpServers: McpServer[] = [],
		signal?: AbortSignal,
	): Promise<ResumeSessionResponse> {
		await this.initialize();
		return this.withAbort(
			this.withDeadline(
				this.connection.unstable_resumeSession({ sessionId, cwd, mcpServers, _meta: { agy: { enabledTools: [] } } }),
				this.operationTimeoutMs,
				"session/resume",
			),
			signal,
		);
	}

	async setModel(sessionId: string, modelId: string, signal?: AbortSignal): Promise<void> {
		// Identity gate; see prompt() for why the re-check stays inline.
		if (this.expectedIdentity) {
			await this.initialize(signal);
			if (signal?.aborted) throw abortError();
		}
		await this.withAbort(
			this.withDeadline(
				this.connection.unstable_setSessionModel({ sessionId, modelId }),
				this.operationTimeoutMs,
				"session/set_model",
			),
			signal,
		);
	}

	async setMode(sessionId: string, modeId: string, signal?: AbortSignal): Promise<void> {
		// Identity gate; see prompt() for why the re-check stays inline.
		if (this.expectedIdentity) {
			await this.initialize(signal);
			if (signal?.aborted) throw abortError();
		}
		await this.withAbort(
			this.withDeadline(
				this.connection.setSessionMode({ sessionId, modeId }),
				this.operationTimeoutMs,
				"session/set_mode",
			),
			signal,
		);
	}

	/** `onDispatch` runs synchronously just before the request's frame is handed to the agent, and never if it is not.
	 * `onDeadline` receives a function that starts the prompt's time limit afresh. It does nothing once the
	 * limit has been reached or the prompt has settled. */
	async prompt(
		request: PromptRequest,
		signal?: AbortSignal,
		onDispatch?: () => void,
		onDeadline?: (restart: () => void) => void,
	): Promise<PromptResponse> {
		if (signal?.aborted) throw abortError();
		// With an expected identity, a caller holding a session ID from elsewhere
		// must not reach an unchecked process. The abort re-check must stay inline,
		// in the same synchronous run as the request: behind another await, an
		// abort could land after the check and before the request is built.
		// Connections without the option never yield here.
		if (this.expectedIdentity) {
			await this.initialize(signal);
			if (signal?.aborted) throw abortError();
		}
		// Its own object per submission, so a caller reusing a request never triggers another call's callback.
		const submitted = onDispatch ? { ...request } : request;
		if (onDispatch) this.promptDispatch.set(submitted, onDispatch);
		const pending = this.connection.prompt(submitted);
		if (!signal) return this.withDeadline(pending, PROMPT_TIMEOUT_MS, "session/prompt", onDeadline);

		return new Promise<PromptResponse>((resolve, reject) => {
			let settled = false;
			let aborting = false;
			let cancelTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = (callback: () => void) => {
				if (settled) return;
				settled = true;
				if (cancelTimer) clearTimeout(cancelTimer);
				signal.removeEventListener("abort", onAbort);
				callback();
			};
			const onAbort = () => {
				if (aborting) return;
				aborting = true;
				void this.cancel(request.sessionId).catch(() => undefined);
				cancelTimer = setTimeout(() => {
					void this.close().finally(() => finish(() => reject(abortError())));
				}, 1_500);
			};
			signal.addEventListener("abort", onAbort, { once: true });
			this.withDeadline(pending, PROMPT_TIMEOUT_MS, "session/prompt", onDeadline).then(
				(value) => {
					if (aborting) finish(() => reject(abortError()));
					else finish(() => resolve(value));
				},
				(error: unknown) => finish(() => reject(aborting ? abortError() : error)),
			);
		});
	}

	async cancel(sessionId: string): Promise<void> {
		await this.connection.cancel({ sessionId });
	}

	async close(): Promise<void> {
		this.closePromise ??= this.process.close();
		await this.closePromise;
	}

	private async withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
		// The operation has already started. Observe it before any cancellation
		// branch closes the transport, even when we will not await its result.
		void promise.catch(() => undefined);
		if (!signal) return promise;
		if (signal.aborted) {
			await this.close();
			throw abortError();
		}
		return new Promise<T>((resolve, reject) => {
			const abort = () => {
				void this.close();
				reject(abortError());
			};
			signal.addEventListener("abort", abort, { once: true });
			promise.then(
				(value) => {
					signal.removeEventListener("abort", abort);
					resolve(value);
				},
				(error: unknown) => {
					signal.removeEventListener("abort", abort);
					reject(classifyError(error));
				},
			);
		});
	}

	private async withDeadline<T>(
		promise: Promise<T>,
		timeoutMs: number,
		phase: string,
		onDeadline?: (restart: () => void) => void,
	): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		// Set once the deadline has fired or the operation has settled: no restart after that.
		let over = false;
		try {
			return await Promise.race([
				promise.catch((error: unknown) => {
					throw classifyError(error);
				}),
				this.protocolFailure,
				this.processFailure,
				new Promise<never>((_resolve, reject) => {
					const arm = () => {
						timer = setTimeout(() => {
							over = true;
							void this.close();
							reject(new AntigravityAcpError("timeout", `Antigravity ACP ${phase} timed out after ${timeoutMs}ms`));
						}, timeoutMs);
						timer.unref?.();
					};
					arm();
					onDeadline?.(() => {
						if (over) return;
						clearTimeout(timer);
						arm();
					});
				}),
			]);
		} finally {
			over = true;
			if (timer) clearTimeout(timer);
		}
	}
}

function classifyError(error: unknown): Error {
	if (error instanceof AntigravityAcpError) return error;
	const structured =
		error instanceof RequestError
			? error
			: error &&
				  typeof error === "object" &&
				  typeof (error as { code?: unknown }).code === "number" &&
				  typeof (error as { message?: unknown }).message === "string"
				? (error as { code: number; message: string; data?: unknown })
				: undefined;
	if (structured) {
		const detail = structuredErrorDetail(structured.data);
		const message = detail ? `${structured.message}: ${detail}` : structured.message;
		if (structured.code === -32000) {
			return new AntigravityAcpError("auth", `Antigravity authentication required: ${message}`, {
				cause: error,
			});
		}
		return new AntigravityAcpError("protocol", `Antigravity ACP error ${structured.code}: ${message}`, {
			cause: error,
		});
	}
	return error instanceof Error ? error : new Error(String(error));
}

function structuredErrorDetail(data: unknown): string | undefined {
	if (!data || typeof data !== "object") return undefined;
	const detail = (data as { details?: unknown }).details;
	return typeof detail === "string" && detail.trim() ? redact(detail.trim()) : undefined;
}
