import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { HeadlessOAuthRelay } from "../src/acp/headless-oauth.js";
import { resolveAntigravityAcpEntry } from "../src/acp/process.js";

const enabled = process.env.PI_ANTIGRAVITY_ACP_REAL === "1";

describe.skipIf(!enabled)("Google Antigravity ACP contract", () => {
	it("resolves the Antigravity server and completes ACP initialize", async () => {
		const entry = resolveAntigravityAcpEntry();
		expect(entry).toMatch(/agy_acp_server\.par$/u);

		const connection = new AntigravityAcpConnection({ cwd: process.cwd(), initializeTimeoutMs: 45_000 });
		try {
			const result = await connection.initialize();
			expect(result.protocolVersion).toBe(1);
			expect(result.agentInfo?.name).toBe("antigravity-acp");
			expect(result.authMethods?.length).toBeGreaterThan(0);
			expect(result.authMethods?.some((method) => method.id === "oauth-personal")).toBe(true);
		} finally {
			await connection.close();
		}
	}, 60_000);

	it.skipIf(process.platform === "win32")("captures the real headless OAuth authorization URL", async () => {
		const controller = new AbortController();
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-headless-contract-"));
		let relay: HeadlessOAuthRelay | undefined;
		let connection: AntigravityAcpConnection | undefined;
		try {
			const home = path.join(directory, "home");
			const geminiHome = path.join(directory, "gemini");
			fs.mkdirSync(home);
			fs.mkdirSync(geminiHome);
			relay = new HeadlessOAuthRelay({ ...process.env, HOME: home, GEMINI_HOME: geminiHome });
			connection = new AntigravityAcpConnection({
				cwd: process.cwd(),
				env: relay.env,
				googleLogin: "manual",
				initializeTimeoutMs: 45_000,
			});
			const initialize = await connection.initialize();
			const method = initialize.authMethods?.find((candidate) => candidate.id === "oauth-personal");
			expect(method).toBeDefined();
			const authentication = connection.authenticate(
				{ methodId: method!.id },
				controller.signal,
				60_000,
			);
			const captured = await relay.waitForAuthorization(controller.signal);
			expect(captured.url).toMatch(/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth/u);
			expect(captured.redirectUrl.hostname).toBe("127.0.0.1");
			controller.abort();
			await expect(authentication).rejects.toMatchObject({ code: "aborted" });
		} finally {
			controller.abort();
			try {
				try {
					relay?.dispose();
				} finally {
					await connection?.close();
				}
			} finally {
				fs.rmSync(directory, { recursive: true, force: true });
			}
		}
	}, 90_000);
});
