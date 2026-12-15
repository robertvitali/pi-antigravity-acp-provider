// Crash helper for the CLI qualification runner. It owns one ACP connection,
// opens one idle session (no prompt, no model change), reports the agent pid
// on stdout and then waits to be SIGKILLed by the runner. It never signals the
// agent itself: the point is to observe what the agent does when its parent
// dies. Run with: node --experimental-transform-types --import
// ./ts-resolve-hook.mjs agy-crash-helper.mjs '<json config>'.
// Config: { command, args, name, version, cwd }.
const config = JSON.parse(process.argv[2] ?? "{}");
for (const key of ["command", "name", "version", "cwd"]) {
	if (typeof config[key] !== "string" || config[key].length === 0) throw new Error(`crash helper config needs ${key}`);
}
if (!Array.isArray(config.args) || config.args.some((value) => typeof value !== "string")) throw new Error("crash helper config needs args");

const { AntigravityAcpConnection } = await import("../../src/acp/connection.ts");
const { StringDecoder } = await import("node:string_decoder");

const report = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let connection;
try {
	connection = new AntigravityAcpConnection({
		cwd: config.cwd,
		command: config.command,
		args: [...config.args],
		expectedIdentity: { name: config.name, version: config.version },
		operationTimeoutMs: 60_000,
	});
	// Report the pid before the handshake so the runner can clean up by
	// recorded id even if the helper dies early.
	report({ event: "spawned", pid: connection.process.pid ?? null });
	// Relay what the agent prints so the runner can scan it for auth or
	// charge signals. No prompt is sent here, but opening the session still
	// makes the agent send protocol frames; the runner judges those by frame.
	// Decoded per stream, so a character split across two reads stays whole.
	for (const stream of ["stdout", "stderr"]) {
		const decoder = new StringDecoder("utf8");
		connection.process.child[stream].on("data", (chunk) => {
			const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
			if (text) report({ event: "output", stream, text });
		});
	}
	const initialize = await connection.initialize();
	const session = await connection.newSession(config.cwd);
	report({
		event: "ready",
		pid: connection.process.pid ?? null,
		agentVersion: initialize.agentInfo?.version ?? null,
		currentModelId: session.models?.currentModelId ?? null,
		currentModeId: session.modes?.currentModeId ?? null,
	});
} catch (error) {
	const code = error && typeof error === "object" && "code" in error ? String(error.code) : "unknown";
	report({ event: "failed", code });
	await connection?.close().catch(() => undefined);
	process.exit(1);
}
// Idle until killed. No handler for SIGKILL exists; nothing here closes the agent.
setInterval(() => undefined, 60_000);
