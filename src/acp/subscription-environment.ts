import { isIP } from "node:net";

import { ANTIGRAVITY_PROXY_REFUSAL_MESSAGE, AntigravityAcpError } from "./errors.js";
import { CAPTURE_ENV } from "./headless-oauth.js";

export type LaunchKind = "history" | "standalone" | "generic" | "browser-login" | "manual-login";

const proxyAddresses = new Set(["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]);
const proxyBypasses = new Set(["NO_PROXY", "no_proxy"]);
const common = new Set([
	"HOME", "PATH", "TMPDIR", "TMP", "TEMP", "USER", "LOGNAME", "SHELL",
	"LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_COLLATE", "LC_NUMERIC", "LC_TIME", "LC_MONETARY",
	...proxyAddresses, ...proxyBypasses,
	"SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE",
]);
const windows = new Set([
	"USERPROFILE", "SYSTEMROOT", "WINDIR", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "USERNAME",
]);
const launchNames: Record<LaunchKind, ReadonlySet<string>> = {
	history: new Set(["GEMINI_HOME"]),
	standalone: new Set(["GEMINI_HOME"]),
	generic: new Set(),
	"browser-login": new Set(["GEMINI_HOME", "BROWSER", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"]),
	"manual-login": new Set(["GEMINI_HOME", "BROWSER", CAPTURE_ENV]),
};
const storage = "AGY_ACP_FORCE_FILE_STORAGE";

/** Select personal-OAuth and operational settings from the one chosen source. */
export function selectSubscriptionEnvironment(
	source: NodeJS.ProcessEnv,
	launch: { kind: LaunchKind; explicit: boolean },
	platform = process.platform,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = Object.create(null);
	const isWindows = platform === "win32";
	const keys = Object.getOwnPropertyNames(source);
	if (isWindows) keys.sort();
	const admitted: [key: string, name: string, value: string][] = [];
	for (const key of keys) {
		// Fold ASCII names only: visually similar Unicode names are not allowlisted.
		const name = isWindows ? key.replace(/[a-z]/gu, (char) => char.toUpperCase()) : key;
		const allowStorage = name === storage && launch.kind === "history" && launch.explicit;
		if (!common.has(name) && !(isWindows && windows.has(name)) && !launchNames[launch.kind].has(name) && !allowStorage) continue;
		const value = source[key];
		if (typeof value !== "string" || (allowStorage && value !== "1")) continue;
		if ((proxyAddresses.has(name) && !validProxyAddress(value)) || (proxyBypasses.has(name) && !validProxyBypass(value))) {
			throw new AntigravityAcpError("spawn", ANTIGRAVITY_PROXY_REFUSAL_MESSAGE);
		}
		admitted.push([key, name, value]);
	}
	const selected = new Map<string, string>();
	for (const [key, name, value] of admitted) {
		// Only collapse Windows aliases after all admitted settings pass validation.
		if (selected.has(name)) continue;
		selected.set(name, value);
		env[key] = value;
	}
	if (launch.kind === "manual-login" && (!launch.explicit || !["BROWSER", CAPTURE_ENV, "PATH"].every((name) => selected.get(name)))) {
		throw new AntigravityAcpError("spawn", "Antigravity did not start because manual Google sign-in settings are incomplete.");
	}
	return env;
}

function validProxyAddress(value: string): boolean {
	if (value === "") return true;
	// Match the original syntax; URL normalization could hide empty userinfo or rewrite an ambiguous host.
	const match = /^(?:(https?|socks(?:4a?|5h?)?):\/\/)?(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?(\/)?$/i.exec(value);
	if (!match) return false;
	const [, scheme, host, port, slash] = match;
	if (!host || (slash && !scheme)) return false;
	if (port !== undefined) {
		const number = Number(port);
		if (number < 1 || number > 65_535) return false;
	}
	if (host.startsWith("[")) return isIP(host.slice(1, -1)) === 6;
	if (isIP(host) === 4) return true;
	const dns = host.endsWith(".") ? host.slice(0, -1) : host;
	// Special-scheme URL parsers treat a final numeric label as an IPv4 candidate.
	return dns.length <= 253 && !/(?:^|\.)(?:[0-9]+|0x[0-9a-f]*)$/i.test(dns) &&
		dns.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

function validProxyBypass(value: string): boolean {
	if (value.includes("\0")) return false;
	return value.split(",").every((raw) => {
		const entry = raw.trim();
		const authority = entry.replace(/^(?:[a-z][a-z\d+.-]*:)?\/\//i, "").split(/[/?#]/u, 1)[0];
		return !authority?.includes("@") &&
			!/(?:^|[?&#;])[ \t\n\v\f\r]*(?:password|passwd|pwd|token|access_token|api_key|apikey)[ \t\n\v\f\r]*=/i.test(entry);
	});
}
