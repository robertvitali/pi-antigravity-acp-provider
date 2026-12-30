import type { SpawnOptions } from "node:child_process";
import { isAbsolute } from "node:path";

export interface HistorySpawn {
	command: string;
	args: readonly string[];
	options: SpawnOptions;
}

export interface HistorySpawnRoots {
	osHome: string;
	geminiHome: string;
}

/** Compare the final environment against independently supplied disposable roots. */
export function requireHistorySpawnRoots({ options: { env } }: HistorySpawn, { osHome, geminiHome }: HistorySpawnRoots): void {
	if (!isAbsolute(osHome) || !isAbsolute(geminiHome) || osHome === geminiHome ||
		!env || !Object.hasOwn(env, "HOME") || !Object.hasOwn(env, "GEMINI_HOME") ||
		env.HOME !== osHome || env.GEMINI_HOME !== geminiHome) {
		throw new Error("History spawn refused: disposable roots do not match");
	}
}

/** Replace spawn with a synchronous pre-spawn check and optional post-spawn observation. */
export function createHistorySpawnGuard<T>(
	spawn: (command: string, args: readonly string[], options: SpawnOptions) => T,
	check: (launch: HistorySpawn) => void,
	onSpawn?: (child: T) => void,
): (command: string, args: readonly string[], options: SpawnOptions) => T {
	return (command, args, options) => {
		check({ command, args, options });
		const child = spawn(command, args, options);
		onSpawn?.(child);
		return child;
	};
}
