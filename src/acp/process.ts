import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import path from "node:path";
import { accessSync, constants } from "node:fs";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { resolveAntigravityAcpLaunch } from "./antigravity.js";
import { AntigravityAcpError, redact } from "./errors.js";
import { selectSubscriptionEnvironment, type LaunchKind } from "./subscription-environment.js";

const HISTORY_INTERPRETER = "/usr/bin/python3";
const HISTORY_ENTRY = fileURLToPath(new URL("./history-supervisor.py", import.meta.url));
const HISTORY_PREFIX = ["-I", "-B", HISTORY_ENTRY] as const;
const HISTORY_COMMAND_MARKER = "--command";
const STDERR_LIMIT = 16 * 1024;
// Longer than supervisor.mjs's 750 ms agent-tree escalation window.
const KILL_GRACE_MS = 1_500;
let nextGeneration = 1;

export interface AntigravityProcessOptions {
	cwd: string;
	entryPath?: string;
	command?: string;
	args?: string[];
	env?: NodeJS.ProcessEnv;
	googleLogin?: "browser" | "manual";
	shutdownGraceMs?: number;
}

export interface ProcessExit {
	code: number | null;
	signal: NodeJS.Signals | null;
	stderrTail: string;
}

export function resolveSupervisorEntry(): string {
	return fileURLToPath(new URL("./supervisor.mjs", import.meta.url));
}

export function resolveAntigravityAcpEntry(): string {
	// Kept as a compatibility export for diagnostics; the provider now targets
	// Google Antigravity's ACP server rather than the retired Gemini CLI client.
	return resolveAntigravityAcpLaunch().command;
}

export class AntigravityProcess {
	readonly generation = nextGeneration++;
	readonly child: ChildProcessWithoutNullStreams;
	readonly input: ReadableStream<Uint8Array>;
	readonly output: WritableStream<Uint8Array>;
	readonly exited: Promise<ProcessExit>;
	private stderr = "";
	private stderrWriteCount = 0;
	private ignoredStdoutNoise = 0;
	private settled = false;
	private closing?: Promise<void>;
	private readonly shutdownGraceMs: number;
	private readonly hardKillWaitMs: number;

	constructor(options: AntigravityProcessOptions) {
		this.shutdownGraceMs = options.shutdownGraceMs ?? KILL_GRACE_MS;
		this.hardKillWaitMs = options.shutdownGraceMs === undefined ? KILL_GRACE_MS : 1_000;
		const cwd = path.resolve(options.cwd);
		let command: string;
		let args: string[];
		let kind: LaunchKind = "generic";
		if (options.command) {
			command = options.command;
			args = options.args ?? [];
			if (
				process.platform === "darwin" && command === HISTORY_INTERPRETER &&
				HISTORY_PREFIX.every((arg, index) => args[index] === arg) &&
				args[HISTORY_PREFIX.length] === HISTORY_COMMAND_MARKER &&
				typeof args[HISTORY_PREFIX.length + 1] === "string" && args[HISTORY_PREFIX.length + 1] !== ""
			) {
				kind = "history";
			} else {
				refuseUnmanagedHistoryLaunch(command, args, cwd);
			}
		} else {
			const launch = options.entryPath
				? { command: process.execPath, args: [options.entryPath, ...(options.args ?? [])] }
				: resolveAntigravityAcpLaunch();
			if (!options.entryPath) {
				refuseUnmanagedHistoryLaunch(launch.command, launch.args, cwd);
				kind = "standalone";
			}
			command = process.execPath;
			args = [resolveSupervisorEntry(), "--command", launch.command, ...launch.args];
		}
		if (options.googleLogin) {
			if (kind === "history") {
				throw new AntigravityAcpError("spawn", "Google sign-in is not supported with Antigravity history supervision.");
			}
			kind = options.googleLogin === "manual" ? "manual-login" : "browser-login";
		}
		const env = selectSubscriptionEnvironment(options.env ?? process.env, { kind, explicit: options.env != null });
		// Node would reinsert its ambient setting unless the supplied map owns this key.
		Object.defineProperty(env, "NODE_V8_COVERAGE", { value: undefined });
		let resolveExit!: (exit: ProcessExit) => void;
		this.exited = new Promise((resolve) => {
			resolveExit = resolve;
		});

		const child = spawn(command, args, {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
			windowsHide: true,
			detached: process.platform !== "win32",
		});
		this.child = child;
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			this.stderrWriteCount += 1;
			this.stderr = redact((this.stderr + chunk).slice(-STDERR_LIMIT));
		});
		child.once("error", (cause) => {
			this.finish(resolveExit, null, null, `spawn failed: ${cause.message}`);
		});
		child.once("exit", (code, signal) => {
			this.finish(resolveExit, code, signal, this.stderr);
		});

		this.input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
		this.output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
	}

	get pid(): number | undefined {
		return this.child.pid;
	}

	get stderrTail(): string {
		return this.stderr;
	}

	/** Pieces of stderr received since the process started. Counted apart from the text, which stops changing once it is full. */
	get stderrWrites(): number {
		return this.stderrWriteCount;
	}

	get ignoredStdoutNoiseLines(): number {
		return this.ignoredStdoutNoise;
	}

	recordCompatibilityNoise(): void {
		this.ignoredStdoutNoise += 1;
	}

	get alive(): boolean {
		// child.killed only records that kill() was called; it does not mean the
		// process has exited. Keep it alive until exit/error settles.
		return !this.settled && this.child.exitCode === null;
	}

	/** Whether `close()` has been called. `alive` can stay true for some time afterwards. */
	get closeStarted(): boolean {
		return this.closing !== undefined;
	}

	async close(): Promise<void> {
		this.closing ??= this.closeOnce();
		return this.closing;
	}

	private async closeOnce(): Promise<void> {
		if (!this.alive) return;
		// Do not end stdin independently of the Web WritableStream adapter. An
		// in-flight SDK write may otherwise reach Node after stdin.end() and raise
		// ERR_STREAM_WRITE_AFTER_END as an uncaught stream error. Terminating the
		// owned process tree closes all three stdio streams together.
		this.signal("SIGTERM");
		const exited = await Promise.race([
			this.exited.then(() => true),
			delay(this.shutdownGraceMs).then(() => false),
		]);
		if (!exited && this.alive) {
			this.signal("SIGKILL");
			await Promise.race([this.exited, delay(this.hardKillWaitMs)]);
		}
	}

	private signal(signal: NodeJS.Signals): void {
		try {
			if (process.platform === "win32" && this.child.pid) {
				const args = ["/PID", String(this.child.pid), "/T"];
				if (signal === "SIGKILL") args.push("/F");
				spawn("taskkill", args, { stdio: "ignore", windowsHide: true });
				return;
			}
			if (this.child.pid) process.kill(-this.child.pid, signal);
			else this.child.kill(signal);
		} catch {
			// ESRCH means the process tree is already gone.
		}
	}

	private finish(
		resolve: (exit: ProcessExit) => void,
		code: number | null,
		signal: NodeJS.Signals | null,
		stderrTail: string,
	): void {
		if (this.settled) return;
		this.settled = true;
		resolve({ code, signal, stderrTail: redact(stderrTail) });
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

/** The script can clean a fallback profile before the agent starts. Do not resolve wrappers or aliases. */
function refuseUnmanagedHistoryLaunch(command: string, args: string[], cwd: string): void {
	const isHistoryEntry = (file: string) => path.resolve(cwd, file) === HISTORY_ENTRY;
	let history = isHistoryEntry(command) || HISTORY_PREFIX.every((arg, index) => args[index] === arg);
	if (!history && /^(?:python|pypy)/i.test(path.basename(command))) {
		for (let i = 0; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--" || arg === "-" || !arg.startsWith("-")) {
				const script = arg === "--" ? args[i + 1] : arg;
				history = script !== undefined && isHistoryEntry(script);
				break;
			}
			if (arg === "--check-hash-based-pycs") { i++; continue; }
			if (arg.startsWith("--check-hash-based-pycs=") || /^--(?:help(?:-env|-xoptions|-all)?|version)$/.test(arg)) continue;
			// A value-taking short option ends a cluster; the rest of the token is its value.
			const short = /^-[bBdEhiIOPqRsSuvVx]*(?:([cmWX])(.*))?$/s.exec(arg);
			if (!short) {
				// Unknown option: we cannot tell which of the remaining arguments is the script.
				history = args.slice(i + 1).some(isHistoryEntry);
				break;
			}
			if (short[1] === "c" || short[1] === "m") break;
			if (short[1] && !short[2]) i++; // A separate -W or -X value.
		}
	}
	if (history) {
		throw new AntigravityAcpError("spawn", "Antigravity did not start because the history supervisor launch is not supported.");
	}
}

/** Explicit opt-in for the Pi-owned ACP profile; does not change default launches. */
export function resolveHistorySupervisorLaunch(): { command: string; args: string[]; shutdownGraceMs: number } {
	if (process.platform !== "darwin") throw new Error("ACP history cleanup requires macOS /usr/bin/python3");
	accessSync(HISTORY_INTERPRETER, constants.X_OK);
	return { command: HISTORY_INTERPRETER, args: [...HISTORY_PREFIX], shutdownGraceMs: 10_000 };
}
