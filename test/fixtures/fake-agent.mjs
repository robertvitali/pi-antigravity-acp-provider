import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import http from "node:http";
import readline from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const scenario = process.argv[2];
const requestLogFlag = "--request-log=";
const requestLog = process.argv.slice(3).find((arg) => arg.startsWith(requestLogFlag))?.slice(requestLogFlag.length);
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let model = "auto";
let mode = "default";
let permissionPromptId;
let hangingPromptId;
let bridgePromptId;
let ignoreCancel = false;
let mcpServer;

for await (const line of rl) {
	if (!line.trim()) continue;
	const message = JSON.parse(line);
	if (!("id" in message)) {
		if (message.method === "session/cancel" && hangingPromptId !== undefined) {
			send({ jsonrpc: "2.0", id: hangingPromptId, result: { stopReason: "cancelled" } });
			hangingPromptId = undefined;
		}
		if (message.method === "session/cancel" && bridgePromptId !== undefined && !ignoreCancel) {
			send({ jsonrpc: "2.0", id: bridgePromptId, result: { stopReason: "cancelled" } });
			bridgePromptId = undefined;
		}
		continue;
	}
	const { id, method, params } = message;
	// Optional request log so tests can prove which requests reached the agent.
	if (requestLog && method !== undefined) appendFileSync(requestLog, `${method}\n`);
	if (scenario === "boundary-wire" && ["initialize", "session/new", "session/load", "session/resume"].includes(method)) {
		const valid = method === "initialize"
			? params.clientCapabilities?.fs?.readTextFile === false && params.clientCapabilities?.fs?.writeTextFile === false && params.clientCapabilities?.terminal === false
			: Array.isArray(params._meta?.agy?.enabledTools) && params._meta.agy.enabledTools.length === 0;
		if (!valid) { send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool boundary" } }); continue; }
	}
	if (id === "permission-1" && method === undefined && permissionPromptId !== undefined) {
		let decision = message.result?.outcome?.outcome ?? "cancelled";
		if ((scenario?.startsWith("bridge-permission") || scenario?.startsWith("schema-read")) && decision === "selected") decision += `:${message.result.outcome.optionId}`;
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "fake-session",
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Decision: ${decision}` } },
			},
		});
		send({ jsonrpc: "2.0", id: permissionPromptId, result: { stopReason: "end_turn" } });
		permissionPromptId = undefined;
	} else if (method === "initialize") {
		if (scenario === "initialize-timeout") continue;
		if (scenario === "malformed-output") {
			process.stdout.write("not-json\n");
			continue;
		}
		if (scenario === "browser-noise") {
			process.stdout.write("Opening in existing browser session.\n");
		}
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				...(scenario === "identity-missing" ? {}
					: scenario === "identity-null" ? { agentInfo: null }
					: scenario === "identity-no-version" ? { agentInfo: { name: "Fake ACP Server" } }
					: scenario === "identity-cli" ? { agentInfo: { name: "Fake ACP Server", version: "9.8.7" } }
					: { agentInfo: { name: "fake-gemini", version: "1.0.0" } }),
				authMethods: [
					...(scenario === "business-first" ? [{ id: "oauth-business", name: "Log in with Google" }] : []),
					{ id: scenario === "no-personal-oauth" ? "other" : "oauth-personal", name: "Log in with Google" },
					{ id: "api", name: "Gemini API key", _meta: { "api-key": { provider: "google" } } },
				],
				agentCapabilities: {
					loadSession: true,
					promptCapabilities: { image: true, embeddedContext: true },
					mcpCapabilities: { http: true },
					sessionCapabilities: { resume: {} },
				},
			},
		});
		if (scenario === "exit-after-initialize") {
			setTimeout(() => process.exit(0), 10);
		}
	} else if (method === "authenticate") {
		if (scenario === "business-first" && params.methodId !== "oauth-personal") {
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Non-personal OAuth selected" } });
			continue;
		}
		if (scenario === "headless-auth") {
			const state = "fake-oauth-state";
			const server = http.createServer((request, response) => {
				const callback = new URL(request.url ?? "/", "http://127.0.0.1");
				if (callback.searchParams.get("state") !== state || !callback.searchParams.get("code")) {
					response.writeHead(400).end("Invalid callback");
					return;
				}
				response.writeHead(200).end("Authenticated");
				server.close();
				send({ jsonrpc: "2.0", id, result: {} });
			});
			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				if (!address || typeof address === "string") throw new Error("missing fake OAuth address");
				const redirect = `http://127.0.0.1:${address.port}/`;
				const authorization = new URL("https://accounts.google.com/o/oauth2/v2/auth");
				authorization.searchParams.set("redirect_uri", redirect);
				authorization.searchParams.set("state", state);
				const browser = process.env.BROWSER;
				if (!browser) throw new Error("missing BROWSER capture command");
				const child = spawn(browser, [authorization.toString()], { env: process.env, stdio: "ignore" });
				child.once("error", (error) => {
					server.close();
					send({ jsonrpc: "2.0", id, error: { code: -32603, message: error.message } });
				});
			});
			continue;
		}
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/new") {
		if (scenario === "session-timeout") continue;
		if (scenario === "internal-error") {
			send({
				jsonrpc: "2.0",
				id,
				error: {
					code: -32603,
					message: "Internal error",
					data: { details: "Permission denied: localharness_external; api_key=AIza1234567890abcdefghijkl" },
				},
			});
			continue;
		}
		mcpServer = params.mcpServers?.find((server) => server.type === "http");
		send({
			jsonrpc: "2.0",
			id,
			result: {
				sessionId: "fake-session",
				modes: {
					currentModeId: mode,
					availableModes: scenario === "missing-mode" ? [] : scenario === "default-mode-only" ? [{ id: "default", name: "Default" }] : [
						{ id: "default", name: "Default" },
						{ id: "auto_edit", name: "Auto Edit" },
						{ id: "yolo", name: "YOLO" },
					],
				},
				models: {
					currentModelId: model,
					availableModels: [
						{ modelId: "auto", name: "Auto" },
						{ modelId: "gemini-test", name: "Gemini Test" },
					],
				},
			},
		});
	} else if (method === "session/resume" || method === "session/load") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				modes: {
					currentModeId: mode,
					availableModes: scenario === "missing-mode" ? [] : scenario === "default-mode-only" ? [{ id: "default", name: "Default" }] : [
						{ id: "default", name: "Default" },
						{ id: "auto_edit", name: "Auto Edit" },
						{ id: "yolo", name: "YOLO" },
					],
				},
				models: { currentModelId: model, availableModels: [] },
			},
		});
	} else if (method === "session/set_model") {
		model = params.modelId;
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/set_mode") {
		mode = params.modeId;
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/prompt") {
		// The agy CLI route prepends a tool guide; scenarios key on the request text only.
		const text = params.prompt.filter((block) => block.type === "text" && !block.text.startsWith("Tool access in this session:")).map((block) => block.text).join("\n");
		// A prompt carrying the late tool result is a continuation, even when a fresh
		// session re-sends the original request text.
		if (scenario === "report-guide") {
			const guided = params.prompt[0]?.type === "text" && params.prompt[0].text.startsWith("Tool access in this session:") && params.prompt[0].text.includes("- pi_echo: {");
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Guide: ${guided}` } } } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		// Reports the UTF-8 bytes of text the request carried (text blocks and embedded resource text) and
		// optionally a usage_update; argv[3] is the usage_update body as JSON.
		if (scenario === "report-bytes") {
			let total = 0;
			for (const block of params.prompt) {
				if (block.type === "text") total += Buffer.byteLength(block.text, "utf8");
				else if (block.type === "resource" && typeof block.resource?.text === "string") total += Buffer.byteLength(block.resource.text, "utf8");
			}
			if (process.argv[3]) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", ...JSON.parse(process.argv[3]) } } });
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Bytes: ${total}` } } } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		// Refuses a request above a byte threshold with the given JSON-RPC error code, appending nothing to its
		// context. argv[3] is JSON: { threshold, code, usage?, thought? }; usage is reported and `thought` bytes of
		// thinking are emitted before the refusal, as an agent that had already begun may.
		if (scenario === "reject-bytes") {
			const config = JSON.parse(process.argv[3]);
			let total = 0;
			for (const block of params.prompt) {
				if (block.type === "text") total += Buffer.byteLength(block.text, "utf8");
				else if (block.type === "resource" && typeof block.resource?.text === "string") total += Buffer.byteLength(block.resource.text, "utf8");
			}
			if (total > config.threshold) {
				if (config.usage) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", ...config.usage } } });
				if (config.thought) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "x".repeat(config.thought) } } } });
				send({ jsonrpc: "2.0", id, error: { code: config.code, message: "Request refused" } });
				continue;
			}
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Bytes: ${total}` } } } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		// Holds the prompt after one thought: it ends on SIGUSR1, or as cancelled on session/cancel. Each SIGUSR2
		// sends the session updates and then the stderr text of argv[3], JSON: { updates?, stderr? }.
		if (scenario === "held-prompt") {
			hangingPromptId = id;
			process.once("SIGUSR1", () => {
				if (hangingPromptId !== id) return;
				hangingPromptId = undefined;
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			});
			const output = JSON.parse(process.argv[3] ?? "{}");
			process.removeAllListeners("SIGUSR2");
			process.on("SIGUSR2", () => {
				for (const update of output.updates ?? []) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update } });
				if (output.stderr) process.stderr.write(output.stderr);
			});
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } } } });
			continue;
		}
		const lateResult = params.prompt.some((block) => block.type === "resource" && block.resource?.text?.includes("late-result"));
		if (text.includes("bridge") && mcpServer && !lateResult) {
			bridgePromptId = id;
			// "wedge" models an agent that neither finishes nor honors session/cancel.
			ignoreCancel = text.includes("bridge wedge") || text.includes("ignore cancel");
			if (scenario === "orphan-tool") {
				// The test signals only after the bridge has admitted the call and armed its timer.
				process.once("SIGUSR1", () => send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }));
			}
			// "staggered" issues the second call after the 100 ms Pi tool batch has closed.
			const secondDelay = text.includes("parallel") ? 50 : text.includes("staggered") ? 250 : undefined;
			// "abandon" gives up on the late call before Pi sees it, as an agent may.
			// Long enough after the call starts that the test observes it held first.
			const secondSignal = text.includes("abandon") ? AbortSignal.timeout(1_250) : undefined;
			const invocation = secondDelay !== undefined
				? Promise.all([
						invokeMcpTool(mcpServer, "first"),
						new Promise((resolve) => setTimeout(resolve, secondDelay)).then(() => {
							// Output after the Pi tool turn closed must reach the next Pi turn.
							const thought = (chunk) => send({
								jsonrpc: "2.0",
								method: "session/update",
								params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: chunk } } },
							});
							if (text.includes("flood")) {
								// Empty chunks first, then more one-character chunks than the buffer keeps.
								for (let i = 0; i < 10; i++) thought("");
								for (let i = 0; i < 2_000; i++) thought("x");
							} else if (text.includes("staggered")) thought("between calls");
							return invokeMcpTool(mcpServer, "second", secondSignal);
						}),
					]).then((results) => results.join(","))
				: invokeMcpTool(mcpServer, "from gemini");
			void invocation.then(async (result) => {
				if (text.includes("bridge delayed")) await new Promise((resolve) => setTimeout(resolve, 500));
				if (bridgePromptId !== id) return;
				if (text.includes("bridge stall") || text.includes("bridge wedge")) {
					// Keep the ACP prompt open after the tool answer, as a live agent may,
					// until the client sends session/cancel.
					send({
						jsonrpc: "2.0",
						method: "session/update",
						params: {
							sessionId: params.sessionId,
							update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "still working" } },
						},
					});
					return;
				}
				bridgePromptId = undefined;
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId: params.sessionId,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result } },
					},
				});
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			});
			continue;
		}
		if (text.includes("hang")) {
			hangingPromptId = id;
			continue;
		}
		if (text.includes("permission")) {
			permissionPromptId = id;
			send({
				jsonrpc: "2.0",
				id: "permission-1",
				method: "session/request_permission",
				params: {
					sessionId: params.sessionId,
					toolCall: { toolCallId: "native-tool-1", title: "Run native command", kind: scenario === "schema-read-execute" ? "execute" : scenario?.startsWith("schema-read") ? "read" : "execute",
						...(scenario?.startsWith("schema-read") ? { rawInput: scenario === "schema-read-extra" ? { Path: process.argv[3], CommandLine: "ls" } : { Path: process.argv[3] } } : {}),
						...((scenario?.startsWith("bridge-permission") || scenario === "orphan-permission") ? { _meta: { is_mcp_tool_call: true, mcp: { server: "pi-bridge", tool: scenario === "bridge-permission-unknown" ? "pi_unregistered" : "pi_echo" } } } : {}),
					},
					options: [
						{ optionId: "allow-always", name: "Always", kind: "allow_always" },
						...(scenario === "bridge-permission-always" ? [] : [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }]),
						{ optionId: "reject-once", name: "Reject", kind: "reject_once" },
					],
				},
			});
			if (scenario === "orphan-permission") {
				setTimeout(() => send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }), 10);
			}
			continue;
		}
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking" } },
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: lateResult ? "late result delivered" : "Hello" } },
			},
		});
		send({
			jsonrpc: "2.0",
			id,
			result: {
				stopReason: "end_turn",
				_meta: { quota: { token_count: { input_tokens: 7, output_tokens: 3 }, model_usage: [] } },
			},
		});
	} else {
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
	}
}

async function invokeMcpTool(server, text, signal) {
	const headers = Object.fromEntries(server.headers.map((header) => [header.name, header.value]));
	const client = new Client({ name: "fake-gemini", version: "1" }, { capabilities: {} });
	const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } });
	try {
		await client.connect(transport);
		const result = await client.callTool({ name: "pi_echo", arguments: { text } }, undefined, signal ? { signal } : undefined);
		return result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
	} catch (error) {
		if (signal?.aborted) return "abandoned";
		throw error;
	} finally {
		await client.close();
	}
}
