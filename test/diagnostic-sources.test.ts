import { fileURLToPath } from "node:url";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { describe, expect, it, vi } from "vitest";

import { updateLabel } from "../src/acp/events.js";
import { AntigravityProcess } from "../src/acp/process.js";
import { isolateOfflineNetwork } from "./fixtures/offline-network.js";

const ignoreTermFixture = fileURLToPath(new URL("./fixtures/ignore-term.mjs", import.meta.url));

describe.skipIf(process.platform === "win32")("process diagnostic sources", () => {
	isolateOfflineNetwork();

	it("reports that closing has started while the process is still alive", async () => {
		const child = new AntigravityProcess({
			cwd: process.cwd(),
			command: process.execPath,
			args: [ignoreTermFixture],
			shutdownGraceMs: 200,
		});
		try {
			await new Promise<void>((resolve) => child.child.stdout.once("data", () => resolve()));
			expect(child.closeStarted).toBe(false);
			const closing = child.close();
			expect(child.closeStarted).toBe(true);
			expect(child.alive).toBe(true);
			await closing;
		} finally {
			await child.close();
		}
	});

	it("counts stderr writes after the stored text has stopped changing", async () => {
		const script = [
			'process.on("SIGUSR2", () => process.stderr.write("y"));',
			'process.stderr.write("x".repeat(4096));',
			"setInterval(() => {}, 1000);",
		].join("\n");
		const child = new AntigravityProcess({ cwd: process.cwd(), command: process.execPath, args: ["-e", script] });
		try {
			expect(child.stderrWrites).toBe(0);
			// The full length means no part of the first write is still to come.
			await vi.waitFor(() => expect(child.stderrTail).toHaveLength(4096), { timeout: 4_000 });
			const before = child.stderrWrites;
			expect(before).toBeGreaterThan(0);
			process.kill(child.pid!, "SIGUSR2");
			await vi.waitFor(() => expect(child.stderrWrites).toBeGreaterThan(before), { timeout: 4_000 });
			expect(child.stderrTail).toBe("x".repeat(4096));
		} finally {
			await child.close();
		}
	});
});

describe("updateLabel", () => {
	const label = (sessionUpdate: string) =>
		updateLabel({ sessionId: "session", update: { sessionUpdate } } as unknown as SessionNotification);

	it.each([
		"user_message_chunk",
		"agent_message_chunk",
		"agent_thought_chunk",
		"tool_call",
		"tool_call_update",
		"plan",
		"available_commands_update",
		"current_mode_update",
		"config_option_update",
		"session_info_update",
		"usage_update",
	])("keeps the ACP update type %s", (type) => {
		expect(label(type)).toBe(type);
	});

	it.each(["private marker text", "constructor", "toString", "__proto__"])("maps %s to other", (type) => {
		expect(label(type)).toBe("other");
	});
});
