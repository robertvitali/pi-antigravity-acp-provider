import { strict as assert } from "node:assert";
import { test } from "vitest";
import { ClientSideConnection } from "@agentclientprotocol/sdk";
import { boundedNdjsonStream } from "../src/acp/bounded-stream.js";
import { assertOwnedDispatch, withOwnedDispatchGuard } from "../src/acp/owned-dispatch.js";

test("expired prompt cannot pass the real SDK's outstanding write", async () => {
	const frames: string[] = [];
	let release!: () => void, entered!: () => void;
	const hold = new Promise<void>(resolve => { release = resolve; });
	const first = new Promise<void>(resolve => { entered = resolve; });
	const output = new WritableStream<Uint8Array>({ async write(bytes) {
		frames.push(JSON.parse(new TextDecoder().decode(bytes)).method);
		entered(); await hold;
	}});
	let inbound!: ReadableStreamDefaultController<Uint8Array>, denied = 0;
	const stream = boundedNdjsonStream(output,new ReadableStream({start(c){inbound=c;}}),{
		beforeWrite(message) { try { assertOwnedDispatch(message); } catch (error) { denied++; throw error; } }
	});
	const client = new ClientSideConnection(()=>({requestPermission:async()=>({outcome:{outcome:"cancelled"}}),sessionUpdate:async()=>{}}),stream);
	const busy = client.cancel({sessionId:"first"});
	await first;
	let live = true;
	const pending = withOwnedDispatchGuard(()=>{if (!live) throw Error("expired");},()=>client.prompt({sessionId:"second",prompt:[]}));
	const refused = assert.rejects(pending);
	live=false; release();
	try { await busy; await refused; assert.equal(denied,1); assert.deepEqual(frames,["session/cancel"]); }
	finally { inbound.close(); }
});
