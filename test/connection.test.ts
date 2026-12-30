import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityAcpError } from "../src/acp/errors.js";
import { isolateOfflineNetwork } from "./fixtures/offline-network.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));

describe("ordinary fake launch with an ambient proxy", () => {
	const invalidProxy = "not a proxy address";
	beforeEach(() => {
		vi.stubEnv("HTTPS_PROXY", invalidProxy);
		return () => {
			try {
				expect(process.env.HTTPS_PROXY === invalidProxy).toBe(true);
			} finally {
				vi.unstubAllEnvs();
			}
		};
	});
	describe("offline", () => {
		isolateOfflineNetwork();

		it("initializes despite a synthetic invalid proxy", async () => {
			expect(Object.hasOwn(process.env, "HTTPS_PROXY")).toBe(false);
			const connection = new AntigravityAcpConnection({ cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent] });
			try {
				await expect(connection.initialize()).resolves.toMatchObject({ agentInfo: { name: "fake-gemini" } });
			} finally {
				await connection.close();
			}
		});
	});
});

describe("AntigravityAcpConnection", () => {
	isolateOfflineNetwork();

	it("disables native tools for new, loaded and resumed sessions", async () => {
		const connection = new AntigravityAcpConnection({ cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "boundary-wire"] });
		try {
			await connection.initialize();
			await expect(connection.newSession(process.cwd())).resolves.toHaveProperty("sessionId");
			await expect(connection.loadSession("fake-session", process.cwd())).resolves.toHaveProperty("modes");
			await expect(connection.resumeSession("fake-session", process.cwd())).resolves.toHaveProperty("modes");
		} finally { await connection.close(); }
	});
	it("reports each prompt dispatch once to its own caller when a request object is reused", async () => {
		const connection = new AntigravityAcpConnection({ cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "report-bytes"] });
		try {
			await connection.initialize();
			const { sessionId } = await connection.newSession(process.cwd());
			const request = { sessionId, prompt: [{ type: "text" as const, text: "hi" }] };
			const first = vi.fn(), second = vi.fn();
			// Both are submitted before the SDK's write queue runs.
			await Promise.all([connection.prompt(request, undefined, first), connection.prompt(request, undefined, second)]);
			expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 1]);
			// A later call without a callback must not reach an earlier one.
			await connection.prompt(request);
			expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 1]);
		} finally { await connection.close(); }
	});
	it("ignores known browser-launch stdout noise", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "browser-noise"],
		});
		try {
			await expect(connection.initialize()).resolves.toMatchObject({
				agentInfo: { name: "fake-gemini" },
			});
			expect(connection.process.ignoredStdoutNoiseLines).toBe(1);
		} finally {
			await connection.close();
		}
	});

	it("rejects malformed output without an unhandled SDK receive rejection", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "malformed-output"],
			initializeTimeoutMs: 5_000,
		});
		try {
			await expect(connection.initialize()).rejects.toThrow("malformed JSON");
		} finally {
			await connection.close();
		}
		expect(connection.process.alive).toBe(false);
	});

	it("rejects promptly and quietly when the agent exits before a request", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "exit-after-initialize"],
			operationTimeoutMs: 5_000,
		});
		try {
			await connection.initialize();
			await connection.process.exited;
			const started = Date.now();
			const error = await connection.newSession(process.cwd()).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).not.toContain("write after end");
			expect(Date.now() - started).toBeLessThan(500);
			expect(
				errorSpy.mock.calls.some((call) => String(call[0]).includes("ACP write error")),
			).toBe(false);
		} finally {
			errorSpy.mockRestore();
			await connection.close();
		}
	});

	it("reports a session timeout without leaking an unhandled rejection", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => unhandled.push(error);
		process.on("unhandledRejection", onUnhandled);
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "session-timeout"],
			operationTimeoutMs: 25,
		});
		try {
			await connection.initialize();
			await expect(connection.newSession(process.cwd())).rejects.toThrow(
				"Antigravity ACP session/new timed out after 25ms",
			);
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			await connection.close();
		}
	});

	it("includes safe structured details in ACP errors", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "internal-error"],
		});
		try {
			await connection.initialize();
			const error = await connection.newSession(process.cwd()).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain(
				"Internal error: Permission denied: localharness_external",
			);
			expect((error as Error).message).toContain("api_key=<redacted>");
			expect((error as Error).message).not.toContain("AIza1234567890abcdefghijkl");
		} finally {
			await connection.close();
		}
	});

	describe("expected identity", () => {
		const cli = { name: "Fake ACP Server", version: "9.8.7" };
		const open = (scenario: string, expectedIdentity?: unknown) => {
			const directory = fs.mkdtempSync(path.join(os.tmpdir(), "acp-identity-"));
			const record = path.join(directory, "requests.log");
			const connection = new AntigravityAcpConnection({
				cwd: path.dirname(fakeAgent),
				command: process.execPath,
				args: [fakeAgent, scenario, `--request-log=${record}`],
				...(expectedIdentity === undefined ? {} : { expectedIdentity: expectedIdentity as typeof cli }),
			});
			const requests = () => (fs.existsSync(record) ? fs.readFileSync(record, "utf8").split("\n").filter(Boolean) : []);
			const dispose = async () => {
				await connection.close();
				fs.rmSync(directory, { recursive: true, force: true });
			};
			return { connection, requests, dispose };
		};

		it("accepts an exact name and version match", async () => {
			const { connection, requests, dispose } = open("identity-cli", cli);
			try {
				await expect(connection.initialize()).resolves.toMatchObject({ agentInfo: cli });
				const session = await connection.newSession(process.cwd());
				await connection.setModel(session.sessionId, "gemini-test");
				await connection.setMode(session.sessionId, "default");
				const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "hello" }] };
				await expect(connection.prompt(request)).resolves.toHaveProperty("stopReason");
				await expect(connection.prompt(request, new AbortController().signal)).resolves.toHaveProperty("stopReason");
				expect(requests()).toEqual(["initialize", "session/new", "session/set_model", "session/set_mode", "session/prompt", "session/prompt"]);
			} finally {
				await dispose();
			}
		});

		// An abort on a gated connection must never be followed by the request:
		// the SDK writes a request as soon as it is called, and prompt() would add
		// its abort listener too late to see it. The sweep aborts at every
		// microtask depth from 0 to 12, and the deepest case proves the sweep
		// reaches past the gate.
		const gatedCalls: Array<[string, string, string, (connection: AntigravityAcpConnection, signal: AbortSignal) => Promise<unknown>]> = [
			["prompt", "prompt", "session/prompt", (c, signal) => c.prompt({ sessionId: "fake-session", prompt: [{ type: "text", text: "hello" }] }, signal)],
			["setModel", "unstable_setSessionModel", "session/set_model", (c, signal) => c.setModel("fake-session", "gemini-test", signal)],
			["setMode", "setSessionMode", "session/set_mode", (c, signal) => c.setMode("fake-session", "default", signal)],
		];
		const abortTimings: Array<[string, boolean, number]> = [
			["handshake pending, abort depth 0", false, 0],
			["handshake pending, abort depth 1", false, 1],
			...Array.from({ length: 13 }, (_unused, depth): [string, boolean, number] => [`handshake settled, abort depth ${depth}`, true, depth]),
		];
		const afterMicrotasks = (depth: number, action: () => void): void => {
			if (depth === 0) action();
			else queueMicrotask(() => afterMicrotasks(depth - 1, action));
		};
		it.each(gatedCalls.flatMap(([label, sdkMethod, wireMethod, call]) =>
			abortTimings.map(([timing, settle, depth]) => [label, timing, sdkMethod, wireMethod, call, settle, depth] as const)))(
			"never sends a gated %s after an abort (%s)",
			async (_label, _timing, sdkMethod, wireMethod, call, settle, depth) => {
				const { connection, requests, dispose } = open("identity-cli", cli);
				try {
					if (settle) await connection.initialize();
					const controller = new AbortController();
					const sdk = (connection as unknown as { connection: Record<string, (...args: unknown[]) => unknown> }).connection;
					const original = sdk[sdkMethod]!.bind(sdk);
					const abortedAtSend: boolean[] = [];
					vi.spyOn(sdk, sdkMethod).mockImplementation((...args: unknown[]) => {
						abortedAtSend.push(controller.signal.aborted);
						return original(...args);
					});
					const pending = call(connection, controller.signal);
					afterMicrotasks(depth, () => controller.abort());
					const outcome = await pending.then(() => "resolved", (cause: unknown) => cause);
					expect(abortedAtSend).not.toContain(true);
					// Early aborts land before or inside the gate: nothing is sent.
					if (depth <= 1) expect(abortedAtSend).toEqual([]);
					// The deepest abort lands after the request went out, so the sweep
					// is known to cross the whole gate rather than stop short of it.
					if (settle && depth === 12) expect(abortedAtSend).toEqual([false]);
					if (abortedAtSend.length === 0) {
						expect(outcome).toBeInstanceOf(AntigravityAcpError);
						expect((outcome as AntigravityAcpError).code).toBe("aborted");
						await connection.close();
						expect(requests()).not.toContain(wireMethod);
					}
				} finally {
					await dispose();
				}
			},
		);

		const firstCalls: Array<[string, (connection: AntigravityAcpConnection) => Promise<unknown>]> = [
			["authenticate", (c) => c.authenticate({ methodId: "oauth-personal" })],
			["newSession", (c) => c.newSession(process.cwd())],
			["loadSession", (c) => c.loadSession("fake-session", process.cwd())],
			["resumeSession", (c) => c.resumeSession("fake-session", process.cwd())],
			["prompt", (c) => c.prompt({ sessionId: "fake-session", prompt: [{ type: "text", text: "hello" }] })],
			["prompt with a signal", (c) => c.prompt({ sessionId: "fake-session", prompt: [{ type: "text", text: "hello" }] }, new AbortController().signal)],
			["setModel", (c) => c.setModel("fake-session", "gemini-test")],
			["setMode", (c) => c.setMode("fake-session", "default")],
		];
		// Each entry point is the first call on a fresh connection, so the refusal
		// cannot be an artifact of an earlier initialize() having closed the process.
		it.each(firstCalls)("refuses %s as the first call on a mismatched agent", async (_label, call) => {
			const { connection, requests, dispose } = open("identity-cli", { ...cli, version: "9.8.8" });
			try {
				const error = await call(connection).catch((cause: unknown) => cause);
				expect(error).toBeInstanceOf(AntigravityAcpError);
				expect((error as AntigravityAcpError).code).toBe("version");
				expect(connection.process.alive).toBe(false);
				expect(requests()).toEqual(["initialize"]);
			} finally {
				await dispose();
			}
		});

		it.each([
			["a different version", "identity-cli", { ...cli, version: "9.8.8" }],
			["a version that only shares a prefix", "identity-cli", { ...cli, version: "9.8" }],
			["a different agent name", "identity-cli", { ...cli, name: "fake acp server" }],
			["a missing agentInfo", "identity-missing", cli],
			["a null agentInfo", "identity-null", cli],
			["an agentInfo without a version", "identity-no-version", cli],
		])("refuses %s before authentication or any session", async (_label, scenario, expected) => {
			const { connection, requests, dispose } = open(scenario, expected);
			try {
				const attempts = [
					() => connection.initialize(),
					() => connection.authenticate({ methodId: "oauth-personal" }),
					() => connection.newSession(process.cwd()),
					() => connection.loadSession("fake-session", process.cwd()),
					() => connection.resumeSession("fake-session", process.cwd()),
				];
				for (const attempt of attempts) {
					const error = await attempt().catch((cause: unknown) => cause);
					expect(error).toBeInstanceOf(AntigravityAcpError);
					expect((error as AntigravityAcpError).code).toBe("version");
					// Fixed message: neither the reported nor the expected value is echoed.
					expect((error as AntigravityAcpError).message).toBe("ACP agent identity differs from the expected name and version");
					expect(connection.process.alive).toBe(false);
				}
				expect(requests()).toEqual(["initialize"]);
			} finally {
				await dispose();
			}
		});

		it("leaves connections without the option unchanged", async () => {
			const { connection, requests, dispose } = open("identity-missing");
			try {
				const initialized = await connection.initialize();
				expect(initialized.agentInfo).toBeUndefined();
				await expect(connection.newSession(process.cwd())).resolves.toHaveProperty("sessionId");
				expect(requests()).toEqual(["initialize", "session/new"]);
			} finally {
				await dispose();
			}
		});

		const base = () => ({ cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "identity-cli"] });

		it.each([
			["null", { expectedIdentity: null }],
			["an explicit undefined", { expectedIdentity: undefined }],
			["a string", { expectedIdentity: "9.8.7" }],
			["an empty object", { expectedIdentity: {} }],
			["a missing version", { expectedIdentity: { name: cli.name } }],
			["an empty version", { expectedIdentity: { name: cli.name, version: "" } }],
			["an empty name", { expectedIdentity: { name: "", version: cli.version } }],
			["a non-string version", { expectedIdentity: { name: cli.name, version: 9 } }],
		])("rejects %s as the expected identity before spawning a process", async (_label, extra) => {
			const before = new AntigravityAcpConnection(base());
			let error: unknown;
			try {
				new AntigravityAcpConnection({ ...base(), ...(extra as object) });
			} catch (cause) {
				error = cause;
			}
			const after = new AntigravityAcpConnection(base());
			try {
				expect(error).toBeInstanceOf(AntigravityAcpError);
				expect((error as AntigravityAcpError).code).toBe("invalid_input");
				// Every spawned process takes the next generation, so a gap of exactly
				// one proves the rejected constructor spawned none.
				expect(after.process.generation - before.process.generation).toBe(1);
			} finally {
				await before.close();
				await after.close();
			}
		});

		it("reads each expected value once and keeps the checked copy", async () => {
			let reads = 0;
			const shifting = {
				get name() { return reads++ === 0 ? cli.name : undefined; },
				get version() { return reads++ === 1 ? cli.version : undefined; },
			};
			const connection = new AntigravityAcpConnection({ ...base(), args: [fakeAgent, "identity-missing"], expectedIdentity: shifting as unknown as typeof cli });
			try {
				expect(reads).toBe(2);
				await expect(connection.initialize()).rejects.toMatchObject({ code: "version" });
			} finally {
				await connection.close();
			}
		});

		it("warns once and carries on when only the version differs and a drift listener is set", async () => {
			const seen: string[] = [];
			const directory = fs.mkdtempSync(path.join(os.tmpdir(), "acp-identity-"));
			const record = path.join(directory, "requests.log");
			const drifting = new AntigravityAcpConnection({
				cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "identity-cli", `--request-log=${record}`],
				expectedIdentity: { ...cli, version: "9.8.8" },
				onVersionDrift: (version) => { seen.push(version); throw new Error("listener failure must not block"); },
			});
			try {
				await drifting.initialize();
				await drifting.initialize();
				const session = await drifting.newSession(process.cwd());
				expect(session.sessionId).toBeTruthy();
				expect(drifting.process.alive).toBe(true);
				expect(seen).toEqual(["9.8.7"]);
			} finally {
				await drifting.close();
				fs.rmSync(directory, { recursive: true, force: true });
			}
		});

		it.each([
			["a different agent name", "identity-cli", { ...cli, name: "fake acp server" }],
			["a missing agentInfo", "identity-missing", cli],
			["an agentInfo without a version", "identity-no-version", cli],
		])("still refuses %s when a drift listener is set", async (_label, scenario, expected) => {
			const seen: string[] = [];
			const connection = new AntigravityAcpConnection({
				cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, scenario],
				expectedIdentity: expected, onVersionDrift: (version) => seen.push(version),
			});
			try {
				await expect(connection.initialize()).rejects.toMatchObject({ code: "version" });
				expect(connection.process.alive).toBe(false);
				expect(seen).toEqual([]);
			} finally {
				await connection.close();
			}
		});

		it("validates and enforces an inherited expected identity", async () => {
			const inherit = (expectedIdentity: unknown) => Object.assign(Object.create({ expectedIdentity }), base());
			expect(() => new AntigravityAcpConnection(inherit({ name: cli.name }))).toThrow("non-empty name and version");
			const connection = new AntigravityAcpConnection(inherit({ ...cli, version: "9.8.8" }));
			try {
				await expect(connection.initialize()).rejects.toMatchObject({ code: "version" });
				expect(connection.process.alive).toBe(false);
			} finally {
				await connection.close();
			}
		});
	});

	it("uses the official SDK against a real child process", async () => {
		const updates: string[] = [];
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
			handlers: {
				onUpdate: (notification) => {
					updates.push(notification.update.sessionUpdate);
				},
			},
		});
		try {
			const initialize = await connection.initialize();
			expect(initialize.agentInfo?.name).toBe("fake-gemini");
			await connection.authenticate({ methodId: "api", _meta: { "api-key": "secret" } });
			const session = await connection.newSession(process.cwd());
			expect(session.models?.availableModels).toHaveLength(2);
			await connection.setModel(session.sessionId, "gemini-test");
			const response = await connection.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "hello" }],
			});
			expect(response.stopReason).toBe("end_turn");
			expect(updates).toEqual(["agent_thought_chunk", "agent_message_chunk"]);
		} finally {
			await connection.close();
		}
		expect(connection.process.alive).toBe(false);
	});
});
