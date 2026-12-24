// Live check that a request beyond the old 32,000-character cap and beyond 192 KB of cumulative text
// reaches the model whole, through the real provider stream path. Owner-approved runs only: it spends
// subscription quota. Skipped unless PI_AGY_CONTEXT_LIVE names a result file and
// PI_AGY_CONTEXT_LIVE_PI_PROFILE=1 is also set. The result file holds only per-model pass/fail facts and,
// for a failure, a fixed error code: no prompt text, replies, error messages or credentials.
//
// WARNING: the Gemini part runs the Pi integration's own launch (history supervisor, file-backed login
// storage) on the Pi-owned profile, and that supervisor clears the profile's ACP history when idle.
// Run this suite only on a machine whose profile Pi owns, never on a profile you use for anything else.
// PI_AGY_CONTEXT_LIVE_PI_PROFILE=1 is your statement that this machine is such a machine.
import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityAcpError } from "../src/acp/errors.js";
import { resolveHistorySupervisorLaunch } from "../src/acp/process.js";
import { agyClaudeConnection, agyClaudeToolSchemaDir, resolveQualifiedRuntime } from "../src/acp/setup.js";
import { projectModels } from "../src/models.js";
import { createAntigravityProvider } from "../src/provider.js";
import { AntigravityRuntime, MANAGED_AUTH_MARKER } from "../src/runtime.js";

const out = process.env.PI_AGY_CONTEXT_LIVE;
const enabled = Boolean(out) && process.env.PI_AGY_CONTEXT_LIVE_PI_PROFILE === "1";
const GEMINI = ["gemini-4-hydrogen"] as const;
const CLAUDE = ["claude-sonnet-5-5", "claude-opus-5-5"] as const;
const PADDING = " pine river tree";

type AntigravityModel = Model<"antigravity-acp">;

function replyText(message: AssistantMessage): string {
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

async function turn(
	bundle: ReturnType<typeof createAntigravityProvider>,
	model: AntigravityModel,
	context: Context,
	sessionId: string,
): Promise<AssistantMessage> {
	const events = bundle.provider.streamSimple!(model, context, {
		apiKey: MANAGED_AUTH_MARKER,
		sessionId,
		signal: AbortSignal.timeout(8 * 60_000),
	});
	for await (const _event of events) { /* drain */ }
	return events.result();
}

describe.skipIf(!enabled)("live context window through the provider stream", () => {
	it("delivers the whole request and keeps continuity past 192 KB of cumulative text", { timeout: 40 * 60_000, retry: 0 }, async () => {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-context-live-")));
		const previous = process.cwd();
		process.chdir(cwd);
		// Gemini uses the qualified runtime under the history supervisor with the saved login file, the
		// launch the Pi integration uses. Claude uses the agy CLI on Pi's isolated profile.
		const geminiRuntime = new AntigravityRuntime((options) => {
			const launch = resolveQualifiedRuntime();
			const supervisor = resolveHistorySupervisorLaunch();
			return new AntigravityAcpConnection({
				...options,
				command: supervisor.command,
				shutdownGraceMs: supervisor.shutdownGraceMs,
				env: { ...process.env, AGY_ACP_FORCE_FILE_STORAGE: "1" },
				args: [...supervisor.args, "--command", launch.command, ...launch.args],
			});
		}, "default");
		const claudeRuntime = new AntigravityRuntime(agyClaudeConnection, "default", undefined, { toolSchemaDir: agyClaudeToolSchemaDir() });
		const results: Record<string, unknown>[] = [];
		try {
			const plan: Array<[AntigravityRuntime, string]> = [
				...GEMINI.map((id): [AntigravityRuntime, string] => [geminiRuntime, id]),
				...CLAUDE.map((id): [AntigravityRuntime, string] => [claudeRuntime, id]),
			];
			for (const [runtime, id] of plan) {
				const row: Record<string, unknown> = { id };
				results.push(row);
				try {
					const models = projectModels(await runtime.discoverModels(MANAGED_AUTH_MARKER)) as AntigravityModel[];
					const model = models.find((candidate) => candidate.id === id);
					if (!model) throw new Error(`model not discovered: ${id}`);
					const bundle = createAntigravityProvider(runtime);
					const sessionId = `live-context-${id}`;

					// Fresh request: AMBER at the start of the system prompt, JADE at its end.
					const messages: Context["messages"] = [
						{ role: "user", content: "Reply with the two code words from your instructions: the one at the start and the one at the end. Reply with only those two words.", timestamp: 1 },
					];
					const first = await turn(bundle, model, {
						systemPrompt: `The first code word is AMBER.${PADDING.repeat(9_300)} The last code word is JADE.`,
						messages,
					}, sessionId);
					const firstReply = replyText(first);
					row.firstStop = first.stopReason;
					row.firstHasAmber = firstReply.includes("AMBER");
					row.firstHasJade = firstReply.includes("JADE");

					// Same warm session: the cumulative text now exceeds 192 KB.
					messages.push(first, {
						role: "user",
						content: `Another code word is PEARL.${PADDING.repeat(5_700)} Now reply with all three code words you have been given in this session, the two from your instructions and this one, and nothing else.`,
						timestamp: 2,
					});
					const second = await turn(bundle, model, {
						systemPrompt: `The first code word is AMBER.${PADDING.repeat(9_300)} The last code word is JADE.`,
						messages,
					}, sessionId);
					const secondReply = replyText(second);
					row.secondStop = second.stopReason;
					row.secondHasAmber = secondReply.includes("AMBER");
					row.secondHasJade = secondReply.includes("JADE");
					row.secondHasPearl = secondReply.includes("PEARL");
				} catch (error) {
					// Fixed vocabulary only: error text can carry process stderr.
					row.error = error instanceof AntigravityAcpError ? error.code : "error";
				}
			}
		} finally {
			await Promise.allSettled([geminiRuntime.close(), claudeRuntime.close()]);
			process.chdir(previous);
			fs.writeFileSync(out!, JSON.stringify(results, null, 1), { mode: 0o600 });
			fs.rmSync(cwd, { recursive: true, force: true });
		}
		expect(results).toHaveLength(GEMINI.length + CLAUDE.length);
		for (const row of results) {
			expect(row, JSON.stringify(row)).toMatchObject({
				firstStop: "stop",
				firstHasAmber: true,
				firstHasJade: true,
				secondStop: "stop",
				secondHasAmber: true,
				secondHasJade: true,
				secondHasPearl: true,
			});
			expect(row.error).toBeUndefined();
		}
	});
});
