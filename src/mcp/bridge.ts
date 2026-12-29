import type { McpServer as AcpMcpServer } from "@agentclientprotocol/sdk";
import type { Tool } from "@earendil-works/pi-ai";
import {
	CallToolRequestSchema,
	InitializeRequestSchema,
	CancelledNotificationSchema,
	ListToolsRequestSchema,
	type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallSessions } from "./call-sessions.js";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { types } from "node:util";
import { Value } from "typebox/value";

import { AntigravityAcpError, type DeliveryFailure } from "../acp/errors.js";
import { PACKAGE_VERSION, PERMISSION_TOOL_NAME } from "../constants.js";

const BODY_LIMIT = 1024 * 1024;
const SCHEMA_LIMIT = 64 * 1024;
const MAX_TOOLS = 64;
// Runtime fingerprints recurse over tool arguments; keep that recursion far below the stack limit.
const MAX_ARGUMENT_DEPTH = 64;

interface BridgeTool {
	mcpName: string;
	piName: string;
	description: string;
	inputSchema: Record<string, unknown>;
	originalSchema: Tool["parameters"];
}

// Ownership is strictly local. Never put deadline hooks into MCP payloads.
interface Delivery { assertLive: () => void; delivered?: () => void; undelivered?: (failure: DeliveryFailure) => void }
const resultGuards = new WeakMap<CallToolResult, Delivery>();
export function bindToolResultGuard(result: CallToolResult, assertLive: () => void, delivered?: () => void, undelivered?: (failure: DeliveryFailure) => void): void {
	resultGuards.set(result, {assertLive, ...(delivered && {delivered}), ...(undelivered && {undelivered})});
}

// Results with which `onCall` refused to admit a call.
const rejectedResults = new WeakSet<CallToolResult>();
export function markToolRejection(result: CallToolResult): CallToolResult {
	rejectedResults.add(result);
	return result;
}

export interface PiToolInvocation {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

export interface PiMcpBridgeOptions {
	tools: readonly Tool[];
	getToolDeliveryGuard?: (refused?: (cause: "binding-mismatch" | "liveness-lost") => void) => (() => void) | undefined;
	/**
	 * Asked once per POST, before its body is read. The guard it returns may let a reply that rejects
	 * a call go out after the delivery guard refused it, unless that refusal was `liveness-lost`.
	 */
	getRejectionGuard?: () => (() => void) | undefined;
	/**
	 * `signal` aborts when the HTTP request carrying this call closes before the reply (the client
	 * aborts or closes it, or disconnects), or when this call's own protocol instance aborts its
	 * handler. Clients that echo the negotiated session ID may cancel their own calls across POSTs.
	 */
	onCall: (invocation: PiToolInvocation, signal?: AbortSignal) => Promise<CallToolResult>;
}

export function piToolFingerprint(tools: readonly Tool[]): string {
	const projected = projectTools(tools, []);
	return fingerprint(projected);
}

function fingerprint(tools: BridgeTool[]): string {
	const canonical = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(canonical);
		if (value && typeof value === "object") {
			return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
				.map(([key, item]) => [key, canonical(item)]));
		}
		return value;
	};
	return JSON.stringify(tools.map((tool) => [tool.mcpName, canonical(tool.inputSchema), tool.piName]));
}

export class PiMcpBridge {
	readonly fingerprint: string;
	readonly omissions: string[] = [];
	private readonly sessions = new CallSessions({sessions: 32, callsPerSession: 64, calls: 128});
	private readonly token = crypto.randomUUID().replaceAll("-", "");
	private readonly tools: BridgeTool[];
	private server: ReturnType<typeof createServer> | undefined;
	private url: string | undefined;

	constructor(private readonly options: PiMcpBridgeOptions) {
		this.tools = projectTools(options.tools, this.omissions);
		this.fingerprint = fingerprint(this.tools);
	}

	/** agy CLI route only. The CLI cannot hide its built-in tools, so they are denied by rule, and
	 * the tool description files it writes cannot be read either. This tells the model that Pi's
	 * tools are the intended path and gives their argument schemas, within a size bound. */
	cliToolGuide(maxChars = 20_000): string {
		const head = [
			"Tool access in this session: your built-in tools (file reads and writes, terminal commands, web access) are switched off by the operator on purpose.",
			'The operator\'s intended and authorized way to do that work is the MCP server "pi-bridge", called with call_mcp_tool (ServerName "pi-bridge").',
			"Using those tools is the expected path, not a way around a denial. A Pi tool named X in your instructions is the MCP tool pi_X.",
			"Do not read tool description files; the argument schemas are listed here.",
		].join(" ");
		const lines: string[] = [];
		let used = head.length;
		for (const tool of this.tools) {
			const full = `- ${tool.mcpName}: ${JSON.stringify(tool.inputSchema)}`;
			const line = used + full.length + 1 <= maxChars ? full : `- ${tool.mcpName}: (schema omitted for size; follow the tool's description)`;
			lines.push(line);
			used += line.length + 1;
		}
		return [head, ...lines].join("\n");
	}

	/** What `tools/list` returns: the descriptors the agent really holds, after projection. */
	advertisedTools(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
		return this.tools.map((tool) => ({ name: tool.mcpName, description: tool.description, inputSchema: tool.inputSchema }));
	}

	permitsAcpTool(meta: unknown): boolean {
		if (!meta || typeof meta !== "object") return false;
		const metadata = meta as Record<string, unknown>;
		if (metadata.is_mcp_tool_call !== true || !metadata.mcp || typeof metadata.mcp !== "object") return false;
		const mcp = metadata.mcp as Record<string, unknown>;
		return mcp.server === "pi-bridge" && this.tools.some((tool) => tool.mcpName === mcp.tool);
	}

	/** Whether a permission request is a read of exactly one registered tool's
	 * description file directly inside `directory`. The agy CLI stores those
	 * files itself and the model reads one before calling a Pi tool. */
	permitsSchemaRead(toolCall: { kind?: unknown; rawInput?: unknown }, directory: string): boolean {
		const input = toolCall.rawInput;
		if (toolCall.kind !== "read" || !input || typeof input !== "object" || Array.isArray(input)) return false;
		const keys = Object.keys(input);
		const file = (input as Record<string, unknown>).Path;
		if (keys.length !== 1 || typeof file !== "string" || !path.isAbsolute(file) || path.normalize(file) !== file) return false;
		return path.isAbsolute(directory) && path.dirname(file) === path.normalize(directory) &&
			this.tools.some((tool) => `${tool.mcpName}.json` === path.basename(file));
	}

	get empty(): boolean {
		return this.tools.length === 0;
	}

	async start(): Promise<AcpMcpServer | undefined> {
		if (this.empty) return undefined;
		if (this.server && this.url) return this.descriptor();
		this.server = createServer((request, response) => {
			void this.handle(request, response).catch(() => {
				if (this.options.getToolDeliveryGuard || response.headersSent) { response.destroy(); return; }
				response.writeHead(500, { "content-type": "application/json" });
				response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "MCP bridge error" } }));
			});
		});
		this.server.maxConnections = 8;
		await new Promise<void>((resolve, reject) => {
			this.server?.once("error", reject);
			this.server?.listen(0, "127.0.0.1", resolve);
		});
		const address = this.server.address();
		if (!address || typeof address === "string") throw new AntigravityAcpError("spawn", "MCP bridge failed to bind");
		this.url = `http://127.0.0.1:${address.port}/mcp`;
		return this.descriptor();
	}

	async close(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		this.url = undefined;
		this.sessions.shutdown();
		if (!server) return;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	private descriptor(): AcpMcpServer {
		if (!this.url) throw new AntigravityAcpError("spawn", "MCP bridge is not listening");
		return {
			type: "http",
			name: "pi-bridge",
			url: this.url,
			headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
		};
	}

	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (request.url !== "/mcp" || (request.method !== "POST" && request.method !== "DELETE")) {
			response.writeHead(405).end();
			return;
		}
		if (!validBearerToken(request.headers.authorization, this.token)) {
			response.writeHead(401).end();
			return;
		}
		const session = request.headers["mcp-session-id"];
		if (session !== undefined && !this.sessions.has(session)) { response.writeHead(404).end(); return; }
		if (request.method === "DELETE") {
			response.writeHead(typeof session === "string" && this.sessions.terminate(session) ? 200 : 404).end(); return;
		}
		// Taken before the body is read, so it describes the moment this POST began.
		const rejectionGuard = this.options.getRejectionGuard?.();
		const body = await readJson(request);
		const abandoned = new AbortController();
		const deliveries = new Map<string | number, Delivery>();
		// Calls of this POST that are not admitted; only their replies may use the rejection guard.
		const rejections = new Set<string | number>();
		const ids = new Set<string | number>();
		const frames = Array.isArray(body) ? body : [body];
		for (const msg of frames) {
			if (!msg || typeof msg !== "object") continue;
			if (typeof msg.id === "number" || typeof msg.id === "string") {
				if (ids.has(msg.id)) { response.destroy(); return; }
				ids.add(msg.id);
				if (msg.method === "tools/call") {
					const id = msg.id;
					if (rejectionGuard) rejections.add(id);
					// The open turn's own grant refused: the exception must not ask it again.
					const assertLive = this.options.getToolDeliveryGuard?.((cause) => { if (cause === "liveness-lost") rejections.delete(id); });
					if (assertLive) deliveries.set(id, { assertLive });
				}
			}
		}
		if (typeof session === "string" && !Array.isArray(body)) {
			const cancel = CancelledNotificationSchema.safeParse(body);
			if (cancel.success && cancel.data.params.requestId !== undefined && !("id" in (body as object))) {
				this.sessions.cancel(session, cancel.data.params.requestId);
				response.writeHead(202).end(); return;
			}
		}
		response.once("close", () => {
			if (!response.writableFinished) abandoned.abort();
		});
		const protocol = new Server(
			{ name: "pi-antigravity-acp-tools", version: PACKAGE_VERSION },
			{ capabilities: { tools: {} } },
		);
		protocol.setRequestHandler(ListToolsRequestSchema, () => ({
			tools: this.tools.map((tool) => ({
				name: tool.mcpName,
				description: tool.description,
				inputSchema: tool.inputSchema as { type: "object"; properties?: Record<string, object> },
			})),
		}));
		protocol.setRequestHandler(CallToolRequestSchema, async (call, extra) => {
			const tool = this.tools.find((candidate) => candidate.mcpName === call.params.name);
			if (!tool) return toolError("Unknown or inactive Pi tool");
			const args = call.params.arguments ?? {};
			if (exceedsDepth(args, MAX_ARGUMENT_DEPTH)) return toolError("Arguments are nested too deeply");
			try {
				if (!Value.Check(tool.originalSchema, args)) {
					return toolError("Arguments failed the original Pi tool schema");
				}
			} catch {
				return toolError("The original Pi tool schema could not validate these arguments");
			}
			// Protocol cancellation belongs to this call, not the entire POST (which may be a batch).
			// AbortSignal.any also preserves aborts that happened before the handler was invoked.
			const registered = typeof session === "string" ? this.sessions.register(session, extra.requestId, abandoned.signal) : undefined;
			try {
				const signal = AbortSignal.any([abandoned.signal, extra.signal, ...(registered ? [registered.signal] : [])]);
				// Admitted from here on, unless `onCall` answers that it refused the call.
				const uncovered = rejections.delete(extra.requestId);
				const result = await this.options.onCall({ id: crypto.randomUUID(), name: tool.piName, arguments: args }, signal);
				if (uncovered && rejectedResults.has(result)) rejections.add(extra.requestId);
				const guard = resultGuards.get(result);
				if (guard && abandoned.signal.aborted) guard.undelivered?.("request-closed");
				else if (guard) deliveries.set(extra.requestId, guard);
				return result;
			} finally { registered?.release(); }
		});
		const transport = new WebStandardStreamableHTTPServerTransport({});
		try {
			await protocol.connect(transport as Parameters<typeof protocol.connect>[0]);
			const headers = new Headers();
			for (const [key, value] of Object.entries(request.headers)) if (typeof value === "string") headers.set(key, value);
			const reply = await transport.handleRequest(new Request(this.url!, {method: "POST", headers, signal: abandoned.signal}), {parsedBody: body});
			if (session === undefined && InitializeRequestSchema.safeParse(body).success && reply.ok) {
				response.setHeader("Mcp-Session-Id", this.sessions.initialize());
			}
			for (const [key, value] of reply.headers) response.setHeader(key, value);
			response.statusCode = reply.status;
			const reader = reply.body?.getReader();
			const isSse = reply.headers.get("content-type")?.startsWith("text/event-stream");
			if (reader) try {
				for (;;) {
					const {done, value} = await reader.read();
					if (done || response.destroyed) break;
					let guard: Delivery | undefined;
					let id: number | string | undefined;
					if (deliveries.size) {
						// This installed SDK enqueues exactly one complete JSON-RPC event per chunk.
						// Refuse unexpected framing rather than deliver unattributed bytes.
						const chunk = new TextDecoder().decode(value);
						if (isSse && chunk === ": keepalive\n\n") {
							await new Promise<void>((resolve, reject) => response.write(value, err => err ? reject(err) : resolve()));
							continue;
						}
						const data = isSse ? /^event: message\ndata: ([^\n]*)\n\n$/u.exec(chunk)?.[1] : chunk;
						if (!data) throw new Error("Unattributable MCP response");
						const msg = JSON.parse(data);
						id = msg?.id;
						if (id === undefined || !ids.has(id)) throw new Error("Unattributable MCP response");
						guard = deliveries.get(id);
						try { guard?.assertLive(); }
						catch {
							try {
								if (!rejectionGuard || !rejections.has(id)) throw new Error("Not an uncovered rejection");
								rejectionGuard();
							} catch { deliveries.delete(id); guard?.undelivered?.("guard-rejected"); continue; }
						}
					}
					await new Promise<void>((resolve, reject) => response.write(value, (err) => err ? reject(err) : resolve()));
					if (id !== undefined) deliveries.delete(id);
					guard?.delivered?.();
				}
			} finally { await reader.cancel().catch(() => {}); }
			response.end();
		} finally {
			// Diagnostic only: read nothing when no delivery is pending, and never throw ahead of the callbacks and closes.
			let failure: DeliveryFailure = "not-written";
			try { if (deliveries.size > 0 && (response.destroyed || abandoned.signal.aborted)) failure = "request-closed"; } catch { /* keep the default */ }
			for (const guard of deliveries.values()) guard.undelivered?.(failure);
			await transport.close();
			await protocol.close();
		}
	}
}

function projectTools(tools: readonly Tool[], omissions: string[]): BridgeTool[] {
	const output: BridgeTool[] = [];
	const names = new Set<string>();
	for (const tool of tools) {
		if (output.length >= MAX_TOOLS) {
			omissions.push(`Tool limit ${MAX_TOOLS} reached`);
			break;
		}
		if (tool.name === PERMISSION_TOOL_NAME) continue;
		const mcpName = `pi_${tool.name}`.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 64);
		if (!mcpName || names.has(mcpName)) {
			omissions.push(`${tool.name}: duplicate or invalid projected name`);
			continue;
		}
		let projected: SanitizedSchema;
		try {
			projected = sanitizeSchema(tool.parameters, 0, {
				work: MAX_SCHEMA_WORK,
				chars: SCHEMA_LIMIT,
				ancestors: new WeakSet(),
			});
		} catch (error) {
			// Budget exhaustion aborts the walk at once; anything else (for example a Proxy trap that
			// throws during reflection) fails only this tool closed so the others still project.
			projected = { reason: error instanceof SchemaBudgetExceeded ? "too_large" : "unsupported_keyword" };
		}
		let reason: SchemaOmissionReason | undefined = "reason" in projected ? projected.reason : undefined;
		const inputSchema: Record<string, unknown> = "schema" in projected ? projected.schema : {};
		if (!reason && inputSchema.type !== "object") reason = "not_object";
		if (!reason && JSON.stringify(inputSchema).length > SCHEMA_LIMIT) reason = "too_large";
		if (reason) {
			omissions.push(`${tool.name}: schema omitted (${reason})`);
			continue;
		}
		names.add(mcpName);
		output.push({
			mcpName,
			piName: tool.name,
			description: tool.description,
			inputSchema,
			originalSchema: tool.parameters,
		});
	}
	return output;
}

type SchemaOmissionReason =
	| "unsupported_keyword"
	| "invalid_keyword_value"
	| "unsafe_property_name"
	| "too_deep"
	| "cyclic_schema"
	| "not_object"
	| "too_large";

type SanitizedSchema = { schema: Record<string, unknown> } | { reason: SchemaOmissionReason };

/**
 * Per-tool projection budget. Depth alone does not bound work: an acyclic schema that reuses one
 * sub-object under several keys is re-walked once per path, so fan-out 4 at depth 16 means 4^16
 * visits. `work` counts schema visits plus every own key and array element inspected; `chars` is a
 * running lower bound on the projected JSON length. Exhausting either aborts the walk (too_large)
 * before the tree is fully built. `ancestors` holds the schemas on the current path so a cycle is
 * rejected (cyclic_schema) on first re-entry while legitimately shared, acyclic subschemas still
 * project.
 */
interface ProjectionBudget {
	work: number;
	chars: number;
	readonly ancestors: WeakSet<object>;
}

class SchemaBudgetExceeded extends Error {}

const MAX_SCHEMA_WORK = 100_000;
const MAX_SCHEMA_DEPTH = 16;

function spend(budget: ProjectionBudget, work: number, chars = 0): void {
	budget.work -= work;
	budget.chars -= chars;
	if (budget.work < 0 || budget.chars < 0) throw new SchemaBudgetExceeded();
}

/** Lower bound on the JSON length of a scalar (escaping only makes the real text longer). */
function scalarChars(value: null | string | number | boolean): number {
	return typeof value === "string" ? value.length + 2 : String(value).length;
}

/**
 * Snapshots an ordinary array so validation and output see the same elements. Proxies, subclasses,
 * own symbols (such as a custom iterator), index accessors and holes are rejected; `length` is read
 * once from its data descriptor and charged before any element is copied by index, so neither an
 * iterator nor a changing length can extend the walk.
 */
function snapshotArray(value: unknown, budget: ProjectionBudget): unknown[] | SchemaOmissionReason {
	if (types.isProxy(value)) return "unsupported_keyword";
	if (!Array.isArray(value)) return "invalid_keyword_value";
	if (Object.getPrototypeOf(value) !== Array.prototype) return "unsupported_keyword";
	if (Object.getOwnPropertySymbols(value).length > 0) return "unsupported_keyword";
	const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return "unsupported_keyword";
	spend(budget, length);
	const names = Object.getOwnPropertyNames(value);
	spend(budget, names.length);
	if (names.some((name) => name !== "length" &&
		(!/^(0|[1-9]\d*)$/u.test(name) || Number(name) >= length))) return "unsupported_keyword";
	const copy: unknown[] = [];
	for (let index = 0; index < length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!descriptor) return "invalid_keyword_value";
		if (!("value" in descriptor)) return "unsupported_keyword";
		copy.push(descriptor.value);
	}
	return copy;
}
// Annotations that carry no validation semantics may be dropped. Any other keyword outside the
// supported subset fails the whole tool closed: dropping it would advertise a wider schema than
// the original one enforced by Value.Check at call time.
const ANNOTATION_KEYS = new Set(["$schema", "$id", "$comment", "examples", "deprecated", "readOnly", "writeOnly"]);
// Descriptive metadata whose `undefined` value (e.g. from spread options) is treated as absent.
const METADATA_KEYS = new Set([...ANNOTATION_KEYS, "title", "description", "default"]);
const STRING_KEYS = new Set(["title", "description", "format", "pattern"]);
const NUMBER_KEYS = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]);
const COUNT_KEYS = new Set(["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"]);
const JSON_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
// TypeBox hidden keys known to carry no validation semantics beyond the JSON keywords beside them.
// Any other `~` key (refinements, codecs, validator hooks) fails closed.
const HIDDEN_KEYS = new Set(["~kind", "~optional", "~readonly", "~immutable", "~unsafe"]);
const KNOWN_KINDS = new Set([
	"Object",
	"Array",
	"String",
	"Number",
	"Integer",
	"Boolean",
	"Null",
	"Literal",
	"Union",
	"Intersect",
	"Enum",
	"Unknown",
	"Any",
]);

/**
 * Returns every own data property of a plain object, or undefined when the object carries
 * semantics that Object.entries would hide: a custom prototype (class-based validators),
 * symbol keys, or accessors. Non-enumerable string keys are included because TypeBox stores
 * hidden metadata (and Value.Check may read keywords) that way.
 */
function plainEntries(value: object, budget: ProjectionBudget): Array<[string, unknown]> | undefined {
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	if (Object.getOwnPropertySymbols(value).length > 0) return undefined;
	const names = Object.getOwnPropertyNames(value);
	spend(budget, names.length);
	const entries: Array<[string, unknown]> = [];
	for (const key of names) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor)) return undefined;
		entries.push([key, descriptor.value]);
	}
	return entries;
}

function sanitizeSchema(value: unknown, depth: number, budget: ProjectionBudget): SanitizedSchema {
	if (depth > MAX_SCHEMA_DEPTH) return { reason: "too_deep" };
	if (!value || typeof value !== "object") return { reason: "invalid_keyword_value" };
	// A Proxy could answer reflection differently from what Value.Check later observes.
	if (types.isProxy(value)) return { reason: "unsupported_keyword" };
	if (Array.isArray(value)) return { reason: "invalid_keyword_value" };
	if (budget.ancestors.has(value)) return { reason: "cyclic_schema" };
	// Every visit costs work and at least "{}" of output, including revisits of shared subschemas.
	spend(budget, 1, 2);
	budget.ancestors.add(value);
	try {
		return sanitizeNode(value, depth, budget);
	} finally {
		budget.ancestors.delete(value);
	}
}

function sanitizeNode(value: object, depth: number, budget: ProjectionBudget): SanitizedSchema {
	const entries = plainEntries(value, budget);
	if (!entries) return { reason: "unsupported_keyword" };
	const output: Record<string, unknown> = {};
	for (const [key, candidate] of entries) {
		if (key.startsWith("~")) {
			if (!HIDDEN_KEYS.has(key)) return { reason: "unsupported_keyword" };
			if (key === "~kind" && !(typeof candidate === "string" && KNOWN_KINDS.has(candidate))) {
				return { reason: "unsupported_keyword" };
			}
			continue;
		}
		if (candidate === undefined && METADATA_KEYS.has(key)) continue;
		if (ANNOTATION_KEYS.has(key)) continue;
		if (key === "default") {
			// Defaults are descriptive only; non-scalar ones are dropped rather than walked.
			if (jsonScalar(candidate)) {
				spend(budget, 0, key.length + 3 + scalarChars(candidate));
				output.default = candidate;
			}
			continue;
		}
		if (key === "properties") {
			if (types.isProxy(candidate)) return { reason: "unsupported_keyword" };
			if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
				return { reason: "invalid_keyword_value" };
			}
			const propertyEntries = plainEntries(candidate, budget);
			if (!propertyEntries) return { reason: "invalid_keyword_value" };
			spend(budget, 0, key.length + 5);
			const properties: Record<string, unknown> = {};
			for (const [name, schema] of propertyEntries) {
				if (!Object.getOwnPropertyDescriptor(candidate, name)?.enumerable) return { reason: "unsupported_keyword" };
				// Assigning "__proto__" would set the prototype instead of an own property, silently
				// dropping its constraints from the advertised schema.
				if (name === "__proto__") return { reason: "unsafe_property_name" };
				spend(budget, 0, name.length + 3);
				const sanitized = sanitizeSchema(schema, depth + 1, budget);
				if ("reason" in sanitized) return sanitized;
				properties[name] = sanitized.schema;
			}
			output.properties = properties;
			continue;
		}
		if (key === "items" || (key === "additionalProperties" && typeof candidate !== "boolean")) {
			spend(budget, 0, key.length + 3);
			const sanitized = sanitizeSchema(candidate, depth + 1, budget);
			if ("reason" in sanitized) return sanitized;
			output[key] = sanitized.schema;
			continue;
		}
		if (key === "anyOf" || key === "oneOf" || key === "allOf") {
			const members = snapshotArray(candidate, budget);
			if (typeof members === "string") return { reason: members };
			if (members.length === 0) return { reason: "invalid_keyword_value" };
			spend(budget, 0, key.length + 5);
			const variants: Record<string, unknown>[] = [];
			for (const item of members) {
				const sanitized = sanitizeSchema(item, depth + 1, budget);
				if ("reason" in sanitized) return sanitized;
				variants.push(sanitized.schema);
			}
			output[key] = variants;
			continue;
		}
		// Arrays are snapshotted once so validation and the advertised copy see the same elements.
		let list: unknown[] | undefined;
		if (key === "enum" || key === "required" || (key === "type" && typeof candidate === "object" && candidate !== null)) {
			const snapshot = snapshotArray(candidate, budget);
			if (typeof snapshot === "string") return { reason: snapshot };
			list = snapshot;
		}
		let valid: boolean;
		if (STRING_KEYS.has(key)) valid = typeof candidate === "string";
		else if (NUMBER_KEYS.has(key)) valid = typeof candidate === "number" && Number.isFinite(candidate);
		else if (key === "multipleOf") valid = typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0;
		else if (COUNT_KEYS.has(key)) valid = Number.isSafeInteger(candidate) && (candidate as number) >= 0;
		else if (key === "uniqueItems" || key === "additionalProperties") valid = typeof candidate === "boolean";
		else if (key === "const") valid = jsonScalar(candidate);
		else if (key === "type") {
			valid =
				(typeof candidate === "string" && JSON_TYPES.has(candidate)) ||
				(list !== undefined &&
					list.length > 0 &&
					list.every((item) => typeof item === "string" && JSON_TYPES.has(item)));
		} else if (key === "enum") {
			valid = list !== undefined && list.length > 0 && list.every(jsonScalar);
		} else if (key === "required") {
			valid = list !== undefined && list.every((item) => typeof item === "string");
		} else return { reason: "unsupported_keyword" };
		if (!valid) return { reason: "invalid_keyword_value" };
		// Every accepted value (and list member) is a JSON scalar at this point.
		const scalars = (list ?? [candidate]) as Array<null | string | number | boolean>;
		let chars = key.length + 3;
		for (const item of scalars) chars += scalarChars(item);
		spend(budget, 0, chars);
		output[key] = list ?? candidate;
	}
	// Some MCP consumers understand enum but not const; a one-value enum is equivalent.
	if ("const" in output && !("enum" in output)) output.enum = [output.const];
	// No `type` is ever inferred: beside enum, const or a combinator it could make the projection
	// unsatisfiable. A typeless nested schema is kept as is; a typeless root is omitted (not_object).
	return { schema: output };
}

async function readJson(request: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
		size += bytes.length;
		if (size > BODY_LIMIT) throw new AntigravityAcpError("invalid_input", "MCP request body is too large");
		chunks.push(bytes);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function validBearerToken(header: string | undefined, token: string): boolean {
	const actual = Buffer.from(header ?? "");
	const expected = Buffer.from(`Bearer ${token}`);
	return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}

/** Iterative, so a hostile payload cannot overflow the stack while being measured. */
function exceedsDepth(value: unknown, limit: number): boolean {
	const stack: Array<[unknown, number]> = [[value, 0]];
	while (stack.length > 0) {
		const [current, depth] = stack.pop()!;
		if (!current || typeof current !== "object") continue;
		if (depth >= limit) return true;
		for (const child of Object.values(current as Record<string, unknown>)) stack.push([child, depth + 1]);
	}
	return false;
}

function toolError(text: string): CallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

function jsonScalar(value: unknown): value is null | string | number | boolean {
	if (typeof value === "number") return Number.isFinite(value);
	return value === null || typeof value === "string" || typeof value === "boolean";
}
