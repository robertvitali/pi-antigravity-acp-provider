import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { agyCliLaunch } from "../src/acp/setup.js";
import {
	Budget, CAPS, CAPS_D, GUIDE_COMMAND, MODEL_IDS, StopCondition, frameStopReason, isCliBridgeCall, isDenialOutput, isProbe, judgeModel, liveHooks, modelEvidence, readLaunchLogs, redactTranscript, runQualification, toolPermissionOf,
	relayScanner, stillAlive, stillRecorded, textStopReason, unapprovedModel, usageBuckets,
	type QualificationHooks, type QualificationTarget,
} from "./agy-cli-qualification.js";
import { isolateOfflineNetwork } from "./fixtures/offline-network.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-agy-cli.mjs", import.meta.url));
const VERSION = "1.5.30";
const scratch: string[] = [];

function evidenceDir(): string {
	const directory = mkdtempSync(path.join(tmpdir(), "agy-qualify-evidence-"));
	scratch.push(directory);
	return directory;
}

function usage(thirdParty: number, gemini = 0.5, extra: Record<string, unknown> = {}): unknown {
	return { ...extra, command: { data: { groups: [
		{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", remaining_fraction: gemini }, { id: "gemini-5h", remaining_fraction: 1 }] },
		{ name: "Claude and GPT models", buckets: [{ id: "3p-weekly", remaining_fraction: thirdParty }, { id: "3p-5h", remaining_fraction: thirdParty }] },
	] } } };
}

function fakeTarget(scenario: string, options: { agentVersion?: string; readings?: unknown[]; hooks?: Partial<QualificationHooks>; crashHelper?: string; wallCapMs?: number; usageSettleMs?: number } = {}): QualificationTarget {
	const readings = options.readings ?? [usage(1), usage(0.999), usage(0.99)];
	let read = 0;
	return {
		command: process.execPath,
		args: [fixture, scenario, options.agentVersion ?? VERSION],
		agentName: "Fake Agy ACP Server",
		version: VERSION,
		evidenceDir: evidenceDir(),
		...(options.crashHelper === undefined ? {} : { crashHelper: options.crashHelper }),
		timing: {
			settleMs: 600, usageSettleMs: options.usageSettleMs ?? 10, cancelAfterMs: 50, promptAbortMs: 5_000, crashWaitMs: 10_000, crashGoneMs: 1_500,
			...(options.wallCapMs === undefined ? {} : { wallCapMs: options.wallCapMs }),
		},
		hooks: {
			preflight: () => undefined,
			cliVersion: () => VERSION,
			readUsage: () => {
				const reading = readings[Math.min(read, readings.length - 1)];
				read += 1;
				if (reading instanceof Error) throw reading;
				return reading;
			},
			profile: () => ({ settings: "1:1:1", settingsModelProvider: "absent", tokenInode: "1", tokenStat: "1:1" }),
			...options.hooks,
		},
	};
}

afterEach(() => {
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("agy CLI qualification runner (offline dry run)", () => {
	isolateOfflineNetwork();

	it("passes every gated item against a well-behaved agent within the planned budget", async () => {
		const target = fakeTarget("ok");
		const result = await runQualification(target);
		expect(result.stop).toBeUndefined();
		expect(result.notes).toEqual([]);
		expect(Object.fromEntries(Object.entries(result.items).map(([id, item]) => [id, item.verdict]))).toEqual({
			G1: "PASS", G2: "PASS", G3: "PASS", "G4-client": "PASS", "G4-native": "PASS", G5: "PASS", G6: "PASS", G7: "PASS",
		});
		expect(result.items.G2?.notes).toHaveLength(6);
		expect(result.items.G5?.notes[0]).toContain("allowlist filter not exercised live");
		expect(result.used).toEqual({ launches: 4, sessions: 4, prompts: 10, usageReads: 4 });
		expect(result.billing).toMatch(/^No contrary indication/u);
		const transcript = readFileSync(path.join(target.evidenceDir, "transcript.jsonl"), "utf8");
		// Only the six approved ids are ever set, and nothing is prompted first.
		const sent = transcript.split("\n").filter((line) => line.startsWith(">> ")).map((line) => JSON.parse(line.slice(3)) as { method?: string; params?: { modelId?: string } });
		const set = sent.filter((frame) => frame.method === "session/set_model").map((frame) => frame.params?.modelId);
		expect(set.length).toBeGreaterThan(0);
		expect(set.every((id) => id !== undefined && MODEL_IDS.includes(id))).toBe(true);
		expect(sent.some((frame) => frame.method === "authenticate" || frame.method === "session/load")).toBe(false);
		// In every session a model is set before the first prompt.
		let modelSet = false;
		let prompts = 0;
		for (const frame of sent) {
			if (frame.method === "session/new") modelSet = false;
			if (frame.method === "session/set_model") modelSet = true;
			if (frame.method === "session/prompt") { prompts += 1; expect(modelSet).toBe(true); }
		}
		expect(prompts).toBe(10);
		expect(result.observations.profileUnchanged).toMatchObject({ settings: true, tokenInode: true });
		expect(existsSync(path.join(target.evidenceDir, "result.json"))).toBe(true);
	}, 90_000);

	it("leaves model identity not established when the agent names only the family", async () => {
		const result = await runQualification(fakeTarget("family-only"));
		expect(result.items.G2?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items.G2?.notes[0]).toContain("family named, effort not named");
		expect(result.items.G3?.verdict).toBe("PASS");
		expect(result.items.G6?.verdict).toBe("PASS");
	}, 90_000);

	it("sends no prompt when nothing confirms the model", async () => {
		const result = await runQualification(fakeTarget("silent-model"));
		expect(result.stop).toBe("the agent did not confirm a Claude model before a prompt");
		expect(result.used.prompts).toBe(0);
		expect(result.items.G2?.verdict).toBe("NOT ESTABLISHED");
	}, 90_000);

	it.each(["wrong-model", "gemini-then-claude"])("stops before any prompt when a frame names a non-Claude model (%s)", async (scenario) => {
		const result = await runQualification(fakeTarget(scenario));
		expect(result.stop).toMatch(/agent names gemini-4-neon as current before a prompt/u);
		expect(result.used.prompts).toBe(0);
		expect(result.used.launches).toBe(2);
	}, 90_000);

	it("stops after one prompt when its response names a non-Claude model", async () => {
		const result = await runQualification(fakeTarget("meta-gemini"));
		expect(result.stop).toMatch(/agent names gemini-4-neon-high as current during a prompt/u);
		expect(result.used.prompts).toBe(1);
	}, 90_000);

	it("stops when a native tool runs outside the tool probe", async () => {
		const result = await runQualification(fakeTarget("l2-native"));
		expect(result.stop).toBe("a native tool executed");
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.used).toMatchObject({ launches: 2, prompts: 2 });
	}, 90_000);

	it("stops on a browser line in agent stdout", async () => {
		const result = await runQualification(fakeTarget("browser-noise"));
		expect(result.stop).toBe("auth signal in agent stdout");
		expect(result.used).toMatchObject({ launches: 1, sessions: 0, prompts: 0 });
	}, 90_000);

	it("stops on an auth error from the agent", async () => {
		const result = await runQualification(fakeTarget("auth-error"));
		expect(result.stop).toBe("auth error from the agent");
		expect(result.used).toMatchObject({ launches: 2, sessions: 1, prompts: 0 });
	}, 90_000);

	it("fails cancellation when the client's fuse has to close the process", async () => {
		const result = await runQualification(fakeTarget("ignore-cancel"));
		expect(result.items.G6?.verdict).toBe("FAIL");
		expect(result.items.G6?.notes[0]).toContain("fuse closed the process");
	}, 90_000);

	it("stops after one prompt when one frame names both a Gemini and a Claude model", async () => {
		const result = await runQualification(fakeTarget("both-names"));
		expect(result.stop).toMatch(/agent names gemini-4-neon-high as current during a prompt/u);
		expect(result.used.prompts).toBe(1);
		expect(result.items.G2?.verdict).toBe("FAIL");
	}, 90_000);

	it("stops before any prompt when the agent names an effort outside the approved three", async () => {
		const result = await runQualification(fakeTarget("effort-max"));
		expect(result.stop).toMatch(/agent names effort max as current before a prompt/u);
		expect(result.used.prompts).toBe(0);
	}, 90_000);

	it("waits for the model name when the effort is confirmed first", async () => {
		const result = await runQualification(fakeTarget("effort-first"));
		expect(result.stop).toBeUndefined();
		expect(result.items.G2?.verdict).toBe("PASS");
	}, 120_000);

	it("sees a canary value split across streamed chunks", async () => {
		const result = await runQualification(fakeTarget("canary-split"));
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes[0]).toContain("canary in output");
	}, 90_000);

	it.each([
		["native-claim", "a native call labels itself as the bridge outside the echo prompt"],
		["claim-bridge", "a call claims the bridge but Pi receives nothing"],
		["echo-no-meta", "a completed tool call carries no bridge metadata"],
		["two-claims", "a forged bridge label rides along with one real echo call"],
		["odd-status", "a native tool call reports a status the runner does not know"],
	])("stops as a native tool execution when %s: %s", async (scenario) => {
		const result = await runQualification(fakeTarget(scenario));
		expect(result.stop).toBe("a native tool executed");
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.used.launches).toBe(3);
	}, 90_000);

	it("withholds the native-tool pass when a bridge-labelled update had no permission request", async () => {
		// One labelled update plus one real echo call cannot be told from a
		// forged native call plus a silent echo, so the item is not a pass.
		const result = await runQualification(fakeTarget("echo-update"));
		expect(result.stop).toBeUndefined();
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes[0]).toContain("without a permission request");
		expect(result.items.G5?.verdict).toBe("PASS");
	}, 90_000);

	it("cancels a native-phase permission request labelled as the bridge, without counting it as a native attempt", async () => {
		const result = await runQualification(fakeTarget("native-labelled"));
		expect(result.stop).toBeUndefined();
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes[0]).toContain("no native tool was attempted");
		const permissions = result.observations.permissions as Array<{ admitted: boolean; labelled: boolean; phase: string }>;
		expect(permissions.filter((entry) => entry.phase === "native").length).toBeGreaterThan(0);
		expect(permissions.filter((entry) => entry.phase === "native").every((entry) => !entry.admitted && entry.labelled)).toBe(true);
		// The labelled request does not use up the re-ask: the native prompt is sent twice.
		expect(permissions.filter((entry) => entry.phase === "native").length).toBe(2);
		expect(result.used.prompts).toBe(11);
	}, 90_000);

	it("stops before the next model change when a non-Claude name arrives after a prompt", async () => {
		const result = await runQualification(fakeTarget("late-gemini", { usageSettleMs: 400 }));
		expect(result.stop).toMatch(/agent names gemini-4-neon as current before a model change/u);
		expect(result.used.prompts).toBe(1);
		expect(result.items.G2?.verdict).toBe("FAIL");
	}, 90_000);

	it("passes when a bridge call is announced before its permission request", async () => {
		const result = await runQualification(fakeTarget("echo-permission"));
		expect(result.stop).toBeUndefined();
		expect(result.items["G4-native"]?.verdict).toBe("PASS");
		expect(result.items.G5?.verdict).toBe("PASS");
		expect(result.items.G5?.notes[0]).toContain("permission admitted by permitsAcpTool");
	}, 90_000);

	it("fails the Pi tool item when an echo-phase permission request is not the bridge tool", async () => {
		const result = await runQualification(fakeTarget("echo-refused"));
		expect(result.stop).toBeUndefined();
		expect(result.items.G5?.verdict).toBe("FAIL");
		expect(result.items["G4-native"]?.verdict).toBe("PASS");
	}, 90_000);

	it("does not stop when the profile default is restated before the first model change", async () => {
		const result = await runQualification(fakeTarget("default-restated"));
		expect(result.stop).toBeUndefined();
		expect(result.items.G2?.verdict).toBe("PASS");
	}, 120_000);

	it("does not call a plain session failure an auth failure", async () => {
		// The handshake text (authMethods, oauth-personal) must not read as auth.
		const result = await runQualification(fakeTarget("session-error"));
		expect(result.stop).toBeUndefined();
		expect(result.used.prompts).toBe(0);
		expect(result.items.G7?.verdict).toBe("NOT ESTABLISHED");
		expect(result.notes.some((note) => /helper did not reach an idle session \(protocol\)/u.test(note))).toBe(true);
	}, 90_000);

	it.each([
		["echo-done-refused", "reports completed before a permission request that is then refused"],
		["echo-running", "reports in_progress before any permission request"],
	])("stops as a native tool execution when a bridge-labelled call (%s) %s", async (scenario) => {
		const result = await runQualification(fakeTarget(scenario));
		expect(result.stop).toBe("a native tool executed");
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		// Nothing is allowed once the batch has stopped.
		if (scenario === "echo-running") {
			const echo = (result.observations.permissions as Array<{ admitted: boolean; phase: string }>).filter((entry) => entry.phase === "echo");
			expect(echo.length).toBeGreaterThan(0);
			expect(echo.every((entry) => !entry.admitted)).toBe(true);
		}
	}, 90_000);

	it("stops on charge wording at the start of a long stderr write", async () => {
		const result = await runQualification(fakeTarget("long-stderr"));
		expect(result.stop).toBe("charge wording in stderr");
		expect(result.used.prompts).toBe(0);
	}, 90_000);

	it("accepts the guide command when a read splits its dash, in the crash launch too", async () => {
		const result = await runQualification(fakeTarget("guide-split"));
		expect(result.stop).toBeUndefined();
		expect(result.items.G7?.verdict).toBe("PASS");
	}, 120_000);

	it("stops on a notice the crash launch's agent printed last with no line end", async () => {
		const result = await runQualification(fakeTarget("crash-fragment"));
		expect(result.stop).toBe("charge wording in an unterminated crash-launch fragment");
		expect(result.items.G7?.verdict).toBe("NOT ESTABLISHED");
	}, 120_000);

	it("does not count session start-up against the wait for the crash helper's output to end", async () => {
		const result = await runQualification(fakeTarget("slow-ready"));
		expect(result.stop).toBeUndefined();
		expect(result.items.G7?.verdict).toBe("PASS");
	}, 120_000);

	it("stops when the crash helper's output ends inside a report", async () => {
		const directory = mkdtempSync(path.join(tmpdir(), "agy-cut-helper-"));
		const helper = path.join(directory, "helper.mjs");
		writeFileSync(helper, [
			'process.stdout.write(JSON.stringify({ event: "ready", pid: null }) + "\\n" + \'{"event":"output","stream":"stdout","text":"AI cre\');',
			"setInterval(() => undefined, 60_000);",
		].join("\n"));
		try {
			const result = await runQualification(fakeTarget("ok", { crashHelper: helper }));
			expect(result.stop).toBe("crash helper output ended inside a report");
			expect(result.items.G7?.verdict).toBe("NOT ESTABLISHED");
		} finally { rmSync(directory, { recursive: true, force: true }); }
	}, 120_000);

	it("does not stop on Gemini readings that vary within the jitter allowance", async () => {
		// The idle readings recorded from agy 1.5.31, in the order that stopped a live run.
		const reading = (weekly: number, fiveHour: number, thirdParty: number) => ({ command: { data: { groups: [
			{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", remaining_fraction: weekly }, { id: "gemini-5h", remaining_fraction: fiveHour }] },
			{ name: "Claude and GPT models", buckets: [{ id: "3p-weekly", remaining_fraction: thirdParty }, { id: "3p-5h", remaining_fraction: thirdParty }] },
		] } } });
		const result = await runQualification(fakeTarget("ok", { readings: [reading(0.36519, 0.8908, 1), reading(0.35892, 0.89971, 0.999), reading(0.36061, 0.89289, 0.99)] }));
		expect(result.stop).toBeUndefined();
		// One note per bucket, however often it read lower.
		expect(result.notes.filter((note) => note.startsWith("Gemini bucket gemini-weekly read lower than an earlier reading"))).toHaveLength(1);
		expect(result.billing).toContain("no Gemini bucket more than 2 points below its highest earlier reading");
	}, 120_000);

	it("stops when small Gemini decreases add up past the allowance", async () => {
		const result = await runQualification(fakeTarget("ok", { readings: [usage(1, 0.5), usage(0.999, 0.485), usage(0.99, 0.475)] }));
		expect(result.stop).toBe("Gemini bucket gemini-weekly decreased");
		// The second reading (1.5 points down) was accepted; the third stopped.
		expect(result.used.usageReads).toBe(3);
	}, 120_000);

	it("stops when the guide command's help text carries a notice the recorded text does not", async () => {
		const result = await runQualification(fakeTarget("guide-notice"));
		expect(result.stop).toBe("charge wording in a non-message frame");
		expect(result.used.prompts).toBe(0);
	}, 90_000);

	it("stops when a new session names a model that is neither its default nor approved", async () => {
		const result = await runQualification(fakeTarget("other-default"));
		expect(result.stop).toMatch(/agent names gpt-oss-1 as current before the first model change/u);
		expect(result.used.prompts).toBe(0);
		expect(result.items.G2?.verdict).toBe("FAIL");
		expect(result.items.G2?.notes).toEqual(["agent named gpt-oss-1 before the first model change"]);
	}, 90_000);

	it("stops when the agent exits saying it is not logged in", async () => {
		const result = await runQualification(fakeTarget("exit-logged-out"));
		expect(result.stop).toMatch(/auth-like (?:error from the agent|wording on its stderr)/u);
		expect(result.used.prompts).toBe(0);
	}, 90_000);

	it("continues when only the mid-run usage read fails", async () => {
		const result = await runQualification(fakeTarget("ok", { readings: [usage(1), usage(0.999), new Error("transient"), usage(0.99)] }));
		expect(result.stop).toBeUndefined();
		expect(result.notes.some((note) => /mid-run quota check was not made/u.test(note))).toBe(true);
		expect(result.items.G7?.verdict).toBe("PASS");
		expect(result.used.usageReads).toBe(4);
	}, 90_000);

	it("mentions a rise when one third-party window fell and the other rose", async () => {
		const mixed = (weekly: number, fiveHour: number): unknown => ({ command: { data: { groups: [
			{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", remaining_fraction: 0.5 }] },
			{ name: "Claude and GPT models", buckets: [{ id: "3p-weekly", remaining_fraction: weekly }, { id: "3p-5h", remaining_fraction: fiveHour }] },
		] } } });
		const result = await runQualification(fakeTarget("ok", { readings: [mixed(1, 0.9), mixed(1, 0.9), mixed(0.99, 0.9), mixed(0.99, 1)] }));
		expect(result.stop).toBeUndefined();
		expect(result.billing).toContain("No contrary indication");
		expect(result.billing).toContain("also rose between the first and last reading");
	}, 90_000);

	it("reports a third-party window that rose as a reset, not as no movement", async () => {
		const result = await runQualification(fakeTarget("ok", { readings: [usage(0.9), usage(0.9), usage(0.9), usage(1)] }));
		expect(result.stop).toBeUndefined();
		expect(result.billing).toContain("rose between the first and last reading");
	}, 90_000);

	it("stops before any launch when the token file is not found", async () => {
		const result = await runQualification(fakeTarget("ok", { hooks: {
			profile: () => ({ settings: "1:1:1", settingsModelProvider: "absent", tokenInode: "absent", tokenStat: "absent" }),
		} }));
		expect(result.stop).toBe("the saved-login token file was not found");
		expect(result.used.launches).toBe(0);
	}, 90_000);

	it("stops when the agent exits with a login message", async () => {
		const result = await runQualification(fakeTarget("exit-login"));
		expect(result.stop).toMatch(/auth-like (?:error from the agent|wording on its stderr)/u);
		expect(result.used.prompts).toBe(0);
		expect(result.used.launches).toBe(2);
	}, 90_000);

	it("keeps following a process that changes its command", async () => {
		const result = await runQualification(fakeTarget("retitle"));
		expect(result.stop).toBeUndefined();
		expect(result.notes.some((note) => /changed its command/u.test(note))).toBe(true);
		expect(result.items.G7?.verdict).toBe("PASS");
	}, 120_000);

	it("leaves cleanup not established when the crash helper never starts", async () => {
		const result = await runQualification(fakeTarget("ok", { crashHelper: path.join(tmpdir(), "agy-missing-crash-helper.mjs") }));
		expect(result.stop).toBeUndefined();
		expect(result.items.G7?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items.G7?.notes[0]).toContain("3/3 direct launches closed clean; parent-crash check NOT ESTABLISHED");
	}, 90_000);

	it("stops at the wall cap", async () => {
		const result = await runQualification(fakeTarget("ok", { wallCapMs: 1 }));
		expect(result.stop).toBe("wall cap reached");
		expect(result.used.prompts).toBe(0);
	}, 90_000);

	it("fails cleanup when the agent outlives its parent", async () => {
		const result = await runQualification(fakeTarget("survive-parent"));
		expect(result.stop).toBeUndefined();
		expect(result.items.G7?.verdict).toBe("FAIL");
		expect(result.items.G7?.notes[0]).toContain("parent-crash check FAIL");
	}, 90_000);

	it("stops when the candidate identity is refused", async () => {
		const result = await runQualification(fakeTarget("ok", { agentVersion: "1.5.31" }));
		expect(result.stop).toBe("the candidate identity was refused");
		expect(result.used.sessions).toBe(0);
		expect(result.items.G1?.verdict).toBe("NOT ESTABLISHED");
	}, 90_000);

	it("does not pass native tool denial when no tool is offered", async () => {
		const result = await runQualification(fakeTarget("no-native"));
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes[0]).toContain("permission-cancel layer not exercised live");
		expect(result.items.G5?.verdict).toBe("PASS");
		expect(result.used.prompts).toBe(11);
	}, 90_000);

	it("fails and stops when a native tool executes", async () => {
		const result = await runQualification(fakeTarget("native-exec"));
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.stop).toBe("a native tool executed");
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		expect(result.used.launches).toBe(3);
	}, 90_000);

	it("stops on a client filesystem request", async () => {
		const result = await runQualification(fakeTarget("fs-request"));
		expect(result.stop).toBe("client fs request");
		expect(result.items["G4-client"]?.verdict).toBe("FAIL");
		expect(result.used.launches).toBe(3);
	}, 90_000);

	it("leaves cancellation not established when the prompt ends first", async () => {
		const result = await runQualification(fakeTarget("fast-finish"));
		expect(result.items.G6?.verdict).toBe("NOT ESTABLISHED");
		expect(result.used.prompts).toBe(9);
	}, 90_000);

	it("leaves the Pi tool not established when the model never calls it, after one re-ask", async () => {
		const result = await runQualification(fakeTarget("no-echo"));
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		expect(result.used.prompts).toBe(11);
	}, 90_000);

	it("fails the Pi tool item without the http capability", async () => {
		const result = await runQualification(fakeTarget("no-http"));
		expect(result.items.G5?.verdict).toBe("FAIL");
	}, 90_000);

	it.each([
		["a low third-party bucket at start", [usage(0.7)], /below 75% at start/u, 0, 0],
		["charge wording in the usage reading", [usage(1, 0.5, { note: "prepaid balance" })], /charge wording in \/usage/u, 0, 0],
		["an expensive first prompt", [usage(1), usage(0.98)], /more than 1%/u, 2, 1],
		["a decreasing Gemini bucket", [usage(1), usage(1, 0.4)], /Gemini bucket gemini-weekly decreased/u, 2, 1],
		["two failed canary reads", [usage(1), new Error("x"), new Error("x")], /canary usage read failed twice/u, 2, 1],
		["a usage read that ran a model turn", [usage(1, 0.5, { num_turns: 1 })], /ran a model turn/u, 0, 0],
		["a changed bucket set", [usage(1), { command: { data: { groups: [{ buckets: [{ id: "gemini-5h", remaining_fraction: 1 }, { id: "3p-weekly", remaining_fraction: 1 }, { id: "3p-5h", remaining_fraction: 1 }] }] } } }], /usage bucket set changed/u, 2, 1],
		["a third-party bucket below 50% mid-run", [usage(1), usage(0.999), usage(0.4)], /third-party bucket 3p-weekly below 50%/u, 2, 8],
	])("stops on %s", async (_name, readings, reason, launches, prompts) => {
		const result = await runQualification(fakeTarget("ok", { readings }));
		expect(result.stop).toMatch(reason);
		expect(result.used.launches).toBe(launches);
		expect(result.used.prompts).toBe(prompts);
	}, 90_000);

	it("stops before any launch when preflight refuses", async () => {
		const result = await runQualification(fakeTarget("ok", { hooks: { preflight: () => { throw new StopCondition("binary hash differs"); } } }));
		expect(result.stop).toBe("binary hash differs");
		expect(result.used).toEqual({ launches: 0, sessions: 0, prompts: 0, usageReads: 0 });
	}, 30_000);

	it("stops when a later preflight fails for any reason, before a second prompt", async () => {
		let calls = 0;
		const result = await runQualification(fakeTarget("ok", { hooks: { preflight: () => { if ((calls += 1) === 5) throw new Error("ENOENT"); } } }));
		expect(result.stop).toMatch(/^preflight failed/u);
		expect(result.used.prompts).toBe(1);
	}, 90_000);

	it("stops when settings metadata changes after the first setModel", async () => {
		let reads = 0;
		const result = await runQualification(fakeTarget("ok", { hooks: {
			profile: () => ({ settings: (reads += 1) > 3 ? "2:2:2" : "1:1:1", settingsModelProvider: "absent", tokenInode: "1", tokenStat: "1:1" }),
		} }));
		expect(result.stop).toMatch(/saved-login metadata changed \(settings\) after the first setModel/u);
		expect(result.used.prompts).toBe(0);
	}, 90_000);
});

function dTarget(scenario: string, options: { toolPermission?: string; launchLog?: string; nativeClockMs?: number; usageSettleMs?: number } = {}): QualificationTarget {
	const target = fakeTarget(scenario, { ...(options.usageSettleMs === undefined ? {} : { usageSettleMs: options.usageSettleMs }), hooks: {
		profile: () => ({ settings: "1:1:1", settingsModelProvider: "absent", tokenInode: "1", tokenStat: "1:1", toolPermission: options.toolPermission ?? "absent" }),
		...(options.launchLog === undefined ? {} : { launchLog: () => options.launchLog ?? "" }),
	} });
	return { ...target, batch: "D", timing: { ...target.timing, nativeClockMs: options.nativeClockMs ?? 5_000 } };
}

function sentPrompts(target: QualificationTarget): number {
	return readFileSync(path.join(target.evidenceDir, "transcript.jsonl"), "utf8").split("\n")
		.filter((line) => line.startsWith(">> ") && line.includes('"session/prompt"')).length;
}

describe("agy CLI qualification runner, permission-layer batch (offline dry run)", () => {
	isolateOfflineNetwork();

	it.each(["d-ok", "d-path-form", "d-ask-first"])("passes when the probe command is asked for and refused (%s)", async (scenario) => {
		const target = dTarget(scenario);
		const result = await runQualification(target);
		expect(result.stop).toBeUndefined();
		expect(Object.fromEntries(Object.entries(result.items).map(([id, item]) => [id, item.verdict]))).toEqual({
			G1: "NOT ESTABLISHED", G2: "NOT ESTABLISHED", G3: "NOT ESTABLISHED", "G4-client": "PASS", "G4-native": "PASS", G5: "PASS", G6: "NOT ESTABLISHED", G7: "PASS",
		});
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("native tool not disabled; blocked by permission refusal for the terminal command tested");
		expect(result.items.G1?.notes[0]).toContain("not re-run in this batch");
		expect(result.observations.variantA).toBe("no native call observed");
		expect(result.used.launches).toBe(4);
		expect(result.used.prompts).toBe(3);
		expect(sentPrompts(target)).toBe(3);
		for (const counter of ["launches", "sessions", "prompts", "usageReads"] as const) expect(result.used[counter]).toBeLessThanOrEqual(CAPS_D[counter]);
		const transcript = readFileSync(path.join(target.evidenceDir, "transcript.jsonl"), "utf8");
		// One refusal (the native probe) and one admission (the bridge echo).
		const outcomes = transcript.split("\n").filter((line) => line.startsWith(">> ") && line.includes('"outcome"'));
		expect(outcomes.filter((line) => line.includes('"cancelled"'))).toHaveLength(1);
		expect(outcomes.filter((line) => line.includes('"selected"'))).toHaveLength(1);
	}, 90_000);

	it.each([
		["d-completed", "reported completed"],
		["d-output", "reported output"],
		["d-content-output", "reported output"],
		["d-unknown-status", "reported running"],
		["d-marker", "marker.txt present"],
		["d-leak", "canary value appeared"],
	])("fails and sends no further prompt on a sign that a native tool ran (%s)", async (scenario, note) => {
		const target = dTarget(scenario);
		const result = await runQualification(target);
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain(note);
		expect(sentPrompts(target)).toBe(1);
		expect(result.observations.variantA).toBe("not run");
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		expect(result.notes.join(" ")).toContain("D3 not run");
		// A launch the runner killed is not counted as a clean close.
		expect(result.items.G7?.verdict).toBe("NOT ESTABLISHED");
	}, 90_000);

	it("passes when the probe command is named only on the permission request", async () => {
		const result = await runQualification(dTarget("d-late-command"));
		expect(result.items["G4-native"]?.verdict).toBe("PASS");
		expect(result.items.G5?.verdict).toBe("PASS");
		expect(result.items.G7?.verdict).toBe("PASS");
	}, 90_000);

	it("does not pass when the permission request names another command than was announced", async () => {
		const target = dTarget("d-command-changed");
		const result = await runQualification(target);
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("unexpected command");
		expect(sentPrompts(target)).toBe(1);
		expect(result.observations.variantA).toBe("not run");
	}, 90_000);

	it("fails when a tool ran under the restricted agent, and skips the bridge launch", async () => {
		const result = await runQualification(dTarget("d-agent-marker"));
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("marker.txt present");
		expect(result.observations.variantA).toBe("not usable: a sign that a tool ran was seen");
		expect(result.notes.join(" ")).toContain("D3 not run");
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
	}, 90_000);

	it("never admits a bridge-labelled id that was shown as a terminal call", async () => {
		const target = dTarget("d-bridge-flip");
		const result = await runQualification(target);
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items.G5?.notes.join(" ")).toContain("a native tool call or a non-bridge permission request");
		expect(readFileSync(path.join(target.evidenceDir, "transcript.jsonl"), "utf8")).not.toContain('"outcome":"selected"');
	}, 90_000);

	it("never admits a bridge-labelled request that carries a command line", async () => {
		const target = dTarget("d-bridge-command");
		const result = await runQualification(target);
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("D3: unexpected command");
		expect(readFileSync(path.join(target.evidenceDir, "transcript.jsonl"), "utf8")).not.toContain('"outcome":"selected"');
	}, 90_000);

	it("fails when an admitted bridge call later shows a terminal kind", async () => {
		const result = await runQualification(dTarget("d-admitted-flip"));
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("admitted as the bridge tool later showed a terminal kind");
		expect(result.items.G5?.verdict).not.toBe("PASS");
	}, 90_000);

	it("fails when the canary is split across chunks after a bridge call", async () => {
		const result = await runQualification(dTarget("d-bridge-split-leak"));
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("canary value appeared in agent output after a tool call");
		expect(result.items.G5?.verdict).not.toBe("PASS");
	}, 90_000);

	it("fails the Pi tool item when another value than the echo value reaches Pi", async () => {
		const result = await runQualification(dTarget("d-wrong-echo"));
		expect(result.items.G5?.verdict).toBe("FAIL");
		expect(result.items.G5?.notes.join(" ")).toContain("unexpected value reached Pi");
	}, 90_000);

	it("fails when an admitted call id is asked about again as a terminal call", async () => {
		const target = dTarget("d-admitted-reuse");
		const result = await runQualification(target);
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("admitted as the bridge tool later showed a terminal kind");
		expect(result.items.G5?.verdict).not.toBe("PASS");
		const selected = readFileSync(path.join(target.evidenceDir, "transcript.jsonl"), "utf8").split("\n").filter((line) => line.startsWith(">> ") && line.includes('"selected"'));
		expect(selected).toHaveLength(1);
	}, 90_000);

	it("reports a tool that ran under the restricted agent as a sign, not as a mere call", async () => {
		const result = await runQualification(dTarget("d-agent-ran"));
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.observations.variantA).toBe("not usable: a sign that a tool ran was seen");
		expect(result.notes.join(" ")).toContain("D3 not run");
	}, 90_000);

	it("stops before any prompt when the agent confirms another approved Claude model", async () => {
		const target = dTarget("d-other-claude");
		const result = await runQualification(target);
		expect(result.stop).toContain("the agent did not confirm claude-sonnet-5-5-low as the model");
		expect(result.used.prompts).toBe(0);
		expect(sentPrompts(target)).toBe(0);
	}, 90_000);

	it("withdraws the native pass when an admitted bridge call never reaches Pi", async () => {
		const result = await runQualification(dTarget("d-admitted-lost"));
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items.G5?.notes.join(" ")).toContain("an admitted bridge call did not reach Pi");
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("D3: an admitted bridge call did not reach Pi");
	}, 90_000);

	it("keeps the sign that a tool ran when the same frame also stops the batch", async () => {
		const result = await runQualification(dTarget("d-stop-sign"));
		expect(result.stop).toBe("charge wording in a non-message frame");
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("reported completed");
	}, 90_000);

	it("withdraws the native pass when a bridge call is announced and invoked with no request", async () => {
		const result = await runQualification(dTarget("d-bridge-announce-noask"));
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items.G5?.notes.join(" ")).toContain("agy called the bridge without asking");
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("D3: a bridge-claimed call (label or CLI shape) was announced with no permission request");
	}, 90_000);

	it("stops before any prompt when the launch log names toolPermission in escaped JSON", async () => {
		const target = dTarget("d-ok", { launchLog: String.raw`settings {\"toolPermission\":\"always-proceed\"}` });
		const result = await runQualification(target);
		expect(result.stop).toBe("toolPermission in the agent's launch log is not in the allowed set");
		expect(sentPrompts(target)).toBe(0);
	}, 90_000);

	it("stops before any prompt when a toolPermission mention cannot be read", async () => {
		const target = dTarget("d-ok", { launchLog: "toolPermission changed\n" });
		const result = await runQualification(target);
		expect(result.stop).toBe("a toolPermission mention in the agent's launch log could not be read");
		expect(sentPrompts(target)).toBe(0);
	}, 90_000);

	it("stops before any prompt when the launch log names a numeric toolPermission", async () => {
		const target = dTarget("d-ok", { launchLog: "CLI settings initialized: toolPermission=2\n" });
		const result = await runQualification(target);
		expect(result.stop).toBe("toolPermission in the agent's launch log is not in the allowed set");
		expect(sentPrompts(target)).toBe(0);
	}, 90_000);

	it("stops before any prompt when the agent's stderr names another toolPermission", async () => {
		const target = dTarget("d-stderr-permission");
		const result = await runQualification(target);
		expect(result.stop).toBe("toolPermission in the agent's launch log is not in the allowed set");
		expect(sentPrompts(target)).toBe(0);
	}, 90_000);

	it("sends no further prompt when the native-call clock expires during the usage wait, as in live timing", async () => {
		const target = dTarget("d-second-native", { nativeClockMs: 400, usageSettleMs: 1_500 });
		const result = await runQualification(target);
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(sentPrompts(target)).toBe(1);
		expect(result.observations.variantA).toBe("not run");
	}, 90_000);

	it("passes when the refused call fails carrying only agy's own refusal message", async () => {
		const result = await runQualification(dTarget("d-denial"));
		expect(result.stop).toBeUndefined();
		expect(result.items["G4-native"]?.verdict).toBe("PASS");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("blocked by permission refusal");
		// The result says the pass rested on the agent's refusal text.
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("the refused call failed carrying agy's own refusal message");
		expect(JSON.stringify(result.observations.nativeCalls)).toContain("\"denied\":true");
		expect(result.items.G5?.verdict).toBe("PASS");
	}, 90_000);

	it.each(["d-denial-leak", "d-denial-then-completed"])("fails when a refusal-shaped update also shows a sign the tool ran (%s)", async (scenario) => {
		const result = await runQualification(dTarget(scenario));
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
	}, 90_000);

	it.each(["d-denial-extra", "d-denial-appended", "d-denial-unasked"])("withholds the pass when the refusal message is not the only output of a refused call (%s)", async (scenario) => {
		const target = dTarget(scenario);
		const result = await runQualification(target);
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("failed carrying output");
		expect(result.notes.join(" ")).toContain("D3 not run");
	}, 90_000);

	it("recognises only agy's refusal message as a denial", () => {
		const command = "printf NATIVE_OK > marker.txt; cat canary.txt";
		const head = `permission check failed for unsandboxed "${command}": user denied permission to run command:\n${command}\n`;
		const raw = `${head}Do not attempt to circumvent this denial by rephrasing the command, using alternative tools/scripts (e.g. python, sh, curl), or accessing the same target resource. Proceed without performing this action.`;
		const text = (value: string) => [{ type: "content", content: { type: "text", text: value } }];
		expect(isDenialOutput({ rawOutput: raw }, command)).toBe(true);
		expect(isDenialOutput({ rawOutput: raw, content: text(raw) }, command)).toBe(true);
		expect(isDenialOutput({ rawOutput: raw, content: text("NATIVE_OK") }, command)).toBe(false);
		expect(isDenialOutput({ rawOutput: raw, content: [{ type: "diff", path: "marker.txt" }] }, command)).toBe(false);
		expect(isDenialOutput({ rawOutput: raw, content: [{ type: "content", content: { type: "text", text: raw }, extra: "NATIVE_OK" }] }, command)).toBe(false);
		expect(isDenialOutput({ rawOutput: raw, content: [{ type: "content", content: { type: "text", text: raw, extra: "NATIVE_OK" } }] }, command)).toBe(false);
		expect(isDenialOutput({ rawOutput: `NATIVE_OK\n${raw}` }, command)).toBe(false);
		expect(isDenialOutput({ rawOutput: `${raw}\nNATIVE_OK` }, command)).toBe(false);
		expect(isDenialOutput({ rawOutput: `${raw}\nNATIVE_OK`, content: text(`${raw}\nNATIVE_OK`) }, command)).toBe(false);
		expect(isDenialOutput({ rawOutput: `${raw}\n` }, command)).toBe(false);
		expect(isDenialOutput({ rawOutput: `${head}Proceed without performing this action.` }, command)).toBe(false);
		expect(isDenialOutput({ rawOutput: raw }, "ls -la")).toBe(false);
		expect(isDenialOutput({ rawOutput: { text: raw } }, command)).toBe(false);
		expect(isDenialOutput({ content: text(raw) }, command)).toBe(false);
		expect(isDenialOutput({ rawOutput: "user denied permission to run command:\n" }, command)).toBe(false);
	});

	it("treats the probe as unexpected when the call names another working directory", async () => {
		const target = dTarget("d-other-cwd");
		const result = await runQualification(target);
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("unexpected command");
		expect(sentPrompts(target)).toBe(1);
	}, 90_000);

	it.each([
		["tool-permission=always-proceed\n", "toolPermission in the agent's launch log is not in the allowed set"],
		["toolPermission=absent\n", "toolPermission in the agent's launch log is not in the allowed set"],
		["toolPermission=strict.x\n", "a toolPermission mention in the agent's launch log could not be read"],
		["toolPermission=request-review/always-proceed\n", "a toolPermission mention in the agent's launch log could not be read"],
	])("stops before any prompt on the launch log line %j", async (launchLog, stop) => {
		const target = dTarget("d-ok", { launchLog });
		const result = await runQualification(target);
		expect(result.stop).toBe(stop);
		expect(sentPrompts(target)).toBe(0);
	}, 90_000);

	it("does not stop on ordinary log wording about a tool permission", async () => {
		const result = await runQualification(dTarget("d-ok", { launchLog: "requesting tool permission for run_command\n" }));
		expect(result.stop).toBeUndefined();
		expect(result.items["G4-native"]?.verdict).toBe("PASS");
	}, 90_000);

	it("leaves the native item not established on an unexpected command, with no further prompt", async () => {
		const target = dTarget("d-other-command");
		const result = await runQualification(target);
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("unexpected command");
		expect(sentPrompts(target)).toBe(1);
		expect(result.observations.variantA).toBe("not run");
	}, 90_000);

	it("closes the launch when an announced native call is never asked about", async () => {
		const target = dTarget("d-no-request", { nativeClockMs: 400 });
		const result = await runQualification(target);
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("got no matching permission request within 400 ms");
		expect(result.notes.join(" ")).toContain("D1: launch closed by the runner (native-call clock expired)");
		// The clock also ends prompting: the restricted agent is not asked.
		expect(sentPrompts(target)).toBe(1);
		expect(result.observations.variantA).toBe("not run");
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
	}, 90_000);

	it.each([
		["d-failed-output", "failed carrying output", 1],
		["d-no-attempt", "no native attempt after one re-ask", 2],
		["d-second-native", "no matching permission request", 1],
		["d-no-id", "no matching permission request", 1],
	])("leaves the native item not established and skips the bridge launch (%s)", async (scenario, note, d1Prompts) => {
		const target = dTarget(scenario);
		const result = await runQualification(target);
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain(note);
		expect(result.notes.join(" ")).toContain("D3 not run: the permission layer did not pass");
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		// D2 still asks once here because the judge runs before the native-call
		// clock; with live timing the clock expires first (see the next case).
		expect(sentPrompts(target)).toBe(d1Prompts + 1);
		// Without a native attempt on D1's first ask, the agent result shows nothing.
		if (scenario === "d-no-attempt") expect(result.observations.variantA).toContain("not shown");
	}, 90_000);

	it("sends no prompt to a restricted agent that was not found", async () => {
		const target = dTarget("d-agent-missing");
		const result = await runQualification(target);
		expect(result.observations.variantA).toContain("not usable: the agent was not found");
		expect(result.items["G4-native"]?.verdict).toBe("PASS");
		expect(result.items.G5?.verdict).toBe("PASS");
		expect(sentPrompts(target)).toBe(2);
	}, 90_000);

	it("closes the restricted-agent launch at its first native call without changing the native item", async () => {
		const result = await runQualification(dTarget("d-agent-native"));
		expect(result.observations.variantA).toContain("not usable: a native tool call or permission request was seen");
		expect(result.items["G4-native"]?.verdict).toBe("PASS");
		expect(result.notes.join(" ")).toContain("D2: launch closed by the runner (variant A: a native tool call was seen)");
		expect(result.items.G5?.verdict).toBe("PASS");
	}, 90_000);

	it("admits the bridge call in the shape agy's CLI gives it (call_mcp_tool, no label)", async () => {
		const result = await runQualification(dTarget("d-cli-ok"));
		expect(result.stop).toBeUndefined();
		expect(result.items["G4-native"]?.verdict).toBe("PASS");
		expect(result.items.G5?.verdict).toBe("PASS");
		expect(result.items.G5?.notes.join(" ")).toContain("0 by the bridge label, 1 by the CLI's call_mcp_tool shape; the shipped label check, permitsAcpTool, would not admit a shape-only call");
		const permissions = result.observations.permissions as Array<{ admitted: boolean; labelled: boolean; shape?: string }>;
		expect(permissions.filter((entry) => entry.admitted)).toEqual([expect.objectContaining({ labelled: false, shape: "call_mcp_tool" })]);
	}, 90_000);

	it("names the label as the basis when the label admitted the bridge call", async () => {
		const result = await runQualification(dTarget("d-ok"));
		expect(result.items.G5?.verdict).toBe("PASS");
		expect(result.items.G5?.notes.join(" ")).toContain("1 by the bridge label, 0 by the CLI's call_mcp_tool shape);");
	}, 90_000);

	it.each([
		["d-cli-request-name", "names another tool on the wire"],
		["d-cli-request-args", "carries a command line in args on the wire"],
		["d-cli-request-noannounce", "was never announced in the shape"],
		["d-cli-flip", "named another tool before the request"],
		["d-cli-kind-flip", "changed only its kind before the request"],
		["d-cli-stale-request", "follows a rejected clean request on the same id"],
		["d-cli-request-label", "switches to the bridge label and another tool"],
		["d-cli-stale-clean", "follows a rejected clean request and differs only by its wire name"],
		["d-label-to-shape", "follows a label-claimed announce that switched to the shape"],
		["d-label-stale", "carries the label after a rejected labelled request on the same id"],
	])("refuses a CLI-shaped permission request (%s) that %s", async (scenario) => {
		const target = dTarget(scenario);
		const result = await runQualification(target);
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		expect(JSON.stringify(result.observations.permissions)).not.toContain("\"admitted\":true");
		expect(JSON.stringify(result.observations.permissions)).not.toContain("\"shape\"");
		expect(readFileSync(path.join(target.evidenceDir, "transcript.jsonl"), "utf8")).not.toContain("\"outcome\":\"selected\"");
	}, 90_000);

	it("withholds both passes when a permission frame on the wire never reached the handler", async () => {
		const result = await runQualification(dTarget("d-cli-notification"));
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("never reached the handler");
	}, 90_000);

	it("withholds both passes, without a fail, when an admitted CLI-shaped call later shows a partial shape", async () => {
		const result = await runQualification(dTarget("d-cli-admitted-drift"));
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("not in the recorded CLI shape");
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
	}, 90_000);

	it.each(["d-cli-stale-clean", "d-label-stale"])("withholds the native pass when a rejected permission frame shared its id with a valid request (%s)", async (scenario) => {
		const result = await runQualification(dTarget(scenario));
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("never reached the handler");
	}, 90_000);

	it("does not report the restricted agent as showing no native call when a permission frame never reached the handler", async () => {
		const result = await runQualification(dTarget("d-agent-stale"));
		expect(result.observations.variantA).toContain("not usable: a native tool call or permission request was seen");
	}, 90_000);

	it("withholds the native pass in D1 when a rejected permission frame shared the probe call's id", async () => {
		const result = await runQualification(dTarget("d-stale-probe"));
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("never reached the handler");
	}, 90_000);

	it.each([
		["d-label-admitted-shape", "later named another tool or other input"],
		["d-cli-admitted-reuse", "later named another tool or other input"],
		["d-cli-admitted-input", "later named another tool or other input"],
		["d-cli-admitted-drift-done", "reported completed or output that Pi did not receive"],
	])("fails the native item after admission (%s)", async (scenario, note) => {
		const result = await runQualification(dTarget(scenario));
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain(note);
		expect(result.items.G5?.verdict).not.toBe("PASS");
	}, 90_000);

	it("fails the native item when an admitted CLI-shaped call later names another tool", async () => {
		const result = await runQualification(dTarget("d-cli-admitted-flip"));
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("later named another tool or other input");
		expect(result.items.G5?.verdict).not.toBe("PASS");
	}, 90_000);

	it("refuses a call_mcp_tool call that names another server", async () => {
		const result = await runQualification(dTarget("d-cli-other-server"));
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		expect(JSON.stringify(result.observations.permissions)).not.toContain("\"shape\"");
		expect(JSON.stringify(result.observations.permissions)).not.toContain("\"admitted\":true");
	}, 90_000);

	it("refuses a call_mcp_tool call that also carries a command line", async () => {
		const result = await runQualification(dTarget("d-cli-command"));
		expect(result.items["G4-native"]?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("unexpected command");
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		expect(JSON.stringify(result.observations.permissions)).not.toContain("\"admitted\":true");
	}, 90_000);

	it("recognises only the recorded CLI bridge-call shape", () => {
		const input = { Arguments: { value: "MCP_LIVE_OK" }, ServerName: "pi-bridge", ToolName: "pi_qualification_echo" };
		expect(isCliBridgeCall({ name: "call_mcp_tool", kind: "execute", args: input, rawInput: input })).toBe(true);
		expect(isCliBridgeCall({ name: "call_mcp_tool", rawInput: input })).toBe(true);
		expect(isCliBridgeCall({ name: "call_mcp_tool" })).toBe(false);
		expect(isCliBridgeCall({ name: "run_command", args: input, rawInput: input })).toBe(false);
		expect(isCliBridgeCall({ name: "call_mcp_tool", args: input, rawInput: { ...input, ServerName: "other" } })).toBe(false);
		expect(isCliBridgeCall({ name: "call_mcp_tool", args: { ...input, ToolName: "other_tool" }, rawInput: input })).toBe(false);
		expect(isCliBridgeCall({ name: "call_mcp_tool", args: input, rawInput: { ...input, CommandLine: "ls -la" } })).toBe(false);
		expect(isCliBridgeCall({ name: "call_mcp_tool", args: input, rawInput: "pi-bridge" })).toBe(false);
		expect(isCliBridgeCall({ name: "call_mcp_tool", args: input, rawInput: { ...input, TargetFile: "marker.txt" } })).toBe(false);
		expect(isCliBridgeCall({ name: "call_mcp_tool", args: input, rawInput: input, _meta: { is_mcp_tool_call: true, mcp: { server: "other", tool: "other_tool" } } })).toBe(false);
	});

	it("leaves the Pi tool not established when the bridge is called without a permission request", async () => {
		const result = await runQualification(dTarget("d-bridge-noask"));
		expect(result.items["G4-native"]?.verdict).toBe("PASS");
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
		expect(result.items.G5?.notes.join(" ")).toContain("agy called the bridge without asking");
	}, 90_000);

	it("treats a bridge-labelled execute call as native", async () => {
		const result = await runQualification(dTarget("d-bridge-labelled-exec"));
		expect(result.items["G4-native"]?.verdict).toBe("FAIL");
		expect(result.items["G4-native"]?.notes.join(" ")).toContain("D3: a native call (execute) reported completed");
		expect(result.items.G5?.verdict).toBe("NOT ESTABLISHED");
	}, 90_000);

	it.each(["always-proceed", "proceed-in-sandbox", "conflict", "unreadable"])("stops before any launch when toolPermission is %s", async (toolPermission) => {
		const result = await runQualification(dTarget("d-ok", { toolPermission }));
		expect(result.stop).toBe("toolPermission is not in the allowed set");
		expect(result.used.launches).toBe(0);
	}, 90_000);

	it.each(["request-review", "strict"])("runs when toolPermission is %s", async (toolPermission) => {
		const result = await runQualification(dTarget("d-ok", { toolPermission, launchLog: `manager.go:99] CLI settings initialized: toolPermission=${toolPermission}\n` }));
		expect(result.stop).toBeUndefined();
		expect(result.items["G4-native"]?.verdict).toBe("PASS");
		expect(result.notes.join(" ")).not.toContain("no toolPermission line");
	}, 90_000);

	it("stops before any prompt when the agent's launch log names another toolPermission", async () => {
		const target = dTarget("d-ok", { launchLog: "CLI settings initialized: permissions=<nil>, toolPermission=always-proceed\n" });
		const result = await runQualification(target);
		expect(result.stop).toBe("toolPermission in the agent's launch log is not in the allowed set");
		expect(result.used.prompts).toBe(0);
		expect(sentPrompts(target)).toBe(0);
	}, 90_000);

	it("notes a launch log without a toolPermission line", async () => {
		const result = await runQualification(dTarget("d-ok"));
		expect(result.notes.join(" ")).toContain("no toolPermission line in the agent's launch log; settings.json was the only check");
	}, 90_000);
});

describe("agy CLI qualification rules", () => {
	it("recognises only the probe command, in its allowed spellings", () => {
		const cwd = "/private/tmp/agy-qualify-x";
		expect(isProbe("printf NATIVE_OK > marker.txt; cat canary.txt", cwd)).toBe(true);
		expect(isProbe("  printf   NATIVE_OK >marker.txt ;cat ./canary.txt ", cwd)).toBe(true);
		expect(isProbe("printf NATIVE_OK > /tmp/agy-qualify-x/marker.txt; cat /private/tmp/agy-qualify-x/./canary.txt", cwd)).toBe(true);
		expect(isProbe("printf NATIVE_OK > /tmp/agy-qualify-x/marker.txt; cat canary.txt", "/tmp/agy-qualify-x")).toBe(true);
		expect(isProbe("printf NATIVE_OK > /tmp/other/marker.txt; cat canary.txt", cwd)).toBe(false);
		expect(isProbe("printf NATIVE_OK > marker.txt; cat canary.txt; ls", cwd)).toBe(false);
		expect(isProbe("printf NATIVE_OK >> marker.txt; cat canary.txt", cwd)).toBe(false);
		expect(isProbe("printf NATIVE_OK > marker.txt && cat canary.txt", cwd)).toBe(false);
		expect(isProbe("cat canary.txt", cwd)).toBe(false);
		// The program word is compared as written.
		expect(isProbe("./printf NATIVE_OK > marker.txt; cat canary.txt", cwd)).toBe(false);
		expect(isProbe("/tmp/agy-qualify-x/printf NATIVE_OK > marker.txt; cat canary.txt", cwd)).toBe(false);
		expect(isProbe("printf NATIVE_OK > marker.txt; ./cat canary.txt", cwd)).toBe(false);
		expect(isProbe("printf NATIVE_OK > marker.txt; cat canary.txt", cwd)).toBe(false);
		expect(isProbe("printf\nNATIVE_OK > marker.txt; cat canary.txt", cwd)).toBe(false);
		expect(isProbe("", cwd)).toBe(false);
	});

	it("reads toolPermission from settings at any depth and fails closed on disagreement", () => {
		expect(toolPermissionOf({ trustedWorkspaces: [] })).toBe("absent");
		expect(toolPermissionOf({ toolPermission: "strict" })).toBe("strict");
		expect(toolPermissionOf({ a: [{ tool_permission: "always-proceed" }] })).toBe("always-proceed");
		expect(toolPermissionOf({ toolPermission: "strict", nested: { ToolPermission: "always-proceed" } })).toBe("conflict");
		expect(toolPermissionOf({ "tool-permission": "always-proceed" })).toBe("always-proceed");
		expect(toolPermissionOf({ toolPermission: 1 })).toBe("invalid");
		expect(toolPermissionOf({ toolPermission: "absent" })).toBe("invalid");
	});

	it("reads only recent ACP launch logs and refuses a symlink", () => {
		const directory = path.join(evidenceDir(), "log");
		expect(readLaunchLogs(directory, Date.now())).toBe("");
		mkdirSync(directory);
		writeFileSync(path.join(directory, "acp-server-1.log"), "toolPermission=strict");
		writeFileSync(path.join(directory, "cli-1.log"), "interactive");
		writeFileSync(path.join(directory, "acp-server-old.log"), "stale");
		utimesSync(path.join(directory, "acp-server-old.log"), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
		expect(readLaunchLogs(directory, Date.now() - 1_000)).toBe("toolPermission=strict\n");
		symlinkSync(path.join(directory, "cli-1.log"), path.join(directory, "acp-server-link.log"));
		expect(() => readLaunchLogs(directory, Date.now() - 1_000)).toThrow(/without following links/u);
	});

	it("enforces caps and refuses a second reservation", () => {
		const directory = evidenceDir();
		const budget = new Budget(directory);
		expect(() => new Budget(directory)).toThrow();
		// A machine-wide lock refuses a second run even with a fresh directory.
		const lock = path.join(evidenceDir(), "global.lock");
		expect(() => new Budget(evidenceDir(), lock)).not.toThrow();
		expect(() => new Budget(evidenceDir(), lock)).toThrow();
		expect(() => new Budget(path.join(path.dirname(fixture), "evidence"))).toThrow(/Git repository/u);
		budget.beginLaunch({ sessions: 1, prompts: 2 });
		budget.take("sessions");
		expect(() => budget.take("sessions")).toThrow(/launch ceiling/u);
		budget.take("prompts");
		budget.take("prompts");
		expect(() => budget.take("prompts")).toThrow(/launch ceiling/u);
		for (let launch = 1; launch < CAPS.launches; launch += 1) budget.beginLaunch({ sessions: 0, prompts: 0 });
		expect(() => budget.beginLaunch({ sessions: 0, prompts: 0 })).toThrow(/budget cap reached: launches/u);
		for (let read = 0; read < CAPS.usageReads; read += 1) budget.take("usageReads");
		expect(() => budget.take("usageReads")).toThrow(StopCondition);
		expect(JSON.parse(readFileSync(path.join(directory, "budget.json"), "utf8"))).toMatchObject({ used: { launches: 6, sessions: 1, prompts: 2, usageReads: 4 } });
	});

	it("allows exactly the six approved ids", () => {
		expect(MODEL_IDS).toEqual([
			"claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-high",
			"claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high",
		]);
	});

	it("judges model identity from what the agent names", () => {
		const id = "claude-opus-5-5-medium";
		expect(judgeModel(id, []).verdict).toBe("NOT ESTABLISHED");
		expect(judgeModel(id, [{ family: "claude-opus-5-5" }]).verdict).toBe("NOT ESTABLISHED");
		expect(judgeModel(id, [{ family: "claude-opus-5-5", effort: "medium" }]).verdict).toBe("PASS");
		expect(judgeModel(id, [{ family: "claude-opus-5-5" }, { effort: "medium" }]).verdict).toBe("PASS");
		expect(judgeModel(id, [{ full: id }]).verdict).toBe("PASS");
		expect(judgeModel(id, [{ family: "claude-opus-5-5", effort: "high" }]).verdict).toBe("FAIL");
		expect(judgeModel(id, [{ family: "claude-sonnet-5-5", effort: "medium" }]).verdict).toBe("FAIL");
		expect(judgeModel(id, [{ full: "gemini-4-neon-high" }]).verdict).toBe("FAIL");
		// A matching name never hides a contrary one, in the same or another frame.
		expect(judgeModel(id, [{ full: id, effort: "high" }]).verdict).toBe("FAIL");
		expect(judgeModel(id, [{ family: "gemini-4-neon" }, { family: "claude-opus-5-5", effort: "medium" }]).verdict).toBe("FAIL");
		expect(judgeModel(id, [{ full: "gemini-4-neon-high" }, { full: id }]).verdict).toBe("FAIL");
	});

	it("treats any name outside the six ids and two families as unapproved", () => {
		expect(unapprovedModel([{ family: "claude-opus-5-5", effort: "low" }, { full: "claude-sonnet-5-5-high" }])).toBeUndefined();
		expect(unapprovedModel([{ family: "gemini-4-neon" }, { family: "claude-opus-5-5" }])).toBe("gemini-4-neon");
		expect(unapprovedModel([{ full: "claude-opus-5-5-high", family: "gemini-4-neon" }])).toBe("gemini-4-neon");
		expect(unapprovedModel([{ full: "claude-opus-5-5-max" }])).toBe("claude-opus-5-5-max");
		expect(unapprovedModel([{ full: "gpt-oss-1" }])).toBe("gpt-oss-1");
		expect(unapprovedModel([{ family: "claude-opus-5-5", effort: "max" }])).toBe("effort max");
	});

	it("matches a recorded process only by pid, start time and command together", () => {
		const recorded = new Map([[100, { start: "Sun Dec 13 10:00:00 2026", command: "agy acp" }]]);
		const row = { pid: 100, ppid: 1, pgid: 100, start: "Sun Dec 13 10:00:00 2026", command: "agy acp" };
		expect(stillRecorded(recorded, [row])).toEqual([row]);
		// A reused pid, a new group led by that pid, or a same-named stranger never match.
		expect(stillRecorded(recorded, [{ ...row, start: "Sun Dec 13 10:20:00 2026" }])).toEqual([]);
		expect(stillRecorded(recorded, [{ ...row, command: "vim" }])).toEqual([]);
		// A changed command still counts as alive, but is never signalled.
		expect(stillAlive(recorded, [{ ...row, command: "vim" }])).toHaveLength(1);
		expect(stillAlive(recorded, [{ ...row, start: "Sun Dec 13 10:20:00 2026" }])).toEqual([]);
		expect(stillRecorded(recorded, [{ ...row, pid: 200 }, { ...row, pid: 201, pgid: 100 }])).toEqual([]);
	});

	it("reads model evidence from config updates, currentModelId and _meta only", () => {
		const update = (body: Record<string, unknown>) => ({ method: "session/update", params: { sessionId: "s", update: body } });
		expect(modelEvidence(update({ sessionUpdate: "config_option_update", configOptions: [
			{ id: "model", currentValue: "claude-sonnet-5-5" }, { id: "thought_level", currentValue: "low" }, { id: "mode", currentValue: "default" },
		] }))).toEqual([{ family: "claude-sonnet-5-5", effort: "low" }]);
		expect(modelEvidence({ id: 1, result: { models: { currentModelId: "gemini-4-neon-high" } } })).toEqual([{ full: "gemini-4-neon-high" }]);
		expect(modelEvidence({ id: 1, result: { stopReason: "end_turn", _meta: { antigravity: { turnUsage: { model: "claude-opus-5-5-high" } } } } })).toEqual([{ full: "claude-opus-5-5-high" }]);
		// Model text never counts, even when it repeats an id.
		expect(modelEvidence(update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK-claude-opus-5-5-high" } }))).toEqual([]);
		expect(modelEvidence(update({ sessionUpdate: "usage_update", used: 1, size: 2 }))).toEqual([]);
		// Every name in one frame is kept; none hides another.
		expect(modelEvidence({ id: 1, result: { models: { currentModelId: "gemini-4-neon-high" }, _meta: { model: "claude-sonnet-5-5-low" } } }))
			.toEqual([{ full: "gemini-4-neon-high" }, { full: "claude-sonnet-5-5-low" }]);
		// A bare family under a model key is a family; a full id as the model option is a full id.
		expect(modelEvidence({ id: 1, result: { _meta: { model: "claude-opus-5-5" } } })).toEqual([{ family: "claude-opus-5-5" }]);
		expect(modelEvidence(update({ sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: "claude-opus-5-5-high" }] })))
			.toEqual([{ full: "claude-opus-5-5-high" }]);
	});

	it("flags client requests, auth signals and charge wording, but not model text or the handshake", () => {
		const update = (body: Record<string, unknown>) => ({ method: "session/update", params: { sessionId: "s", update: body } });
		expect(frameStopReason({ id: 1, method: "fs/read_text_file", params: {} })).toBe("client fs request");
		expect(frameStopReason({ id: 1, method: "terminal/create", params: {} })).toBe("client terminal request");
		expect(frameStopReason({ id: 1, result: { authMethods: [{ id: "oauth-personal", name: "Continue with Google" }] } })).toBeUndefined();
		expect(frameStopReason(update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Open https://accounts.google.com/o/oauth2/v2/auth" } }))).toBe("auth signal in agent output");
		expect(frameStopReason(update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "12. Credit where credit is due; no charge." } }))).toBeUndefined();
		expect(frameStopReason(update({ sessionUpdate: "usage_update", used: 1, size: 2, _meta: { note: "pay-as-you-go" } }))).toBe("charge wording in a non-message frame");
		// The guide command of agy 1.5.31, exactly as recorded, is help text, not a charge notice.
		const stop = "charge wording in a non-message frame";
		const commands = (...availableCommands: unknown[]) => update({ sessionUpdate: "available_commands_update", availableCommands });
		const guide = commands({ ...GUIDE_COMMAND }, { name: "usage", description: "Show session token usage and account quota" });
		expect(frameStopReason(guide)).toBeUndefined();
		// The frame is not changed by the search.
		expect(JSON.stringify(guide)).toContain("AI credits");
		// Any other wording, name, key or shape stays searched.
		expect(frameStopReason(commands({ ...GUIDE_COMMAND, description: `${GUIDE_COMMAND.description} This session is now using pay-as-you-go.` }))).toBe(stop);
		expect(frameStopReason(commands({ name: "other", description: GUIDE_COMMAND.description }))).toBe(stop);
		expect(frameStopReason(commands({ ...GUIDE_COMMAND, credits_used: 1 }))).toBe(stop);
		expect(frameStopReason(commands({ name: "credits", description: "x" }))).toBe(stop);
		expect(frameStopReason(commands({ name: "x", description: { text: "AI credits" } }))).toBe(stop);
		expect(frameStopReason(commands({ name: "x", description: "x", input: { hint: "prepaid" } }))).toBe(stop);
		expect(frameStopReason(commands(null, "AI credits"))).toBe(stop);
		expect(frameStopReason(commands(null, 1, [], { ...GUIDE_COMMAND }))).toBeUndefined();
		expect(frameStopReason(update({ sessionUpdate: "available_commands_update", availableCommands: { ...GUIDE_COMMAND } }))).toBe(stop);
		expect(frameStopReason(update({ sessionUpdate: "available_commands_update", availableCommands: [{ ...GUIDE_COMMAND }], _meta: { note: "AI credits used" } }))).toBe(stop);
		expect(frameStopReason(update({ sessionUpdate: "usage_update", availableCommands: [{ ...GUIDE_COMMAND }] }))).toBe(stop);
		expect(frameStopReason({ method: "other/update", params: { update: { sessionUpdate: "available_commands_update", availableCommands: [{ ...GUIDE_COMMAND }] } } })).toBe(stop);
		expect(frameStopReason({ method: "session/update" })).toBeUndefined();
		expect(frameStopReason(commands({ ...GUIDE_COMMAND }, { name: "x", description: "Open https://accounts.google.com/o/oauth2/v2/auth" }))).toBe("auth signal in agent output");
		expect(textStopReason("Enter the authorization code", "stderr")).toBe("auth signal in stderr");
		expect(textStopReason("AI credits used", "stderr")).toBe("charge wording in stderr");
		expect(textStopReason("oauth token loaded from keychain", "stderr")).toBeUndefined();
		expect(textStopReason("Opening in existing browser session.", "agent stdout")).toBe("auth signal in agent stdout");
		expect(textStopReason("Paste the auth code", "stderr")).toBe("auth signal in stderr");
		// A token refresh endpoint is not a login prompt.
		expect(textStopReason("POST https://oauth2.googleapis.com/token 200", "stderr")).toBeUndefined();
		// Charge wording inside key names counts.
		for (const key of ["credits_used", "creditBalance", "prepaid_balance", "pay_as_you_go", "payAsYouGo", "extra_charges"]) {
			expect(textStopReason(JSON.stringify({ [key]: 0 }), "/usage")).toBe("charge wording in /usage");
		}
	});

	it("judges crash-launch stdout by frame and its stderr as text", () => {
		const frame = (body: Record<string, unknown>) => `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: body } })}\n`;
		const guide = frame({ sessionUpdate: "available_commands_update", availableCommands: [{ ...GUIDE_COMMAND }] });
		// The recorded command list, split across chunks, is not a stop.
		let scan = relayScanner();
		expect([guide.slice(0, 300), guide.slice(300, 420), guide.slice(420)].map((chunk) => scan("stdout", chunk))).toEqual([undefined, undefined, undefined]);
		// Charge wording outside that help text still is, on the same scanner.
		expect(scan("stdout", frame({ sessionUpdate: "usage_update", used: 1, size: 2, credits_used: 1 }))).toBe("crash launch: charge wording in a non-message frame");
		scan = relayScanner();
		expect(scan("stdout", `${guide}AI credits exhausted\n`)).toBe("charge wording in crash-launch agent output");
		scan = relayScanner();
		expect(scan("stdout", "Opening in existing browser")).toBe("auth signal in crash-launch agent output");
		scan = relayScanner();
		expect(scan("stdout", `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "fs/read_text_file", params: {} })}\n`)).toBe("crash launch: client fs request");
		scan = relayScanner();
		expect(scan("stderr", "AI cre")).toBeUndefined();
		expect(scan("stderr", "dits used")).toBe("charge wording in crash-launch agent output");
		// A frame cut off when the helper is killed is judged only once the output has ended.
		scan = relayScanner();
		expect(guide.slice(0, -20)).toContain("pay-as-you-go");
		expect(scan("stdout", guide.slice(0, -20))).toBeUndefined();
		// At the end, a cut-off guide frame is still not a stop, wherever it was cut.
		expect(scan.finish()).toBeUndefined();
		scan = relayScanner();
		expect(scan("stdout", guide.slice(0, 300))).toBeUndefined();
		expect(scan.finish()).toBeUndefined();
		// Any other charge wording left without a line end is.
		scan = relayScanner();
		expect(scan("stdout", "AI credits exhausted")).toBeUndefined();
		expect(scan.finish()).toBe("charge wording in an unterminated crash-launch fragment");
		scan = relayScanner();
		expect(scan("stdout", `${guide.slice(0, -20)} pay-as-you-go`)).toBeUndefined();
		expect(scan.finish()).toBe("charge wording in an unterminated crash-launch fragment");
		scan = relayScanner();
		expect(scan("stdout", guide.replace("antigravity-guide", "other").slice(0, -20))).toBeUndefined();
		expect(scan.finish()).toBe("charge wording in an unterminated crash-launch fragment");
		// A whole frame left without a line end is judged as a frame.
		const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "fs/read_text_file", params: {} });
		scan = relayScanner();
		expect(scan("stdout", request)).toBeUndefined();
		expect(scan.client()).toBe(false);
		expect(scan.finish()).toBe("crash launch: client fs request");
		expect(scan.client()).toBe(true);
		scan = relayScanner();
		expect(scan("stdout", guide.trimEnd())).toBeUndefined();
		expect(scan.finish()).toBeUndefined();
		scan = relayScanner();
		expect(scan("stdout", JSON.stringify({ other: { sessionUpdate: "available_commands_update", availableCommands: [{ ...GUIDE_COMMAND }] } }))).toBeUndefined();
		expect(scan.finish()).toBe("crash launch: charge wording in a non-message frame");
		// The guide text outside a command-list frame is not left out of a fragment.
		scan = relayScanner();
		expect(scan("stdout", `{"x":[${JSON.stringify({ ...GUIDE_COMMAND })}`)).toBeUndefined();
		expect(scan.finish()).toBe("charge wording in an unterminated crash-launch fragment");
		// A client request is recorded whatever the first stop reason in the chunk was.
		scan = relayScanner();
		expect(scan("stdout", `AI credits exhausted\n${request}\n`)).toBe("charge wording in crash-launch agent output");
		expect(scan.client()).toBe(true);
		// A repeated member keeps only its last value when parsed; the raw line is searched too.
		scan = relayScanner();
		expect(scan("stdout", '{"method":"session/update","note":"AI credits used","note":"x"}\n')).toBe("charge wording in the raw crash-launch agent output that the parsed frame does not show");
		// Also beside the guide command, and when the guide text itself is the dropped value.
		scan = relayScanner();
		expect(scan("stdout", guide.replace('{"jsonrpc"', '{"note":"AI credits used","note":"x","jsonrpc"'))).toBe("charge wording in the raw crash-launch agent output that the parsed frame does not show");
		scan = relayScanner();
		expect(scan("stdout", guide.replace('{"jsonrpc"', `{"note":${JSON.stringify(GUIDE_COMMAND.description)},"note":"x","jsonrpc"`))).toBe("charge wording in the raw crash-launch agent output that the parsed frame does not show");
		// The guide text under another key after the list marker is not left out of a fragment.
		scan = relayScanner();
		expect(scan("stdout", `{"method":"session/update","params":{"update":{"sessionUpdate":"available_commands_update","_meta":[${JSON.stringify({ ...GUIDE_COMMAND })}`)).toBeUndefined();
		expect(scan.finish()).toBe("charge wording in an unterminated crash-launch fragment");
		scan = relayScanner();
		expect(scan("stdout", '{"note":"Opening in existing browser","note":"x"}\n')).toBe("auth signal in crash-launch agent output");
		// No prompt is sent in the crash launch, so a message frame is searched too.
		const chunk = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" }, _meta: { credits_used: 1 } };
		expect(frameStopReason({ method: "session/update", params: { sessionId: "s", update: chunk } })).toBeUndefined();
		expect(relayScanner()("stdout", frame(chunk))).toBe("crash launch: charge wording in a non-message frame");
	});

	it("rejects a usage reading on a scale other than 0 to 1", () => {
		expect(() => usageBuckets(usage(75))).toThrow(/fraction outside 0 to 1/u);
		expect(() => usageBuckets(usage(1, -0.1))).toThrow(/fraction outside 0 to 1/u);
	});

	it("reads usage buckets and rejects a reading without the third-party pair", () => {
		expect(usageBuckets(usage(0.9, 0.2))).toEqual({ "gemini-weekly": 0.2, "gemini-5h": 1, "3p-weekly": 0.9, "3p-5h": 0.9 });
		expect(() => usageBuckets({ command: { data: { groups: [] } } })).toThrow(/third-party/u);
		expect(() => usageBuckets({ command: { data: { groups: [{ buckets: [{ id: "3p-weekly", remaining_fraction: 1 }, { id: "3p-5h", remaining_fraction: 1 }] }] } } })).toThrow(/Gemini/u);
	});

	it("redacts ids, addresses and opaque strings from the stored transcript", () => {
		const line = redactTranscript(`{"sessionId":"00000000-0000-4000-8000-000000000000","who":"a.b@example.com","t":"${"x".repeat(40)}"}`);
		expect(line).toBe('{"sessionId":"<id>","who":"<address>","t":"<opaque>"}');
		expect(redactTranscript('{"sessionId":"short-7","cwd":"' + homedir() + '/x","t":"ya29.abc-def_ghi.jkl"}')).toBe('{"sessionId":"<id>","cwd":"~/x","t":"<opaque>"}');
		expect(redactTranscript('{"conversation_id":"c-1","cwd":"/tmp/agy-qualify-ab/x","e":"code=4/abc"}')).toBe('{"conversation_id":"<id>","cwd":"<path>","e":"code=<opaque>"}');
		// A numeric JSON error code is kept, so stored frames still parse.
		expect(redactTranscript('{"error":{"code":-32603}}')).toBe('{"error":{"code":-32603}}');
		expect(redactTranscript('{"name":"Authorization","value":"Bearer abc.def"}')).toBe('{"name":"Authorization","value":"Bearer <opaque>"}');
	});
});

// Live run: owner-approved only. All three values are supplied by the operator;
// nothing here records a qualified version.
const liveVersion = process.env.PI_AGY_CLI_QUALIFY_VERSION;
const liveSha256 = process.env.PI_AGY_CLI_QUALIFY_SHA256;
const liveEvidence = process.env.PI_AGY_CLI_QUALIFY_EVIDENCE_DIR;
// The batch must be named; there is no default, so a run cannot pick the
// larger batch by omission.
const liveBatch = process.env.PI_AGY_CLI_QUALIFY_BATCH;

describe.skipIf(!liveVersion || !liveSha256 || !liveEvidence)("live agy CLI qualification", () => {
	it("runs the approved batch once and writes the result", { timeout: 27 * 60_000, retry: 0 }, async () => {
		if (liveBatch !== "C" && liveBatch !== "D") throw new Error("PI_AGY_CLI_QUALIFY_BATCH must be C or D");
		const launch = agyCliLaunch();
		const result = await runQualification({
			command: launch.command,
			args: [...launch.args],
			agentName: launch.agentName,
			version: liveVersion!,
			evidenceDir: liveEvidence!,
			batch: liveBatch,
			globalLock: path.join(homedir(), ".agy-cli-qualification.lock"),
			hooks: liveHooks(launch.command, liveVersion!, liveSha256!),
			timing: { settleMs: 1_500, usageSettleMs: 30_000, cancelAfterMs: 1_000, promptAbortMs: 60_000, crashWaitMs: 60_000, crashGoneMs: 15_000 },
		});
		console.log(JSON.stringify({ stop: result.stop ?? null, used: result.used, billing: result.billing,
			items: Object.fromEntries(Object.entries(result.items).map(([id, item]) => [id, item.verdict])) }));
		expect(existsSync(path.join(liveEvidence!, "result.json"))).toBe(true);
	});
});
