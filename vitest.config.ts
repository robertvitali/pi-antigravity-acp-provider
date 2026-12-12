import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts", "tests/hooks/**/*.test.ts"],
		testTimeout: 10_000,
	},
});
