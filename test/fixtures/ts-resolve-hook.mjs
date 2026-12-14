// Lets plain `node --experimental-transform-types` load this package's
// TypeScript sources, whose relative imports use the ".js" suffix.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

registerHooks({
	resolve(specifier, context, next) {
		if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL?.startsWith("file:") && !context.parentURL.includes("/node_modules/")) {
			const candidate = new URL(specifier.replace(/\.js$/u, ".ts"), context.parentURL);
			if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
		}
		return next(specifier, context);
	},
});
