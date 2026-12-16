import { AsyncLocalStorage } from "node:async_hooks";
import type { AnyMessage } from "@agentclientprotocol/sdk";

type Guard = () => void;
const guards = new AsyncLocalStorage<Guard | undefined>();
const responseGuards = new WeakMap<object, Guard>();

/** The SDK's serialized write queue retains the async context of each sender. */
export function withOwnedDispatchGuard<T>(guard: Guard | undefined, fn: () => T): T {
	return guards.run(guard, fn);
}
export function bindPermissionGuard<T extends object>(response: T, guard: Guard | undefined): T {
	if (guard) responseGuards.set(response, guard);
	return response;
}
export function assertOwnedDispatch(message: AnyMessage): void {
	if ("method" in message) {
		// Cleanup is never gated by the grant whose expiry triggered it.
		if (message.method !== "session/cancel" && "id" in message) guards.getStore()?.();
	} else if ("result" in message && message.result && typeof message.result === "object") {
		responseGuards.get(message.result)?.();
	}
}
