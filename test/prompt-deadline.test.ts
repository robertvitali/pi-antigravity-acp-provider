import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { isolateOfflineNetwork } from "./fixtures/offline-network.js";

// The only way to shorten the limit: replace the module that holds it.
vi.mock("../src/acp/prompt-limit.js", () => ({ PROMPT_TIMEOUT_MS: 2_000 }));

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const paths: Array<[string, () => AbortSignal | undefined]> = [
	["without a signal", () => undefined],
	["with a signal", () => new AbortController().signal],
];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("prompt deadline", () => {
	isolateOfflineNetwork();

	let connection: AntigravityAcpConnection;
	let sessionId: string;
	const unhandled: unknown[] = [];
	const onUnhandled = (error: unknown) => { unhandled.push(error); };

	beforeEach(async () => {
		unhandled.length = 0;
		process.on("unhandledRejection", onUnhandled);
		connection = new AntigravityAcpConnection({ cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent] });
		await connection.initialize();
		({ sessionId } = await connection.newSession(process.cwd()));
	});

	afterEach(async () => {
		process.off("unhandledRejection", onUnhandled);
		await connection.close();
	});

	/** The fake agent leaves "hang" unanswered and answers "hello" at once. */
	const start = (text: string, signal?: AbortSignal, onDeadline?: (restart: () => void) => void) => {
		const state = { startedAt: performance.now(), settledAt: undefined as number | undefined };
		const outcome = connection
			.prompt({ sessionId, prompt: [{ type: "text", text }] }, signal, undefined, onDeadline)
			.then((response) => response as unknown, (error: unknown) => error)
			.finally(() => { state.settledAt = performance.now(); });
		return { state, outcome };
	};

	const expectTimeout = async (outcome: Promise<unknown>) => {
		await expect(outcome).resolves.toMatchObject({ code: "timeout" });
	};

	const expectWithinLimit = (elapsed: number) => {
		expect(elapsed).toBeGreaterThanOrEqual(1_950);
		expect(elapsed).toBeLessThanOrEqual(3_500);
	};

	it.each(paths)("ends a prompt that is never restarted (%s)", async (_label, signal) => {
		const { state, outcome } = start("hang", signal());
		await expectTimeout(outcome);
		expectWithinLimit(state.settledAt! - state.startedAt);
		await connection.process.exited;
		expect(connection.process.alive).toBe(false);
	});

	it.each(paths)("measures the limit from the last restart (%s)", async (_label, signal) => {
		let restart: (() => void) | undefined;
		const { state, outcome } = start("hang", signal(), (value) => { restart = value; });
		await sleep(800);
		expect(restart).toBeTypeOf("function");
		const restartedAt = performance.now();
		restart!();
		await sleep(state.startedAt + 2_400 - performance.now());
		expect(state.settledAt).toBeUndefined();
		expect(connection.process.alive).toBe(true);
		await expectTimeout(outcome);
		expectWithinLimit(state.settledAt! - restartedAt);
		await connection.process.exited;
		expect(connection.process.alive).toBe(false);
	});

	it("ignores a restart after the prompt succeeded", async () => {
		let restart: (() => void) | undefined;
		const first = start("hello", new AbortController().signal, (value) => { restart = value; });
		await expect(first.outcome).resolves.toHaveProperty("stopReason", "end_turn");
		expect(restart).toBeTypeOf("function");
		restart!();
		await sleep(2_500);
		expect(connection.process.alive).toBe(true);
		await expect(start("hello").outcome).resolves.toHaveProperty("stopReason", "end_turn");
	});

	it("ignores a restart after the deadline fired", async () => {
		let restart: (() => void) | undefined;
		const { outcome } = start("hang", undefined, (value) => { restart = value; });
		await expectTimeout(outcome);
		await connection.process.exited;
		expect(restart).toBeTypeOf("function");
		// A timer armed again would close the connection a second time when it fired.
		const close = vi.spyOn(connection, "close");
		restart!();
		await sleep(2_500);
		expect(close).not.toHaveBeenCalled();
		expect(unhandled).toEqual([]);
	});

	it("limits one reply to 30 minutes outside tests", async () => {
		const actual = await vi.importActual<typeof import("../src/acp/prompt-limit.js")>("../src/acp/prompt-limit.js");
		expect(actual.PROMPT_TIMEOUT_MS).toBe(1_800_000);
	});
});
