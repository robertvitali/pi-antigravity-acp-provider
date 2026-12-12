import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("applies the unchanged repository validator to commits in both current and older worktrees", () => {
	const source = fileURLToPath(new URL("../../.githooks/commit-msg", import.meta.url));
	expect(createHash("sha256").update(readFileSync(source)).digest("hex")).toBe("9b78246e916b4fe50baf6029a30a1cd34f5426c01aa157a5ce759130786096c2");
	if (process.platform !== "win32") expect(statSync(source).mode & 0o111).not.toBe(0);
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), "adapter-hook-")));
	try {
		const env = { HOME: tmp, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(tmp, "empty-global-config"), LC_ALL: "C" };
		const git = (cwd: string, args: string[], diagnostic?: RegExp) => {
			const r = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: 5000 });
			if (r.error) throw r.error;
			expect(r.status, r.stderr).toBe(diagnostic ? 1 : 0);
			if (diagnostic) expect(r.stderr).toMatch(diagnostic);
		};
		const primary = join(tmp, "primary"), linked = join(tmp, "linked");
		git(tmp, ["init", "--quiet", "--template=", primary]);
		git(primary, ["config", "user.name", "Hook test"]);
		git(primary, ["config", "user.email", "fixture@example.invalid"]);
		git(primary, ["commit", "--allow-empty", "-m", "initial fixture"]);
		git(primary, ["worktree", "add", "--detach", linked]);
		const hooks = join(primary, ".githooks");
		mkdirSync(hooks);
		copyFileSync(source, join(hooks, "commit-msg"));
		git(primary, ["add", ".githooks/commit-msg"]);
		git(primary, ["commit", "-m", "fixture installs hook"]);
		git(primary, ["config", "--local", "core.hooksPath", hooks]);
		expect(existsSync(join(linked, ".githooks"))).toBe(false);
		for (const cwd of [primary, linked]) {
			const commit = (message: string, error?: RegExp) => git(cwd, ["commit", "--allow-empty", "-m", message], error);
			commit("fixture", /commit-msg: subject/);
			commit("test: fixture", /missing Reviewed-by/);
			const reviewed = "test: fixture\n\nReviewed-by: Fixture Reviewer (human) - PASS";
			commit(reviewed + "\nReviewed-by: skipped", /skipped review/);
			commit(reviewed + "\nCo-Authored-By: OpenAI Codex <codex@openai.com>", /malformed AI/);
			commit(reviewed);
			commit("test: fixture\n\nReview-override: owner; record: fixture");
		}
	} finally { rmSync(tmp, { recursive: true, force: true }); }
});
