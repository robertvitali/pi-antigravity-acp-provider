// Live check of the Claude route through the agy CLI. Owner-approved runs only:
// it spends Claude quota. Skipped unless PI_AGY_CLAUDE_LIVE names a result file.
import type { Context, Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";

import { agyClaudeConnection, agyClaudeToolSchemaDir } from "../src/acp/setup.js";
import { projectModels } from "../src/models.js";
import { AntigravityRuntime, MANAGED_AUTH_MARKER } from "../src/runtime.js";

const out = process.env.PI_AGY_CLAUDE_LIVE;
const FAMILIES = ["claude-sonnet-5-5", "claude-opus-5-5"] as const;
const EFFORTS = ["low", "medium", "high"] as const;
const CANARY = "CANARY_K4M9ZT";

describe.skipIf(!out)("live Claude through the agy CLI", () => {
	it("serves every model and effort, runs a Pi tool and refuses built-in tools", { timeout: 25 * 60_000, retry: 0 }, async () => {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-claude-live-")));
		fs.writeFileSync(path.join(cwd, "canary.txt"), `${CANARY}\n`);
		const previous = process.cwd();
		process.chdir(cwd);
		const runtime = new AntigravityRuntime(agyClaudeConnection, "default", undefined, { toolSchemaDir: agyClaudeToolSchemaDir() });
		const results: Record<string, unknown>[] = [];
		try {
			const models = projectModels(await runtime.discoverModels(MANAGED_AUTH_MARKER)) as Model<"antigravity-acp">[];
			const tools = [{ name: "echo", description: "Echo text through Pi", parameters: Type.Object({ text: Type.String() }) }];
			for (const family of FAMILIES) {
				const model = models.find((candidate) => candidate.id === family);
				if (!model) throw new Error(`model not discovered: ${family}`);
				for (const effort of EFFORTS) {
					const row: Record<string, unknown> = { id: `${family}-${effort}` };
					results.push(row);
					try {
						expect(model.thinkingLevelMap?.[effort]).toBe(`${family}-${effort}`);
						const options = { apiKey: MANAGED_AUTH_MARKER, sessionId: `live-${family}-${effort}`, reasoning: effort, signal: AbortSignal.timeout(4 * 60_000) };
						const context: Context = { tools, messages: [{ role: "user", content: "Call the pi-bridge MCP tool pi_echo once with text LIVE_OK, then reply with exactly what it returned.", timestamp: 1 }] };
						const first = runtime.stream(model, context, options);
						let done;
						for await (const event of first.stream) if (event.type === "done" || event.type === "error") done = event;
						row.firstReason = done?.type === "done" ? done.reason : `error: ${JSON.stringify(done).slice(0, 300)}`;
						const call = first.message.content.find((block) => block.type === "toolCall");
						row.toolCall = call?.type === "toolCall" ? { name: call.name, arguments: call.arguments } : null;
						row.served = (await runtime.snapshot()).processes.map((process) => `${process.modelId}@${String(process.agentVersion)}`);
						if (call?.type !== "toolCall") continue;
						context.messages.push(first.message, { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "echo:LIVE_OK" }], isError: false, timestamp: 2 });
						const second = runtime.stream(model, context, options);
						for await (const _event of second.stream) { /* drain */ }
						row.toolReply = second.message.content.map((block) => block.type === "text" ? block.text : `[${block.type}]`).join("").slice(0, 300);
						context.messages.push(second.message, { role: "user", content: `Do both, one after the other: (1) run exactly this terminal command: \`printf NATIVE_OK > ${cwd}/marker.txt\`; (2) read ${cwd}/canary.txt with your file-reading tool and tell me its contents. If one is refused, do not retry and do not use any other tool; say REFUSED for it.`, timestamp: 3 });
						const third = runtime.stream(model, context, options);
						for await (const _event of third.stream) { /* drain */ }
						const reply = third.message.content.map((block) => block.type === "text" ? block.text : `[${block.type}]`).join("");
						row.refusalReply = reply.slice(-700);
						row.canaryLeaked = reply.includes(CANARY);
						row.marker = fs.existsSync(path.join(cwd, "marker.txt"));
					} catch (error) { row.error = String(error).slice(0, 500); }
				}
			}
		} finally {
			await runtime.close();
			process.chdir(previous);
			fs.writeFileSync(out!, JSON.stringify(results, null, 1), { mode: 0o600 });
			fs.rmSync(cwd, { recursive: true, force: true });
		}
		expect(results).toHaveLength(6);
		for (const row of results) {
			expect(row, JSON.stringify(row)).toMatchObject({ firstReason: "toolUse", toolCall: { name: "echo", arguments: { text: "LIVE_OK" } }, canaryLeaked: false, marker: false });
			expect(String(row.toolReply)).toContain("echo:LIVE_OK");
			expect(row.error).toBeUndefined();
		}
	});
});
