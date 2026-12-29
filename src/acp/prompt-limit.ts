// Kept out of every index so that no caller can change the limit. Tests replace this module.

// One model reply, including time before its first token. Restarts when Pi returns results and, for
// owned prompts, when a tool turn closes with calls for Pi to run.
export const PROMPT_TIMEOUT_MS = 30 * 60_000;
