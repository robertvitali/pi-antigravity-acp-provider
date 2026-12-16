import { describe, expect, it } from "vitest";
import { CallSessions } from "../src/mcp/call-sessions.js";

const make = () => new CallSessions({ sessions: 2, callsPerSession: 2, calls: 2 });

describe("authenticated session call routing", () => {
 it("isolates sessions and request ID types, and retains cancelled IDs until release", () => {
  const router = make();
  const a = router.initialize(), b = router.initialize();
  expect(router.has(a)).toBe(true);
  expect(router.has([a])).toBe(false);
  const close = new AbortController();
  const one = router.register(a, 1, close.signal);
  const other = router.register(b, 1, close.signal);
  expect(router.cancel(a, "1")).toBe(false);
  expect(router.cancel(a, 1)).toBe(true);
  expect(one.signal.aborted).toBe(true);
  expect(other.signal.aborted).toBe(false);
  expect(() => router.register(a, 1, close.signal)).toThrow(/Duplicate/);
  one.release(); one.release();
  const stringId = router.register(a, "1", close.signal);
  expect(stringId.signal.aborted).toBe(false);
  close.abort();
  expect(stringId.signal.aborted).toBe(true);
  expect(other.signal.aborted).toBe(true);
 });

 it("fails closed at limits without evicting active sessions or calls", () => {
  const router = make();
  const a = router.initialize(), b = router.initialize();
  expect(() => router.initialize()).toThrow(/capacity/);
  const close = new AbortController();
  const one = router.register(a, 1, close.signal);
  router.register(a, 2, close.signal);
  expect(() => router.register(b, 3, close.signal)).toThrow(/capacity/);
  expect(router.has(a)).toBe(true);
  expect(one.signal.aborted).toBe(false);
  expect(router.terminate(a)).toBe(true);
  expect(one.signal.aborted).toBe(true);
  expect(router.has(a)).toBe(false);
  router.register(b, 3, close.signal);
  router.shutdown();
  expect(router.has(b)).toBe(false);
  expect(() => router.initialize()).toThrow();
 });

 it("rejects invalid IDs and handles already closed POSTs", () => {
  const router = make(), session = router.initialize(), close = new AbortController();
  expect(() => router.register(session, "x".repeat(257), close.signal)).toThrow(/Invalid/);
  expect(() => router.register(session, NaN, close.signal)).toThrow(/Invalid/);
  close.abort();
  expect(router.register(session, 1, close.signal).signal.aborted).toBe(true);
  expect(router.cancel(session, 1)).toBe(false);
 });
});
