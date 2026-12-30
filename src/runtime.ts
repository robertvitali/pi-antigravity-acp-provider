import type {
	ContentBlock,
	InitializeResponse,
	ModelInfo,
	NewSessionResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionNotification,
} from "@agentclientprotocol/sdk";
import type { Context, Model, SimpleStreamOptions, ToolResultMessage } from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";

import {
	clearAntigravityCredentials,
	inspectAntigravityAuth,
	type AntigravityAuthHealth,
} from "./acp/antigravity.js";
import { AntigravityAcpConnection, type AntigravityConnectionOptions } from "./acp/connection.js";
import {
	type AbortCause,
	type AbortDiagnostics,
	abortError,
	AntigravityAcpError,
	errorMessage,
} from "./acp/errors.js";
import { bindPermissionGuard, withOwnedDispatchGuard } from "./acp/owned-dispatch.js";
import { AcpSessionStore } from "./acp/session-store.js";
import {
	MANAGED_AUTH_MARKER,
	PERMISSION_RESULT_KIND,
	PERMISSION_TOOL_NAME,
} from "./constants.js";
export { MANAGED_AUTH_MARKER, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "./constants.js";
import { type AcpActivity, type AcpContextUsage, type AcpUpdateLabel, contextUsageFromUpdate, mapSessionUpdate, updateLabel } from "./acp/events.js";
import { ensureAntigravityAcpReady } from "./acp/setup.js";
import { HeadlessOAuthRelay, shouldUseHeadlessOAuth } from "./acp/headless-oauth.js";
import {
	PiMcpBridge,
	bindToolResultGuard,
	markToolRejection,
	piToolFingerprint,
	type PiToolInvocation,
} from "./mcp/bridge.js";
import type { PermissionMode } from "./config.js";
import { resolveAcpModelId } from "./models.js";
import { FALLBACK_BYTES_PER_TOKEN, assertPromptFits, promptImageCount, promptTextBytes, restoredResident, sessionBudget, textBytes } from "./stream/budget.js";
import { type PromptParts, buildPromptParts } from "./stream/context.js";
import { PiEventWriter } from "./stream/pi-events.js";
import { usageFromPrompt } from "./stream/usage.js";
import { RuntimeMetrics } from "./status.js";

// Matches Pi's five-minute default for child commands, so a slow but healthy Pi tool is not abandoned.
const TOOL_TIMEOUT_MS = 300_000;
const TOOL_BATCH_MS = 100;
// Same grace the abort paths already give session/cancel before closing.
const CANCEL_GRACE_MS = 1_500;
// Bounds what an agent can park while no Pi turn is open to receive it.
const MAX_PENDING_PI_TOOLS = 32;
const MAX_BUFFERED_ACTIVITY_CHARS = 64 * 1024;
const MAX_BUFFERED_ACTIVITY_ENTRIES = 1_024;

type AntigravityModel = Model<"antigravity-acp">;
export type AntigravityStreamOptions = SimpleStreamOptions & { ownedAssertLive?: () => void };

interface PendingPermission {
	id: string;
	request: RequestPermissionRequest;
	resolve: (response: RequestPermissionResponse) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface PendingPiTool {
	invocation: PiToolInvocation;
	resolve: (result: CallToolResult) => void;
	timer: ReturnType<typeof setTimeout> | undefined;
	/** True once the agent has its answer: a result, a timeout or a cancellation. */
	settled: boolean;
}

/**
 * One ACP prompt spans several Pi turns: Pi closes a turn with toolUse, runs the tools, and its
 * next turn returns the results to the same, still running prompt.
 * - attached: a Pi turn is open and receives the prompt's output.
 * - detached: the Pi turn closed with toolUse; Pi is running tools and no turn is open.
 * - cancelling: session/cancel was sent; nothing more reaches Pi and no call is accepted.
 * A binding without a prompt is idle.
 */
type PromptPhase = "attached" | "detached" | "cancelling";

const PROMPT_TRANSITIONS: Record<PromptPhase, readonly PromptPhase[]> = {
	attached: ["detached", "cancelling"],
	detached: ["attached", "cancelling"],
	cancelling: [],
};

interface ActivePrompt {
	closedAssistantFingerprint?: string;
	pendingDeliveries?: number;
	closeAfterDelivery?: boolean;
	phase: PromptPhase;
	ownedAssertLive?: () => void;
	/** The Pi turn that last received output; it is finished unless the phase is attached. */
	writer: PiEventWriter;
	/** The Pi context that opened that turn. */
	contextCount: number;
	contextFingerprint: string;
	/** Calls waiting for a Pi result, by call ID. */
	tools: Map<string, PendingPiTool>;
	/** Calls shown to Pi in that turn, including ones that have settled since. */
	shown: PendingPiTool[];
	toolBatchTimer: ReturnType<typeof setTimeout> | undefined;
	/** Agent output received while detached, kept (bounded) for the returning Pi turn. */
	buffered: AcpActivity[];
	bufferedChars: number;
	/** Set once, when the prompt enters cancelling. */
	cancelReason: string | undefined;
	/** A returning turn was matched and has not fully attached: no immediate error reply meanwhile. */
	rejectionsBlocked?: boolean;
	/** Starts the time limit of the ACP prompt afresh. Unset until the prompt is sent. */
	restartDeadline?: () => void;
	/** Diagnostics only: the record of the call that started this prompt. */
	abort: AbortRecord;
	/** Diagnostics only: the last Pi tool result handed to the MCP bridge. */
	delivery?: ToolDelivery;
	/** Diagnostics only: set when the prompt is sent. `window` starts at each result handover, never at dispatch. */
	output?: {
		agent: { readonly stderrWrites?: number };
		/** `stderrWrites` at the last result handover, or at dispatch before the first one. */
		stderrMark: number | undefined;
		window?: { updates: number; last?: { type: AcpUpdateLabel; at: number } };
	};
	/** Resolves when the ACP prompt has ended, however it ended. */
	settled: Promise<void>;
}

/**
 * Diagnostics only: the one place an abort cause is recorded, at the moment it is decided. Each Pi
 * call has one, which becomes its prompt's. The first decision stays. Nothing here reads the
 * options or the caller's signal: that would change behaviour for lazy or accessor-backed options.
 */
interface AbortRecord {
	cause?: AbortCause;
	/** A cancellation's own snapshot, possibly empty; null if it could not be taken. Without one, the report takes it. */
	delivery?: AbortSnapshot | null;
	/** Set once the prompt's abort listener is installed: a signal that fires from then on records itself. */
	listening?: boolean;
	/** A refusal met before that. It yields to a signal that the report finds fired. */
	refused?: "binding-mismatch" | "liveness-lost";
	/** The waiting prompt this returning turn tried to attach to. */
	attach?: ActivePrompt;
}

type ToolDelivery = Omit<NonNullable<AbortDiagnostics["toolResultDelivery"]>, "msSinceSent"> & { sentAt: number };

type AbortSnapshot = Pick<AbortDiagnostics, "toolResultDelivery" | "agentOutput">;

interface Binding {
	key: string;
	cwd: string;
	connection: AntigravityAcpConnection;
	initialize: InitializeResponse;
	session: NewSessionResponse;
	modelId: string;
	messageCount: number;
	historyFingerprint: string;
	expectedAssistantFingerprint: string | undefined;
	queue: Promise<void>;
	queuedTurns: Set<() => boolean>;
	/** The running ACP prompt; undefined while idle. */
	prompt: ActivePrompt | undefined;
	/** The call changing the session's model between prompts, so a refusal then is recorded on it. */
	modelChange?: AbortRecord | undefined;
	permission: PendingPermission | undefined;
	bridge: PiMcpBridge | undefined;
	toolFingerprint: string;
	piSessionId: string | undefined;
	/** One-off bindings only: the request's session ID, for matching its returning turns. Never saved. */
	routingSessionId?: string | undefined;
	owned?: boolean;
	/** A retiring binding cannot serve another turn, even when cleanup failed. */
	retirement?: Promise<void>;
	restored: boolean;
	/** The last validated `usage_update` of the ACP session; resident usage for the window budget. */
	usage?: AcpContextUsage;
	/** UTF-8 bytes of text sent to or received from the session since `usage` was last reported. */
	unreportedBytes: number;
	/** Images sent to or received from the session since `usage` was last reported, one flat allowance each. */
	unreportedImages: number;
	/** Bumped by every applied report, so undoing a charge never reaches back across one. */
	usageRevision: number;
	/** A restored session that reported nothing has its seen history estimated once. */
	residentEstimated: boolean;
}

/** What one prompt added to the unreported counters, kept so a definitive rejection can undo exactly that. */
interface PromptCharge {
	bytes: number;
	images: number;
	revision: number;
}

export interface PermissionView {
	id: string;
	title: string;
	options: Array<{ id: string; label: string; kind: string }>;
}

export interface ManualGoogleLoginInteraction {
	showAuthorizationUrl: (url: string, instructions: string) => void;
	promptForCallback: (signal: AbortSignal) => Promise<string>;
}

export interface PermissionToolResult {
	kind: typeof PERMISSION_RESULT_KIND;
	requestId: string;
	optionId?: string;
	cancelled: boolean;
}

export interface RuntimeSnapshot {
	bindings: number;
	permissionMode: PermissionMode;
	metrics: ReturnType<RuntimeMetrics["snapshot"]>;
	processes: Array<{
		key: string;
		pid?: number;
		generation: number;
		sessionId: string;
		modelId: string;
		alive: boolean;
		waitingForPermission: boolean;
		waitingForTools: number;
		agentVersion: string | undefined;
		mcpHttp: boolean;
		toolOmissionNotices: number;
		restored: boolean;
		ignoredStdoutNoiseLines: number;
		stderrTail?: string;
	}>;
}

export type AntigravityConnectionFactory = (options: AntigravityConnectionOptions) => AntigravityAcpConnection;

/** Test seam; production callers use the defaults. */
export interface AntigravityRuntimeTuning {
	toolTimeoutMs?: number;
	maxPendingPiTools?: number;
	/** agy CLI route only: the directory of Pi tool description files whose
	 * reads may be allowed. Unset, no native read is ever allowed. */
	toolSchemaDir?: string;
}

export class AntigravityRuntime {
	private readonly bindings = new Map<string, Promise<Binding>>();
	private readonly resolvedBindings = new Set<Binding>();
	private disposed = false;

	private readonly connectionFactory: AntigravityConnectionFactory;
	private readonly ensureAgent: boolean;
	private readonly sessionStore: AcpSessionStore | undefined;
	private readonly metrics = new RuntimeMetrics();
	private permissionMode: PermissionMode;
	private readonly toolTimeoutMs: number;
	private readonly maxPendingPiTools: number;
	private readonly toolSchemaDir: string | undefined;

	constructor(
		connectionFactory?: AntigravityConnectionFactory,
		permissionMode: PermissionMode = "default",
		sessionStore?: AcpSessionStore,
		tuning: AntigravityRuntimeTuning = {},
	) {
		this.toolTimeoutMs = tuning.toolTimeoutMs ?? TOOL_TIMEOUT_MS;
		this.maxPendingPiTools = tuning.maxPendingPiTools ?? MAX_PENDING_PI_TOOLS;
		this.toolSchemaDir = tuning.toolSchemaDir;
		this.connectionFactory = connectionFactory ?? ((options) => new AntigravityAcpConnection(options));
		this.ensureAgent = connectionFactory === undefined;
		this.permissionMode = permissionMode;
		this.sessionStore = sessionStore ?? (this.ensureAgent ? new AcpSessionStore() : undefined);
	}

	stream(model: AntigravityModel, context: Context, options: AntigravityStreamOptions = {}): PiEventWriter {
		const writer = new PiEventWriter(model);
		if (options.apiKey !== undefined && options.apiKey !== MANAGED_AUTH_MARKER) {
			writer.fail(new AntigravityAcpError("auth", "This provider requires subscription OAuth; API keys are disabled"));
			return writer;
		}
		const call: AbortRecord = {};
		const guard = options.ownedAssertLive;
		const dispatchGuard = guard && (() => checkLive(call, guard));
		let oneOff: Binding | undefined;
		let foundWriter: PiEventWriter | undefined;
		const holdOneOff = (binding: Binding, found: PiEventWriter | undefined): void => { oneOff = binding; foundWriter = found; };
		void withOwnedDispatchGuard(dispatchGuard, () => this.runQueued(model, context, options, writer, call, holdOneOff)).catch((error: unknown) => {
			// Classified in argument position, so `fail` is looked up first, as before.
			let signalled = false;
			let aborted = false;
			writer.fail(error, (aborted = (signalled = options.signal?.aborted === true) || isAbort(error)), aborted ? attempt(() => abortDiagnostics(call, signalled)) : undefined);
		// After the report, so closing a one-off agent never replaces why its request failed.
		}).finally(() => this.closeOneOff(oneOff, writer, foundWriter));
		return writer;
	}

	async discoverModels(apiKey: string | undefined, signal?: AbortSignal): Promise<ModelInfo[]> {
		this.assertActive();
		if (signal?.aborted) throw abortError();
		if (this.ensureAgent) await ensureAntigravityAcpReady();
		if (signal?.aborted) throw abortError();
		const connection = this.connectionFactory({ cwd: process.cwd() });
		try {
			const initialize = await connection.initialize(signal);
			await authenticateForCredential(connection, initialize, apiKey, signal);
			const session = await connection.newSession(process.cwd(), signal);
			return session.models?.availableModels ?? [];
		} finally {
			await connection.close();
		}
	}

	async loginGoogle(
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
		manualInteraction?: ManualGoogleLoginInteraction,
	): Promise<void> {
		this.assertActive();
		if (this.ensureAgent) await ensureAntigravityAcpReady(onProgress);
		const useManualOAuth = manualInteraction !== undefined && shouldUseHeadlessOAuth();
		const relay = useManualOAuth ? new HeadlessOAuthRelay() : undefined;
		let connection: AntigravityAcpConnection | undefined;
		let loginFailed = false;
		try {
			connection = this.connectionFactory({
				cwd: process.cwd(),
				googleLogin: relay ? "manual" : "browser",
				...(relay ? { env: relay.env } : {}),
			});
			const initialize = await connection.initialize();
			const method = initialize.authMethods?.find((candidate) => candidate.id === "oauth-personal");
			if (!method) throw new AntigravityAcpError("auth", "Antigravity ACP did not advertise Google login");
			const authentication = connection.authenticate(
				{ methodId: method.id },
				signal,
				relay ? 10 * 60_000 : undefined,
			);
			void authentication.catch(() => undefined);
			if (relay && manualInteraction) {
				const captured = await raceAuthentication(relay.waitForAuthorization(signal), authentication);
				if (captured.authenticated) {
					onProgress?.("Antigravity reused the saved Google login.");
				} else {
					const instructions =
						"Open this URL in a browser on your local machine. After Google redirects to localhost, the page may fail to load; copy the complete localhost URL from the browser address bar and paste it below.";
					manualInteraction.showAuthorizationUrl(captured.value.url, instructions);
					const promptController = new AbortController();
					let entered: Awaited<ReturnType<typeof raceAuthentication<string>>>;
					try {
						entered = await raceAuthentication(
							manualInteraction.promptForCallback(promptController.signal),
							authentication,
						);
					} catch (error) {
						promptController.abort();
						throw error;
					}
					if (entered.authenticated) {
						promptController.abort();
					} else {
						await relay.forwardCallback(entered.value, captured.value, signal);
					}
				}
			}
			await authentication;
			await connection.newSession(process.cwd(), signal);
		} catch (error) {
			loginFailed = true;
			throw error;
		} finally {
			try {
				try {
					relay?.dispose();
				} finally {
					await connection?.close();
				}
			} catch (error) {
				if (!loginFailed) throw error;
			}
		}
	}

	async verifyApiKey(
		_apiKey: string,
		_signal?: AbortSignal,
		_onProgress?: (message: string) => void,
	): Promise<void> {
		throw new AntigravityAcpError("auth", "This provider requires subscription OAuth; API keys are disabled");
	}

	async authHealth(apiKey?: string): Promise<AntigravityAuthHealth & { networkValid?: boolean; error?: string }> {
		const local = inspectAntigravityAuth();
		try {
			await this.discoverModels(apiKey ?? (hasUsableLocalAuth(local) ? MANAGED_AUTH_MARKER : undefined));
			return { ...local, networkValid: true };
		} catch (error) {
			return { ...local, networkValid: false, error: errorMessage(error) };
		}
	}

	async logout(): Promise<void> {
		await this.closeBindings();
		this.sessionStore?.clear();
		clearAntigravityCredentials();
	}

	async setPermissionMode(mode: PermissionMode): Promise<void> {
		for (const binding of this.resolvedBindings) {
			if (!supportsMode(binding.session, mode)) {
				throw new AntigravityAcpError("protocol", `Antigravity ACP did not advertise requested mode ${mode}`);
			}
		}
		await Promise.all(
			[...this.resolvedBindings].map(async (binding) => {
				await binding.connection.setMode(binding.session.sessionId, mode);
			}),
		);
		this.permissionMode = mode;
	}

	getPermission(requestId: string): PermissionView | undefined {
		for (const binding of this.resolvedBindings) {
			if (binding.permission?.id === requestId) return permissionView(binding.permission);
		}
		return undefined;
	}

	async snapshot(includeStderr = false): Promise<RuntimeSnapshot> {
		const entries = [...this.bindings.entries()];
		const processes = await Promise.all(
			entries.map(async ([key, pending]) => {
				const binding = await pending;
				const pid = binding.connection.process.pid;
				return {
					key,
					...(pid === undefined ? {} : { pid }),
					generation: binding.connection.process.generation,
					sessionId: binding.session.sessionId,
					modelId: binding.modelId,
					alive: binding.connection.process.alive,
					waitingForPermission: binding.permission !== undefined,
					waitingForTools: binding.prompt?.tools.size ?? 0,
					agentVersion: binding.initialize.agentInfo?.version,
					mcpHttp: binding.initialize.agentCapabilities?.mcpCapabilities?.http === true,
					toolOmissionNotices: Math.min(binding.bridge?.omissions.length ?? 0, 128),
					restored: binding.restored,
					ignoredStdoutNoiseLines: binding.connection.process.ignoredStdoutNoiseLines,
					...(includeStderr ? { stderrTail: binding.connection.process.stderrTail } : {}),
				};
			}),
		);
		return {
			bindings: this.bindings.size,
			permissionMode: this.permissionMode,
			metrics: this.metrics.snapshot(),
			processes,
		};
	}

	async close(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		await this.closeBindings();
	}

	private async closeBindings(): Promise<void> {
		const pending = [...this.bindings.values()];
		this.bindings.clear();
		for (const binding of this.resolvedBindings) {
			cancelPermission(binding);
			if (binding.prompt?.ownedAssertLive) this.cancelPrompt(binding, binding.prompt, "provider-shutdown", "Provider shut down");
			else if (binding.prompt) cancelPiTools(binding.prompt, "Provider shut down before Pi returned the tool result");
		}
		this.resolvedBindings.clear();
		await Promise.allSettled(
			pending.map(async (binding) => {
				const value = await binding;
				await Promise.allSettled([
					value.connection.close(),
					value.bridge?.close() ?? Promise.resolve(),
				]);
			}),
		);
	}

	/**
	 * A one-off request keeps nothing: its agent and MCP bridge are closed however it ends, also when it
	 * fails before it prompts. Not once another turn has taken the prompt over since this turn found it,
	 * even if it is detached again: the turn that started the prompt closes the agent when it ends.
	 */
	private async closeOneOff(binding: Binding | undefined, writer: PiEventWriter, foundWriter: PiEventWriter | undefined): Promise<void> {
		// Every turn that takes a prompt over puts its own writer on it.
		const holder = binding?.prompt?.writer;
		if (!binding || (holder && holder !== writer && holder !== foundWriter)) return;
		// The request is already reported. A failed cleanup leaves the binding retired, so never reused.
		await this.dropBinding(binding.key, binding).catch(() => undefined);
	}

	private async runQueued(
		model: AntigravityModel,
		context: Context,
		options: AntigravityStreamOptions,
		writer: PiEventWriter,
		call: AbortRecord,
		holdOneOff: (binding: Binding, found: PiEventWriter | undefined) => void,
	): Promise<void> {
		const assertLive = () => checkLive(call, () => options.ownedAssertLive?.());
		this.assertActive();
		assertLive();
		if (this.ensureAgent) await ensureAntigravityAcpReady();
		assertLive();
		// Pi's summary requests use cacheRetention "none" and a routing ID of their own; keeping their
		// agents would leave one process per summary. Idea from zacbemis/pi-antigravity-acp-provider.
		const routingSessionId = options.sessionId || undefined;
		const persistent = routingSessionId !== undefined && options.cacheRetention !== "none";
		const found = persistent ? undefined : this.findContinuation(context, routingSessionId);
		// Read before the next await, so that any turn taking the prompt over from here on is noticed.
		const foundWriter = found?.prompt?.writer;
		const key = persistent ? `sid:${options.sessionId}` : (found?.key ?? `ephemeral:${crypto.randomUUID()}`);
		const hold = (held: Binding): void => {
			held.routingSessionId = routingSessionId;
			holdOneOff(held, foundWriter);
		};
		const tools = context.tools ?? [];
		const acpModelId = resolveAcpModelId(model, options.reasoning);
		let binding = await this.getBinding(key, model, acpModelId, options.apiKey, tools, options.signal);
		if (!persistent) hold(binding);
		assertLive();

		// A Pi turn that arrives while a prompt waits for tool results is either that prompt's
		// returning turn, which re-attaches to it, or it ends the prompt. It never queues behind a
		// prompt that is waiting for it.
		if (binding.retirement) throw new AntigravityAcpError("process_exit", "Antigravity binding is closing");
		const waiting = binding.prompt;
		if (waiting?.phase === "detached") {
			const returned = returningTurn(waiting, context);
			if (
				returned !== undefined &&
				returned.every(({ pending }) => !pending.settled) &&
				binding.toolFingerprint === piToolFingerprint(tools) &&
				options.signal?.aborted !== true
			) {
				attempt(() => { call.attach = waiting; });
				// Behaviour, not diagnostics: no immediate error reply until this turn has fully attached.
				waiting.rejectionsBlocked = true;
				this.attachTurn(binding, waiting, writer, context, returned, options.ownedAssertLive, call);
				await this.awaitPrompt(binding, waiting, options.signal);
				return;
			}
			// A newer request, changed tools, an aborted request or a result for a call the agent
			// was already told had timed out: the prompt cannot use this turn.
			this.cancelPrompt(binding, waiting, "superseded", "Pi continued without returning every requested tool result");
		}

		let release!: () => void;
		const fingerprint = piToolFingerprint(tools);
		for (;;) {
			assertLive();
			const previous = binding.queue;
			binding.queue = new Promise<void>(resolve => { release = resolve; });
			const stillWaiting = () => {
				if (options.signal?.aborted) return false;
				try { options.ownedAssertLive?.(); return true; } catch { return false; }
			};
			binding.queuedTurns.add(stillWaiting);
			try { await previous; } finally { binding.queuedTurns.delete(stillWaiting); }
			let acquired = false;
			try {
				this.assertActive();
				options.signal?.throwIfAborted();
				assertLive();
				if (binding.retirement) await binding.retirement;
				const registered = !binding.retirement && this.resolvedBindings.has(binding) && binding.connection.process.alive;
				const matches = context.messages.length >= binding.messageCount &&
					messagesFingerprint(context.messages.slice(0, binding.messageCount)) === binding.historyFingerprint;
				if (registered && matches && binding.toolFingerprint === fingerprint) { acquired = true; break; }
				if (registered && !matches && binding.piSessionId) this.sessionStore?.remove(binding.piSessionId);
				await this.dropBinding(key, binding);
			} finally {
				// Keep the winning slot until its prompt finishes. Replacement must
				// acquire its own slot, including when another request created it.
				if (!acquired) release();
			}
			binding = await this.getBinding(key, model, acpModelId, options.apiKey, tools, options.signal);
			if (!persistent) hold(binding);
		}
		let prompt: ActivePrompt | undefined;
		let charge: PromptCharge | undefined;
		let settle: (() => void) | undefined;
		let acpPromptEnded = false;
		let acpStopReason: string | undefined;
		let discardedUnread = false;
		let onAbort: (() => void) | undefined;
		try {
			if (binding.modelId !== acpModelId) {
				assertLive();
				attempt(() => { binding.modelChange = call; });
				try {
					await binding.connection.setModel(binding.session.sessionId, acpModelId, options.signal);
				} finally {
					attempt(() => { binding.modelChange = undefined; });
				}
				binding.modelId = acpModelId;
				// The reported window belonged to the previous model. Keep its resident usage, as
				// estimated bytes, and use the new model's window until the next valid report.
				if (binding.usage) {
					binding.unreportedBytes += binding.usage.used * FALLBACK_BYTES_PER_TOKEN;
					delete binding.usage;
					binding.usageRevision += 1;
				}
			}

			const fresh = binding.messageCount === 0;
			let unseenStart = binding.messageCount;
			const expected = context.messages[unseenStart];
			if (
				!fresh &&
				expected?.role === "assistant" &&
				binding.expectedAssistantFingerprint === messageFingerprint(expected)
			) {
				unseenStart += 1;
			}
			// The Claude tool guide is added after the build, so its text is reserved up front and the
			// finished request is checked as a whole.
			const cliGuide = this.toolSchemaDir !== undefined && binding.bridge ? binding.bridge.cliToolGuide() : undefined;
			const guide = fresh ? cliGuide : undefined;
			// The tool descriptors the agent actually holds: none without an advertised MCP server.
			const advertised = binding.bridge?.advertisedTools() ?? [];
			const windowInput = { contextWindow: model.contextWindow, maxOutputTokens: model.maxTokens, tools: advertised };
			if (!binding.residentEstimated) {
				// A restored session that reported nothing holds what earlier requests carried, which was
				// bounded per request, not the whole Pi transcript. A session never prompted holds nothing.
				binding.residentEstimated = true;
				if (!fresh) {
					const resident = restoredResident({
						seen: context.messages.slice(0, unseenStart),
						provider: model.provider,
						instructionBytes: textBytes(context.systemPrompt ?? "") + (cliGuide === undefined ? 0 : textBytes(cliGuide)),
						empty: sessionBudget({ ...windowInput, usage: undefined, unreportedBytes: 0, reservedTextBytes: 0 }),
					});
					binding.unreportedBytes += resident.bytes;
					binding.unreportedImages += resident.images;
				}
			}
			const budget = sessionBudget({
				...windowInput,
				usage: binding.usage,
				unreportedBytes: binding.unreportedBytes,
				unreportedImages: binding.unreportedImages,
				reservedTextBytes: guide === undefined ? 0 : textBytes(guide),
			});
			const parts = adaptPromptToCapabilities(
				buildPromptParts(context, fresh, unseenStart, budget),
				binding.initialize,
			);
			if (guide !== undefined) parts.prompt.unshift({ type: "text", text: guide });
			// Enforced on what is finally sent, so nothing added or rewritten above escapes it.
			assertPromptFits(parts.prompt, { ...budget, reservedTextBytes: 0 });
			if (options.signal?.aborted) {
				decideAbort(call, "caller-signal");
				throw abortError();
			}
			assertLive();
			const started: ActivePrompt = {
				phase: "attached",
				...(options.ownedAssertLive ? {ownedAssertLive: options.ownedAssertLive} : {}),
				writer,
				contextCount: context.messages.length,
				contextFingerprint: messagesFingerprint(context.messages),
				tools: new Map(),
				shown: [],
				toolBatchTimer: undefined,
				buffered: [],
				bufferedChars: 0,
				cancelReason: undefined,
				abort: call,
				settled: new Promise<void>((resolve) => {
					settle = resolve;
				}),
			};
			prompt = started;
			binding.owned = Boolean(options.ownedAssertLive);
			binding.prompt = started;
			const owner = binding;
			// The same listener covers every later phase of this prompt, including while detached.
			onAbort = () => {
				if (started.writer === writer) this.cancelPrompt(owner, started, "caller-signal", "The Pi request was aborted");
			};
			options.signal?.addEventListener("abort", onAbort, { once: true });
			attempt(() => { call.listening = true; });
			assertLive();
			// Charged as the frame is handed to the agent, past every local guard: a report received while the
			// request still waits to be written does not cover it, and one never written never enters context.
			const sent = { bytes: promptTextBytes(parts.prompt), images: promptImageCount(parts.prompt) };
			const response = await binding.connection.prompt(
				{ sessionId: binding.session.sessionId, prompt: parts.prompt },
				undefined,
				() => {
					charge = { ...sent, revision: owner.usageRevision };
					owner.unreportedBytes += sent.bytes;
					owner.unreportedImages += sent.images;
					attempt(() => { const agent = owner.connection.process; started.output = { agent, stderrMark: agent.stderrWrites }; });
				},
				(restart) => { started.restartDeadline = restart; },
			);
			acpPromptEnded = true;
			if (started.cancelReason !== undefined) {
				discardedUnread = true;
				throw abortError();
			}
			const activeWriter = started.writer;
			const usage = usageFromPrompt(response);
			activeWriter.message.usage = usage;
			this.metrics.record(response, usage);
			activeWriter.message.rawStopReason = acpStopReason = response.stopReason;
			binding.messageCount = started.contextCount || parts.messageCount;
			binding.historyFingerprint = started.contextFingerprint;
			binding.expectedAssistantFingerprint = messageFingerprint(activeWriter.message);
			this.persistBinding(binding);
			switch (response.stopReason) {
				case "cancelled":
					attempt(() => decideAbort(started.abort, "provider-cancelled"));
					throw abortError();
				case "max_tokens":
				case "max_turn_requests":
					activeWriter.done("length");
					break;
				default:
					activeWriter.done("stop");
			}
		} catch (error) {
			// A cancelled prompt reports the cancellation, even when the agent ignored
			// session/cancel and the forced close rejected the prompt instead.
			const failure = prompt?.cancelReason !== undefined && !isAbort(error) ? abortError() : error;
			// A request the agent definitively refused never entered its context. Anything ambiguous (timeout,
			// cancel, internal error) keeps the charge, and a newer report already superseded it.
			if (charge && !acpPromptEnded && prompt?.cancelReason === undefined && rejectedAsInvalidParams(error) && binding.usageRevision === charge.revision) {
				binding.unreportedBytes = Math.max(0, binding.unreportedBytes - charge.bytes);
				binding.unreportedImages = Math.max(0, binding.unreportedImages - charge.images);
			}
			let aborted = false;
			// The signal is not read here. An abort during a model change, before the listener exists,
			// reports a recorded refusal (dispatch guard or permission reply) or `other`: a stale
			// connection error can reject that request while the caller's signal is still live.
			(prompt?.writer ?? writer).fail(failure, (aborted = isAbort(failure)), aborted ? attempt(() => abortDiagnostics(call, false, prompt?.delivery, prompt?.output, acpStopReason, discardedUnread)) : undefined);
			if (!binding.connection.process.alive) await this.dropBinding(key, binding);
			throw failure;
		} finally {
			if (onAbort) options.signal?.removeEventListener("abort", onAbort);
			try {
			if (prompt) {
				if (prompt.ownedAssertLive && !acpPromptEnded && binding.connection.process.alive) {
					await this.dropBinding(key, binding);
				}
				// Calls still outstanding belonged to this ACP prompt; a later Pi result starts a new one.
				cancelPiTools(prompt, "The Antigravity turn ended before Pi returned the tool result");
				if (binding.prompt === prompt) binding.prompt = undefined;
				this.keepClosedToolTurn(binding, prompt);
			}
			} finally {
				settle?.();
				release();
			}
			// Here, not only in closeOneOff: retirement must begin before a queued turn can take the slot.
			if (!persistent) await this.dropBinding(key, binding);
		}
	}

	/** The only place a prompt changes phase. */
	private transition(prompt: ActivePrompt, to: PromptPhase): void {
		if (!PROMPT_TRANSITIONS[prompt.phase].includes(to)) {
			throw new AntigravityAcpError("protocol", `Invalid Antigravity prompt transition ${prompt.phase} -> ${to}`);
		}
		prompt.phase = to;
	}

	/** Closes the open Pi turn with toolUse; the prompt keeps running without a Pi turn. */
	private closeToolTurn(binding: Binding, prompt: ActivePrompt): void {
		if (prompt.phase !== "attached") return;
		if (prompt.pendingDeliveries) { prompt.closeAfterDelivery = true; return; }
		prompt.closeAfterDelivery = false;
		prompt.writer.done("toolUse");
		prompt.closedAssistantFingerprint = messageFingerprint(prompt.writer.message);
		this.transition(prompt, "detached");
		// An owned wait for Pi is bounded by the tool limit, so it does not count against the reply.
		if (prompt.ownedAssertLive && awaitsShownTool(prompt)) prompt.restartDeadline?.();
		// A competitor that arrived before toolUse is already queued behind this prompt.
		// It cannot be the returning turn: Pi had not yet received the tool call.
		for (const stillWaiting of binding.queuedTurns) {
			if (stillWaiting()) {
				this.cancelPrompt(binding, prompt, "superseded", "A queued Pi turn superseded this tool turn");
				break;
			}
		}
	}

	/** Re-attaches the Pi turn that returns the closed tool turn's results. */
	private attachTurn(
		binding: Binding,
		prompt: ActivePrompt,
		writer: PiEventWriter,
		context: Context,
		returned: ReturnedResult[],
		assertLive: (() => void) | undefined,
		call: AbortRecord,
	): void {
		const results = returned.map(({ pending, message }) => ({ pending, result: toMcpToolResult(message) }));
		checkLive(call, assertLive);
		if (prompt.ownedAssertLive && !assertLive) {
			refuse(call, "binding-mismatch");
			throw abortError();
		}
		if (assertLive) { binding.owned = true; prompt.ownedAssertLive = assertLive; }
		this.transition(prompt, "attached");
		prompt.writer = writer;
		prompt.contextCount = context.messages.length;
		prompt.contextFingerprint = messagesFingerprint(context.messages);
		for (const activity of prompt.buffered) applyActivity(writer, activity);
		prompt.buffered = [];
		prompt.bufferedChars = 0;
		// Calls the agent made while no Pi turn was open join this turn.
		const held = [...prompt.tools.values()].filter((pending) => !prompt.shown.includes(pending));
		prompt.shown = [];
		for (const pending of held) {
			// The tool wait starts when Pi first sees the call, not when it was held.
			clearTimeout(pending.timer);
			pending.timer = this.armToolTimer(prompt, pending.invocation.id);
			prompt.shown.push(pending);
			writer.toolCall(pending.invocation.id, pending.invocation.name, pending.invocation.arguments);
		}
		prompt.pendingDeliveries = assertLive ? results.length : 0;
		if (held.length > 0) this.closeToolTurn(binding, prompt);
		for (const { pending, result } of results) {
			checkLive(call, assertLive);
			clearTimeout(pending.timer);
			prompt.tools.delete(pending.invocation.id);
			pending.settled = true;
			const delivery: ToolDelivery = { state: assertLive ? "pending" : "untracked", sentAt: clock() };
			attempt(() => { prompt.delivery = delivery; });
			attempt(() => {
				const agent = prompt.output?.agent;
				if (agent) prompt.output = { agent, stderrMark: agent.stderrWrites, window: { updates: 0 } };
			});
			if (assertLive) bindToolResultGuard(result, () => {
				if (binding.prompt !== prompt || prompt.writer !== writer || prompt.phase !== "attached") {
					attempt(() => { delivery.rejectedBy = "binding-mismatch"; });
					throw abortError();
				}
				try {
					assertLive();
				} catch (error) {
					attempt(() => { delivery.rejectedBy = "liveness-lost"; });
					throw error;
				}
			}, () => {
				attempt(() => { delivery.state = "delivered"; });
				if (binding.prompt !== prompt || prompt.writer !== writer || prompt.phase !== "attached") return;
				prompt.pendingDeliveries = Math.max(0, (prompt.pendingDeliveries ?? 0) - 1);
				if (!prompt.pendingDeliveries && prompt.closeAfterDelivery) this.closeToolTurn(binding, prompt);
			}, (failure) => {
				attempt(() => { delivery.state = "failed"; delivery.failure = failure; });
				if (binding.prompt === prompt && prompt.writer === writer) {
					// Report the result that failed, even if a later one of the same turn was sent since.
					attempt(() => { prompt.delivery = delivery; });
					this.cancelPrompt(binding, prompt, "tool-result-delivery-failed", "Pi tool result delivery failed");
				}
			});
			pending.resolve(result);
		}
		prompt.rejectionsBlocked = false;
		// The limit is for one reply, and the results start the next.
		prompt.restartDeadline?.();
	}

	/**
	 * The one way a running prompt is ended early: stop serving it, ask the agent to cancel and,
	 * if the prompt has not ended within the grace, close the agent.
	 */
	private cancelPrompt(binding: Binding, prompt: ActivePrompt, cause: AbortCause, reason: string): void {
		if (prompt.phase === "cancelling" || binding.prompt !== prompt) return;
		this.transition(prompt, "cancelling");
		prompt.cancelReason = reason;
		attempt(() => decideAbort(prompt.abort, cause, deliverySnapshot(prompt.delivery, prompt.output)));
		// A tool error is itself a continuation. For owned turns, settle replies
		// only after ACP has acknowledged the prompt ending or its process exited.
		if (!prompt.ownedAssertLive) cancelPiTools(prompt, reason);
		prompt.buffered = [];
		prompt.bufferedChars = 0;
		void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
		// Unregister before closing, so a queued turn never reuses this connection in the
		// window between transport close and process exit.
		const closeTimer = setTimeout(() => {
			void this.dropBinding(binding.key, binding).catch(() => undefined);
		}, CANCEL_GRACE_MS);
		closeTimer.unref?.();
		void prompt.settled.finally(() => clearTimeout(closeTimer));
	}

	/**
	 * A prompt cancelled after Pi closed a tool turn leaves that turn in a surviving agent's
	 * session, so the next prompt sends only what follows it. In memory only: the saved record
	 * moves when a later prompt completes.
	 */
	private keepClosedToolTurn(binding: Binding, prompt: ActivePrompt): void {
		if (
			prompt.cancelReason === undefined ||
			prompt.writer.message.stopReason !== "toolUse" ||
			!binding.connection.process.alive ||
			!this.resolvedBindings.has(binding)
		) {
			return;
		}
		try {
			const expected = prompt.closedAssistantFingerprint;
			if (expected === undefined) return;
			binding.messageCount = prompt.contextCount;
			binding.historyFingerprint = prompt.contextFingerprint;
			binding.expectedAssistantFingerprint = expected;
		} catch {
			// Leave the cursor unchanged; the next prompt then resends the turn.
		}
	}

	private async awaitPrompt(binding: Binding, prompt: ActivePrompt, signal?: AbortSignal): Promise<void> {
		if (!signal) {
			await prompt.settled;
			return;
		}
		const writer = prompt.writer;
		const onAbort = () => {
			if (prompt.writer === writer) this.cancelPrompt(binding, prompt, "caller-signal", "The Pi request was aborted");
		};
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		try {
			await prompt.settled;
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	/**
	 * For one-off requests, which only ever resume another one-off with the same session ID (or, without
	 * one, another without one): never a session's binding.
	 */
	private findContinuation(context: Context, routingSessionId: string | undefined): Binding | undefined {
		for (const binding of this.resolvedBindings) {
			if (!binding.piSessionId && binding.routingSessionId === routingSessionId &&
				binding.prompt?.phase === "detached" && returningTurn(binding.prompt, context)) return binding;
		}
		return undefined;
	}

	private async getBinding(
		key: string,
		model: AntigravityModel,
		acpModelId: string,
		apiKey: string | undefined,
		tools: Context["tools"],
		signal?: AbortSignal,
	): Promise<Binding> {
		this.assertActive();
		const existing = this.bindings.get(key);
		if (existing) {
			const binding = await existing;
			if (!binding.retirement) return binding;
			await binding.retirement;
			return this.getBinding(key, model, acpModelId, apiKey, tools, signal);
		}
		const created = this.createBinding(key, model, acpModelId, apiKey, tools ?? [], signal).catch((error) => {
			this.bindings.delete(key);
			throw error;
		});
		this.bindings.set(key, created);
		return created;
	}

	private async createBinding(
		key: string,
		model: AntigravityModel,
		acpModelId: string,
		apiKey: string | undefined,
		tools: NonNullable<Context["tools"]>,
		signal?: AbortSignal,
	): Promise<Binding> {
		const cwd = process.cwd();
		let binding: Binding | undefined;
		let bridge: PiMcpBridge | undefined;
		let restoring: { sessionId: string; usage: AcpContextUsage | undefined } | undefined;
		const connection = this.connectionFactory({
			cwd,
			handlers: {
				onUpdate: (notification) => {
					if (binding) { this.consumeUpdate(binding, notification); return; }
					// A restore may report usage before its binding exists; only the session being restored counts.
					if (restoring && notification.sessionId === restoring.sessionId) {
						const usage = contextUsageFromUpdate(notification);
						if (usage) restoring.usage = usage;
					}
				},
				onPermission: (request) => this.requestPermission(binding, request),
			},
		});
		try {
			const initialize = await connection.initialize();
			await authenticateForCredential(connection, initialize, apiKey, signal);
			let mcpServer;
			if (tools.length > 0 && initialize.agentCapabilities?.mcpCapabilities?.http === true) {
				bridge = new PiMcpBridge({
					tools,
					onCall: (invocation, signal) => this.requestPiTool(binding, invocation, signal),
					getToolDeliveryGuard: (refused) => this.receiptGuard(binding, refused),
					getRejectionGuard: () => this.rejectionGuard(binding),
				});
				mcpServer = await bridge.start();
			}
			const mcpServers = mcpServer ? [mcpServer] : [];
			const piSessionId = key.startsWith("sid:") ? key.slice(4) : undefined;
			const saved = piSessionId ? this.sessionStore?.get(piSessionId) : undefined;
			let session: NewSessionResponse | undefined;
			let restored = false;
			if (saved?.cwd === cwd) {
				if (initialize.agentCapabilities?.sessionCapabilities?.resume) {
					try {
						restoring = { sessionId: saved.acpSessionId, usage: undefined };
						const resumed = await connection.resumeSession(saved.acpSessionId, cwd, mcpServers, signal);
						session = { sessionId: saved.acpSessionId, ...resumed };
						restored = true;
					} catch {
						// Some Antigravity builds advertise the draft method before implementing it.
						restoring = undefined;
					}
				}
				if (!session && initialize.agentCapabilities?.loadSession === true) {
					try {
						restoring = { sessionId: saved.acpSessionId, usage: undefined };
						const loaded = await connection.loadSession(saved.acpSessionId, cwd, mcpServers, signal);
						session = { sessionId: saved.acpSessionId, ...loaded };
						restored = true;
					} catch {
						restoring = undefined;
						this.sessionStore?.remove(saved.piSessionId);
					}
				}
			}
			session ??= await connection.newSession(cwd, signal, mcpServers);
			this.assertActive();
			if (!supportsMode(session, this.permissionMode)) {
				throw new AntigravityAcpError("protocol", `Antigravity ACP did not advertise requested mode ${this.permissionMode}`);
			}
			if (session.modes?.currentModeId !== this.permissionMode) {
				await connection.setMode(session.sessionId, this.permissionMode, signal);
			}
			const currentModel = session.models?.currentModelId;
			// A report made before the model changed describes the previous model's window: it stays
			// resident usage, but its size is not the new model's capacity.
			let carriedTokens: number | undefined;
			if (currentModel !== acpModelId) {
				await connection.setModel(session.sessionId, acpModelId, signal);
				if (restoring?.usage) {
					carriedTokens = restoring.usage.used;
					restoring.usage = undefined;
				}
			}
			this.assertActive();
			const reported = restored ? restoring?.usage : undefined;
			const createdBinding: Binding = {
				key,
				cwd,
				connection,
				initialize,
				session,
				modelId: acpModelId,
				messageCount: restored && saved ? saved.messageCount : 0,
				historyFingerprint: restored && saved ? saved.historyFingerprint : messagesFingerprint([]),
				expectedAssistantFingerprint: restored ? saved?.expectedAssistantFingerprint : undefined,
				queue: Promise.resolve(),
				queuedTurns: new Set(),
				prompt: undefined,
				permission: undefined,
				bridge,
				toolFingerprint: piToolFingerprint(tools),
				piSessionId,
				restored,
				...(reported ? { usage: reported } : {}),
				// A report made on the current model supersedes the carried usage of the previous one.
				unreportedBytes: reported ? 0 : (carriedTokens ?? 0) * FALLBACK_BYTES_PER_TOKEN,
				unreportedImages: 0,
				usageRevision: 0,
				// A report, or the carried usage of one, replaces estimating the restored history.
				residentEstimated: !restored || carriedTokens !== undefined || reported !== undefined,
			};
			binding = createdBinding;
			this.persistBinding(createdBinding);
			this.resolvedBindings.add(createdBinding);
			void connection.process.exited.then(() => {
				cancelPermission(createdBinding);
				if (createdBinding.prompt) cancelPiTools(createdBinding.prompt, "Antigravity process exited before Pi returned the tool result");
				this.resolvedBindings.delete(createdBinding);
				void bridge?.close();
				const current = this.bindings.get(key);
				if (current) void current.then((value) => value === createdBinding && this.bindings.get(key) === current && this.bindings.delete(key));
			});
			return createdBinding;
		} catch (error) {
			await Promise.allSettled([connection.close(), bridge?.close() ?? Promise.resolve()]);
			throw error;
		}
	}

	private persistBinding(binding: Binding): void {
		if (!binding.piSessionId) return;
		this.sessionStore?.save({
			piSessionId: binding.piSessionId,
			acpSessionId: binding.session.sessionId,
			acpModelId: binding.modelId,
			cwd: binding.cwd,
			messageCount: binding.messageCount,
			historyFingerprint: binding.historyFingerprint,
			...(binding.expectedAssistantFingerprint
				? { expectedAssistantFingerprint: binding.expectedAssistantFingerprint }
				: {}),
			lastActive: Date.now(),
		});
	}

	private requestPiTool(
		binding: Binding | undefined,
		invocation: PiToolInvocation,
		signal?: AbortSignal,
	): Promise<CallToolResult> {
		const prompt = binding?.prompt;
		if (!binding || !prompt || prompt.phase === "cancelling" || binding.permission || signal?.aborted) {
			return Promise.resolve(toolFailure("Pi cannot accept this tool call in the current turn"));
		}
		if (prompt.tools.size >= this.maxPendingPiTools) {
			return Promise.resolve(markToolRejection(toolFailure("Too many Pi tool calls are already waiting in this turn")));
		}
		// The arguments came from the agent and the result goes back to it: both are resident text.
		const resident = binding;
		resident.unreportedBytes += textBytes(JSON.stringify(invocation.arguments) ?? "");
		return new Promise<CallToolResult>((resolve) => {
			const pending: PendingPiTool = {
				invocation,
				resolve: (result) => {
					resident.unreportedBytes += callToolResultBytes(result);
					resident.unreportedImages += result.content.filter((block) => block.type === "image").length;
					resolve(result);
				},
				timer: prompt.phase === "attached" ? this.armToolTimer(prompt, invocation.id) : undefined,
				settled: false,
			};
			prompt.tools.set(invocation.id, pending);
			if (prompt.phase === "detached") {
				// The Pi tool turn already closed: hold the call for the returning Pi turn, and
				// release it if the agent abandons the MCP request first.
				signal?.addEventListener(
					"abort",
					() => {
						if (prompt.shown.includes(pending) || prompt.tools.get(invocation.id) !== pending) return;
						clearTimeout(pending.timer);
						prompt.tools.delete(invocation.id);
						pending.settled = true;
						resolve(toolFailure("The tool call was cancelled"));
					},
					{ once: true },
				);
				return;
			}
			prompt.shown.push(pending);
			prompt.writer.toolCall(invocation.id, invocation.name, invocation.arguments);
			if (prompt.toolBatchTimer) clearTimeout(prompt.toolBatchTimer);
			prompt.toolBatchTimer = setTimeout(() => {
				prompt.toolBatchTimer = undefined;
				this.closeToolTurn(binding, prompt);
			}, TOOL_BATCH_MS);
			prompt.toolBatchTimer.unref();
		});
	}

	/**
	 * A tool wait that expires only answers that call: the agent learns its tool timed out and
	 * decides what to do, and the prompt keeps running. If Pi returns the result later, that
	 * turn ends the prompt and a new one carries the result.
	 */
	private armToolTimer(prompt: ActivePrompt, id: string): ReturnType<typeof setTimeout> {
		const timer = setTimeout(() => {
			const pending = prompt.tools.get(id);
			if (!pending || pending.timer !== timer) return;
			if (prompt.ownedAssertLive) {
				for (const binding of this.resolvedBindings) {
					if (binding.prompt === prompt) { this.cancelPrompt(binding, prompt, "deadline", "Pi tool call timed out"); break; }
				}
				return;
			}
			prompt.tools.delete(id);
			pending.settled = true;
			pending.resolve(toolFailure("Pi tool call timed out"));
		}, this.toolTimeoutMs);
		timer.unref();
		return timer;
	}

	private receiptGuard(
		binding: Binding | undefined,
		refused?: (cause: "binding-mismatch" | "liveness-lost") => void,
	): (() => void) | undefined {
		if (!binding?.owned) return undefined;
		const prompt = binding.prompt;
		const writer = prompt?.writer;
		const assertLive = prompt?.phase === "attached" ? prompt.ownedAssertLive : undefined;
		return () => {
			if (!prompt || !assertLive || binding.prompt !== prompt || prompt.writer !== writer || prompt.phase !== "attached") {
				refused?.("binding-mismatch");
				throw abortError();
			}
			try {
				assertLive();
			} catch (error) {
				refused?.("liveness-lost");
				throw error;
			}
		};
	}

	/**
	 * For a POST that begins while an owned prompt is detached and Pi is running a tool it was shown:
	 * the guard under which a rejection of the agent's own call may be sent without a live turn.
	 */
	private rejectionGuard(binding: Binding | undefined): (() => void) | undefined {
		const prompt = binding?.prompt;
		if (!binding || !prompt?.ownedAssertLive || prompt.phase !== "detached" || !awaitsShownTool(prompt)) return undefined;
		return () => {
			const agent = binding.connection.process;
			if (binding.prompt !== prompt || prompt.rejectionsBlocked || binding.retirement || !agent.alive || agent.closeStarted) throw abortError();
			if (prompt.phase === "attached") {
				// A bare call, as in receiptGuard: the caller's guard must not see the prompt as its receiver.
				const assertLive = prompt.ownedAssertLive;
				if (!assertLive) throw abortError();
				assertLive();
			} else if (prompt.phase !== "detached" || !awaitsShownTool(prompt)) throw abortError();
		};
	}

	/**
	 * A refused permission reply closes the agent, which ends whichever prompt is running then, so
	 * the cause is recorded on that prompt. A refusal by the MCP bridge ends nothing by itself.
	 */
	private permissionGuard(binding: Binding | undefined): (() => void) | undefined {
		return this.receiptGuard(binding, (cause) => {
			attempt(() => {
				if (binding?.prompt) decideAbort(binding.prompt.abort, cause);
				if (binding?.modelChange) decideAbort(binding.modelChange, cause);
			});
		});
	}

	private requestPermission(
		binding: Binding | undefined,
		request: RequestPermissionRequest,
	): Promise<RequestPermissionResponse> {
		// Same eligibility as an MCP call: a running prompt may ask while no Pi turn is open.
		const prompt = binding?.prompt;
		if (!binding || !prompt || prompt.phase === "cancelling" || binding.permission ||
			request.sessionId !== binding.session.sessionId || !binding.bridge ||
			!(binding.bridge.permitsAcpTool(request.toolCall._meta) ||
				(this.toolSchemaDir !== undefined && binding.bridge.permitsSchemaRead(request.toolCall, this.toolSchemaDir)))) {
			return Promise.resolve(bindPermissionGuard({ outcome: { outcome: "cancelled" } }, this.permissionGuard(binding)));
		}
		// Permission here only admits a call into our authenticated MCP bridge.
		// Pi retains authority to execute and approve the actual supplied tool.
		const once = request.options.find((option) => option.kind === "allow_once");
		const decision: RequestPermissionResponse = once
			? { outcome: { outcome: "selected", optionId: once.optionId } }
			: { outcome: { outcome: "cancelled" } };
		return Promise.resolve(bindPermissionGuard(decision, this.permissionGuard(binding)));
	}

	private consumeUpdate(binding: Binding | undefined, notification: SessionNotification): void {
		if (!binding || notification.sessionId !== binding.session.sessionId) return;
		// Diagnostics only: counted on arrival, so that updates Pi is never shown count too.
		attempt(() => {
			const running = binding.prompt;
			const seen = running?.output?.window;
			if (!seen || running.phase === "cancelling") return;
			seen.updates += 1;
			seen.last = { type: updateLabel(notification), at: clock() };
		});
		// Usage describes the session, not a Pi turn: it applies whether or not a prompt is running.
		const usage = contextUsageFromUpdate(notification);
		if (usage) {
			binding.usage = usage;
			binding.unreportedBytes = 0;
			binding.unreportedImages = 0;
			binding.usageRevision += 1;
			// The report covers a restored history too, so the estimate must not be added on top of it.
			binding.residentEstimated = true;
			return;
		}
		const prompt = binding.prompt;
		if (!prompt) return;
		const activities = mapSessionUpdate(notification);
		for (const activity of activities) {
			if (activity.type === "text" || activity.type === "thought") binding.unreportedBytes += textBytes(activity.delta);
			else if (activity.type !== "unknown") binding.unreportedBytes += textBytes(activity.text);
		}
		if (prompt.phase === "attached") {
			for (const activity of activities) applyActivity(prompt.writer, activity);
			return;
		}
		if (prompt.phase !== "detached") return;
		for (const activity of activities) {
			if (activity.type === "unknown") continue;
			const size = activity.type === "text" || activity.type === "thought" ? activity.delta.length : activity.text.length;
			// The writer ignores empty chunks, so they are never kept.
			if (size === 0) continue;
			if (
				prompt.buffered.length >= MAX_BUFFERED_ACTIVITY_ENTRIES ||
				prompt.bufferedChars + size > MAX_BUFFERED_ACTIVITY_CHARS
			) {
				return;
			}
			prompt.bufferedChars += size;
			prompt.buffered.push(activity);
		}
	}

	private dropBinding(key: string, binding: Binding): Promise<void> {
		return binding.retirement ??= Promise.resolve().then(() => this.retireBinding(key, binding));
	}

	private async retireBinding(key: string, binding: Binding): Promise<void> {
		const current = this.bindings.get(key);
		if (binding.owned || binding.prompt?.ownedAssertLive) {
			await binding.connection.close();
			if (binding.connection.process.alive) throw new AntigravityAcpError("process_exit", "Owned agent cleanup unverified");
		}
		cancelPermission(binding);
		if (binding.prompt) cancelPiTools(binding.prompt, "Antigravity session closed before Pi returned the tool result");
		await Promise.allSettled([binding.connection.close(), binding.bridge?.close() ?? Promise.resolve()]);
		this.resolvedBindings.delete(binding);
		if (current && (await current) === binding && this.bindings.get(key) === current) this.bindings.delete(key);
	}

	private assertActive(): void {
		if (this.disposed) throw new AntigravityAcpError("process_exit", "Antigravity ACP runtime is closed");
	}
}

async function authenticateForCredential(
	_connection: AntigravityAcpConnection,
	initialize: InitializeResponse,
	apiKey: string | undefined,
	_signal?: AbortSignal,
): Promise<void> {
	if (apiKey !== undefined && apiKey !== MANAGED_AUTH_MARKER) {
		throw new AntigravityAcpError("auth", "This provider requires subscription OAuth; API keys are disabled");
	}
	if (!initialize.authMethods?.some((method) => method.id === "oauth-personal")) {
		throw new AntigravityAcpError("auth", "Antigravity ACP did not advertise personal OAuth");
	}
	// The caller verifies saved personal OAuth before spawning. Streaming must
	// never initiate an interactive login or switch to API-key authentication.
}

function adaptPromptToCapabilities(parts: PromptParts, initialize: InitializeResponse): PromptParts {
	const capabilities = initialize.agentCapabilities?.promptCapabilities;
	const output: ContentBlock[] = [];
	for (const block of parts.prompt) {
		if (block.type === "image" && capabilities?.image !== true) {
			throw new AntigravityAcpError("invalid_input", "This Antigravity ACP runtime did not advertise image input");
		}
		if (block.type === "resource" && capabilities?.embeddedContext !== true) {
			const resource = block.resource;
			if ("text" in resource) output.push({ type: "text", text: resource.text });
			continue;
		}
		output.push(block);
	}
	return { ...parts, prompt: output };
}

function hasUsableLocalAuth(health: AntigravityAuthHealth): boolean {
	return health.status === "oauth-refreshable";
}

function supportsMode(session: NewSessionResponse, mode: PermissionMode): boolean {
	return session.modes?.availableModes.some((candidate) => candidate.id === mode) === true;
}

function permissionView(permission: PendingPermission): PermissionView {
	const call = permission.request.toolCall;
	const details = {
		kind: call.kind,
		locations: call.locations,
		content: call.content,
		rawInput: call.rawInput,
	};
	const visibleDetails = JSON.stringify(details, null, 2).slice(0, 8_000);
	return {
		id: permission.id,
		title: `${call.title ?? "Antigravity requests permission"}\n\n${visibleDetails}`,
		options: permission.request.options.map((option) => ({
			id: option.optionId,
			label: option.name,
			kind: option.kind,
		})),
	};
}

function messagesFingerprint(messages: Context["messages"]): string {
	const fingerprints = messages.map(messageFingerprint);
	return createHash("sha256").update(fingerprints.join("\n")).digest("hex");
}

function messageFingerprint(message: Context["messages"][number]): string {
	let value: unknown;
	if (message.role === "user") {
		value = { role: message.role, content: message.content };
	} else if (message.role === "assistant") {
		value = {
			role: message.role,
			provider: message.provider,
			model: message.model,
			content: message.content,
		};
	} else {
		value = {
			role: message.role,
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			content: message.content,
			isError: message.isError,
		};
	}
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.filter(([, child]) => child !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

interface ReturnedResult {
	pending: PendingPiTool;
	message: ToolResultMessage;
}

/**
 * The results for every call Pi was shown, when the context is exactly the closed Pi tool turn
 * (its unchanged prefix, then its assistant message) followed only by tool results. Otherwise
 * undefined. A call may have settled meanwhile; the caller decides whether the prompt can resume.
 */
function returningTurn(prompt: ActivePrompt, context: Context): ReturnedResult[] | undefined {
	const turnStart = prompt.contextCount;
	const messages = context.messages;
	if (prompt.shown.length === 0 || messages.length <= turnStart + 1 || messages[turnStart]?.role !== "assistant") {
		return undefined;
	}
	if (messagesFingerprint(messages.slice(0, turnStart)) !== prompt.contextFingerprint) return undefined;
	if (messageFingerprint(messages[turnStart]!) !== prompt.closedAssistantFingerprint) return undefined;
	const tail = messages.slice(turnStart + 1);
	if (tail.length !== prompt.shown.length || !tail.every((message) => message.role === "toolResult")) return undefined;
	if (new Set(tail.map((message) => message.role === "toolResult" ? `${message.toolCallId}\0${message.toolName}` : "")).size !== tail.length) return undefined;
	const results: ReturnedResult[] = [];
	for (const pending of prompt.shown) {
		const message = findToolResult({ ...context, messages: tail }, pending.invocation.id, pending.invocation.name);
		if (!message) return undefined;
		results.push({ pending, message });
	}
	return results;
}

function findToolResult(
	context: Context,
	toolCallId: string,
	toolName: string,
): ToolResultMessage | undefined {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (
			message?.role === "toolResult" &&
			message.toolCallId === toolCallId &&
			message.toolName === toolName
		) {
			return message;
		}
	}
	return undefined;
}

function toMcpToolResult(message: ToolResultMessage): CallToolResult {
	return {
		content: message.content.map((block) =>
			block.type === "text"
				? { type: "text" as const, text: block.text }
				: { type: "image" as const, data: block.data, mimeType: block.mimeType },
		),
		isError: message.isError,
	};
}

function applyActivity(writer: PiEventWriter, activity: AcpActivity): void {
	if (activity.type === "text") writer.text(activity.delta);
	else if (activity.type === "thought") writer.thinking(activity.delta);
	else if (activity.type === "tool" || activity.type === "plan") writer.thinking(activity.text);
}

/** Whether a call shown to Pi still waits for its result; only then does the tool limit bound the wait. */
function awaitsShownTool(prompt: ActivePrompt): boolean {
	return prompt.shown.some((pending) => !pending.settled);
}

function cancelPermission(binding: Binding): void {
	if (!binding.permission) return;
	clearTimeout(binding.permission.timer);
	binding.permission.resolve({ outcome: { outcome: "cancelled" } });
	binding.permission = undefined;
}

function cancelPiTools(prompt: ActivePrompt, reason: string): void {
	if (prompt.toolBatchTimer) clearTimeout(prompt.toolBatchTimer);
	prompt.toolBatchTimer = undefined;
	for (const pending of prompt.tools.values()) {
		clearTimeout(pending.timer);
		pending.settled = true;
		pending.resolve(toolFailure(reason));
	}
	prompt.tools.clear();
}

function callToolResultBytes(result: CallToolResult): number {
	let total = 0;
	for (const block of result.content) if (block.type === "text") total += textBytes(block.text);
	return total;
}

/** Whether the agent refused the request with a structured JSON-RPC invalid-params error (never judged by text). */
function rejectedAsInvalidParams(error: unknown): boolean {
	const code = (value: unknown): unknown => (value !== null && typeof value === "object" ? (value as { code?: unknown }).code : undefined);
	return code(error) === -32602 || code((error as { cause?: unknown } | null | undefined)?.cause) === -32602;
}

function toolFailure(text: string): CallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

async function raceAuthentication<T>(
	step: Promise<T>,
	authentication: Promise<void>,
): Promise<{ authenticated: true } | { authenticated: false; value: T }> {
	return Promise.race([
		step.then((value) => ({ authenticated: false as const, value })),
		authentication.then(() => ({ authenticated: true as const })),
	]);
}

/** Diagnostic bookkeeping runs through this, so its own failure never reaches the flow around it. */
function attempt<T>(step: () => T): T | undefined {
	try {
		return step();
	} catch {
		return undefined;
	}
}

function decideAbort(record: AbortRecord, cause: AbortCause, delivery?: AbortRecord["delivery"]): void {
	attempt(() => {
		if (record.cause !== undefined) return;
		record.cause = cause;
		if (delivery !== undefined) record.delivery = delivery;
	});
}

function refuse(record: AbortRecord, cause: NonNullable<AbortRecord["refused"]>): void {
	attempt(() => {
		if (record.listening) decideAbort(record, cause);
		else record.refused ??= cause;
	});
}

/** Runs an ownership guard, recording a refusal as it happens. What it throws passes through. */
function checkLive(record: AbortRecord, guard: (() => void) | undefined): void {
	try {
		guard?.();
	} catch (error) {
		refuse(record, "liveness-lost");
		throw error;
	}
}

/** For diagnostic durations only, so it never throws into the flow that takes it. */
function clock(): number {
	try {
		return performance.now();
	} catch {
		// An expression, not a property read, so the fallback itself cannot throw.
		return 0 / 0;
	}
}

/** Where the agent's stderr stands against the mark; the text itself is never read. */
function stderrLabel(output: NonNullable<ActivePrompt["output"]>): "none" | "earlier" | "since" | undefined {
	const { agent: { stderrWrites }, stderrMark } = output;
	if (typeof stderrWrites !== "number" || typeof stderrMark !== "number") return undefined;
	if (stderrWrites > stderrMark) return "since";
	return stderrWrites > 0 ? "earlier" : "none";
}

/** Null only if the snapshot could not be taken. Never throws into the flow that takes it. */
function deliverySnapshot(delivery: ToolDelivery | undefined, output: ActivePrompt["output"]): AbortSnapshot | null {
	try {
		const snapshot: AbortSnapshot = {};
		const agentOutput: NonNullable<AbortDiagnostics["agentOutput"]> = {};
		const last = output?.window?.last;
		// One reading for every duration, taken only if there is one to report.
		const now = delivery || last ? clock() : 0;
		if (delivery) {
			const { sentAt, ...fields } = delivery;
			const msSinceSent = Math.round(now - sentAt);
			if (!Number.isFinite(msSinceSent)) return null;
			snapshot.toolResultDelivery = { ...fields, msSinceSent };
		}
		if (output?.window) agentOutput.updates = output.window.updates;
		if (last) {
			const msAgo = Math.round(now - last.at);
			if (!Number.isFinite(msAgo)) return null;
			agentOutput.lastUpdate = { type: last.type, msAgo };
		}
		const stderr = output && stderrLabel(output);
		if (stderr) agentOutput.stderr = stderr;
		if (Object.keys(agentOutput).length > 0) snapshot.agentOutput = agentOutput;
		return snapshot;
	} catch {
		return null;
	}
}

/**
 * The recorded cause; with none, what is known of this turn. `signalled` says the runtime already
 * knows the caller's signal fired, from a read of its own or the error in hand.
 * A failure here only drops the entry.
 */
function abortDiagnostics(
	call: AbortRecord,
	signalled: boolean,
	delivery?: ToolDelivery,
	output?: ActivePrompt["output"],
	stopReason?: string,
	discardedUnread = false,
): AbortDiagnostics | undefined {
	try {
		// A refused returning turn can leave the prompt waiting, so its own refusal is on its call's
		// record; an earlier decision about that prompt still comes first.
		const record = call.attach?.abort.cause ? call.attach.abort : call;
		const snapshot = record.delivery !== undefined ? record.delivery : deliverySnapshot(delivery ?? call.attach?.delivery, output ?? call.attach?.output);
		if (!snapshot) return undefined;
		return {
			cause: record.cause ?? (signalled ? "caller-signal" : (record.refused ?? "other")),
			...snapshot,
			// A reply the runtime discarded after its own cancellation is never read, as before.
			...(stopReason !== undefined ? { acpStopReason: closedStopReason(stopReason) } : discardedUnread ? { acpStopReason: "unread" as const } : {}),
		};
	} catch {
		return undefined;
	}
}

// The agent's value is untrusted text, so only the protocol's own values are kept.
function closedStopReason(value: string): NonNullable<AbortDiagnostics["acpStopReason"]> {
	switch (value) {
		case "end_turn":
		case "max_tokens":
		case "max_turn_requests":
		case "refusal":
		case "cancelled":
			return value;
		default:
			return "other";
	}
}

function isAbort(error: unknown): boolean {
	return error instanceof AntigravityAcpError
		? error.code === "aborted"
		: error instanceof DOMException && error.name === "AbortError";
}
