import { beforeEach } from "vitest";

const proxyNames = new Set([
	"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy",
	"ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy",
]);

/** Register in an offline suite before any fake child or loopback client starts. */
export function isolateOfflineNetwork(): void {
	const proxyKeys = () => Object.keys(process.env).filter((key) =>
		proxyNames.has(process.platform === "win32" ? key.toUpperCase() : key));

	beforeEach(() => {
		const saved = proxyKeys().map((key) => [key, process.env[key]] as const);
		for (const [key] of saved) delete process.env[key];
		return () => {
			for (const key of proxyKeys()) delete process.env[key];
			for (const [key, value] of saved) {
				if (value !== undefined) process.env[key] = value;
			}
		};
	});
}
