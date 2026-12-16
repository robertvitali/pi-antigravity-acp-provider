import { randomUUID } from "node:crypto";

export type CallRequestId = string | number;

/** In-memory routing only. The caller MUST authenticate every HTTP request before using this API.
 * Session IDs are routing handles, not credentials. Never create one for a stateless request.
 * Capacity is reserved until explicit termination; sessions are never evicted to make room.
 */
export class CallSessions {
 private readonly sessions = new Map<string, Map<CallRequestId, { controller: AbortController; release: () => void }>>();
 private closed = false;
 private active = 0;

 constructor(private readonly limits: { sessions: number; callsPerSession: number; calls: number }) {
  for (const n of Object.values(limits)) {
   if (!Number.isSafeInteger(n) || n < 1) throw new RangeError("Invalid session routing limit");
  }
 }

 /** Call only for an authenticated, valid initialize request; return as Mcp-Session-Id. */
 initialize(): string {
  if (this.closed || this.sessions.size >= this.limits.sessions) throw new Error("Session capacity exhausted or router closed");
  const id = randomUUID();
  this.sessions.set(id, new Map());
  return id;
 }

 /** Validate the exact single echoed header value before dispatch. */
 has(id: unknown): id is string {
  return !this.closed && typeof id === "string" && this.sessions.has(id);
 }

 /** Register before invoking a tool. Release in finally; postClosed must represent the
  * response closing prematurely, not IncomingMessage's normal request-body close.
  * Cancellation aborts but does not release: an uncooperative handler still owns its ID.
  */
 register(session: string, id: CallRequestId, postClosed: AbortSignal): { signal: AbortSignal; release: () => void } {
  const calls = this.sessions.get(session);
  if (this.closed || !calls) throw new Error("Unknown session");
  if (!(typeof id === "string" && id.length <= 256) && !(typeof id === "number" && Number.isSafeInteger(id))) throw new Error("Invalid request ID");
  if (calls.has(id)) throw new Error("Duplicate request ID");
  if (calls.size >= this.limits.callsPerSession || this.active >= this.limits.calls) throw new Error("Call capacity exhausted");
  const controller = new AbortController();
  this.active++;
  let released = false;
  const release = () => {
   if (released) return;
   released = true;
   postClosed.removeEventListener("abort", onClose);
   if (calls.get(id)?.controller === controller) { calls.delete(id); this.active--; }
  };
  const onClose = () => { controller.abort(); release(); };
  calls.set(id, { controller, release });
  postClosed.addEventListener("abort", onClose, { once: true });
  if (postClosed.aborted) onClose();
  return { signal: controller.signal, release };
 }

 /** A cancellation notification affects only the matching active ID in this session. */
 cancel(session: string, id: CallRequestId): boolean {
  const call = this.sessions.get(session)?.get(id);
  if (!call || this.closed) return false;
  call.controller.abort();
  return true;
 }

 terminate(session: string): boolean {
  const calls = this.sessions.get(session);
  if (!calls) return false;
  this.sessions.delete(session);
  // Delete before aborting: abort listeners may synchronously re-enter the router.
  for (const call of calls.values()) { call.controller.abort(); call.release(); }
  return true;
 }

 shutdown(): void {
  if (this.closed) return;
  this.closed = true;
  for (const id of this.sessions.keys()) this.terminate(id);
 }
}
