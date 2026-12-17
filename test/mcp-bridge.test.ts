import type { Tool } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

import { bindToolResultGuard, PiMcpBridge } from "../src/mcp/bridge.js";

const tools: Tool[] = [
	{
		name: "echo",
		description: "Echo text",
		parameters: Type.Object({ text: Type.String() }),
	},
];

describe("PiMcpBridge", () => {
	it("recognizes only exact projected tools on its own server", () => {
		const bridge = new PiMcpBridge({ tools: [...tools, { name: "omitted", description: "Bad schema", parameters: Type.String() }], onCall: async () => ({ content: [] }) });
		expect(bridge.permitsAcpTool({ is_mcp_tool_call: true, mcp: { server: "pi-bridge", tool: "pi_echo" } })).toBe(true);
		for (const meta of [undefined, {}, { is_mcp_tool_call: false, mcp: { server: "pi-bridge", tool: "pi_echo" } }, ...["pi_omitted", "echo", "pi_echo_extra"].map((tool) => ({ is_mcp_tool_call: true, mcp: { server: "pi-bridge", tool } })), { is_mcp_tool_call: true, mcp: { server: "other", tool: "pi_echo" } }]) {
			expect(bridge.permitsAcpTool(meta)).toBe(false);
		}
	});
	it("writes a bounded tool guide for the agy CLI route", () => {
		const bridge = new PiMcpBridge({ tools, onCall: async () => ({ content: [] }) });
		const guide = bridge.cliToolGuide();
		expect(guide.startsWith("Tool access in this session:")).toBe(true);
		expect(guide).toContain('ServerName "pi-bridge"');
		expect(guide).toContain("- pi_echo: {");
		const small = bridge.cliToolGuide(10);
		expect(small).toContain("- pi_echo: (schema omitted for size");
		expect(small).not.toContain("- pi_echo: {");
	});
	it("authenticates, lists namespaced tools, and revalidates arguments", async () => {
		const onCall = vi.fn(async ({ arguments: args }) => ({
			content: [{ type: "text" as const, text: String(args.text) }],
		}));
		const bridge = new PiMcpBridge({ tools, onCall });
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "bridge-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
			requestInit: { headers },
		});
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const catalog = await client.listTools();
			expect(catalog.tools.map((tool) => tool.name)).toEqual(["pi_echo"]);
			const invalid = await client.callTool({ name: "pi_echo", arguments: { text: 7 } });
			expect(invalid.isError).toBe(true);
			expect(onCall).not.toHaveBeenCalled();
			const valid = await client.callTool({ name: "pi_echo", arguments: { text: "hello" } });
			expect(valid.content).toEqual([{ type: "text", text: "hello" }]);
			expect(onCall).toHaveBeenCalledOnce();
			const unauthorized = await fetch(descriptor.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(unauthorized.status).toBe(401);
		} finally {
			await client.close();
			await bridge.close();
		}
	});
	it("routes a cancellation POST only to the session that owns the request ID", async () => {
		const seen: AbortSignal[] = [];
		function latch() {
			let resolve!: () => void;
			const promise = new Promise<void>(r => {resolve = r;});
			return {promise, resolve};
		}
		const both = latch();
		const release = latch();
		const bridge = new PiMcpBridge({ tools, onCall: async (_call, signal) => {
			seen.push(signal!);
			if (seen.length === 2) both.resolve();
			await release.promise;
			return { content: [] };
		}});
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("missing bridge");
		const headers = Object.fromEntries(descriptor.headers.map(h => [h.name,h.value]));
		const post = (body: object, session?: string) => fetch(descriptor.url, {method:"POST", headers:{...headers,
			accept:"application/json, text/event-stream","content-type":"application/json", ...(session && {"mcp-session-id":session})},body:JSON.stringify(body)});
		try {
			const init = {jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"fixture",version:"1"}}};
			const sessions: string[] = [];
			for(let i=0;i<2;i++) {
				const res = await post(init);
				expect(res.ok).toBe(true);
				sessions.push(res.headers.get("mcp-session-id")!);
				await res.text();
			}
			expect(sessions[0]).toBeTruthy(); expect(sessions[1]).not.toBe(sessions[0]);
			const pending = sessions.map(session => post({jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"pi_echo",arguments:{text:"test"}}},session).then(r=>r.text()));
			await both.promise;
			const cancel = {jsonrpc:"2.0",method:"notifications/cancelled",params:{requestId:2}};
			expect((await post(cancel,"not-a-session")).status).toBe(404);
			expect(seen.filter(s=>s.aborted)).toHaveLength(0);
			expect((await post(cancel,sessions[0])).status).toBe(202);
			expect(seen.filter(s=>s.aborted)).toHaveLength(1);
			release.resolve(); await Promise.all(pending);
		} finally { release.resolve(); await bridge.close(); }
	});
	it("drops an expired result without suppressing its live sibling on the wire", async () => {
		const delivered = vi.fn(); const denied = vi.fn();
		const bridge = new PiMcpBridge({tools, onCall: async ({arguments: args}) => {
			const result = {content:[{type:"text" as const,text:String(args.text)}]};
			bindToolResultGuard(result, () => { if (args.text==="expired") throw new Error("expired"); }, delivered, denied);
			return result;
		}});
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("missing bridge");
		try {
			const res = await fetch(descriptor.url,{method:"POST",headers:{...Object.fromEntries(descriptor.headers.map(h=>[h.name,h.value])),accept:"application/json, text/event-stream","content-type":"application/json"},body:JSON.stringify(["expired","valid"].map((text,id)=>({jsonrpc:"2.0",id,method:"tools/call",params:{name:"pi_echo",arguments:{text}}})))});
			const wire = await res.text();
			expect(wire).not.toContain("expired"); expect(wire).toContain("valid");
			expect(denied).toHaveBeenCalledOnce(); expect(delivered).toHaveBeenCalledOnce();
		} finally {await bridge.close();}
	});
	it("isolates a cancelled batch call from its sibling", async () => {
		const observed = new Map<string, AbortSignal>();
		let release!: () => void;
		const held = new Promise<void>((resolve) => { release = resolve; });
		let ready!: () => void;
		const both = new Promise<void>((resolve) => { ready = resolve; });
		const bridge = new PiMcpBridge({ tools, onCall: async ({ arguments: args }, signal) => {
			observed.set(String(args.text), signal!);
			if (observed.size === 2) ready();
			await held;
			return { content: [] };
		} });
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const controller = new AbortController();
		const pending = fetch(descriptor.url, {
			method: "POST", headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
			signal: controller.signal,
			body: JSON.stringify([
				{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pi_echo", arguments: { text: "one" } } },
				{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pi_echo", arguments: { text: "two" } } },
				{ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1, reason: "test" } },
			]),
		}).catch(() => undefined);
		try {
			await Promise.race([both, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("calls not received")), 2000))]);
			expect(observed.get("one")?.aborted).toBe(true);
			expect(observed.get("two")?.aborted).toBe(false);
		} finally {
			controller.abort();
			release();
			await pending;
			await bridge.close();
		}
	});
	it("refuses arguments nested deeper than the runtime can fingerprint", async () => {
		const onCall = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
		const bridge = new PiMcpBridge({
			tools: [{ name: "store", description: "Store a value", parameters: Type.Object({ value: Type.Unknown() }) }],
			onCall,
		});
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "bridge-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } });
		const nested = (depth: number) => {
			let value: unknown = 1;
			for (let i = 0; i < depth; i++) value = [value];
			return value;
		};
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const deep = await client.callTool({ name: "pi_store", arguments: { value: nested(100) } });
			expect(deep.isError).toBe(true);
			expect(deep.content).toEqual([{ type: "text", text: "Arguments are nested too deeply" }]);
			expect(onCall).not.toHaveBeenCalled();
			const shallow = await client.callTool({ name: "pi_store", arguments: { value: nested(8) } });
			expect(shallow.isError).toBeFalsy();
			expect(onCall).toHaveBeenCalledOnce();
		} finally {
			await client.close();
			await bridge.close();
		}
	});
});
