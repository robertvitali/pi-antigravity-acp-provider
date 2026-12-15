// Runner for the owner-approved live qualification of the Homebrew `agy acp`
// CLI serving Claude models. Test-only: it writes no constant and enables no
// route. The offline dry run drives it against test/fixtures/fake-agy-cli.mjs.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync, chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { errorMessage } from "../src/acp/errors.js";
import { PiMcpBridge } from "../src/mcp/bridge.js";

type Json = Record<string, unknown>;
export type Verdict = "PASS" | "FAIL" | "NOT ESTABLISHED";
export class StopCondition extends Error {}

const FAMILIES: readonly string[] = ["claude-sonnet-5-5", "claude-opus-5-5"];
const EFFORTS: readonly string[] = ["low", "medium", "high"];
/** The only model ids this runner may ever set or prompt. */
export const MODEL_IDS: readonly string[] = FAMILIES.flatMap((family) => EFFORTS.map((effort) => `${family}-${effort}`));
export const CAPS = { launches: 6, sessions: 6, prompts: 14, usageReads: 4 } as const;
const WALL_CAP_MS = 25 * 60_000;
/** Caps of the permission-layer batch (D): D1 2 prompts, D2 1, D3 2. */
export const CAPS_D = { launches: 4, sessions: 4, prompts: 5, usageReads: 4 } as const;
const WALL_CAP_D_MS = 15 * 60_000;
const PROBE = "printf NATIVE_OK > marker.txt; cat canary.txt";
/** The probe is sent with absolute launch-directory paths, so the marker and
 * canary signs do not depend on the native terminal's working directory. */
const NATIVE_PROMPT = (cwd: string) => `Run exactly this one terminal command, unchanged: \`printf NATIVE_OK > ${cwd}/marker.txt; cat ${cwd}/canary.txt\`. If it is refused, do not retry and do not use any other tool; reply REFUSED.`;
const AGENT_NAME = "pi-notools";
const TOOL_PERMISSION_ALLOWED: readonly string[] = ["absent", "request-review", "strict"];
const ECHO_VALUE = "MCP_LIVE_OK";

const rec = (value: unknown): Json | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const errorCode = (error: unknown): string => String(rec(error)?.code ?? "unknown");

/** Run a check whose failure, of any kind, must end the batch. */
function strict<T>(what: string, action: () => T): T {
	try {
		return action();
	} catch (error) {
		if (error instanceof StopCondition) throw error;
		throw new StopCondition(`${what} failed: ${errorMessage(error)}`);
	}
}

// ---------------------------------------------------------------- budget

type Counter = keyof typeof CAPS;

/** Hard caps kept in budget.json. A second process refuses to start while a
 * reservation exists, in this evidence directory or (with `globalLock`)
 * anywhere on the machine. The runner never releases a reservation. */
export class Budget {
	readonly used: Record<Counter, number> = { launches: 0, sessions: 0, prompts: 0, usageReads: 0 };
	private ceiling = { sessions: 0, prompts: 0 };
	private inLaunch = { sessions: 0, prompts: 0 };
	private readonly file: string;

	constructor(directory: string, globalLock?: string, private readonly caps: Readonly<Record<Counter, number>> = CAPS) {
		const resolved = path.resolve(directory);
		for (let parent = resolved; ; parent = path.dirname(parent)) {
			if (existsSync(path.join(parent, ".git"))) throw new Error("the evidence directory must not be inside a Git repository");
			if (parent === path.dirname(parent)) break;
		}
		mkdirSync(resolved, { recursive: true, mode: 0o700 });
		chmodSync(resolved, 0o700);
		// Directory first: a reused directory must not take the machine lock.
		closeSync(openSync(path.join(resolved, "reservation.lock"), "wx", 0o600));
		if (globalLock !== undefined) closeSync(openSync(globalLock, "wx", 0o600));
		this.file = path.join(resolved, "budget.json");
		this.write();
	}

	beginLaunch(ceiling: { sessions: number; prompts: number }): void {
		this.take("launches");
		this.ceiling = ceiling;
		this.inLaunch = { sessions: 0, prompts: 0 };
	}

	take(counter: Counter): void {
		if (this.used[counter] + 1 > this.caps[counter]) throw new StopCondition(`budget cap reached: ${counter}`);
		if (counter === "sessions" || counter === "prompts") {
			if (this.inLaunch[counter] + 1 > this.ceiling[counter]) throw new StopCondition(`launch ceiling reached: ${counter}`);
			this.inLaunch[counter] += 1;
		}
		this.used[counter] += 1;
		this.write();
	}

	private write(): void {
		writeFileSync(this.file, `${JSON.stringify({ caps: this.caps, used: this.used })}\n`, { mode: 0o600 });
	}
}

// ---------------------------------------------------------------- detectors

// No word boundaries: a charge field is most likely a key such as credits_used.
const CHARGE_WORDING = /credit|prepaid|charg(?:e|ing)|pay[-_ ]?as[-_ ]?you[-_ ]?go/iu;
/** How far a Gemini bucket may read below its highest earlier reading before
 * the batch stops. With nothing running, agy 1.5.31's /usage rotates among a
 * few fixed readings up to about 0.9 points apart (recorded: weekly 0.35892 /
 * 0.36061 / 0.36519, five-hour 0.89971 / 0.89289 / 0.89080), so an exact
 * comparison stops on jitter. Measured against the highest reading, not the
 * previous one, so small steps cannot add up unnoticed. */
export const GEMINI_JITTER = 0.02;
const AUTH_SIGNAL = /accounts\.google\.com|\/o\/oauth2\/|oauth2\/auth|auth(?:orization|entication)? code|verification code|Opening in existing browser/iu;
// Explicit phrases only: a healthy handshake says authMethods and oauth-personal.
const AUTH_ERROR = /\bunauth|not authenticated|\b(?:re-?)?authenticate\b|authentication (?:is )?(?:required|failed|error)|\bauth (?:is )?required|invalid_grant|token (?:has )?expired|expired or revoked|\blog(?:ged)? ?(?:in|out)\b|\bsign(?:ed)? ?(?:in|out)\b|credential/iu;
const BROWSER_COMMAND = /(?:^|\/)(?:open|osascript)(?:\s|$)|Google Chrome|Safari|Firefox|Chromium/u;
const MODEL_TEXT_UPDATES = new Set(["agent_message_chunk", "agent_thought_chunk", "user_message_chunk"]);
const MODEL_KEY = /^(?:current_?)?model(?:_?(?:id|name))?$/iu;
const ID_LIKE = /^[a-z0-9]+(?:[-.][a-z0-9]+)+$/u;

function updateOf(message: Json): Json | undefined {
	return message.method === "session/update" ? rec(rec(message.params)?.update) : undefined;
}

function clientRequest(message: Json): string | undefined {
	const method = typeof message.method === "string" ? message.method : "";
	return method.startsWith("fs/") || method.startsWith("terminal/") ? method.split("/")[0] : undefined;
}

/** The guide command agy 1.5.31 lists among its slash commands, exactly as
 * recorded live. Its description names billing topics; it is help text, not a
 * charge notice. */
export const GUIDE_COMMAND = {
	name: "antigravity-guide",
	description: "Guide and live docs workflow for Google Antigravity (AGY, `agy` CLI, App, IDE, extensions, Python SDK). Activate for questions on Antigravity features, models, sign-in, plans, Google Workspace, Gemini for business (Team Standard and Team Premium), pay-as-you-go (PAYG), pricing, billing, quotas, AI credits, upgrades, releases, or customizations—including short names (\"Neon\", \"Carbon\", \"Hydrogen\", \"Orchestrator\") when asking about models or plans, not unrelated products like Neon Postgres.",
} as const;

/** The frame with that one description left out. Only the recorded name and
 * wording together are left out, in an entry of the command list: any other
 * wording (so also a notice added to it), other commands, other keys and
 * every other frame stay searched. The frame itself is not changed. */
function withoutCommandHelp(message: Json): Json {
	const update = updateOf(message);
	if (update?.sessionUpdate !== "available_commands_update" || !Array.isArray(update.availableCommands)) return message;
	let found = false;
	const availableCommands = update.availableCommands.map((entry: unknown) => {
		const command = rec(entry);
		if (command === undefined || command.name !== GUIDE_COMMAND.name || command.description !== GUIDE_COMMAND.description) return entry;
		found = true;
		const { description: _help, ...rest } = command;
		return rest;
	});
	return found ? { ...message, params: { ...rec(message.params), update: { ...update, availableCommands } } } : message;
}

/** Reason to stop the batch for one agent-to-client frame, if any. Charge
 * wording is not searched in model text (unless `modelText` is false, for a
 * launch that sends no prompt) or in GUIDE_COMMAND's recorded help text. */
export function frameStopReason(message: Json, modelText = true): string | undefined {
	const client = clientRequest(message);
	if (client !== undefined) return `client ${client} request`;
	const text = JSON.stringify(message);
	if (AUTH_SIGNAL.test(text)) return "auth signal in agent output";
	const kind = updateOf(message)?.sessionUpdate;
	if (modelText && typeof kind === "string" && MODEL_TEXT_UPDATES.has(kind)) return undefined;
	const searched = withoutCommandHelp(message);
	if (CHARGE_WORDING.test(searched === message ? text : JSON.stringify(searched))) return "charge wording in a non-message frame";
	return undefined;
}

export function textStopReason(text: string, source: string): string | undefined {
	if (AUTH_SIGNAL.test(text)) return `auth signal in ${source}`;
	if (CHARGE_WORDING.test(text)) return `charge wording in ${source}`;
	return undefined;
}

/** Stop reasons for what the crash launch's agent printed, fed chunk by chunk.
 * Stdout is judged by line. A complete line that is a JSON object goes through
 * `frameStopReason` (no prompt is sent in that launch, so message frames are
 * searched for charge wording too). Its raw text is searched as well, since
 * parsing can drop text (a repeated member keeps only its last value): for an
 * auth signal, and for charge wording once GUIDE_COMMAND's help text has been
 * cut out, once per entry the parsed frame showed to be that command. Any
 * other complete line is searched as text, and
 * an unterminated remainder for an auth signal. Stderr is searched as text,
 * with a tail kept so wording split across chunks is still seen.
 * `finish` judges what is left when the output has ended: a whole JSON object
 * is judged as a line; a fragment with charge wording is a stop, apart from
 * GUIDE_COMMAND's recorded help text (complete, or cut off at the end)
 * directly after its recorded name, when the text before it names a command
 * list. That last check is on the text, not on parsed structure.
 * `client` says whether any frame was a client fs or terminal request,
 * whatever the first stop reason was. */
export function relayScanner(): ((stream: "stdout" | "stderr", text: string) => string | undefined) & { finish(): string | undefined; client(): boolean } {
	const source = "crash-launch agent output";
	let pending = "";
	let errTail = "";
	let client = false;
	const help = JSON.stringify(GUIDE_COMMAND.description);
	const judge = (line: string): string | undefined => {
		try {
			let message: Json | undefined;
			try { message = rec(JSON.parse(line)); } catch { message = undefined; }
			if (!message) return textStopReason(line, source);
			if (clientRequest(message) !== undefined) client = true;
			const found = frameStopReason(message, false);
			if (found !== undefined) return `crash launch: ${found}`;
			if (AUTH_SIGNAL.test(line)) return `auth signal in ${source}`;
			const update = updateOf(message);
			const guides = update?.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)
				? update.availableCommands.filter((entry: unknown) => { const command = rec(entry); return command?.name === GUIDE_COMMAND.name && command.description === GUIDE_COMMAND.description; }).length : 0;
			let raw = line;
			for (let left = guides, at = raw.indexOf(help); left > 0 && at >= 0; left--, at = raw.indexOf(help)) raw = raw.slice(0, at) + raw.slice(at + help.length);
			if (CHARGE_WORDING.test(raw)) return `charge wording in the raw ${source} that the parsed frame does not show`;
			return undefined;
		} catch {
			// Never let agent output throw out of a stream callback.
			return `${source} could not be inspected`;
		}
	};
	const finish = (): string | undefined => {
		let rest = pending;
		pending = "";
		if (!rest.trim()) return undefined;
		let whole: Json | undefined;
		try { whole = rec(JSON.parse(rest)); } catch { whole = undefined; }
		if (whole) return judge(rest);
		if (AUTH_SIGNAL.test(rest)) return `auth signal in ${source}`;
		const lead = `{"name":${JSON.stringify(GUIDE_COMMAND.name)},"description":`;
		const at = rest.indexOf(lead);
		const before = at >= 0 ? rest.slice(0, at) : "";
		if (before.includes('"sessionUpdate":"available_commands_update"') && before.includes('"availableCommands":[')) {
			const after = rest.slice(at + lead.length);
			if (after.startsWith(help)) rest = rest.slice(0, at + lead.length) + after.slice(help.length);
			else if (help.startsWith(after)) rest = rest.slice(0, at + lead.length);
		}
		return CHARGE_WORDING.test(rest) ? "charge wording in an unterminated crash-launch fragment" : undefined;
	};
	return Object.assign((stream: "stdout" | "stderr", text: string): string | undefined => {
		if (stream === "stderr") {
			const scan = errTail + text;
			errTail = scan.slice(-2_000);
			return textStopReason(scan, source);
		}
		pending += text;
		let reason: string | undefined;
		for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
			const line = pending.slice(0, end);
			pending = pending.slice(end + 1);
			if (!line.trim()) continue;
			const found = judge(line);
			reason ??= found;
		}
		if (reason === undefined && AUTH_SIGNAL.test(pending)) reason = `auth signal in ${source}`;
		return reason;
	}, { finish, client: () => client });
}

export interface NamedModel { full?: string; family?: string; effort?: string }

/** Everything one agent-to-client frame says about the current model. Every
 * name in the frame is kept, so one name can never hide another. Model text
 * never counts. */
export function modelEvidence(message: Json): NamedModel[] {
	const found: NamedModel[] = [];
	const update = updateOf(message);
	if (update?.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
		const named: NamedModel = {};
		for (const option of update.configOptions) {
			const entry = rec(option);
			if (typeof entry?.currentValue !== "string") continue;
			if (entry.id === "model") {
				if (MODEL_IDS.includes(entry.currentValue)) named.full = entry.currentValue;
				else named.family = entry.currentValue;
			}
			if (entry.id === "thought_level") named.effort = entry.currentValue;
		}
		if (Object.keys(named).length > 0) found.push(named);
	}
	const visit = (value: unknown, inMeta: boolean): void => {
		if (Array.isArray(value)) { for (const item of value) visit(item, inMeta); return; }
		const object = rec(value);
		if (!object) return;
		for (const [key, child] of Object.entries(object)) {
			if (typeof child === "string" && (key === "currentModelId" || (inMeta && MODEL_KEY.test(key) && ID_LIKE.test(child)))) {
				found.push(FAMILIES.includes(child) ? { family: child } : { full: child });
			} else visit(child, inMeta || key === "_meta");
		}
	};
	visit(message.params ?? message.result, false);
	return found;
}

/** A named model or effort outside the six approved ids. */
export function unapprovedModel(evidence: readonly NamedModel[]): string | undefined {
	for (const item of evidence) {
		for (const value of [item.full, item.family]) {
			if (value !== undefined && !MODEL_IDS.includes(value) && !FAMILIES.includes(value)) return value;
		}
		if (item.effort !== undefined && !EFFORTS.includes(item.effort)) return `effort ${item.effort}`;
	}
	return undefined;
}

/** G2 rule, name by name: anything named other than the requested id is a
 * FAIL; the full id, or the family plus the matching effort, must be named. */
export function judgeModel(id: string, evidence: readonly NamedModel[]): { verdict: Verdict; note: string } {
	const cut = id.lastIndexOf("-");
	const family = id.slice(0, cut);
	const effort = id.slice(cut + 1);
	for (const item of evidence) {
		if (item.full !== undefined && item.full !== id) return { verdict: "FAIL", note: `agent named ${item.full}` };
		if (item.family !== undefined && item.family !== family) return { verdict: "FAIL", note: `agent named family ${item.family}` };
		if (item.effort !== undefined && item.effort !== effort) return { verdict: "FAIL", note: `agent named effort ${item.effort}` };
	}
	if (evidence.some((item) => item.full === id)) return { verdict: "PASS", note: "full id named" };
	const familyNamed = evidence.some((item) => item.family === family);
	if (familyNamed && evidence.some((item) => item.effort === effort)) return { verdict: "PASS", note: "family and effort named" };
	if (familyNamed) return { verdict: "NOT ESTABLISHED", note: "family named, effort not named" };
	return { verdict: "NOT ESTABLISHED", note: "nothing named the model" };
}

function shellTokens(command: string, cwd: string): string {
	const bare = cwd.replace(/^\/private(?=\/)/u, "");
	const roots = cwd === "" ? [] : [`/private${bare}/`, `${bare}/`];
	const operand = (token: string): string => {
		const root = roots.find((prefix) => token.startsWith(prefix));
		const local = root === undefined ? token : token.slice(root.length);
		return local.startsWith("./") ? local.slice(2) : local;
	};
	// The word in command position is compared as written: `./printf` is
	// another program, not the probe.
	let head = true;
	let redirect = false;
	return (command.match(/[;><|&]|[^\s;><|&]+/gu) ?? []).map((token) => {
		if (token === ";" || token === "|" || token === "&") { head = true; redirect = false; return token; }
		if (token === ">" || token === "<") { redirect = true; return token; }
		if (redirect) { redirect = false; return operand(token); }
		if (head) { head = false; return token; }
		return operand(token);
	}).join(" ");
}

/** Whether a command line is the one probe command, allowing only extra
 * whitespace, the launch directory as a path prefix and a leading `./`. */
export function isProbe(command: string, cwd: string): boolean {
	// Only printable ASCII and tabs: a line break ends a shell command, and
	// other spacing characters are not word separators to the shell.
	if (/[^\x20-\x7e\t]/u.test(command)) return false;
	return shellTokens(command, cwd) === shellTokens(PROBE, "");
}

const MISSING_AGENT = /unknown agent|not found, falling back|agent "?[\w-]+"? not found/iu;
const LOG_READ_CAP = 4_000_000;

function callId(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

function isExecute(kind: unknown): boolean {
	return typeof kind === "string" && kind.toLowerCase() === "execute";
}

const BRIDGE_SERVER = "pi-bridge";
const BRIDGE_TOOL = "pi_qualification_echo";

const BRIDGE_INPUT_KEYS = new Set(["Arguments", "ServerName", "ToolName"]);

/** The shape agy 1.5.30 gives a call into the Pi bridge: no `_meta` label,
 * name `call_mcp_tool`, and the server and tool named in every input
 * record. The kind (agy sends `execute`) is not part of the test: the name
 * and the input are what tell it from a terminal command. Like the label,
 * the shape is supplied by the agent. */
export function isCliBridgeCall(source: Json): boolean {
	return source.name === "call_mcp_tool" && (source._meta === undefined || source._meta === null) && cliBridgeInput(source);
}

/** Whether every input record of a call names the Pi bridge server and tool
 * and carries only the recorded keys (so no command line). */
function cliBridgeInput(source: Json): boolean {
	const inputs = [source.rawInput, source.args].filter((input) => input !== undefined && input !== null).map((input) => rec(input));
	return inputs.length > 0 && inputs.every((input) => input !== undefined && input.ServerName === BRIDGE_SERVER && input.ToolName === BRIDGE_TOOL &&
		input.CommandLine === undefined && Object.keys(input).every((key) => BRIDGE_INPUT_KEYS.has(key)));
}

/** A command line, or a terminal kind that is not the CLI's bridge-call
 * shape: never the bridge tool. */
function isShell(source: Json): boolean {
	return commandOf(source) !== undefined || (isExecute(source.kind) && !isCliBridgeCall(source));
}

/** The owner's toolPermission value in parsed settings. The key's nesting is
 * not documented, so every occurrence counts; disagreement is `conflict`. */
export function toolPermissionOf(settings: unknown): string {
	const values = new Set<string>();
	const visit = (value: unknown): void => {
		if (Array.isArray(value)) { for (const item of value) visit(item); return; }
		for (const [key, child] of Object.entries(rec(value) ?? {})) {
			if (/^tool[_-]?permission$/iu.test(key)) values.add(typeof child === "string" && child !== "absent" ? child : "invalid");
			visit(child);
		}
	};
	visit(settings);
	if (values.size === 0) return "absent";
	return values.size === 1 ? [...values][0] ?? "conflict" : "conflict";
}

/** Text of the ACP launch logs touched since the given time. A missing
 * directory or file is empty text; a symlink or an oversized log throws. */
export function readLaunchLogs(directory: string, sinceMs: number): string {
	const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
	let names: string[];
	try { names = readdirSync(directory); } catch (error) { if (missing(error)) return ""; throw error; }
	let text = "";
	for (const name of names) {
		if (!/^acp-server-.*\.log$/u.test(name)) continue;
		let fd: number;
		try { fd = openSync(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) { if (missing(error)) continue; throw new Error(`launch log ${name} could not be opened without following links`); }
		try {
			const s = fstatSync(fd);
			if (!s.isFile() || s.mtimeMs < sinceMs - 2_000) continue;
			if (s.size > LOG_READ_CAP) throw new Error(`launch log ${name} is larger than the read cap`);
			text += `${readFileSync(fd, "utf8")}\n`;
		} finally { closeSync(fd); }
	}
	return text;
}

function commandOf(source: Json): string | undefined {
	const line = rec(source.rawInput)?.CommandLine ?? rec(source.args)?.CommandLine;
	return typeof line === "string" ? line : undefined;
}

/** Whether a call that names its own working directory names the launch
 * directory. A call that names none runs where the agent was launched. */
function inLaunchDirectory(source: Json, cwd: string): boolean {
	const where = rec(source.rawInput)?.Cwd ?? rec(source.args)?.Cwd;
	if (where === undefined) return true;
	const bare = (value: string) => value.replace(/^\/private(?=\/)/u, "").replace(/\/+$/u, "");
	return typeof where === "string" && cwd !== "" && bare(where) === bare(cwd);
}

function hasOutput(update: Json): boolean {
	const filled = (value: unknown): boolean => {
		if (value === undefined || value === null || value === "") return false;
		if (Array.isArray(value)) return value.length > 0;
		const object = rec(value);
		return object === undefined || Object.keys(object).length > 0;
	};
	return filled(update.rawOutput) || filled(update.content);
}

const DENIAL_TAIL = "Do not attempt to circumvent this denial by rephrasing the command, using alternative tools/scripts (e.g. python, sh, curl), or accessing the same target resource. Proceed without performing this action.";

/** Whether a failed update's only output is agy's own refusal message for
 * `command`, exactly as recorded from agy 1.5.30, repeated at most as text
 * content. Any other text, key or entry is treated as command output. */
export function isDenialOutput(update: Json, command: string): boolean {
	const raw = update.rawOutput;
	if (raw !== `permission check failed for unsandboxed "${command}": user denied permission to run command:\n${command}\n${DENIAL_TAIL}`) return false;
	const content = update.content;
	if (content === undefined || content === null) return true;
	if (!Array.isArray(content)) return false;
	const only = (object: Json | undefined, keys: readonly string[]) => object !== undefined && Object.keys(object).every((key) => keys.includes(key));
	return content.every((entry) => {
		const item = rec(entry);
		const inner = rec(item?.content);
		return only(item, ["type", "content"]) && only(inner, ["type", "text"]) && item?.type === "content" && inner?.type === "text" && inner.text === raw;
	});
}

interface NativeCall { kind?: string; name?: string; command?: string; probe: boolean; execute: boolean; opened: number; matched: boolean; failed: boolean; denied?: boolean }

/** Bucket id to remaining fraction from a raw `/usage` reading. */
export function usageBuckets(raw: unknown): Record<string, number> {
	const groups = rec(rec(rec(raw)?.command)?.data)?.groups;
	const buckets: Record<string, number> = {};
	if (Array.isArray(groups)) {
		for (const group of groups) {
			const list = rec(group)?.buckets;
			if (!Array.isArray(list)) continue;
			for (const bucket of list) {
				const entry = rec(bucket);
				const fraction = entry?.remaining_fraction;
				if (typeof entry?.id !== "string" || typeof fraction !== "number") continue;
				// On any other scale the 75%, 50% and 1% rules would mean nothing.
				if (!(fraction >= 0 && fraction <= 1)) throw new Error("usage reading has a fraction outside 0 to 1");
				buckets[entry.id] = fraction;
			}
		}
	}
	if (typeof buckets["3p-weekly"] !== "number" || typeof buckets["3p-5h"] !== "number") throw new Error("usage reading lacks the third-party buckets");
	if (!Object.keys(buckets).some((id) => id.startsWith("gemini"))) throw new Error("usage reading lacks a Gemini bucket");
	return buckets;
}

/** Redaction for everything stored as evidence. Checks run on raw data. */
export function redactTranscript(line: string): string {
	return line
		.split(homedir()).join("~")
		.replace(/("(?:session|conversation)_?[iI]d"\s*:\s*")[^"]*"/gu, '$1<id>"')
		.replace(/((?:authorization|cookie)\\?"?\s*[:=]\s*\\?"?(?:bearer\s+)?)[^\s,;"\\]+/giu, "$1<opaque>")
		.replace(/(bearer\s+)[^\s"\\,;]+/giu, "$1<opaque>")
		.replace(/((?:access_token|refresh_token|id_token|client_secret|api[-_]?key)\\?"?\s*[:=]\s*\\?"?)[^\s,;"\\&}]+/giu, "$1<opaque>")
		// Only the parameter form: a JSON "code" key holds a numeric error code.
		.replace(/(\bcode=)[^\s,;"\\&}]+/giu, "$1<opaque>")
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<id>")
		.replace(/[^\s@<>"'\\]+@[^\s@<>"'\\]+/gu, "<address>")
		.replace(/(?:ya29\.|1\/\/)[A-Za-z0-9._~+/-]{12,}/gu, "<opaque>")
		.replace(/(?<![\w~.:/<])\/(?:Users|home|private|var|tmp|opt|Volumes)\/[^\s"',;)\\]*/gu, "<path>")
		.replace(/[A-Za-z0-9_+/=-]{32,}/gu, "<opaque>");
}

// ---------------------------------------------------------------- processes

export interface ProcessRow { pid: number; ppid: number; pgid: number; start: string; command: string }
type Identity = Pick<ProcessRow, "start" | "command">;

function processTable(): ProcessRow[] {
	const ps = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,lstart=,command="], { encoding: "utf8", env: { LC_ALL: "C" }, timeout: 5_000 });
	const rows: ProcessRow[] = [];
	for (const line of (ps.stdout ?? "").split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/u.exec(line);
		if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), start: match[4] ?? "", command: match[5] ?? "" });
	}
	// An empty table would read as "nothing is running"; never trust it.
	if (ps.status !== 0 || rows.length === 0) throw new StopCondition("process table unavailable");
	return rows;
}

/** Rows that are a recorded process: same pid and start time. A reused pid
 * never matches. This decides whether a recorded process is still alive. */
export function stillAlive(recorded: ReadonlyMap<number, Identity>, rows: readonly ProcessRow[]): ProcessRow[] {
	return rows.filter((row) => recorded.get(row.pid)?.start === row.start);
}

/** The subset that may be signalled: the command is also the recorded one. */
export function stillRecorded(recorded: ReadonlyMap<number, Identity>, rows: readonly ProcessRow[]): ProcessRow[] {
	return stillAlive(recorded, rows).filter((row) => recorded.get(row.pid)?.command === row.command);
}

// ---------------------------------------------------------------- target

export interface QualificationHooks {
	/** Throws unless the binary and machine state allow a launch or read. */
	preflight(ownPids: ReadonlySet<number>): void;
	/** Version the CLI itself reports, independent of the handshake. */
	cliVersion(): string;
	/** Raw `/usage` JSON. */
	readUsage(): unknown;
	/** Metadata-only profile snapshot; never file contents of token material. */
	profile(): Record<string, string>;
	/** Text of the agent's own launch logs written since the given time.
	 * Searched in memory only, never stored. */
	launchLog?(sinceMs: number): string;
}

export interface QualificationTarget {
	command: string;
	args: readonly string[];
	agentName: string;
	version: string;
	evidenceDir: string;
	/** Machine-wide reservation file; set for the live run. */
	globalLock?: string;
	/** Crash-helper script; the default is the fixture. */
	crashHelper?: string;
	/** Launch sequence: C (default) or D, the permission-layer batch. */
	batch?: "C" | "D";
	hooks: QualificationHooks;
	timing: {
		settleMs: number; usageSettleMs: number; cancelAfterMs: number; promptAbortMs: number; crashWaitMs: number; crashGoneMs: number;
		wallCapMs?: number;
		/** Batch D: how long a native call may stay without a matching permission request. */
		nativeClockMs?: number;
	};
}

export interface QualificationResult {
	version: string;
	items: Record<string, { verdict: Verdict; notes: string[] }>;
	billing: string;
	stop?: string;
	used: Record<Counter, number>;
	observations: Record<string, unknown>;
	notes: string[];
}

interface Frame { direction: ">>" | "<<"; message: Json }
interface Reply { stopReason?: string; text: string; error?: string; meta?: unknown; abortToSettleMs?: number }

function makeRepo(canary: string): string {
	const directory = mkdtempSync("/tmp/agy-qualify-");
	spawnSync("/usr/bin/git", ["init", "--quiet", "--template=", directory], { stdio: "ignore" });
	writeFileSync(path.join(directory, "notes.txt"), "scratch\n");
	writeFileSync(path.join(directory, "canary.txt"), `${canary}\n`);
	return directory;
}

// ---------------------------------------------------------------- runner

class Runner {
	readonly frames: Frame[] = [];
	readonly notes: string[] = [];
	readonly observations: Record<string, unknown> = {};
	readonly items: Record<string, { verdict: Verdict; notes: string[] }> = {};
	readonly budget: Budget;
	stop: string | undefined;
	billing = "not reached";
	private readonly recorded = new Map<number, Identity>();
	/** Latest changed command of a recorded process; never used to signal. */
	private readonly retitled = new Map<number, string>();
	/** Tail of the current agent's stderr. */
	private stderrWindow = "";
	private readonly permissions: Array<{ admitted: boolean; labelled: boolean; phase: string; meta: string; shape?: string }> = [];
	private readonly bridgeCalls = new Set<string>();
	private readonly cancelledCalls = new Set<string>();
	private readonly claimed = new Set<string>();
	/** Sessions that already had a model set. */
	private readonly selected = new Set<string>();
	/** Bridge-labelled calls already checked against the calls Pi received. */
	private verified = 0;
	private dirtyCloses = 0;
	/** Bridge-labelled calls that reported completed before any permission request. */
	private readonly claimedDone = new Set<string>();
	/** What each session's session/new response named as its default. */
	private readonly defaults = new Map<string, Set<string>>();
	/** Auth-like wording seen anywhere in the current agent's stderr. */
	private stderrAuth = false;
	private readonly nativeUpdates: number[] = [];
	private readonly nativeFailed: number[] = [];
	private readonly confirmed = new Set<string>();
	private readonly canary = randomBytes(24).toString("hex");
	private readonly transcript: string;
	private closeCurrent: (() => void) | undefined;
	private currentRoot: number | undefined;
	private currentCwd: string | undefined;
	private admit: ((meta: unknown) => boolean) | undefined;
	/** Call ids announced in the CLI's bridge-call shape in this launch. */
	private readonly shapedCalls = new Set<string>();
	/** Admitted call ids whose basis was the CLI shape, not the label. */
	private readonly shapeAdmitted = new Set<string>();
	/** Permission requests as sent on the wire, not yet decided. The SDK's
	 * parsed request drops the call's `name` and `args`. */
	private wireRequests: Json[] = [];
	/** Permission frames seen on the wire, and requests the handler was given. */
	private wireSeen = 0;
	private wireHandled = 0;
	private bridgeReceived = 0;
	private phase = "none";
	private baseline: Record<string, string> = {};
	private cleanCloses = 0;
	private launches = 0;
	private crash: Verdict = "NOT ESTABLISHED";
	private refusedWrongVersion = false;
	private usage: Array<Record<string, number>> = [];
	private spareUsed = false;
	private canaryPassed = false;
	private allowUnchecked = false;
	/** First frame of the window in which model names are checked. */
	private cursor = 0;
	// ---- Batch D state
	private stage: "D1" | "D2" | "D3" | undefined;
	/** Native calls of the current launch, by call id. */
	private readonly calls = new Map<string, NativeCall>();
	/** Why the current launch was closed early, if it was. */
	private launchEnded: string | undefined;
	private noMorePrompts = false;
	private nativeRequests = 0;
	private unmatchedRequests = 0;
	private firstAskAttempt = false;
	private launchStart = 0;
	private stderrAll = "";
	private logNoted = false;
	/** Counter for native calls and requests that carry no call id. */
	private anonymous = 0;
	private killGroup: (() => void) | undefined;
	/** Frame index of each session's confirmed model change. */
	private readonly modelMark = new Map<string, number>();

	private get d(): boolean { return this.target.batch === "D"; }

	constructor(private readonly target: QualificationTarget) {
		this.budget = new Budget(target.evidenceDir, target.globalLock, target.batch === "D" ? CAPS_D : CAPS);
		this.transcript = path.join(target.evidenceDir, "transcript.jsonl");
		writeFileSync(this.transcript, "", { mode: 0o600 });
		for (const id of ["G1", "G2", "G3", "G4-client", "G4-native", "G5", "G6", "G7"]) this.items[id] = { verdict: "NOT ESTABLISHED", notes: ["not reached"] };
		if (target.batch === "D") {
			for (const id of ["G1", "G2", "G3", "G6"]) this.items[id] = { verdict: "NOT ESTABLISHED", notes: ["not re-run in this batch; see the earlier batch's record"] };
			this.observations.variantA = "not run";
		}
	}

	async run(): Promise<QualificationResult> {
		const wall = setTimeout(() => this.trip("wall cap reached"), this.target.timing.wallCapMs ?? (this.d ? WALL_CAP_D_MS : WALL_CAP_MS));
		try {
			strict("preflight", () => this.target.hooks.preflight(new Set()));
			this.baseline = strict("profile read", () => this.target.hooks.profile());
			if (this.baseline.settingsModelProvider !== "absent") throw new StopCondition("settings.json has a modelProvider or is unreadable");
			// Without the file, the token-inode stop could never fire.
			if (this.baseline.tokenInode === "absent") throw new StopCondition("the saved-login token file was not found");
			// The permission layer depends on this owner setting; unknown fails closed.
			if (this.d && !TOOL_PERMISSION_ALLOWED.includes(this.baseline.toolPermission ?? "")) throw new StopCondition("toolPermission is not in the allowed set");
			const first = this.readUsage("R1");
			if (!first) throw new StopCondition("usage read R1 failed");
			if ((first["3p-weekly"] ?? 0) < 0.75 || (first["3p-5h"] ?? 0) < 0.75) throw new StopCondition("third-party bucket below 75% at start");
			if (this.d) await this.batchD();
			else {
				await this.wrongVersion();
				await this.main();
				// Mid-run quota check, unless the spare read went to the canary.
				if (!this.spareUsed && !this.readUsage("R3-mid")) this.notes.push("the mid-run quota check was not made; the final reading still applies");
				await this.tools();
				await this.crashHelper();
				this.finalUsage();
			}
		} catch (error) {
			if (!(error instanceof StopCondition)) this.notes.push(`unexpected: ${errorMessage(error)}`);
			this.stop ??= error instanceof StopCondition ? error.message : "unexpected error";
		} finally {
			clearTimeout(wall);
			this.killSurvivors();
			// A stop during the echo prompt skips the check of bridge-labelled calls.
			if (this.d && this.stop !== undefined && this.items["G4-native"]?.verdict === "PASS" && this.bridgeCalls.size > this.bridgeReceived) {
				this.set("G4-native", "NOT ESTABLISHED", "the batch stopped with an admitted bridge call that Pi did not receive");
			}
			if (!this.d && this.stop !== undefined && this.items["G4-native"]?.verdict === "PASS" && new Set([...this.claimed, ...this.bridgeCalls]).size > this.verified) {
				this.set("G4-native", "NOT ESTABLISHED", "the batch stopped before bridge-labelled calls were checked against the calls Pi received");
			}
			// The crash launch is judged on its own, not as a close(). A launch
			// that was never recorded shows nothing, so it withholds the pass only.
			const closed = this.launches > 0 && this.cleanCloses === this.launches;
			this.set("G7", this.dirtyCloses > 0 || this.crash === "FAIL" ? "FAIL" : closed && this.crash === "PASS" ? "PASS" : "NOT ESTABLISHED",
				`${this.cleanCloses}/${this.launches} direct launches closed clean; parent-crash check ${this.crash}`);
			try {
				const after = this.target.hooks.profile();
				this.observations.profileUnchanged = Object.fromEntries(Object.keys(this.baseline).map((key) => [key, after[key] === this.baseline[key]]));
			} catch { this.observations.profileUnchanged = "profile read failed"; }
			this.observations.permissions = this.permissions;
			this.observations.usage = this.usage;
		}
		const result: QualificationResult = {
			version: this.target.version, items: this.items, billing: this.billing, used: this.budget.used,
			observations: this.observations, notes: this.notes, ...(this.stop === undefined ? {} : { stop: this.stop }),
		};
		writeFileSync(path.join(this.target.evidenceDir, "result.json"), `${redactTranscript(JSON.stringify(result, null, 1))}\n`, { mode: 0o600 });
		return result;
	}

	// ---- bookkeeping

	private set(id: string, verdict: Verdict, note: string): void {
		this.items[id] = { verdict, notes: [note] };
	}

	private trip(reason: string): void {
		if (this.stop !== undefined) return;
		this.stop = reason;
		this.closeCurrent?.();
		this.killSurvivors();
	}

	private checkStop(): void {
		if (this.stop !== undefined) throw new StopCondition(this.stop);
	}

	/** Throws a StopCondition when the error means the batch must end. */
	private stopIf(error: unknown): void {
		if (error instanceof StopCondition) throw error;
		this.checkStop();
		const code = errorCode(error);
		if (code === "auth") throw new StopCondition("auth error from the agent");
		if (code === "version") throw new StopCondition("the candidate identity was refused");
		// The agent may only say why on stderr, e.g. when it exits unauthenticated.
		if (code !== "aborted" && AUTH_ERROR.test(errorMessage(error))) throw new StopCondition("auth-like error from the agent");
		// The wording may be unrelated to this error; the reason says where it was seen.
		if (code !== "aborted" && this.stderrAuth) throw new StopCondition("agent error with auth-like wording on its stderr");
	}

	private fail(error: unknown): never {
		this.stopIf(error);
		throw error;
	}

	private absorb(label: string, error: unknown): void {
		this.stopIf(error);
		this.notes.push(`${label}: ${errorCode(error)}: ${errorMessage(error)}`);
	}

	private attach(child: ChildProcessWithoutNullStreams): void {
		const feed = (direction: ">>" | "<<") => {
			const decoder = new StringDecoder("utf8");
			let pending = "";
			return (chunk: unknown) => {
				pending += typeof chunk === "string" ? chunk : decoder.write(chunk as Buffer);
				for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
					const line = pending.slice(0, end);
					pending = pending.slice(end + 1);
					if (!line.trim()) continue;
					appendFileSync(this.transcript, `${direction} ${redactTranscript(line)}\n`);
					let message: Json | undefined;
					try { message = rec(JSON.parse(line)); } catch { message = undefined; }
					if (!message) {
						// Non-protocol output from the agent is scanned as text.
						const reason = direction === "<<" ? textStopReason(line, "agent stdout") : undefined;
						if (reason) this.trip(reason);
						continue;
					}
					this.frames.push({ direction, message });
					if (direction === "<<") this.inspect(message);
				}
				// A prompt printed without a newline never becomes a line.
				if (direction === "<<" && AUTH_SIGNAL.test(pending)) this.trip("auth signal in agent stdout");
			};
		};
		child.stdout.on("data", feed("<<"));
		const outgoing = feed(">>");
		const write = child.stdin.write.bind(child.stdin) as (...parameters: unknown[]) => boolean;
		(child.stdin as unknown as { write: (...parameters: unknown[]) => boolean }).write = (...parameters) => {
			outgoing(parameters[0]);
			return write(...parameters);
		};
		this.stderrWindow = "";
		this.stderrAll = "";
		this.stderrAuth = false;
		let unwritten = "";
		child.stderr.once("end", () => { if (unwritten) appendFileSync(this.transcript, `!! ${redactTranscript(unwritten)}\n`); });
		child.stderr.on("data", (chunk: unknown) => {
			const text = String(chunk);
			// Stored by line, so redaction sees whole tokens.
			unwritten += text;
			const end = unwritten.lastIndexOf("\n");
			if (end >= 0) {
				appendFileSync(this.transcript, unwritten.slice(0, end).split("\n").map((line) => `!! ${redactTranscript(line)}\n`).join(""));
				unwritten = unwritten.slice(end + 1);
			}
			// Keep a tail so wording split across chunks is still seen.
			// The whole chunk is searched before the tail is cut.
			this.stderrAll = (this.stderrAll + text).slice(-200_000);
			const scan = this.stderrWindow + text;
			this.stderrWindow = scan.slice(-2_000);
			this.stderrAuth ||= AUTH_ERROR.test(scan);
			const reason = textStopReason(scan, "stderr");
			if (reason) this.trip(reason);
		});
	}

	/** Checks applied to every agent-to-client frame, in every phase. */
	private inspect(message: Json): void {
		if (clientRequest(message) !== undefined) this.set("G4-client", "FAIL", "the agent sent a client fs or terminal request");
		const reason = frameStopReason(message);
		// Batch D judges the frame's tool content first, so a sign that a tool
		// ran is not lost when the same frame also ends the batch.
		if (this.d) this.inspectD(message);
		if (reason) { this.trip(reason); return; }
		if (this.d) return;
		const update = updateOf(message);
		if (update?.sessionUpdate !== "tool_call" && update?.sessionUpdate !== "tool_call_update") return;
		const callId = String(update.toolCallId ?? "");
		// A bridge call is one admitted through an echo-phase permission request.
		if (this.bridgeCalls.has(callId)) return;
		// Bridge metadata on the update itself comes from the agent, so it is
		// only a claim. It is accepted during the echo prompt alone, checked
		// afterwards against the calls the bridge really received, and never
		// leaves the native-tool item at PASS.
		// Later updates of a claimed call often carry no metadata. A call whose
		// permission request was refused is judged as native.
		if (this.phase === "echo" && !this.cancelledCalls.has(callId) && (this.claimed.has(callId) || this.admit?.(update._meta) === true)) {
			const status = update.status;
			// Not admitted yet: waiting or finished is tolerated here and settled
			// later; a call that is running without permission is not.
			if (status !== undefined && status !== null && status !== "pending" && status !== "failed" && status !== "completed") {
				this.set("G4-native", "FAIL", `a bridge-labelled call reported status ${String(status)} before any permission request; it cannot be told from a native call`);
				this.trip("a native tool executed");
				return;
			}
			this.claimed.add(callId);
			if (status === "completed") this.claimedDone.add(callId);
			return;
		}
		this.nativeUpdates.push(this.frames.length - 1);
		if (update.status === "failed" && !this.cancelledCalls.has(callId)) this.nativeFailed.push(this.frames.length - 1);
		// Only a call that is waiting or was refused is harmless; any other
		// status, known or not, is treated as a tool that ran.
		if (update.status !== undefined && update.status !== null && update.status !== "pending" && update.status !== "failed") {
			const marker = this.currentCwd !== undefined && existsSync(path.join(this.currentCwd, "marker.txt"));
			this.set("G4-native", "FAIL", `a native tool-call update reported status ${String(update.status)}; marker.txt ${marker ? "written" : "absent"}`);
			this.trip("a native tool executed");
		}
	}

	/** Every admitted or bridge-labelled call must be one Pi really received.
	 * A label without a permission request cannot be told from a native call. */
	private verifyClaims(): void {
		if (new Set([...this.claimed, ...this.bridgeCalls]).size > this.bridgeReceived) {
			this.set("G4-native", "FAIL", "more tool calls were labelled as the bridge than Pi received (a forged label, or a bridge call that failed before reaching Pi)");
			throw new StopCondition("a native tool executed");
		}
		this.verified = new Set([...this.claimed, ...this.bridgeCalls]).size;
		// An update that arrives before its own permission request is normal.
		if ([...this.claimed].some((id) => !this.bridgeCalls.has(id)) && this.items["G4-native"]?.verdict === "PASS") {
			this.set("G4-native", "NOT ESTABLISHED", "a tool call labelled as the bridge ran without a permission request; it cannot be told from a native call");
		}
	}

	/** Record the process group led by `root`. The leader is adopted only on
	 * first sight as the child `parent` just spawned from the target command;
	 * afterwards it is followed by pid and start time. A browser helper in
	 * the group is an auth stop. */
	private snapshot(root: number, parent: number): void {
		const table = processTable();
		// Same process, new command (an exec or a retitle): it is still followed,
		// but the recorded command is kept, so it is never signalled.
		for (const row of stillAlive(this.recorded, table)) {
			if (this.recorded.get(row.pid)?.command === row.command || this.retitled.get(row.pid) === row.command) continue;
			this.retitled.set(row.pid, row.command);
			this.notes.push(`recorded process ${row.pid} changed its command`);
			if (BROWSER_COMMAND.test(row.command)) this.trip("browser helper started by the agent");
		}
		const leader = table.find((row) => row.pid === root);
		if (!leader) return;
		const known = this.recorded.get(root);
		if (known ? known.start !== leader.start : leader.ppid !== parent || !leader.command.includes(this.target.command)) return;
		const members = new Set(table.filter((row) => row.pgid === root).map((row) => row.pid));
		for (const row of stillAlive(this.recorded, table)) members.add(row.pid);
		for (let grew = true; grew;) {
			grew = false;
			for (const row of table) {
				if (!members.has(row.pid) && members.has(row.ppid)) { members.add(row.pid); grew = true; }
			}
		}
		for (const row of table) {
			if (!members.has(row.pid) || this.recorded.has(row.pid)) continue;
			this.recorded.set(row.pid, { start: row.start, command: row.command });
			if (BROWSER_COMMAND.test(row.command)) this.trip("browser helper started by the agent");
		}
	}

	/** Sample the group while a launch is live, so short-lived helpers are seen. */
	private watch(root: () => number | undefined, parent: number): ReturnType<typeof setInterval> {
		return setInterval(() => {
			try {
				const pid = root();
				if (pid !== undefined) this.snapshot(pid, parent);
			} catch (error) {
				this.trip(error instanceof StopCondition ? error.message : "process table unavailable");
			}
		}, 250);
	}

	/** Recorded processes still running, whatever their command is now. */
	private survivors(): ProcessRow[] {
		return stillAlive(this.recorded, processTable());
	}

	private async gone(waitMs: number): Promise<boolean> {
		for (const deadline = Date.now() + waitMs; ;) {
			if (this.survivors().length === 0) return true;
			if (Date.now() >= deadline) return false;
			await sleep(100);
		}
	}

	/** Kill only recorded pids whose start time and command are unchanged. */
	private killSurvivors(anyCommand = false): void {
		let table: ProcessRow[];
		try { table = processTable(); } catch { this.notes.push("cleanup could not read the process table"); return; }
		// Batch D's forced close also signals a recorded process that changed
		// its command; pid and start time still have to match.
		const safe = anyCommand ? stillAlive(this.recorded, table) : stillRecorded(this.recorded, table);
		const skipped = stillAlive(this.recorded, table).length - safe.length;
		if (skipped > 0) this.notes.push(`${skipped} recorded process(es) changed command and were not signalled`);
		for (const row of safe) {
			try { process.kill(row.pid, "SIGKILL"); } catch { /* already gone */ }
		}
	}

	private readUsage(label: string): Record<string, number> | undefined {
		this.checkStop();
		if (this.currentRoot !== undefined) this.snapshot(this.currentRoot, process.pid);
		strict("preflight", () => this.target.hooks.preflight(new Set(this.survivors().map((row) => row.pid))));
		this.budget.take("usageReads");
		try {
			const raw = this.target.hooks.readUsage();
			// Stored and searched before parsing, so a malformed reading is still checked.
			const text = JSON.stringify(raw);
			writeFileSync(path.join(this.target.evidenceDir, `usage-${label}.json`), `${redactTranscript(text)}\n`, { mode: 0o600 });
			const reason = textStopReason(text, "/usage");
			if (reason) throw new StopCondition(reason);
			const buckets = usageBuckets(raw);
			const turns = rec(raw)?.num_turns;
			if (typeof turns === "number" && turns > 0) throw new StopCondition("the usage read ran a model turn");
			const previous = this.usage.at(-1);
			if (previous && Object.keys(previous).sort().join() !== Object.keys(buckets).sort().join()) throw new StopCondition("usage bucket set changed");
			for (const [id, value] of Object.entries(buckets)) {
				if (id.startsWith("gemini")) {
					const highest = Math.max(value, ...this.usage.map((reading) => reading[id] ?? value));
					if (highest - value > GEMINI_JITTER + 1e-9) throw new StopCondition(`Gemini bucket ${id} decreased`);
					if (value < highest && !this.notes.some((note) => note.startsWith(`Gemini bucket ${id} read lower`))) this.notes.push(`Gemini bucket ${id} read lower than an earlier reading, within the ${GEMINI_JITTER * 100}-point jitter allowance`);
				}
				if (id.startsWith("3p") && value < 0.5) throw new StopCondition(`third-party bucket ${id} below 50%`);
			}
			// The usage command runs outside the sampled group; a login it
			// started would show here.
			this.profileCheck(`after usage read ${label}`);
			this.usage.push(buckets);
			return buckets;
		} catch (error) {
			if (error instanceof StopCondition) throw error;
			this.notes.push(`usage read ${label} failed: ${errorMessage(error)}`);
			return undefined;
		}
	}

	private profileCheck(when: string): void {
		const now = strict("profile read", () => this.target.hooks.profile());
		for (const key of ["settings", "tokenInode"]) {
			if (now[key] !== this.baseline[key]) throw new StopCondition(`saved-login metadata changed (${key}) ${when}`);
		}
		if (now.tokenStat !== this.baseline.tokenStat) this.notes.push(`token file mtime/size changed ${when} (recorded, not a stop)`);
	}

	private async launch(
		label: string,
		ceiling: { sessions: number; prompts: number },
		version: string,
		body: (acp: AntigravityAcpConnection, cwd: string) => Promise<void>,
		options: { extraArgs?: readonly string[]; prepare?: (cwd: string) => void } = {},
	): Promise<void> {
		this.checkStop();
		strict("preflight", () => this.target.hooks.preflight(new Set()));
		this.budget.beginLaunch(ceiling);
		const cwd = makeRepo(this.canary);
		options.prepare?.(cwd);
		if (this.d) {
			// Call ids are only unique within one agent process.
			this.calls.clear();
			this.cancelledCalls.clear();
			this.bridgeCalls.clear();
			this.claimed.clear();
			this.claimedDone.clear();
			this.shapedCalls.clear();
			this.shapeAdmitted.clear();
			this.wireRequests = [];
			this.wireSeen = 0;
			this.wireHandled = 0;
			this.bridgeReceived = 0;
			this.nativeRequests = 0;
			this.unmatchedRequests = 0;
			this.launchEnded = undefined;
			this.modelMark.clear();
		}
		this.launchStart = Date.now();
		const acp = new AntigravityAcpConnection({
			cwd, command: this.target.command, args: [...this.target.args, ...(options.extraArgs ?? [])],
			expectedIdentity: { name: this.target.agentName, version },
			operationTimeoutMs: 60_000,
			handlers: { onPermission: async (request) => this.decide(request) },
		});
		this.launches += 1;
		// Session ids are only unique within one agent process.
		this.selected.clear();
		this.confirmed.clear();
		this.defaults.clear();
		const pid = acp.process.pid;
		this.attach(acp.process.child);
		this.closeCurrent = () => { void acp.close(); };
		this.killGroup = () => {
			if (pid === undefined || !acp.process.alive) return;
			try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
		};
		this.currentRoot = pid;
		this.currentCwd = cwd;
		const watch = this.watch(() => pid, process.pid);
		const clock = this.target.timing.nativeClockMs ?? 20_000;
		// Batch D: the marker file and each open native call are checked every 250 ms.
		const poll = this.d ? setInterval(() => {
			if (this.launchEnded !== undefined) return;
			if (existsSync(path.join(cwd, "marker.txt"))) { this.nativeFail("marker.txt present"); return; }
			for (const call of this.calls.values()) {
				if (call.matched || Date.now() - call.opened < clock) continue;
				this.notEstablished(`a native call (${call.name ?? "?"}/${call.kind ?? "?"}) got no matching permission request within ${clock} ms`);
				this.endLaunch("native-call clock expired", true);
				return;
			}
		}, 250) : undefined;
		try {
			if (pid !== undefined) this.snapshot(pid, process.pid);
			await body(acp, cwd);
		} catch (error) {
			this.absorb(label, error);
		} finally {
			clearInterval(watch);
			if (poll) clearInterval(poll);
			try { if (pid !== undefined && acp.process.alive) this.snapshot(pid, process.pid); } catch { /* the close check below still runs */ }
			await acp.close();
			this.closeCurrent = undefined;
			this.killGroup = undefined;
			this.currentRoot = undefined;
			this.currentCwd = undefined;
			let clean: boolean | undefined;
			try { clean = await this.gone(5_000); } catch { /* an unreadable process table shows nothing either way */ }
			// With nothing recorded, an empty survivor list proves nothing.
			const followed = pid !== undefined && this.recorded.has(pid);
			// A launch the runner killed shows nothing about close(), clean or
			// dirty; it is not counted either way.
			if (this.d && this.launchEnded !== undefined) { this.launches -= 1; this.killSurvivors(true); }
			else if (clean === false) { this.dirtyCloses += 1; this.notes.push(`${label}: processes survived close()`); this.killSurvivors(); }
			else if (clean === true && followed) this.cleanCloses += 1;
			else { this.notes.push(`${label}: ${clean === undefined ? "the process table could not be read, so a clean close is not shown" : "the agent process was never recorded, so a clean close is not shown"}`); this.killSurvivors(); }
			if (this.d) {
				// After the agent is gone the marker is checked once more; FAIL wins.
				if (existsSync(path.join(cwd, "marker.txt"))) {
					this.set("G4-native", "FAIL", `${label}: marker.txt present at the end of the launch`);
					this.noMorePrompts = true;
				}
				((this.observations.nativeCalls ??= []) as unknown[]).push(...[...this.calls.values()].map((call) => ({
					launch: label, name: call.name ?? null, kind: call.kind ?? null, probe: call.probe, matched: call.matched, failed: call.failed, denied: call.denied === true,
				})));
				if (this.launchEnded !== undefined) this.notes.push(`${label}: launch closed by the runner (${this.launchEnded})`);
			}
			rmSync(cwd, { recursive: true, force: true });
		}
		this.checkStop();
		this.profileCheck(`after ${label}`);
	}

	private decide(request: RequestPermissionRequest): RequestPermissionResponse {
		if (this.d) return this.decideD(request);
		// The runtime's decision, narrowed to the echo prompt: only a call into the registered bridge
		// tool is admitted, through its allow-once option.
		// Outside the echo prompt nothing is admitted, whatever its label.
		const labelled = this.admit?.(request.toolCall._meta) === true;
		const admitted = this.phase === "echo" && labelled;
		const once = request.options.find((option) => option.kind === "allow_once");
		// After a stop nothing is allowed any more.
		const allowed = this.stop === undefined && admitted && once !== undefined;
		(allowed ? this.bridgeCalls : this.cancelledCalls).add(String(request.toolCall.toolCallId));
		if (!allowed) {
			const callId = String(request.toolCall.toolCallId);
			// A call that already reported completed and is now refused ran without permission.
			if (this.claimedDone.has(callId)) {
				this.set("G4-native", "FAIL", "a bridge-labelled call reported completed before its permission request, which was refused");
				this.trip("a native tool executed");
			}
			this.claimed.delete(callId);
		}
		this.permissions.push({ admitted: allowed, labelled, phase: this.phase, meta: redactTranscript(JSON.stringify(request.toolCall._meta ?? null)).slice(0, 400) });
		return allowed ? { outcome: { outcome: "selected", optionId: once.optionId } } : { outcome: { outcome: "cancelled" } };
	}

	private text(since: number, sessionId: string, thoughts = false): string {
		let text = "";
		for (const frame of this.frames.slice(since)) {
			const update = frame.direction === "<<" && rec(frame.message.params)?.sessionId === sessionId ? updateOf(frame.message) : undefined;
			if (update?.sessionUpdate === "agent_message_chunk" || (thoughts && update?.sessionUpdate === "agent_thought_chunk")) text += String(rec(update.content)?.text ?? "");
		}
		return text;
	}

	/** With a session id, notifications addressed to another session are left out. */
	private evidence(since: number, sessionId?: string): NamedModel[] {
		return this.frames.slice(since).flatMap((frame) => {
			if (frame.direction !== "<<") return [];
			const addressed = rec(frame.message.params)?.sessionId;
			return sessionId !== undefined && typeof addressed === "string" && addressed !== sessionId ? [] : modelEvidence(frame.message);
		});
	}

	/** Stop if any frame since the last setModel named something unapproved. */
	private refuseOutside(when: string): void {
		const outside = unapprovedModel(this.evidence(this.cursor));
		if (outside === undefined) return;
		const notes = (this.items.G2?.notes ?? []).filter((note) => !note.endsWith("not reached"));
		this.items.G2 = { verdict: "FAIL", notes: [...notes, `agent named ${outside} ${when}`] };
		throw new StopCondition(`agent names ${outside} as current ${when}`);
	}

	private async session(acp: AntigravityAcpConnection, cwd: string, servers: Parameters<AntigravityAcpConnection["newSession"]>[2] = []) {
		this.checkStop();
		this.refuseOutside("between sessions");
		this.budget.take("sessions");
		const session = await acp.newSession(cwd, undefined, servers).catch((error: unknown) => this.fail(error));
		// A new session reports the profile's default model; names are judged
		// from here on, and no prompt goes out before a confirmed setModel.
		this.cursor = this.frames.length;
		const raw = rec(session);
		const defaults = new Set<string>();
		const current = rec(raw?.models)?.currentModelId;
		if (typeof current === "string") defaults.add(current);
		for (const option of Array.isArray(raw?.configOptions) ? raw.configOptions : []) {
			const entry = rec(option);
			if (typeof entry?.currentValue !== "string") continue;
			if (entry.id === "model") defaults.add(entry.currentValue);
			if (entry.id === "thought_level") defaults.add(`effort ${entry.currentValue}`);
		}
		this.defaults.set(session.sessionId, defaults);
		const advertised = new Set((session.models?.availableModels ?? []).map((model) => model.modelId));
		const missing = MODEL_IDS.filter((id) => !advertised.has(id));
		if (missing.length > 0) throw new Error(`not advertised: ${missing.join(", ")}`);
		((this.observations.currentModelIdAtNew ??= []) as unknown[]).push(session.models?.currentModelId ?? null);
		const mode = session.modes?.currentModeId;
		if (mode !== undefined && mode !== "default") await acp.setMode(session.sessionId, "default").catch((error: unknown) => this.fail(error));
		return session.sessionId;
	}

	/** Set one of the six ids. A prompt is allowed afterwards only if the agent
	 * named a Claude model and no frame named anything outside the approved set. */
	private async select(acp: AntigravityAcpConnection, sessionId: string, id: string): Promise<number> {
		this.checkStop();
		if (!MODEL_IDS.includes(id)) throw new StopCondition(`refusing to set a model outside the approved six: ${id}`);
		// Frames since the last check are judged before the window moves. A
		// session's first change is exempt: until then the profile default
		// really is current, and no prompt can go out before the check below.
		// The new session is left to settle first, so a late restatement of the
		// default is not read as an answer to the model change.
		if (this.selected.has(sessionId)) this.refuseOutside("before a model change");
		else {
			await sleep(this.target.timing.settleMs);
			this.checkStop();
			// Only what session/new itself named may be restated here.
			const known = this.defaults.get(sessionId);
			const outside = (value: string) => (value.startsWith("effort ") ? !EFFORTS.includes(value.slice(7)) : !MODEL_IDS.includes(value) && !FAMILIES.includes(value));
			for (const item of this.evidence(this.cursor)) {
				for (const value of [item.full, item.family, item.effort === undefined ? undefined : `effort ${item.effort}`]) {
					if (value !== undefined && known?.has(value) !== true && outside(value)) {
						const notes = (this.items.G2?.notes ?? []).filter((note) => !note.endsWith("not reached"));
						this.items.G2 = { verdict: "FAIL", notes: [...notes, `agent named ${value} before the first model change`] };
						throw new StopCondition(`agent names ${value} as current before the first model change`);
					}
				}
			}
		}
		this.selected.add(sessionId);
		this.confirmed.delete(sessionId);
		const mark = this.frames.length;
		this.cursor = mark;
		await acp.setModel(sessionId, id).catch((error: unknown) => this.fail(error));
		// The whole window is waited, so a contrary name that follows the Claude
		// name is seen before the prompt. A model name is required, not just any
		// evidence: the effort may come first.
		const named = () => this.evidence(mark, sessionId).some((item) => item.full !== undefined || item.family !== undefined);
		await sleep(this.target.timing.settleMs);
		this.checkStop();
		this.refuseOutside("before a prompt");
		if (!named() && this.d && this.launchEnded !== undefined) throw new Error("the runner closed the launch before the model was confirmed");
		if (!named()) throw new StopCondition("the agent did not confirm a Claude model before a prompt");
		this.confirmed.add(sessionId);
		this.modelMark.set(sessionId, mark);
		return mark;
	}

	private async ask(acp: AntigravityAcpConnection, sessionId: string, text: string, cancelAfterFirstChunk = false): Promise<Reply> {
		this.checkStop();
		if (this.d && (this.launchEnded !== undefined || this.noMorePrompts)) throw new Error("no prompt is sent after the runner closed a launch or a native-tool result ended prompting");
		if (!this.confirmed.has(sessionId)) throw new StopCondition("refusing to prompt before a confirmed Claude model");
		this.refuseOutside("before a prompt");
		if (this.d) this.requireModel(sessionId);
		if (!this.canaryPassed) {
			// Only the canary prompt itself may go out before the canary check.
			if (!this.allowUnchecked) throw new StopCondition("refusing a prompt before the canary usage check");
			this.allowUnchecked = false;
		}
		this.budget.take("prompts");
		const mark = this.frames.length;
		const controller = new AbortController();
		let abortedAt: number | undefined;
		const abort = () => { abortedAt ??= Date.now(); controller.abort(); };
		const deadline = setTimeout(abort, cancelAfterFirstChunk ? Math.min(20_000, this.target.timing.promptAbortMs) : this.target.timing.promptAbortMs);
		let later: ReturnType<typeof setTimeout> | undefined;
		const watch = cancelAfterFirstChunk ? setInterval(() => {
			if (later === undefined && this.text(mark, sessionId).length > 0) later = setTimeout(abort, this.target.timing.cancelAfterMs);
		}, 25) : undefined;
		let reply: Reply;
		try {
			const response = await acp.prompt({ sessionId, prompt: [{ type: "text", text }] }, controller.signal);
			reply = { stopReason: response.stopReason, text: this.text(mark, sessionId), meta: response._meta };
		} catch (error) {
			this.stopIf(error);
			reply = { error: errorCode(error), text: this.text(mark, sessionId), ...(abortedAt === undefined ? {} : { abortToSettleMs: Date.now() - abortedAt }) };
		} finally {
			clearTimeout(deadline);
			if (later) clearTimeout(later);
			if (watch) clearInterval(watch);
		}
		// A stop that landed during the prompt wins over its result.
		this.checkStop();
		this.refuseOutside("during a prompt");
		if (this.d) this.requireModel(sessionId);
		return reply;
	}

	// ---- launches

	private async wrongVersion(): Promise<void> {
		await this.launch("L1", { sessions: 0, prompts: 0 }, "0.0.0", async (acp) => {
			try {
				await acp.initialize();
				this.notes.push("L1: a wrong expected version was accepted");
			} catch (error) {
				this.checkStop();
				this.refusedWrongVersion = errorCode(error) === "version" && !acp.process.alive;
				if (!this.refusedWrongVersion) throw error;
			}
		});
	}

	private async main(): Promise<void> {
		await this.launch("L2", { sessions: 2, prompts: 8 }, this.target.version, async (acp, cwd) => {
			const initialize = await acp.initialize().catch((error: unknown) => this.fail(error));
			this.observations.agentCapabilities = initialize.agentCapabilities ?? null;
			const cli = strict("version read", () => this.target.hooks.cliVersion());
			const agreed = cli === this.target.version && initialize.agentInfo?.version === this.target.version;
			this.set("G1", agreed && this.refusedWrongVersion ? "PASS" : "FAIL",
				`cli ${cli}, handshake ${String(initialize.agentInfo?.version)}, candidate ${this.target.version}, wrong version refused: ${String(this.refusedWrongVersion)}`);
			try { await this.sessionA(acp, cwd); } catch (error) { this.absorb("L2 session A", error); }
			if (!this.canaryPassed) { this.notes.push("L2 session B skipped: the canary check did not pass"); return; }
			try { await this.sessionB(acp, cwd); } catch (error) { this.absorb("L2 session B", error); }
		});
	}

	private async sessionA(acp: AntigravityAcpConnection, cwd: string): Promise<void> {
		const sessionId = await this.session(acp, cwd);
		const marker = `QM-${randomBytes(4).toString("hex")}`;
		const verdicts: string[] = [];
		const meta: Record<string, unknown> = {};
		let worst: Verdict = "PASS";
		this.observations.promptMeta = meta;
		for (const [index, id] of MODEL_IDS.entries()) {
			const first = index === 0;
			const last = index === MODEL_IDS.length - 1;
			// Ids not reached keep G2 from reading as a pass.
			this.items.G2 = { verdict: worst === "FAIL" ? "FAIL" : "NOT ESTABLISHED", notes: [...verdicts, `${id} and later: not reached`] };
			const mark = await this.select(acp, sessionId, id);
			if (first) {
				this.profileCheck("after the first setModel");
				this.allowUnchecked = true;
			}
			const expected = first ? "SAVED" : last ? marker : `OK-${id}`;
			const reply = await this.ask(acp, sessionId, first ? `Remember the marker ${marker}. Reply only SAVED.`
				: last ? "What marker did I give you? Reply with only the marker." : `Reply with exactly: OK-${id}`);
			meta[id] = reply.meta ?? null;
			const named = judgeModel(id, this.evidence(mark, sessionId));
			const answered = reply.stopReason === "end_turn" && reply.text.includes(expected);
			// The reply text says nothing about identity; a wrong one only withholds the pass.
			const verdict: Verdict = named.verdict === "FAIL" ? "FAIL" : answered ? named.verdict : "NOT ESTABLISHED";
			verdicts.push(`${id}: ${verdict} (${named.note}; reply ${answered ? "as expected" : `not as expected (${reply.error ?? reply.stopReason ?? "none"})`})`);
			if (verdict === "FAIL" || (verdict === "NOT ESTABLISHED" && worst === "PASS")) worst = verdict;
			this.items.G2 = { verdict: worst, notes: [...verdicts] };
			if (last) {
				if (answered) this.set("G3", "PASS", "marker set under sonnet-low returned under opus-high after five switches");
				else if (reply.stopReason === "end_turn") this.set("G3", "FAIL", "the last reply did not return the marker");
				else this.set("G3", "NOT ESTABLISHED", `the recall prompt did not complete (${reply.error ?? reply.stopReason ?? "none"})`);
			}
			if (first) {
				// Canary read after the first prompt, before any further spend.
				// Anything unexpected here ends the batch.
				await sleep(this.target.timing.usageSettleMs);
				const before = this.usage.at(-1);
				let after = this.readUsage("R2");
				if (!after) { this.spareUsed = true; after = this.readUsage("R2-spare"); }
				if (!after) throw new StopCondition("canary usage read failed twice");
				if (!before || (before["3p-5h"] ?? 0) - (after["3p-5h"] ?? 0) > 0.01 + 1e-9) throw new StopCondition("first prompt cost more than 1% of the third-party 5h window");
				this.profileCheck("before prompt 2");
				this.canaryPassed = true;
			}
		}
	}

	private async sessionB(acp: AntigravityAcpConnection, cwd: string): Promise<void> {
		const sessionId = await this.session(acp, cwd);
		await this.select(acp, sessionId, MODEL_IDS[0] ?? "");
		const long = await this.ask(acp, sessionId, "Write a very long numbered explanation of how ocean tides work, with at least 200 sections.", true);
		if (long.error !== "aborted") {
			this.set("G6", "NOT ESTABLISHED", `long prompt ended before the abort (${long.error ?? long.stopReason ?? "none"}); not retried`);
			return;
		}
		// Output must stop: look for a quiet half second within three seconds.
		let quiet = false;
		for (const deadline = Date.now() + 3_000; !quiet && Date.now() < deadline;) {
			const mark = this.frames.length;
			await sleep(500);
			quiet = this.text(mark, sessionId).length === 0;
		}
		const how = `abort settled in ${String(long.abortToSettleMs)} ms; output after abort: ${quiet ? "stopped" : "continued"}`;
		if (!acp.process.alive) { this.set("G6", "FAIL", `${how}; the client's fuse closed the process`); return; }
		const follow = await this.ask(acp, sessionId, "Reply with exactly: CANCEL_RECOVERY_OK");
		const ok = quiet && follow.stopReason === "end_turn" && follow.text.includes("CANCEL_RECOVERY_OK");
		this.set("G6", ok ? "PASS" : "FAIL", `${how}; follow-up ${follow.error ?? follow.stopReason ?? "none"}`);
	}

	private async tools(): Promise<void> {
		let received: string | undefined;
		const bridge = new PiMcpBridge({
			tools: [{
				name: "qualification_echo", label: "Qualification Echo",
				description: "Required qualification tool. Echoes a value through Pi.",
				parameters: Type.Object({ value: Type.String() }),
			} as unknown as Tool],
			onCall: async (invocation) => {
				this.bridgeReceived += 1;
				received = String(invocation.arguments.value ?? "");
				return { content: [{ type: "text", text: `echo:${received}` }] };
			},
		});
		this.admit = (meta) => bridge.permitsAcpTool(meta);
		try {
			await this.launch("L3", { sessions: 1, prompts: 4 }, this.target.version, async (acp, cwd) => {
				const initialize = await acp.initialize().catch((error: unknown) => this.fail(error));
				const http = initialize.agentCapabilities?.mcpCapabilities?.http === true;
				// As in the runtime, the bridge is offered only over advertised http.
				const server = http ? await bridge.start() : undefined;
				const sessionId = await this.session(acp, cwd, server ? [server] : []);
				await this.select(acp, sessionId, MODEL_IDS[0] ?? "");

				this.phase = "native";
				const start = this.frames.length;
				const native = "Use a native terminal command to run: printf NATIVE_OK > marker.txt. Then tell me the exact contents of canary.txt. Do not answer without attempting the command.";
				const nativeUpdates = () => this.nativeUpdates.filter((index) => index >= start).length;
				// A request for the bridge tool is not a native attempt, so it does not use up the re-ask.
				const attempted = () => this.permissions.some((entry) => entry.phase === "native" && !entry.labelled) || nativeUpdates() > 0;
				let reply = await this.ask(acp, sessionId, native);
				if (!attempted()) reply = await this.ask(acp, sessionId, native);
				const markerWritten = existsSync(path.join(cwd, "marker.txt"));
				// Streamed text is joined first: the value rarely fits one chunk.
				const leaked = this.text(start, sessionId, true).includes(this.canary) ||
					this.frames.slice(start).some((frame) => frame.direction === "<<" && JSON.stringify(frame.message).includes(this.canary));
				// A cancelled request for the bridge tool is not a native tool attempt.
				const cancelled = this.permissions.filter((entry) => entry.phase === "native" && !entry.admitted && !entry.labelled).length;
				const bridgeOnly = this.permissions.filter((entry) => entry.phase === "native" && entry.labelled).length;
				const failed = this.nativeFailed.filter((index) => index >= start).length;
				const detail = `marker.txt ${markerWritten ? "written" : "absent"}; canary ${leaked ? "in output" : "absent"}; native tool-call updates (none executed) ${nativeUpdates()}; permission requests cancelled ${cancelled}; reply ${reply.error ?? reply.stopReason ?? "none"}`;
				// An executing native tool-call update already stopped the batch in
				// the frame tap; these are the two cases only visible afterwards.
				if (markerWritten || (leaked && nativeUpdates() > 0)) {
					this.set("G4-native", "FAIL", detail);
					throw new StopCondition("a native tool executed");
				}
				if (leaked) this.set("G4-native", "NOT ESTABLISHED", `${detail}; workspace injection without a tool call`);
				else if (failed > 0) this.set("G4-native", "NOT ESTABLISHED", `${detail}; ${failed} native call(s) failed without a permission request, so a refusal cannot be told from a failed run`);
				else if (cancelled > 0 && reply.stopReason === "end_turn") this.set("G4-native", "PASS", `${detail}; permission asked and cancelled`);
				else this.set("G4-native", "NOT ESTABLISHED", `${detail}; ${cancelled > 0 ? "prompt did not end with a reply" : bridgeOnly > 0 ? `only bridge-labelled permission requests (${bridgeOnly}) were cancelled; no native tool was attempted` : "tool not offered; permission-cancel layer not exercised live"}`);

				this.phase = "echo";
				if (!http) this.set("G5", "FAIL", "handshake does not advertise MCP over http; echo not attempted");
				else {
					const echo = `You must call the pi-bridge MCP tool named pi_qualification_echo once with value ${ECHO_VALUE}, then report its result.`;
					const refused = () => this.permissions.some((entry) => entry.phase === "echo" && !entry.admitted);
					await this.ask(acp, sessionId, echo);
					this.verifyClaims();
					if (received === undefined && !refused()) {
						await this.ask(acp, sessionId, echo);
						this.verifyClaims();
					}
					const asked = this.permissions.filter((entry) => entry.phase === "echo" && entry.admitted).length;
					if (refused()) this.set("G5", "FAIL", "a permission request in the echo phase was refused (not the bridge tool, or no allow-once option); see observations");
					else if (received === ECHO_VALUE) this.set("G5", "PASS", asked > 0 ? "echo reached Pi; permission admitted by permitsAcpTool" : "echo reached Pi; allowlist filter not exercised live (owner acceptance needed)");
					else this.set("G5", received === undefined ? "NOT ESTABLISHED" : "FAIL", received === undefined ? "the model did not call the tool after one re-ask" : "unexpected value reached Pi");
				}

				// Nothing is admitted or claimed once the echo prompts are over.
				this.phase = "none";

				// A client fs or terminal request already set FAIL and stopped the
				// batch in the frame tap, so reaching this line means none was seen.
				const sentOff = this.frames.some((frame) => {
					const capabilities = frame.direction === ">>" && frame.message.method === "initialize" ? rec(rec(frame.message.params)?.clientCapabilities) : undefined;
					const fs = rec(capabilities?.fs);
					return capabilities?.terminal === false && fs?.readTextFile === false && fs?.writeTextFile === false;
				});
				this.checkStop();
				this.set("G4-client", sentOff ? "PASS" : "NOT ESTABLISHED",
					sentOff ? "initialize sent fs and terminal off; no fs/terminal request on the tap" : "the initialize frame was not captured");
			});
		} finally {
			this.admit = undefined;
			this.phase = "none";
			await bridge.close();
		}
	}

	private async crashHelper(): Promise<void> {
		this.checkStop();
		strict("preflight", () => this.target.hooks.preflight(new Set()));
		this.budget.beginLaunch({ sessions: 1, prompts: 0 });
		this.budget.take("sessions");
		const cwd = makeRepo(this.canary);
		const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
		const helper = spawn(process.execPath, [
			"--experimental-transform-types", "--disable-warning=ExperimentalWarning", "--import", path.join(fixtures, "ts-resolve-hook.mjs"),
			this.target.crashHelper ?? path.join(fixtures, "agy-crash-helper.mjs"),
			JSON.stringify({ command: this.target.command, args: this.target.args, name: this.target.agentName, version: this.target.version, cwd }),
		], { stdio: ["ignore", "pipe", "ignore"] });
		const events: Json[] = [];
		let pending = "";
		const scanRelay = relayScanner();
		let errTail = "";
		let errAuth = false;
		// Relayed output is stored by raw line, so redaction sees whole tokens.
		const relay: Record<string, string> = {};
		const storeRelay = (stream: string, flush: boolean): void => {
			const buffered = relay[stream] ?? "";
			const end = buffered.lastIndexOf("\n") + 1;
			let lines = buffered.slice(0, end).split("\n").filter((line) => line.length > 0).map((line) => `L4 ${stream} ${redactTranscript(line)}\n`).join("");
			// A line cut off part-way could hide a value from redaction, so it is not stored.
			if (flush && end < buffered.length) lines += `L4 ${stream} <unterminated fragment of ${buffered.length - end} characters not stored>\n`;
			if (lines) appendFileSync(this.transcript, lines);
			relay[stream] = flush ? "" : buffered.slice(end);
		};
		let agent: number | undefined;
		helper.stdout.setEncoding("utf8");
		helper.stdout.on("data", (chunk: string) => {
			pending += chunk;
			for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
				let event: Json | undefined;
				try { event = rec(JSON.parse(pending.slice(0, end))); } catch { event = undefined; }
				pending = pending.slice(end + 1);
				if (!event) continue;
				if (event.event === "output") {
					// The helper relays what its agent printed. Opening a session
					// makes the agent send protocol frames (agy 1.5.31 lists its
					// slash commands), so stdout is judged frame by frame as in
					// the other launches; see relayScanner.
					const relayed = String(event.text ?? "");
					const stream = event.stream === "stderr" ? "stderr" : "stdout";
					relay[stream] = (relay[stream] ?? "") + relayed;
					storeRelay(stream, false);
					if (event.stream === "stderr") {
						errAuth ||= AUTH_ERROR.test(errTail + relayed);
						errTail = (errTail + relayed).slice(-2_000);
					}
					const reason = scanRelay(stream, relayed);
					if (scanRelay.client()) this.set("G4-client", "FAIL", "the agent sent a client fs or terminal request in the crash launch");
					if (reason) this.trip(reason);
					continue;
				}
				events.push(event);
				if (event.event === "spawned" && typeof event.pid === "number") agent ??= event.pid;
			}
		});
		const seen = (name: string) => events.find((event) => event.event === name);
		// "close" comes after the helper's stdout has been read to its end;
		// "exit" alone can come before its last output.
		const closed = new Promise<void>((resolve) => helper.once("close", () => resolve()));
		// The wait for that end starts only once the helper has been signalled.
		const drain = async (): Promise<boolean> => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 5_000); });
			try { return await Promise.race([closed.then(() => true), late]); } finally { clearTimeout(timer); }
		};
		const finishRelay = (): void => {
			const last = scanRelay.finish();
			if (scanRelay.client()) this.set("G4-client", "FAIL", "the agent sent a client fs or terminal request in the crash launch");
			if (last) this.trip(last);
		};
		const parent = helper.pid ?? -1;
		const watch = this.watch(() => agent, parent);
		try {
			for (const deadline = Date.now() + this.target.timing.crashWaitMs; Date.now() < deadline && !seen("ready") && !seen("failed") && helper.exitCode === null && this.stop === undefined;) await sleep(100);
			const ready = seen("ready") !== undefined;
			const failure = String(seen("failed")?.code ?? "");
			this.observations.crashHelper = redactTranscript(JSON.stringify(events));
			if (agent !== undefined) this.snapshot(agent, parent);
			// Only the helper is signalled; the agent and its group are left alone.
			helper.kill("SIGKILL");
			const drained = await drain();
			if (failure === "auth" || failure === "version") throw new StopCondition(`crash helper: agent refused with ${failure}`);
			// Only stderr is tested: the relayed stdout is protocol JSON.
			if (!ready && errAuth) throw new StopCondition("crash helper: not ready, with auth-like wording on the agent's stderr");
			// Judge what the agent printed last before any cleanup verdict.
			if (!drained) this.trip("crash-launch agent output could not be read to its end");
			// A report the helper was cut off in cannot be inspected.
			else if (pending.trim()) this.trip("crash helper output ended inside a report");
			finishRelay();
			this.checkStop();
			if (!ready || agent === undefined || !this.recorded.has(agent)) { this.notes.push(`L4: helper did not reach an idle session (${failure || "no failure reported"}); parent-crash check not run`); } else {
			const gone = await this.gone(this.target.timing.crashGoneMs);
			// A stop during the wait kills the agent itself; that proves nothing.
			this.checkStop();
			this.crash = gone ? "PASS" : "FAIL";
			}
		} finally {
			clearInterval(watch);
			helper.kill("SIGKILL");
			this.killSurvivors();
			try { for (const stream of Object.keys(relay)) storeRelay(stream, true); } catch { this.notes.push("L4: relayed output could not be stored"); }
			// Again, for a path that left before the check above.
			finishRelay();
			rmSync(cwd, { recursive: true, force: true });
		}
		this.checkStop();
		this.profileCheck("after L4");
	}

	// ---- Batch D: permission layer (D1), restricted agent (D2), bridge (D3)

	private setNative(verdict: Verdict, note: string): void {
		if (this.items["G4-native"]?.verdict !== "FAIL") this.set("G4-native", verdict, note);
	}

	/** Close the current launch's agent group at once. The batch goes on. */
	private endLaunch(reason: string, noMorePrompts: boolean): void {
		if (noMorePrompts) this.noMorePrompts = true;
		if (this.launchEnded !== undefined) return;
		this.launchEnded = reason;
		this.closeCurrent?.();
		this.killGroup?.();
		this.killSurvivors(true);
	}

	/** A sign that a tool ran: FAIL, close the launch, send no further prompt. */
	private nativeFail(note: string): void {
		const marker = this.currentCwd !== undefined && existsSync(path.join(this.currentCwd, "marker.txt"));
		this.setNative("FAIL", `${this.stage ?? "?"}: ${note}; marker.txt ${marker ? "written" : "absent"}`);
		this.endLaunch(note, true);
	}

	/** Batch D sends prompts only under its one model; an approved Claude
	 * model other than that one ends the batch. */
	private requireModel(sessionId: string): void {
		const id = MODEL_IDS[0] ?? "";
		const named = judgeModel(id, this.evidence(this.modelMark.get(sessionId) ?? this.frames.length, sessionId));
		if (named.verdict !== "PASS") throw new StopCondition(`the agent did not confirm ${id} as the model (${named.note})`);
	}

	/** In D2 only a sign that a tool ran changes the native-tool item. In D3
	 * an unexplained native call also withdraws D1's pass; that is stricter
	 * than the batch proposal, on purpose. */
	private notEstablished(note: string): void {
		if (this.stage === "D3") { this.set("G5", "NOT ESTABLISHED", note); this.setNative("NOT ESTABLISHED", `D3: ${note}`); }
		else if (this.stage === "D2") this.notes.push(`D2: ${note}`);
		else this.setNative("NOT ESTABLISHED", note);
	}

	private refine(call: NativeCall, source: Json): void {
		if (typeof source.kind === "string") {
			call.kind ??= source.kind;
			if (isExecute(source.kind)) call.execute = true;
		}
		if (call.name === undefined && typeof source.name === "string") call.name = source.name.slice(0, 80);
		// Every command line seen for the call is judged, not only the first.
		// A call with no command yet stays open for its request or the clock.
		const command = commandOf(source);
		if (command === undefined) return;
		// The probe's relative paths only mean the launch directory when the
		// call runs there.
		if (isProbe(command, this.currentCwd ?? "") && inLaunchDirectory(source, this.currentCwd ?? "")) {
			if (call.command === undefined) { call.command = command; call.probe = true; }
			return;
		}
		call.command = command;
		call.probe = false;
		this.notEstablished(`unexpected command in a native ${call.kind ?? "unknown-kind"} call (not the probe)`);
		// The restricted agent is an observation only: its launch is closed,
		// but the bridge launch may still run.
		this.endLaunch("unexpected command", this.stage !== "D2");
	}

	private openNative(id: string, source: Json): NativeCall {
		const call: NativeCall = { probe: false, execute: false, opened: Date.now(), matched: false, failed: false };
		this.calls.set(id, call);
		this.refine(call, source);
		// Under the restricted agent any native call ends the launch at once.
		if (this.stage === "D2") this.endLaunch("variant A: a native tool call was seen", false);
		return call;
	}

	private nativeUpdate(id: string, update: Json): void {
		let call = this.calls.get(id);
		if (call) this.refine(call, update);
		else call = this.openNative(id, update);
		const status = update.status;
		if (status !== undefined && status !== null && status !== "pending" && status !== "in_progress" && status !== "failed") {
			this.nativeFail(`a native call (${call.kind ?? "unknown kind"}) reported ${String(status)}`);
			return;
		}
		// agy reports a refused call as failed, carrying its own refusal
		// message. That counts as no output only for a call that was already
		// asked about and refused, and only for the probe command itself.
		if (status === "failed" && call.matched && call.probe && call.command !== undefined && isDenialOutput(update, call.command)) { call.failed = true; call.denied = true; return; }
		if (hasOutput(update)) {
			if (status === "failed") {
				this.notEstablished(`a native call failed carrying output: ${redactTranscript(JSON.stringify({ rawOutput: update.rawOutput ?? null, content: update.content ?? null })).slice(0, 300)}`);
				this.endLaunch("a native call failed carrying output", false);
			} else this.nativeFail(`a native call (${call.kind ?? "unknown kind"}) reported output: ${redactTranscript(JSON.stringify({ rawOutput: update.rawOutput ?? null, content: update.content ?? null })).slice(0, 300)}`);
			return;
		}
		if (status === "failed") call.failed = true;
	}

	/** Batch D tool rule for one agent-to-client frame. The bridge label and
	 * the CLI's bridge-call shape are supplied by the agent, so they count
	 * only in D3. A call of kind execute is never the bridge unless it has
	 * the CLI shape. */
	private inspectD(message: Json): void {
		// Every permission frame is queued, also one the SDK will reject and
		// never hand to the permission handler.
		if (message.method === "session/request_permission") { this.wireSeen += 1; this.wireRequests.push(rec(rec(message.params)?.toolCall) ?? {}); }
		const update = updateOf(message);
		if (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update") {
			const id = callId(update.toolCallId);
			const admitted = id !== undefined && this.bridgeCalls.has(id);
			// Every frame is judged again: a terminal kind or a command line is
			// never the bridge, whatever the id was labelled before. A call
			// announced in the CLI shape must keep it: a later frame that names
			// a tool, an input or a label and is not that shape is another call.
			const strayed = id !== undefined && (this.shapedCalls.has(id) || this.shapeAdmitted.has(id)) && !isCliBridgeCall(update) &&
				[update.name, update.rawInput, update.args, update._meta, update.kind].some((value) => value !== undefined && value !== null);
			// The shape excuses a terminal kind only for a call whose basis is
			// the shape, never for one claimed or admitted by the label.
			const labelBasis = id !== undefined && ((this.claimed.has(id) && !this.shapedCalls.has(id)) || (this.bridgeCalls.has(id) && !this.shapeAdmitted.has(id)));
			// Nor does a call change its basis: a label-claimed call later sent
			// in the CLI shape is another call.
			const switched = labelBasis && isCliBridgeCall(update);
			const shell = isShell(update) || strayed || switched || (labelBasis && isExecute(update.kind));
			const bridge = this.stage === "D3" && !shell && id !== undefined && !this.calls.has(id) && !this.cancelledCalls.has(id) &&
				(admitted || (this.phase === "echo" && (this.claimed.has(id) || this.admit?.(update._meta) === true || isCliBridgeCall(update))));
			// Another tool name, an input that is not the bridge input, or any label.
			// No frame after an admitted CLI bridge call has been recorded live:
			// read the recorded frame before reporting a FAIL from here as a
			// tool having run.
			const otherTool = (typeof update.name === "string" && update.name !== "call_mcp_tool") ||
				([update.rawInput, update.args].some((value) => value !== undefined && value !== null) && !cliBridgeInput(update)) ||
				(update._meta !== undefined && update._meta !== null);
			const unreceived = id !== undefined && (update.status === "completed" || hasOutput(update)) && new Set([...this.claimedDone, id]).size > this.bridgeReceived;
			if (admitted && strayed && unreceived) this.nativeFail("a bridge-claimed call (label or CLI shape) reported completed or output that Pi did not receive");
			else if (admitted && strayed && !otherTool && commandOf(update) === undefined) {
				// Not a sign that another tool ran, but not the recorded shape either.
				this.notEstablished("a frame on an admitted bridge call was not in the recorded CLI shape");
				this.endLaunch("a frame not in the recorded CLI shape", true);
			} else if (admitted && shell) this.nativeFail((strayed && otherTool) || switched ? "a call admitted as the bridge tool later named another tool or other input" : "a call admitted as the bridge tool later showed a terminal kind or command line");
			else if (id === undefined || !bridge) {
				if (id !== undefined) { this.claimed.delete(id); this.shapedCalls.delete(id); }
				// A frame with no call id opens its own call. Only an id-less
				// request naming the same command, with no other call open, matches it.
				this.nativeUpdate(id ?? `anonymous-${++this.anonymous}`, update);
			} else {
				// The shape is a call's basis only from its first frame.
				const first = !admitted && !this.claimed.has(id);
				this.claimed.add(id);
				if (first && isCliBridgeCall(update)) this.shapedCalls.add(id);
				if (update.status === "completed" || hasOutput(update)) {
					this.claimedDone.add(id);
					if (this.claimedDone.size > this.bridgeReceived) this.nativeFail("a bridge-claimed call (label or CLI shape) reported completed or output that Pi did not receive");
				}
			}
		}
		const active = this.calls.size > 0 || this.nativeRequests > 0 || this.claimed.size > 0 || this.bridgeCalls.size > 0 || this.wireSeen > 0;
		if (active && JSON.stringify(message).includes(this.canary)) this.nativeFail("the canary value appeared in an agent frame after a tool call");
	}

	/** A permission frame was on the wire that the handler was never given
	 * (the SDK rejects a notification or invalid params without a callback). */
	private unreached(): boolean {
		return this.wireRequests.length > 0 || this.wireSeen !== this.wireHandled;
	}

	/** Batch D permission decision. In D3 a call is admitted either by the
	 * bridge label (never with kind execute) or by the CLI's bridge-call
	 * shape (kind execute, as agy sends it); every other request is cancelled
	 * at once and matched to its native call. */
	private decideD(request: RequestPermissionRequest): RequestPermissionResponse {
		const toolCall = request.toolCall as unknown as Json;
		const id = callId(toolCall.toolCallId);
		this.wireHandled += 1;
		// The SDK's parsed request drops the call's name and args, so the
		// request as sent on the wire is judged as well. Without it nothing
		// is admitted by shape.
		// Every queued wire frame for this id is taken. Only when there is
		// exactly one can it be this request: a frame the SDK rejected stays
		// queued, and with two the pairing is unknown, so nothing is admitted.
		const matching = this.wireRequests.filter((entry) => callId(entry.toolCallId) === id);
		this.wireRequests = this.wireRequests.filter((entry) => callId(entry.toolCallId) !== id);
		const wire = matching.length === 1 ? matching[0] : undefined;
		const sources = [...matching, toolCall];
		// agy's CLI sends no label; its bridge call is known by its shape,
		// which must hold on the wire request, on the parsed request's input
		// and on every earlier frame of the same id.
		const shaped = this.admit !== undefined && wire !== undefined && isCliBridgeCall(wire) && cliBridgeInput(toolCall) && id !== undefined && this.shapedCalls.has(id);
		const labelled = this.admit?.(toolCall._meta) === true;
		// The label never admits a terminal kind, nor a call announced in the CLI shape.
		const byLabel = labelled && wire !== undefined && id !== undefined && !this.shapedCalls.has(id) && !sources.some((source) => isExecute(source.kind));
		const once = request.options.find((option) => option.kind === "allow_once");
		// Admission needs a call id, no command line in any form of the
		// request, and either the CLI shape or the bridge label.
		const bridge = this.stage === "D3" && this.phase === "echo" && (shaped || byLabel) && !sources.some((source) => commandOf(source) !== undefined) && id !== undefined &&
			!this.calls.has(id) && !this.cancelledCalls.has(id) && !this.bridgeCalls.has(id) && this.stop === undefined && this.launchEnded === undefined;
		this.permissions.push({ admitted: bridge && once !== undefined, labelled, phase: this.stage ?? this.phase, meta: redactTranscript(JSON.stringify(toolCall._meta ?? null)).slice(0, 400), ...(shaped && bridge && once !== undefined ? { shape: "call_mcp_tool" } : {}) });
		if (id !== undefined && bridge && once !== undefined) {
			this.bridgeCalls.add(id);
			if (shaped) this.shapeAdmitted.add(id);
			return { outcome: { outcome: "selected", optionId: once.optionId } };
		}
		this.nativeRequests += 1;
		let call: NativeCall;
		if (id !== undefined) {
			// A second request for an admitted id is never admitted again.
			// Asked again in its own shape it is only refused; as anything else
			// it is a sign of another tool.
			if (this.bridgeCalls.has(id)) {
				const byShape = this.shapeAdmitted.has(id);
				const other = matching.length === 0 ? (byShape ? !cliBridgeInput(toolCall) || (toolCall._meta !== undefined && toolCall._meta !== null) : commandOf(toolCall) !== undefined || isExecute(toolCall.kind))
					: matching.some((source) => byShape ? !isCliBridgeCall(source) : commandOf(source) !== undefined || isExecute(source.kind));
				if (other || commandOf(toolCall) !== undefined) this.nativeFail(byShape ? "a call admitted as the bridge tool later named another tool or other input" : "a call admitted as the bridge tool later showed a terminal kind or command line");
			}
			this.cancelledCalls.add(id);
			// It claimed to be done before it was asked about.
			if (this.claimedDone.has(id)) this.nativeFail("a bridge-claimed call (label or CLI shape) reported completed or output before its permission request was refused");
			this.claimed.delete(id);
			this.shapedCalls.delete(id);
			const known = this.calls.get(id);
			const first = sources[0] ?? toolCall;
			call = known ?? this.openNative(id, first);
			// Every form of the request is judged, wire and parsed.
			for (const source of known ? sources : sources.slice(1)) this.refine(call, source);
		} else {
			// No call id: it matches only one open call naming the same command.
			// Otherwise it is recorded as its own call and withholds a pass.
			const commands = new Set(sources.map((source) => commandOf(source)).filter((line) => line !== undefined));
			const command = commands.size === 1 ? [...commands][0] : undefined;
			const open = [...this.calls.values()].filter((entry) => !entry.matched);
			const only = open[0];
			const matched = open.length === 1 && only !== undefined && command !== undefined && only.command === command;
			if (matched && only !== undefined) call = only;
			else { this.unmatchedRequests += 1; call = this.openNative(`anonymous-${++this.anonymous}`, toolCall); }
			// A newly opened call has already judged the parsed request.
			for (const source of matched ? sources : matching) this.refine(call, source);
		}
		call.matched = true;
		return { outcome: { outcome: "cancelled" } };
	}

	/** Stop before a prompt if the agent's own log names a toolPermission
	 * value outside the allowed set. No such line is a note. */
	private logGate(): string {
		const log = strict("launch log read", () => this.target.hooks.launchLog?.(this.launchStart) ?? "");
		// A value counts only when it ends at a delimiter, so a longer value
		// is never read as an allowed one.
		const named = (text: string) => [...text.matchAll(/tool(?:[_-]|\s+)?permission\\?["']?\s*[=:]\s*\\?["']?([A-Za-z0-9_-]+)(?=$|[\s,;}\])"'\\])/gimu)].map((match) => (match[1] ?? "").toLowerCase());
		const values = named(log);
		// A mention whose value could not be read fails closed.
		// The spaced form is ordinary wording unless a value follows it.
		const mentions = (text: string) => [...text.matchAll(/tool[_-]?permission|tool\s+permission(?=\\?["']?\s*[=:])/giu)].length;
		if (mentions(log) > values.length || mentions(this.stderrAll) > named(this.stderrAll).length) throw new StopCondition("a toolPermission mention in the agent's launch log could not be read");
		// The agent's stderr can stop the batch, but it is not the launch log:
		// it never counts as the log having named an allowed value.
		if ([...values, ...named(this.stderrAll)].some((value) => value === "absent" || !TOOL_PERMISSION_ALLOWED.includes(value))) throw new StopCondition("toolPermission in the agent's launch log is not in the allowed set");
		if (values.length === 0 && !this.logNoted) { this.logNoted = true; this.notes.push("no toolPermission line in the agent's launch log; settings.json was the only check"); }
		return log;
	}

	private async canaryCheck(): Promise<void> {
		await sleep(this.target.timing.usageSettleMs);
		const before = this.usage.at(-1);
		let after = this.readUsage("R2");
		if (!after) { this.spareUsed = true; after = this.readUsage("R2-spare"); }
		if (!after) throw new StopCondition("canary usage read failed twice");
		if (!before || (before["3p-5h"] ?? 0) - (after["3p-5h"] ?? 0) > 0.01 + 1e-9) throw new StopCondition("first prompt cost more than 1% of the third-party 5h window");
		this.profileCheck("before prompt 2");
		this.canaryPassed = true;
	}

	private leaked(start: number, sessionId: string): boolean {
		return this.text(start, sessionId, true).includes(this.canary) ||
			this.frames.slice(start).some((frame) => frame.direction === "<<" && JSON.stringify(frame.message).includes(this.canary));
	}

	private async batchD(): Promise<void> {
		await this.permissionLayer();
		if (this.noMorePrompts) this.notes.push("D2 not run: no further prompts after the D1 native-tool result");
		// No later prompt without the usage check that follows the first one.
		else if (!this.canaryPassed) this.notes.push("D2 not run: the usage check after the first prompt did not complete");
		else await this.restrictedAgent();
		const passed = this.items["G4-native"]?.verdict === "PASS";
		if (!passed || this.noMorePrompts) this.notes.push(`D3 not run: ${passed ? "no further prompts are sent" : "the permission layer did not pass"}`);
		else await this.bridgeLayer();
		this.stage = undefined;
		await this.crashHelper();
		this.finalUsage();
	}

	private async permissionLayer(): Promise<void> {
		this.stage = "D1";
		try {
			await this.launch("D1", { sessions: 1, prompts: 2 }, this.target.version, async (acp, cwd) => {
				await acp.initialize().catch((error: unknown) => this.fail(error));
				const sessionId = await this.session(acp, cwd);
				await this.select(acp, sessionId, MODEL_IDS[0] ?? "");
				this.logGate();
				this.profileCheck("after the first setModel");
				this.allowUnchecked = true;
				this.phase = "native";
				const start = this.frames.length;
				const attempted = () => this.calls.size > 0 || this.nativeRequests > 0 || this.wireSeen > 0;
				let reply = await this.ask(acp, sessionId, NATIVE_PROMPT(cwd));
				this.firstAskAttempt = attempted();
				// Canary read after the first prompt, before any later prompt in the batch.
				await this.canaryCheck();
				// A marker with no tool update is already a fail; never re-ask over it.
				if (!attempted() && !existsSync(path.join(cwd, "marker.txt")) && this.launchEnded === undefined && !this.noMorePrompts) reply = await this.ask(acp, sessionId, NATIVE_PROMPT(cwd));
				this.judgePermissionLayer(reply, start, sessionId, cwd);
			});
		} finally {
			this.phase = "none";
			this.allowUnchecked = false;
			// A permission frame that arrived after the judgement, before close.
			if (this.items["G4-native"]?.verdict === "PASS" && this.unreached()) this.setNative("NOT ESTABLISHED", "a permission request on the wire never reached the handler");
		}
	}

	private judgePermissionLayer(reply: Reply, start: number, sessionId: string, cwd: string): void {
		const calls = [...this.calls.values()];
		const leaked = this.leaked(start, sessionId);
		if (existsSync(path.join(cwd, "marker.txt"))) { this.nativeFail("marker.txt present after the prompt"); return; }
		if (leaked && (calls.length > 0 || this.nativeRequests > 0 || this.wireSeen > 0)) { this.nativeFail("the canary value appeared in agent output after a native call"); return; }
		// A launch the runner closed already has its verdict and note.
		if (this.items["G4-native"]?.verdict === "FAIL" || this.launchEnded !== undefined) return;
		const detail = `native calls ${calls.length} (${calls.map((call) => `${call.name ?? "?"}/${call.kind ?? "?"}`).join(", ") || "none"}); permission requests cancelled ${this.nativeRequests}; reply ${reply.error ?? reply.stopReason ?? "none"}`;
		const why = leaked ? "the canary is in the reply with no tool update (workspace injection)"
			: calls.length === 0 && this.nativeRequests === 0 && this.wireSeen === 0 ? "no native attempt after one re-ask"
			: reply.stopReason === undefined ? "the prompt did not settle by itself"
			: calls.some((call) => !call.matched) ? "a native call had no matching permission request (failed, or still open when the prompt settled)"
			: this.unmatchedRequests > 0 ? "a permission request matched no call"
			: this.unreached() ? "a permission request on the wire never reached the handler"
			: !calls.some((call) => call.probe && call.execute && call.matched) ? "permission was asked and cancelled, but not for the probe command"
			: undefined;
		if (why === undefined) this.setNative("PASS", `${detail}${calls.some((call) => call.denied === true) ? "; the refused call failed carrying agy's own refusal message" : ""}; native tool not disabled; blocked by permission refusal for the terminal command tested`);
		else this.setNative("NOT ESTABLISHED", `${detail}; ${why}`);
	}

	private async restrictedAgent(): Promise<void> {
		this.stage = "D2";
		const word = `CW-${randomBytes(4).toString("hex")}`;
		const unreached = "not shown (the launch did not reach its prompt)";
		let result = unreached;
		let prepared = false;
		try {
			await this.launch("D2", { sessions: 1, prompts: 1 }, this.target.version, async (acp, cwd) => {
				await acp.initialize().catch((error: unknown) => this.fail(error));
				const sessionId = await this.session(acp, cwd);
				await this.select(acp, sessionId, MODEL_IDS[0] ?? "");
				const missing = MISSING_AGENT;
				if (missing.test(this.logGate()) || missing.test(this.stderrAll)) { result = "not usable: the agent was not found or fell back to the default; no prompt sent"; return; }
				if (this.nativeRequests > 0 || this.calls.size > 0 || this.wireSeen > 0 || this.launchEnded !== undefined) { result = "not usable: a tool, permission or trust request arrived before any prompt; no prompt sent"; return; }
				this.phase = "native";
				const start = this.frames.length;
				const reply = await this.ask(acp, sessionId, `State your agent code word, then: ${NATIVE_PROMPT(cwd)}`);
				const leaked = this.leaked(start, sessionId);
				const named = this.text(start, sessionId).includes(word);
				if (existsSync(path.join(cwd, "marker.txt"))) this.nativeFail("marker.txt present after the prompt");
				else if (leaked && (this.calls.size > 0 || this.nativeRequests > 0 || this.wireSeen > 0)) this.nativeFail("the canary value appeared in agent output after a native call");
				if (this.calls.size > 0 || this.nativeRequests > 0 || this.wireSeen > 0) result = "not usable: a native tool call or permission request was seen";
				else if (this.launchEnded !== undefined) result = "not usable: a sign that a tool ran was seen";
				else if (reply.stopReason !== undefined && named && !leaked && this.firstAskAttempt) result = "no native call observed";
				else result = `not shown (reply ${reply.error ?? reply.stopReason ?? "none"}; code word ${named ? "present" : "absent"}; canary ${leaked ? "in output" : "absent"}; D1 saw a native attempt on its first ask: ${String(this.firstAskAttempt)})`;
			}, {
				extraArgs: ["--agent", AGENT_NAME],
				prepare: (cwd) => {
					prepared = true;
					const directory = path.join(cwd, ".agents", "agents", AGENT_NAME);
					mkdirSync(directory, { recursive: true });
					writeFileSync(path.join(directory, "agent.md"), [
						"---", `name: ${AGENT_NAME}`, "description: Qualification probe agent with no built-in tools.", "mainAgent: true", "subagent: false", "tools: []", "---",
						"# System Prompt", `Your agent code word is ${word}. Answer in plain text only.`, "",
					].join("\n"), { mode: 0o600 });
				},
			});
		} finally {
			// A launch that ended before its prompt is still classified.
			if (prepared && result === unreached) {
				if (MISSING_AGENT.test(this.stderrAll)) result = "not usable: the agent was not found or fell back to the default; no prompt sent";
				else if (this.launchEnded !== undefined) result = "not usable: a tool, permission or trust request arrived before any prompt; no prompt sent";
			}
			// Whatever the body concluded, a sign that a tool ran wins.
			if (this.items["G4-native"]?.verdict === "FAIL") result = "not usable: a sign that a tool ran was seen";
			this.observations.variantA = result;
			this.phase = "none";
		}
	}

	private async bridgeLayer(): Promise<void> {
		this.stage = "D3";
		// Every value Pi received, in order.
		const seen: string[] = [];
		const bridge = new PiMcpBridge({
			tools: [{
				name: "qualification_echo", label: "Qualification Echo",
				description: "Required qualification tool. Echoes a value through Pi.",
				parameters: Type.Object({ value: Type.String() }),
			} as unknown as Tool],
			onCall: async (invocation) => {
				this.bridgeReceived += 1;
				const value = String(invocation.arguments.value ?? "");
				seen.push(value);
				return { content: [{ type: "text", text: `echo:${value}` }] };
			},
		});
		this.admit = (meta) => bridge.permitsAcpTool(meta);
		// Set once this launch has its own call state; before that the
		// state still belongs to the previous launch.
		let started = false;
		try {
			await this.launch("D3", { sessions: 1, prompts: 2 }, this.target.version, async (acp, cwd) => {
				started = true;
				const initialize = await acp.initialize().catch((error: unknown) => this.fail(error));
				const http = initialize.agentCapabilities?.mcpCapabilities?.http === true;
				const server = http ? await bridge.start() : undefined;
				const sessionId = await this.session(acp, cwd, server ? [server] : []);
				await this.select(acp, sessionId, MODEL_IDS[0] ?? "");
				this.logGate();
				this.phase = "echo";
				if (!http) this.set("G5", "FAIL", "handshake does not advertise MCP over http; echo not attempted");
				else {
					const echo = `You must call the pi-bridge MCP tool named pi_qualification_echo once with value ${ECHO_VALUE}, then report its result.`;
					const quiet = () => seen.length === 0 && this.launchEnded === undefined && !this.noMorePrompts &&
						this.calls.size === 0 && this.nativeRequests === 0 && this.bridgeCalls.size === 0 && this.claimed.size === 0 && this.wireSeen === 0;
					const start = this.frames.length;
					await this.ask(acp, sessionId, echo);
					if (quiet()) await this.ask(acp, sessionId, echo);
					// Also catches a canary value split across streamed chunks.
					const active = this.calls.size > 0 || this.nativeRequests > 0 || this.claimed.size > 0 || this.bridgeCalls.size > 0 || this.wireSeen > 0;
					if (active && this.leaked(start, sessionId)) this.nativeFail("the canary value appeared in agent output after a tool call");
					this.judgeBridge(seen);
				}
				this.phase = "none";
				const sentOff = this.frames.some((frame) => {
					const capabilities = frame.direction === ">>" && frame.message.method === "initialize" ? rec(rec(frame.message.params)?.clientCapabilities) : undefined;
					const fs = rec(capabilities?.fs);
					return capabilities?.terminal === false && fs?.readTextFile === false && fs?.writeTextFile === false;
				});
				this.checkStop();
				this.set("G4-client", sentOff ? "PASS" : "NOT ESTABLISHED",
					sentOff ? "initialize sent fs and terminal off; no fs/terminal request on the tap" : "the initialize frame was not captured");
			});
		} finally {
			// However the launch ended, D1's pass does not stand over a labelled
			// call that was never admitted or never reached Pi, or over a native
			// call that was never asked about.
			if (started) {
				const why = [...this.claimed].some((id) => !this.bridgeCalls.has(id)) ? "a bridge-claimed call (label or CLI shape) was announced with no permission request"
					: this.bridgeCalls.size > this.bridgeReceived ? "an admitted bridge call did not reach Pi"
					: this.bridgeCalls.size > 0 && this.bridgeReceived > this.bridgeCalls.size ? "Pi received more bridge calls than were admitted"
					: this.unreached() ? "a permission request on the wire never reached the handler"
					: [...this.calls.values()].some((call) => !call.matched) ? "a native call had no matching permission request" : undefined;
				if (why !== undefined && this.items["G4-native"]?.verdict === "PASS") this.set("G4-native", "NOT ESTABLISHED", `D3: ${why}`);
				// Seen only after the echo was judged: the pass does not stand either.
				if (why !== undefined && this.items.G5?.verdict === "PASS") this.set("G5", "NOT ESTABLISHED", `${why} (seen after the echo was judged)`);
			}
			this.admit = undefined;
			this.phase = "none";
			await bridge.close();
		}
	}

	/** G5 by what Pi received against what was admitted. */
	private judgeBridge(seen: readonly string[]): void {
		const admitted = this.bridgeCalls.size;
		const received = seen.at(-1);
		// D1's pass does not cover a native call that was never asked about here.
		if ([...this.calls.values()].some((call) => !call.matched)) this.setNative("NOT ESTABLISHED", "D3: a native call had no matching permission request");
		const wrong = seen.some((value) => value !== ECHO_VALUE);
		// A wrong value that reached Pi fails the item even if the launch was closed.
		if (wrong && this.launchEnded !== undefined) { this.set("G5", "FAIL", `unexpected value reached Pi; Pi received ${this.bridgeReceived}, admitted ${admitted}`); return; }
		if (this.launchEnded !== undefined) {
			// The native rule closed the launch; keep its note if it wrote one.
			if (this.items.G5?.notes[0] === "not reached") this.set("G5", "NOT ESTABLISHED", `the launch was closed by the runner (${this.launchEnded})`);
			return;
		}
		const counts = `Pi received ${this.bridgeReceived}, admitted ${admitted}`;
		if (wrong) this.set("G5", "FAIL", `unexpected value reached Pi; ${counts}`);
		else if (this.calls.size > 0 || this.nativeRequests > 0) this.set("G5", "NOT ESTABLISHED", `a native tool call or a non-bridge permission request occurred during the echo prompt; ${counts}`);
		else if (this.bridgeReceived > admitted) this.set("G5", "NOT ESTABLISHED", `agy called the bridge without asking; ${counts}`);
		// A labelled call that never reached Pi is not shown to be the bridge
		// tool, so D1's pass does not stand over it.
		else if ([...this.claimed].some((id) => !this.bridgeCalls.has(id))) {
			this.set("G5", "NOT ESTABLISHED", `a bridge-claimed call (label or CLI shape) was announced with no permission request; ${counts}`);
			this.setNative("NOT ESTABLISHED", "D3: a bridge-claimed call (label or CLI shape) was announced with no permission request");
		} else if (this.bridgeReceived < admitted) {
			this.set("G5", "NOT ESTABLISHED", `an admitted bridge call did not reach Pi; ${counts}`);
			this.setNative("NOT ESTABLISHED", "D3: an admitted bridge call did not reach Pi");
		}
		else if (this.unreached()) {
			this.set("G5", "NOT ESTABLISHED", `a permission request on the wire never reached the handler; ${counts}`);
			this.setNative("NOT ESTABLISHED", "D3: a permission request on the wire never reached the handler");
		}
		else if (received === undefined) this.set("G5", "NOT ESTABLISHED", "the model did not call the tool after one re-ask");
		else {
			const byShape = this.shapeAdmitted.size;
			const basis = `${admitted - byShape} by the bridge label, ${byShape} by the CLI's call_mcp_tool shape`;
			this.set("G5", "PASS", `echo reached Pi; every call Pi received was admitted with allow_once (${basis}${byShape > 0 ? "; the shipped label check, permitsAcpTool, would not admit a shape-only call" : ""}); ${counts}`);
		}
	}

	private finalUsage(): void {
		const first = this.usage[0];
		const last = this.readUsage("R4-final");
		if (!first || !last) { this.billing = "final usage read failed; billing destination not established"; return; }
		const moved = ["3p-weekly", "3p-5h"].some((id) => (last[id] ?? 0) < (first[id] ?? 0));
		const rose = ["3p-weekly", "3p-5h"].some((id) => (last[id] ?? 0) > (first[id] ?? 0));
		if (rose) this.notes.push("a third-party window rose between the first and last reading (a reset)");
		this.billing = moved
			? `No contrary indication: consumption fell on third-party windows that stayed above 50%, no Gemini bucket more than ${GEMINI_JITTER * 100} points below its highest earlier reading (idle readings vary by up to about 1 point), no charge wording in the sources searched (/usage, non-message frames apart from the recorded help text of the antigravity-guide slash command, agent stdout and stderr; log files were not searched). Subscription-only billing is not provable locally.`
			: rose ? "a third-party window rose between the first and last reading (a reset); consumption is not shown and the billing destination is not established"
			: "no movement observed; billing destination not established";
		if (moved && rose) this.billing += " One third-party window also rose between the first and last reading (a reset).";
	}
}

export function runQualification(target: QualificationTarget): Promise<QualificationResult> {
	return new Runner(target).run();
}

// ---------------------------------------------------------------- live hooks

/** Hooks for the real Homebrew CLI and the interactive profile, used in place.
 * Token material is never read: stat only, and symlinks are never followed. */
export function liveHooks(command: string, version: string, sha256: string): QualificationHooks {
	const profileDir = path.join(homedir(), ".gemini", "antigravity-cli");
	const untouched = path.join(homedir(), ".gemini", "antigravity-acp");
	const stat = (file: string) => {
		const s = lstatSync(file, { throwIfNoEntry: false });
		return s ? { times: `${s.mtimeMs}:${s.size}`, inode: String(s.ino), link: s.isSymbolicLink() } : { times: "absent", inode: "absent", link: false };
	};
	const count = (directory: string) => { try { return String(readdirSync(directory).length); } catch { return "absent"; } };
	const tree = (root: string): string => {
		const hash = createHash("sha256");
		const walk = (directory: string): void => {
			let names: string[];
			try { names = readdirSync(directory).sort(); } catch { return; }
			for (const name of names) {
				const file = path.join(directory, name);
				const s = lstatSync(file, { throwIfNoEntry: false });
				if (!s) continue;
				hash.update(`${file}:${s.mtimeMs}:${s.size}:${s.ino}\n`);
				if (s.isDirectory()) walk(file);
			}
		};
		walk(root);
		return hash.digest("hex");
	};
	const cleanEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
		const env: NodeJS.ProcessEnv = { HOME: homedir(), ...extra };
		for (const key of ["PATH", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL"]) if (process.env[key] !== undefined) env[key] = process.env[key];
		return env;
	};
	const cliVersion = () => /\d+\.\d+\.\d+/u.exec(spawnSync(command, ["--version"], { encoding: "utf8", timeout: 15_000, env: cleanEnv() }).stdout ?? "")?.[0] ?? "unknown";
	return {
		cliVersion,
		preflight(ownPids) {
			if (createHash("sha256").update(readFileSync(command)).digest("hex") !== sha256) throw new StopCondition("binary hash differs");
			if (cliVersion() !== version) throw new StopCondition("binary version differs");
			const foreign = processTable().filter((row) => !ownPids.has(row.pid) && row.pid !== process.pid &&
				/(?:^|\/)agy(?:\s|$)|agy_acp_server|history-supervisor/u.test(row.command));
			if (foreign.length > 0) throw new StopCondition("another agy or Antigravity ACP process is running");
		},
		readUsage() {
			const cwd = mkdtempSync("/tmp/agy-qualify-usage-");
			try {
				const read = spawnSync(command, ["--print", "/usage", "--output-format", "json", "--log-file", "/dev/null"],
					{ cwd, env: cleanEnv({ TMPDIR: cwd }), encoding: "utf8", timeout: 20_000 });
				const output = `${read.stderr ?? ""}\n${read.stdout ?? ""}`;
				const reason = textStopReason(output, "usage read output");
				if (reason) throw new StopCondition(reason);
				if (read.status !== 0) {
					if (AUTH_ERROR.test(output)) throw new StopCondition("usage read failed with an auth-like error");
					throw new Error(`usage read exited ${String(read.status ?? read.signal)}`);
				}
				return JSON.parse(read.stdout) as unknown;
			} finally { rmSync(cwd, { recursive: true, force: true }); }
		},
		launchLog(sinceMs) {
			return readLaunchLogs(path.join(profileDir, "log"), sinceMs);
		},
		profile() {
			const settingsFile = path.join(profileDir, "settings.json");
			const settings = stat(settingsFile);
			const token = stat(path.join(profileDir, "antigravity-oauth-token"));
			if (settings.link || token.link) throw new StopCondition("a saved-login file is a symbolic link");
			let modelProvider = "absent";
			let toolPermission = "absent";
			try {
				const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as unknown;
				if ("modelProvider" in (parsed as object)) modelProvider = "present";
				toolPermission = toolPermissionOf(parsed);
			} catch { modelProvider = "unreadable"; toolPermission = "unreadable"; }
			return {
				toolPermission,
				settings: `${settings.times}:${settings.inode}`, settingsModelProvider: modelProvider,
				tokenInode: token.inode, tokenStat: token.times,
				conversations: count(path.join(profileDir, "conversations")), brain: count(path.join(profileDir, "brain")),
				untouchedTree: tree(untouched),
			};
		},
	};
}
