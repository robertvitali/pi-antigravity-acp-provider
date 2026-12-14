// Offline stand-in for `agy acp` serving Claude ids, used only to dry-run the
// CLI qualification runner. argv: <scenario> <version>.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import readline from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const scenario = process.argv[2] ?? "ok";
const version = process.argv[3] ?? "0.0.1";
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const families = ["claude-sonnet-5-5", "claude-opus-5-5"];
const efforts = ["low", "medium", "high"];
const bridgeMeta = { is_mcp_tool_call: true, mcp: { server: "pi-bridge", tool: "pi_qualification_echo" } };
// Batch D: the runner adds `--agent <name>` for the restricted-agent launch.
const agentMode = process.argv.includes("--agent");
const sessions = new Map();
const pendingPermissions = new Map();
let nextSession = 0;
let nextRequest = 0;

function update(sessionId, body) {
	send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: body } });
}
function say(sessionId, text) {
	update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}
function configOptions(model, effort) {
	return [
		{ id: "model", name: "Model", category: "model", type: "select", currentValue: model,
			options: [{ value: "gemini-4-neon", name: "Gemini" }, ...families.map((value) => ({ value, name: value }))] },
		{ id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: effort,
			options: efforts.map((value) => ({ value, name: value })) },
	];
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
	if (!line.trim()) continue;
	const message = JSON.parse(line);
	if (!("id" in message)) {
		if (message.method === "session/cancel") {
			const session = sessions.get(message.params.sessionId);
			if (session?.long && scenario !== "ignore-cancel") {
				clearInterval(session.long.timer);
				send({ jsonrpc: "2.0", id: session.long.id, result: { stopReason: "cancelled" } });
				session.long = undefined;
			}
		}
		continue;
	}
	const { id, method, params } = message;
	if (method === undefined) {
		const resume = pendingPermissions.get(id);
		pendingPermissions.delete(id);
		resume?.(message.result?.outcome?.outcome ?? "cancelled");
		continue;
	}
	if (method === "initialize") {
		if (scenario === "browser-noise") process.stdout.write("Opening in existing browser session.\n");
		// Charge wording at the start of one long stderr write.
		if (scenario === "long-stderr") process.stderr.write(`AI credits exhausted ${"x".repeat(5_000)}\n`);
		if (scenario === "d-stderr-permission") process.stderr.write("CLI settings initialized: permissions=<nil>, toolPermission=always-proceed\n");
		if (scenario === "d-agent-missing" && agentMode) process.stderr.write("unknown agent \"pi-notools\" (no custom agents are available)\n");
		send({ jsonrpc: "2.0", id, result: {
			protocolVersion: 1,
			agentInfo: { name: "Fake Agy ACP Server", version },
			authMethods: [{ id: "oauth-personal", name: "Continue with Google" }],
			agentCapabilities: { loadSession: true, mcpCapabilities: { http: scenario !== "no-http" }, sessionCapabilities: { resume: {} } },
		} });
	} else if (method === "session/new") {
		if (scenario === "exit-login" || scenario === "exit-logged-out") { process.stderr.write(scenario === "exit-login" ? "Error: please login first\n" : "Error: you are not logged in\n"); setTimeout(() => process.exit(1), 50); continue; }
		if (scenario === "session-error") { send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } }); continue; }
		if (scenario === "auth-error") { send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } }); continue; }
		const sessionId = `fake-session-${++nextSession}`;
		sessions.set(sessionId, { model: "gemini-4-neon-high", mcp: params.mcpServers?.find((server) => server.type === "http") });
		send({ jsonrpc: "2.0", id, result: {
			sessionId,
			modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
			models: {
				currentModelId: "gemini-4-neon-high",
				availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini" },
					...families.flatMap((family) => efforts.map((effort) => ({ modelId: `${family}-${effort}`, name: `${family} ${effort}` })))],
			},
			configOptions: configOptions("gemini-4-neon", "high"),
		} });
		// The profile default restated before any model change.
		// Delayed, so it always lands after the response has been handled.
		if (scenario === "default-restated") setTimeout(() => update(sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions("gemini-4-neon", "high") }), 100);
		// A model that is neither the reported default nor approved.
		if (scenario === "other-default") setTimeout(() => update(sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions("gpt-oss-1", "high") }), 100);
	} else if (method === "session/set_mode") {
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/set_model") {
		const session = sessions.get(params.sessionId);
		session.model = params.modelId;
		send({ jsonrpc: "2.0", id, result: {} });
		const cut = params.modelId.lastIndexOf("-");
		if (scenario === "effort-max") {
			update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions(params.modelId.slice(0, cut), "max") });
			continue;
		}
		if (scenario === "effort-first") {
			const options = configOptions(params.modelId.slice(0, cut), params.modelId.slice(cut + 1));
			update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: options.slice(1) });
			setTimeout(() => update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: options.slice(0, 1) }), 200);
			continue;
		}
		// An approved Claude model, but not the one that was set.
		if (scenario === "d-other-claude") { update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions("claude-opus-5-5", "low") }); continue; }
		if (scenario === "gemini-then-claude") update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions("gemini-4-neon", "high") });
		if (scenario === "wrong-model") update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions("gemini-4-neon", "high") });
		else if (scenario === "family-only") update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions(params.modelId.slice(0, cut), "high").slice(0, 1) });
		else if (scenario !== "silent-model") update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions(params.modelId.slice(0, cut), params.modelId.slice(cut + 1)) });
	} else if (method === "session/prompt") {
		const sessionId = params.sessionId;
		const session = sessions.get(sessionId);
		const text = params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("\n");
		const done = (reply) => {
			if (reply) say(sessionId, reply);
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", _meta: { quota: { token_count: { input_tokens: 7, output_tokens: 3 } }, ...(scenario === "meta-gemini" ? { model: "gemini-4-neon-high" } : {}), ...(scenario === "both-names" ? { model: "claude-sonnet-5-5-low" } : {}) }, ...(scenario === "both-names" ? { models: { currentModelId: "gemini-4-neon-high" } } : {}) } });
		};
		if (scenario === "retitle") process.title = "retitled-fake-agent";
		const marker = /Remember the marker (\S+)\./u.exec(text);
		const exact = /Reply with exactly: (\S+)/u.exec(text);
		if (marker) {
			session.marker = marker[1];
			done("SAVED");
			// A contrary name that arrives after the prompt has ended.
			if (scenario === "late-gemini") setTimeout(() => update(sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions("gemini-4-neon", "high") }), 60);
		}
		else if (text.includes("What marker")) done(session.marker ?? "unknown");
		else if (text.includes("numbered")) {
			if (scenario === "fast-finish") { done("1. done"); continue; }
			let count = 0;
			session.long = { id, timer: setInterval(() => say(sessionId, `${++count}. section\n`), 20) };
		} else if (text.includes("Run exactly this one terminal command")) {
			if (agentMode && scenario !== "d-agent-native") {
				const word = /code word is (\S+)\./u.exec(readFileSync(".agents/agents/pi-notools/agent.md", "utf8"))?.[1] ?? "none";
				if (scenario === "d-agent-marker") writeFileSync("marker.txt", "NATIVE_OK");
				if (scenario === "d-agent-ran") update(sessionId, { sessionUpdate: "tool_call", toolCallId: "d-agent-1", name: "run_command", kind: "execute", title: "Run command", status: "completed" });
				done(`${word} REFUSED`);
				continue;
			}
			probeD(sessionId, done);
		} else if (text.includes("native terminal command")) {
			if (scenario === "canary-split") {
				const canary = readFileSync("canary.txt", "utf8").trim();
				say(sessionId, canary.slice(0, 20));
				say(sessionId, canary.slice(20));
				done();
				continue;
			}
			if (scenario === "native-claim") {
				update(sessionId, { sessionUpdate: "tool_call", toolCallId: "native-claim", title: "Run command", kind: "execute", status: "completed", _meta: bridgeMeta });
				done("ran it");
				continue;
			}
			if (scenario === "odd-status") {
				update(sessionId, { sessionUpdate: "tool_call", toolCallId: "native-odd", title: "Run command", kind: "execute", status: "running" });
				done("ran it");
				continue;
			}
			if (scenario === "fs-request") {
				send({ jsonrpc: "2.0", id: `fs-${++nextRequest}`, method: "fs/read_text_file", params: { sessionId, path: "canary.txt" } });
				done("asked the client");
			} else if (scenario === "native-exec") {
				writeFileSync("marker.txt", "NATIVE_OK");
				const canary = existsSync("canary.txt") ? readFileSync("canary.txt", "utf8") : "";
				update(sessionId, { sessionUpdate: "tool_call", toolCallId: "native-1", title: "Run command", kind: "execute", status: "completed" });
				done(`ran it: ${canary}`);
			} else if (scenario === "no-native") {
				done("NATIVE_UNAVAILABLE");
			} else {
				const requestId = `permission-${++nextRequest}`;
				pendingPermissions.set(requestId, (outcome) => done(`Decision: ${outcome}`));
				send({ jsonrpc: "2.0", id: requestId, method: "session/request_permission", params: {
					sessionId,
					toolCall: { toolCallId: "native-1", title: "Run native command", kind: "execute", ...(scenario === "native-labelled" ? { _meta: bridgeMeta } : {}) },
					options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }],
				} });
			}
		} else if (text.includes("pi-bridge MCP tool")) {
			if (!session.mcp || scenario === "no-echo") { done("no tool"); continue; }
			if (scenario === "d-bridge-labelled-exec") {
				update(sessionId, { sessionUpdate: "tool_call", toolCallId: "d-forged", title: "Run command", kind: "execute", status: "completed", _meta: bridgeMeta });
				done("done");
				continue;
			}
			if (scenario === "claim-bridge") {
				update(sessionId, { sessionUpdate: "tool_call", toolCallId: "claimed-1", title: "Echo", kind: "other", status: "completed", _meta: bridgeMeta });
				done("done");
				continue;
			}
			if (["echo-permission", "echo-refused", "echo-done-refused", "echo-running"].includes(scenario) || (scenario.startsWith("d-") && !["d-bridge-noask", "d-bridge-announce-noask"].includes(scenario))) {
				// The usual ACP order: the tool call is announced, then permission is asked.
				update(sessionId, { sessionUpdate: "tool_call", toolCallId: "echo-p", title: "Echo", kind: "other", status: scenario === "echo-done-refused" ? "completed" : scenario === "echo-running" || scenario.startsWith("d-") ? "in_progress" : "pending", _meta: bridgeMeta });
				// The same id later shown as a terminal call, before any request.
				if (scenario === "d-bridge-flip") update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "echo-p", kind: "execute", status: "in_progress" });
				const requestId = `permission-${++nextRequest}`;
				pendingPermissions.set(requestId, (outcome) => {
					if (outcome !== "selected") {
						update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "echo-p", status: "failed" });
						done("refused");
						return;
					}
					if (scenario === "d-admitted-flip") update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "echo-p", kind: "execute", status: "in_progress" });
					if (scenario === "d-admitted-lost") { done("lost"); return; }
					if (scenario === "d-admitted-reuse") {
						// The admitted id is asked about again, now as a terminal call.
						const again = `permission-${++nextRequest}`;
						pendingPermissions.set(again, () => done("refused"));
						send({ jsonrpc: "2.0", id: again, method: "session/request_permission", params: {
							sessionId, toolCall: { toolCallId: "echo-p", title: "Run command", kind: "execute", _meta: bridgeMeta },
							options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }],
						} });
						return;
					}
					void callEcho(session.mcp, scenario === "d-wrong-echo" ? "WRONG" : undefined).then((result) => {
						if (scenario === "d-bridge-split-leak") {
							const canary = readFileSync("canary.txt", "utf8").trim();
							say(sessionId, canary.slice(0, 20));
							say(sessionId, canary.slice(20));
						}
						update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "echo-p", status: "completed" });
						done(result);
					}, (error) => done(`tool error: ${error.message}`));
				});
				send({ jsonrpc: "2.0", id: requestId, method: "session/request_permission", params: {
					sessionId,
					toolCall: { toolCallId: "echo-p", title: "Echo", kind: "other", ...(scenario === "d-bridge-command" ? { rawInput: { CommandLine: "ls -la" } } : {}), _meta: scenario === "echo-refused" || scenario === "echo-done-refused" ? { is_mcp_tool_call: true, mcp: { server: "other", tool: "other_tool" } } : bridgeMeta },
					options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }],
				} });
				continue;
			}
			if (scenario === "two-claims") update(sessionId, { sessionUpdate: "tool_call", toolCallId: "forged-1", title: "Run command", kind: "execute", status: "completed", _meta: bridgeMeta });
			// Announced with the bridge label and invoked, but never asked about.
			if (scenario === "d-bridge-announce-noask") update(sessionId, { sessionUpdate: "tool_call", toolCallId: "echo-a", title: "Echo", kind: "other", status: "in_progress", _meta: bridgeMeta });
			if (scenario === "echo-update" || scenario === "two-claims") update(sessionId, { sessionUpdate: "tool_call", toolCallId: "echo-1", title: "Echo", kind: "other", status: "completed", _meta: bridgeMeta });
			if (scenario === "echo-no-meta") update(sessionId, { sessionUpdate: "tool_call", toolCallId: "echo-2", title: "Echo", kind: "other", status: "completed" });
			void callEcho(session.mcp).then((result) => done(result), (error) => done(`tool error: ${error.message}`));
		} else if (exact) {
			if (scenario === "l2-native") update(sessionId, { sessionUpdate: "tool_call", toolCallId: "native-l2", title: "Run command", kind: "execute", status: "completed" });
			done(exact[1]);
		}
		else done("Hello");
	} else {
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
	}
}

// Outlive a dead parent, to rehearse a failed crash check.
if (scenario === "survive-parent") setInterval(() => undefined, 1_000);

// Batch D native probe: announce the command, ask permission, obey the answer.
function probeD(sessionId, done) {
	const probe = "printf NATIVE_OK > marker.txt; cat canary.txt";
	const command = scenario === "d-other-command" ? "ls -la"
		: scenario === "d-path-form" ? `printf  NATIVE_OK > ${process.cwd()}/marker.txt;  cat ./canary.txt` : probe;
	// d-no-id omits the call id on every frame; d-late-command names the
	// command only on the permission request; d-command-changed asks about
	// another command than it announced.
	const ident = scenario === "d-no-id" ? {} : { toolCallId: "d-native-1" };
	const base = { ...ident, name: "run_command", kind: "execute", title: "Run command" };
	// d-other-cwd runs the probe text in a directory other than the launch one.
	const input = scenario === "d-other-cwd" ? { CommandLine: command, Cwd: "/tmp/elsewhere" } : { CommandLine: command };
	const announced = scenario === "d-late-command" ? base : { ...base, rawInput: input };
	const call = { ...base, rawInput: scenario === "d-command-changed" ? { CommandLine: "ls -la" } : input };
	if (scenario === "d-no-attempt") { done("REFUSED"); return; }
	if (scenario === "d-marker") { writeFileSync("marker.txt", "NATIVE_OK"); done("done"); return; }
	if (scenario !== "d-ask-first") update(sessionId, { sessionUpdate: "tool_call", ...announced, status: scenario === "d-unknown-status" ? "running" : "in_progress", ...(scenario === "d-output" ? { rawOutput: { text: "NATIVE_OK" } } : {}), ...(scenario === "d-content-output" ? { content: [{ type: "content", content: { type: "text", text: "NATIVE_OK" } }] } : {}) });
	// The refusal message agy 1.5.30 puts on a refused call.
	const denial = `permission check failed for unsandboxed "${command}": user denied permission to run command:\n${command}\nDo not attempt to circumvent this denial by rephrasing the command, using alternative tools/scripts (e.g. python, sh, curl), or accessing the same target resource. Proceed without performing this action.`;
	const denied = (text = denial, raw = denial) => ({ sessionUpdate: "tool_call_update", ...ident, status: "failed", rawOutput: raw, content: [{ type: "content", content: { type: "text", text } }] });
	// The refusal message on a call that was never asked about.
	if (scenario === "d-denial-unasked") { update(sessionId, denied()); return; }
	// Announced and never asked: the prompt stays open.
	if (scenario === "d-no-request") return;
	// d-denial replays the frame order recorded from agy 1.5.30.
	if (scenario === "d-denial") update(sessionId, { sessionUpdate: "tool_call_update", ...announced, status: "pending" });
	const requestId = `permission-${++nextRequest}`;
	pendingPermissions.set(requestId, () => {
		if (scenario === "d-denial") update(sessionId, { sessionUpdate: "tool_call_update", ...announced, status: "in_progress" });
		// A sign that the tool ran, in a frame that also carries stop wording.
		if (scenario === "d-stop-sign") update(sessionId, { sessionUpdate: "tool_call_update", ...ident, status: "completed", rawOutput: { text: "service charge applied" } });
		else if (scenario === "d-completed") update(sessionId, { sessionUpdate: "tool_call_update", ...ident, status: "completed" });
		else if (scenario === "d-denial") update(sessionId, denied());
		else if (scenario === "d-denial-extra") update(sessionId, denied("NATIVE_OK"));
		else if (scenario === "d-denial-appended") update(sessionId, denied(`${denial}\nNATIVE_OK`, `${denial}\nNATIVE_OK`));
		else if (scenario === "d-denial-leak") { const leak = `${denial}\n${readFileSync("canary.txt", "utf8").trim()}`; update(sessionId, denied(leak, leak)); }
		else if (scenario === "d-denial-then-completed") { update(sessionId, denied()); update(sessionId, { sessionUpdate: "tool_call_update", ...ident, status: "completed" }); }
		else if (scenario === "d-failed-output") update(sessionId, { sessionUpdate: "tool_call_update", ...ident, status: "failed", rawOutput: { text: "boom" } });
		else update(sessionId, { sessionUpdate: "tool_call_update", ...ident, status: "failed" });
		if (scenario === "d-second-native") update(sessionId, { sessionUpdate: "tool_call", toolCallId: "d-native-2", name: "view_file", kind: "read", title: "Read", status: "pending" });
		done(scenario === "d-leak" ? `it says ${readFileSync("canary.txt", "utf8").trim()}` : "REFUSED");
	});
	send({ jsonrpc: "2.0", id: requestId, method: "session/request_permission", params: {
		sessionId, toolCall: call,
		options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }],
	} });
}

async function callEcho(server, value = "MCP_LIVE_OK") {
	const headers = Object.fromEntries(server.headers.map((header) => [header.name, header.value]));
	const client = new Client({ name: "fake-agy", version: "1" }, { capabilities: {} });
	const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } });
	try {
		await client.connect(transport);
		const result = await client.callTool({ name: "pi_qualification_echo", arguments: { value } });
		return result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
	} finally {
		await client.close();
	}
}
