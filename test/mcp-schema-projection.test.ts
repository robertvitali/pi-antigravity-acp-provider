import type { Tool } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

import { PiMcpBridge, piToolFingerprint } from "../src/mcp/bridge.js";

const OMISSION =
	/^[\w-]+: schema omitted \((unsupported_keyword|invalid_keyword_value|unsafe_property_name|too_deep|cyclic_schema|not_object|too_large)\)$/u;

const raw = (schema: unknown): Tool["parameters"] => schema as Tool["parameters"];

function projectAlongsideRoute(cases: Array<[string, Tool["parameters"]]>): PiMcpBridge {
	const tools = cases.map(([name, parameters]) => ({ name, description: name, parameters }));
	let bridge: PiMcpBridge | undefined;
	expect(() => {
		bridge = new PiMcpBridge({ tools: [...tools, routeTool], onCall: async () => ({ content: [] }) });
	}).not.toThrow();
	// The well-formed tool listed after every hostile one must still project.
	expect(JSON.parse(bridge!.fingerprint).map(([name]: [string]) => name)).toEqual(["pi_route"]);
	expect(bridge!.permitsAcpTool({ is_mcp_tool_call: true, mcp: { server: "pi-bridge", tool: "pi_route" } })).toBe(true);
	for (const omission of bridge!.omissions) expect(omission).toMatch(OMISSION);
	return bridge!;
}

function nested(levels: number): Tool["parameters"] {
	let schema = Type.String() as unknown as Tool["parameters"];
	for (let level = 0; level < levels; level += 1) schema = Type.Object({ a: schema }) as unknown as Tool["parameters"];
	return schema;
}

const routeTool: Tool = {
	name: "route",
	description: "Route to a provider",
	parameters: Type.Object({
		provider: Type.Optional(
			Type.Union([Type.Literal("codex-subscription"), Type.Literal("antigravity-acp")]),
		),
	}),
};

const falsyTool: Tool = {
	name: "falsy",
	description: "Falsy constants",
	parameters: Type.Object({
		flag: Type.Literal(false),
		count: Type.Literal(0),
		nothing: Type.Unsafe<null>({ const: null }),
	}),
};

function projectedSchema(tool: Tool): Record<string, any> {
	const projected = JSON.parse(piToolFingerprint([tool])) as Array<[string, Record<string, any>]>;
	expect(projected).toHaveLength(1);
	return projected[0]![1];
}

async function withClient(bridge: PiMcpBridge, run: (client: Client) => Promise<void>): Promise<void> {
	const descriptor = await bridge.start();
	if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
	const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
	const client = new Client({ name: "schema-test", version: "1" }, { capabilities: {} });
	const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } });
	try {
		await client.connect(transport as Parameters<typeof client.connect>[0]);
		await run(client);
	} finally {
		await client.close();
		await bridge.close();
	}
}

describe("Pi MCP schema projection", () => {
	it("omits arrays with extra own metadata without reading accessors and preserves neighbors", () => {
		const choices = ["a"];
		const getter = vi.fn(() => "metadata");
		Object.defineProperty(choices, "note", { get: getter });
		const bridge = projectAlongsideRoute([["extra", raw({ type: "object", properties: { value: { enum: choices } } })]]);
		expect(bridge.omissions).toHaveLength(1);
		expect(getter).not.toHaveBeenCalled();
	});

	it("omits non-enumerable property map entries", () => {
		const properties = Object.defineProperty({}, "hidden", { value: { type: "string" }, enumerable: false });
		const bridge = projectAlongsideRoute([["hidden", raw({ type: "object", properties })]]);
		expect(bridge.omissions).toHaveLength(1);
	});

	it("canonicalizes object keyword order in fingerprints but preserves array order", () => {
		const tool = (parameters: unknown): Tool => ({ name: "ordered", description: "ordered", parameters: raw(parameters) });
		const a = tool({ type: "object", properties: { x: { type: "string", enum: ["a", "b"] } } });
		const b = tool({ properties: { x: { enum: ["a", "b"], type: "string" } }, type: "object" });
		const c = tool({ properties: { x: { enum: ["b", "a"], type: "string" } }, type: "object" });
		expect(piToolFingerprint([a])).toBe(piToolFingerprint([b]));
		expect(new PiMcpBridge({ tools: [b], onCall: async () => ({ content: [] }) }).fingerprint).toBe(piToolFingerprint([a]));
		expect(piToolFingerprint([a])).not.toBe(piToolFingerprint([c]));
	});
	it("preserves literal choices in optional unions", () => {
		const schema = projectedSchema(routeTool);
		expect(schema.required).toBeUndefined();
		expect(schema.properties.provider).toEqual({
			anyOf: [
				{ type: "string", const: "codex-subscription", enum: ["codex-subscription"] },
				{ type: "string", const: "antigravity-acp", enum: ["antigravity-acp"] },
			],
		});
	});

	it("preserves false, 0 and null constants on required properties", () => {
		const schema = projectedSchema(falsyTool);
		expect([...schema.required].sort()).toEqual(["count", "flag", "nothing"]);
		expect(schema.properties).toEqual({
			flag: { type: "boolean", const: false, enum: [false] },
			count: { type: "number", const: 0, enum: [0] },
			nothing: { const: null, enum: [null] },
		});
	});

	it("keeps unconstrained required properties instead of dropping them", () => {
		const schema = projectedSchema({
			name: "free",
			description: "Unknown payload",
			parameters: Type.Object({ payload: Type.Unknown() }),
		});
		expect(schema).toEqual({ type: "object", required: ["payload"], properties: { payload: {} } });
	});

	it("fails whole tools closed when a nested subschema cannot be represented", () => {
		const unsupported: Tool[] = [
			{
				name: "required_not",
				description: "Required property with an unsupported keyword",
				parameters: Type.Object({ path: Type.Unsafe<string>({ type: "string", not: { const: "" } }) }),
			},
			{
				name: "optional_not",
				description: "Optional property with an unsupported keyword",
				parameters: Type.Object({ path: Type.Optional(Type.Unsafe<string>({ type: "string", not: { const: "" } })) }),
			},
			{
				name: "nested_union",
				description: "Unsupported union variant inside a nested object",
				parameters: Type.Object({
					outer: Type.Object({ inner: Type.Union([Type.String(), Type.Unsafe<number>({ not: {} })]) }),
				}),
			},
			{
				name: "nested_allof",
				description: "Unsupported allOf member inside array items",
				parameters: Type.Object({
					items: Type.Array(
						Type.Unsafe<object>({ allOf: [{ type: "object" }, { type: "object", patternProperties: { "^x": { type: "string" } } }] }),
					),
				}),
			},
			{
				name: "object_enum",
				description: "Non-scalar enum member",
				parameters: Type.Object({ mode: Type.Unsafe<object>({ enum: ["a", { b: 1 }] }) }),
			},
			{
				name: "not_object",
				description: "Non-object root",
				parameters: Type.String() as unknown as Tool["parameters"],
			},
		];
		const bridge = new PiMcpBridge({ tools: [...unsupported, routeTool], onCall: async () => ({ content: [] }) });
		expect(JSON.parse(bridge.fingerprint).map(([name]: [string]) => name)).toEqual(["pi_route"]);
		expect(bridge.omissions).toEqual([
			"required_not: schema omitted (unsupported_keyword)",
			"optional_not: schema omitted (unsupported_keyword)",
			"nested_union: schema omitted (unsupported_keyword)",
			"nested_allof: schema omitted (unsupported_keyword)",
			"object_enum: schema omitted (invalid_keyword_value)",
			"not_object: schema omitted (not_object)",
		]);
		for (const omission of bridge.omissions) expect(omission).toMatch(OMISSION);
		for (const tool of unsupported) {
			expect(bridge.permitsAcpTool({ is_mcp_tool_call: true, mcp: { server: "pi-bridge", tool: `pi_${tool.name}` } })).toBe(false);
		}
	});

	it("fails closed on hidden validators, prototypes, symbols, accessors and unsafe names", () => {
		const hiddenFoo = { type: "string" };
		Object.defineProperty(hiddenFoo, "~foo", { value: () => false, enumerable: false });
		class BaseLike {
			readonly type = "string";
			Check(): boolean {
				return false;
			}
		}
		const throwingGetter = {};
		Object.defineProperty(throwingGetter, "type", {
			enumerable: true,
			get() {
				throw new Error("getter must not run");
			},
		});
		// Hand-built property schemas go in a raw root so nothing clones away their hidden keys.
		const objectWith = (v: unknown): Tool["parameters"] => raw({ type: "object", properties: { v } });
		const cases: Array<[string, Tool["parameters"], string]> = [
			["refine", Type.Object({ v: Type.Refine(Type.String(), (value) => value.length > 2) }), "unsupported_keyword"],
			["tilde_hidden", objectWith(hiddenFoo), "unsupported_keyword"],
			["tilde_enumerable", objectWith({ type: "string", "~guard": { check: () => false } }), "unsupported_keyword"],
			["unknown_kind", objectWith({ "~kind": "Base", type: "string" }), "unsupported_keyword"],
			["prototype", objectWith(new BaseLike()), "unsupported_keyword"],
			["symbol", objectWith({ type: "string", [Symbol.for("TypeBox.Kind")]: "Custom" }), "unsupported_keyword"],
			["accessor", objectWith(throwingGetter), "unsupported_keyword"],
			[
				"proto_json",
				raw(
					JSON.parse(
						'{"type":"object","required":["__proto__"],"properties":{"__proto__":{"type":"string","const":"x"}},"additionalProperties":false}',
					),
				),
				"unsafe_property_name",
			],
			["proto_literal", raw({ type: "object", properties: { ["__proto__"]: { type: "string" } } }), "unsafe_property_name"],
			["proto_prototype", raw({ type: "object", properties: { __proto__: { type: "string" } } }), "invalid_keyword_value"],
			["record", Type.Object({ map: Type.Record(Type.String(), Type.Number()) }), "unsupported_keyword"],
			["empty_anyof", objectWith({ anyOf: [] }), "invalid_keyword_value"],
			["empty_enum", objectWith({ enum: [] }), "invalid_keyword_value"],
			["multiple_zero", Type.Object({ v: Type.Number({ multipleOf: 0 }) }), "invalid_keyword_value"],
			["multiple_negative", Type.Object({ v: Type.Number({ multipleOf: -2 }) }), "invalid_keyword_value"],
			// An undefined validation keyword is not metadata: it fails closed rather than widening.
			["undefined_bound", Type.Object({ v: Type.Number({ minimum: undefined } as never) }), "invalid_keyword_value"],
			["deep", nested(17), "too_deep"],
			["large", Type.Object({ v: Type.String({ description: "d".repeat(70_000) }) }), "too_large"],
		];
		const tools = cases.map(([name, parameters]) => ({ name, description: name, parameters }));
		let bridge: PiMcpBridge | undefined;
		expect(() => {
			bridge = new PiMcpBridge({ tools: [...tools, routeTool], onCall: async () => ({ content: [] }) });
		}).not.toThrow();
		expect(JSON.parse(bridge!.fingerprint).map(([name]: [string]) => name)).toEqual(["pi_route"]);
		expect(bridge!.omissions).toEqual(cases.map(([name, , reason]) => `${name}: schema omitted (${reason})`));
		for (const omission of bridge!.omissions) expect(omission).toMatch(OMISSION);
	});

	it("keeps known TypeBox modifiers, the depth limit and positive multipleOf", () => {
		expect(projectedSchema({ name: "deep_ok", description: "16 levels", parameters: nested(16) }).type).toBe("object");
		const schema = projectedSchema({
			name: "modifiers",
			description: "Readonly and optional",
			parameters: Type.Object({
				a: Type.Readonly(Type.String()),
				b: Type.Optional(Type.Number({ multipleOf: 0.5 })),
			}),
		});
		expect(schema).toEqual({
			type: "object",
			required: ["a"],
			properties: { a: { type: "string" }, b: { type: "number", multipleOf: 0.5 } },
		});
	});

	it("treats undefined optional metadata as absent", () => {
		const schema = projectedSchema({
			name: "spread",
			description: "Spread options",
			parameters: Type.Object(
				{
					path: Type.String({
						description: undefined,
						title: undefined,
						default: undefined,
						examples: undefined,
					} as never),
				},
				{ description: undefined } as never,
			),
		});
		expect(schema).toEqual({ type: "object", required: ["path"], properties: { path: { type: "string" } } });
	});

	it("keeps scalar defaults and drops cyclic or deep non-scalar defaults without throwing", () => {
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		let deep: unknown = "leaf";
		for (let index = 0; index < 100_000; index += 1) deep = [deep];
		const parameters = {
			type: "object",
			properties: {
				cyclic: { type: "object", default: cyclic },
				deep: { type: "array", default: deep },
				mode: { type: "string", default: "fast" },
				off: { type: "boolean", default: false },
			},
		} as unknown as Tool["parameters"];
		const tool: Tool = { name: "defaults", description: "Defaults", parameters };
		let bridge: PiMcpBridge | undefined;
		expect(() => {
			bridge = new PiMcpBridge({ tools: [tool], onCall: async () => ({ content: [] }) });
		}).not.toThrow();
		expect(bridge!.omissions).toEqual([]);
		expect(projectedSchema(tool).properties).toEqual({
			cyclic: { type: "object" },
			deep: { type: "array" },
			mode: { type: "string", default: "fast" },
			off: { type: "boolean", default: false },
		});
	});

	it("rejects cyclic schemas on first re-entry, including fan-out cycles", () => {
		const fanout: Record<string, any> = { type: "object", properties: {} };
		for (const key of ["a", "b", "c", "d", "e"]) fanout.properties[key] = fanout;
		const viaItems: Record<string, any> = { type: "array" };
		viaItems.items = viaItems;
		const viaUnion: Record<string, any> = { anyOf: [{ type: "string" }] };
		viaUnion.anyOf.push(viaUnion);
		const indirect: Record<string, any> = { type: "object", properties: { next: { type: "object", properties: {} } } };
		indirect.properties.next.properties.back = indirect;
		const cases: Array<[string, Tool["parameters"]]> = [
			["fanout_cycle", raw(fanout)],
			["items_cycle", raw({ type: "object", properties: { list: viaItems } })],
			["union_cycle", raw({ type: "object", properties: { u: viaUnion } })],
			["indirect_cycle", raw(indirect)],
		];
		const bridge = projectAlongsideRoute(cases);
		expect(bridge.omissions).toEqual(cases.map(([name]) => `${name}: schema omitted (cyclic_schema)`));
	});

	it("bounds total work for shared acyclic fan-out and keeps small shared subschemas", () => {
		// 16 levels of fan-out 4 over one ordinary shared leaf: 4^16 paths without a work budget.
		// Schema proxies are rejected outright, so reflective visits are counted by spying on the
		// per-object key listing instead, asserting the bound without timing.
		let dag: object = { type: "string" };
		for (let level = 0; level < 16; level += 1) dag = { type: "object", properties: { a: dag, b: dag, c: dag, d: dag } };
		const wideEnum = Array.from({ length: 200_000 }, (_, index) => index);
		const sparseEnum = new Array(2 ** 32 - 1);
		sparseEnum[0] = "x";
		const cases: Array<[string, Tool["parameters"]]> = [
			["shared_fanout", raw(dag)],
			["wide_enum", raw({ type: "object", properties: { v: { enum: wideEnum } } })],
			["sparse_enum", raw({ type: "object", properties: { v: { enum: sparseEnum } } })],
		];
		const listings = vi.spyOn(Object, "getOwnPropertyNames");
		let bridge: PiMcpBridge;
		let visits: number;
		try {
			bridge = projectAlongsideRoute(cases);
		} finally {
			// Read the count before restoring, which also clears the recorded calls.
			visits = listings.mock.calls.length;
			listings.mockRestore();
		}
		expect(bridge.omissions).toEqual(cases.map(([name]) => `${name}: schema omitted (too_large)`));
		expect(visits).toBeGreaterThan(0);
		expect(visits).toBeLessThan(100_000);

		// Reuse without a cycle is legitimate and must not be mistaken for one.
		const shared = { type: "string", minLength: 1 };
		const schema = projectedSchema({
			name: "shared_ok",
			description: "Shared subschema",
			parameters: raw({
				type: "object",
				properties: { a: shared, b: shared, list: { type: "array", items: shared }, u: { anyOf: [shared, shared] } },
			}),
		});
		expect(schema.properties).toEqual({
			a: { type: "string", minLength: 1 },
			b: { type: "string", minLength: 1 },
			list: { type: "array", items: { type: "string", minLength: 1 } },
			u: { anyOf: [{ type: "string", minLength: 1 }, { type: "string", minLength: 1 }] },
		});
	});

	it("omits only the tool whose schema proxy throws from a reflective trap", () => {
		const boom = (): never => {
			throw new Error("trap must not escape");
		};
		const throwing = (trap: keyof ProxyHandler<object>): object => new Proxy({ type: "string" }, { [trap]: boom } as ProxyHandler<object>);
		const revocable = Proxy.revocable({ type: "string" }, {});
		revocable.revoke();
		const cases: Array<[string, Tool["parameters"]]> = [
			["trap_prototype", raw({ type: "object", properties: { v: throwing("getPrototypeOf") } })],
			["trap_own_keys", raw({ type: "object", properties: { v: throwing("ownKeys") } })],
			["trap_descriptor", raw({ type: "object", properties: { v: throwing("getOwnPropertyDescriptor") } })],
			["trap_properties", raw({ type: "object", properties: throwing("ownKeys") })],
			["trap_root", raw(throwing("getPrototypeOf"))],
			["revoked", raw({ type: "object", properties: { v: revocable.proxy } })],
		];
		const bridge = projectAlongsideRoute(cases);
		expect(bridge.omissions).toEqual(cases.map(([name]) => `${name}: schema omitted (unsupported_keyword)`));
	});

	it("snapshots only ordinary arrays and rejects proxies before any reflection", () => {
		let iterated = 0;
		const endlessIterator: unknown[] = ["x"];
		Object.defineProperty(endlessIterator, Symbol.iterator, {
			value: function* () {
				for (;;) {
					iterated += 1;
					yield "x";
				}
			},
		});
		let getterRuns = 0;
		const indexGetter = ["v"];
		Object.defineProperty(indexGetter, 0, {
			enumerable: true,
			get() {
				getterRuns += 1;
				return "w";
			},
		});
		let lengthReads = 0;
		const growingLength = new Proxy([{ type: "string" }], {
			get(target, key, receiver) {
				if (key === "length") return (lengthReads += 1) === 1 ? 1 : 1e9;
				return Reflect.get(target, key, receiver);
			},
		});
		class SchemaList<T> extends Array<T> {}
		const subclass = SchemaList.from(["x"]);
		const holey: unknown[] = ["x"];
		holey[2] = "y";
		const cases: Array<[string, Tool["parameters"], string]> = [
			["iterator_enum", raw({ type: "object", properties: { v: { enum: endlessIterator } } }), "unsupported_keyword"],
			[
				"getter_required",
				raw({ type: "object", required: indexGetter, properties: { v: { type: "string" } } }),
				"unsupported_keyword",
			],
			["growing_anyof", raw({ type: "object", properties: { v: { anyOf: growingLength } } }), "unsupported_keyword"],
			["proxy_enum", raw({ type: "object", properties: { v: { enum: new Proxy(["x"], {}) } } }), "unsupported_keyword"],
			["proxy_type", raw({ type: "object", properties: { v: { type: new Proxy(["string"], {}) } } }), "unsupported_keyword"],
			["subclass_enum", raw({ type: "object", properties: { v: { enum: subclass } } }), "unsupported_keyword"],
			["holey_enum", raw({ type: "object", properties: { v: { enum: holey } } }), "invalid_keyword_value"],
			["proxy_schema", raw({ type: "object", properties: { v: new Proxy({ type: "string" }, {}) } }), "unsupported_keyword"],
			["proxy_properties", raw({ type: "object", properties: new Proxy({ v: { type: "string" } }, {}) }), "unsupported_keyword"],
			["proxy_items", raw({ type: "object", properties: { v: { type: "array", items: new Proxy({}, {}) } } }), "unsupported_keyword"],
		];
		const bridge = projectAlongsideRoute(cases.map(([name, parameters]): [string, Tool["parameters"]] => [name, parameters]));
		expect(bridge.omissions).toEqual(cases.map(([name, , reason]) => `${name}: schema omitted (${reason})`));
		// The projection terminated without running iterators, index getters or proxy traps.
		expect(iterated).toBe(0);
		expect(getterRuns).toBe(0);
		expect(lengthReads).toBe(0);
	});

	it("never infers a type, so typeless nested schemas stay satisfiable", () => {
		const schema = projectedSchema({
			name: "typeless",
			description: "Typeless nested schemas",
			parameters: raw({
				type: "object",
				properties: {
					choice: { enum: ["a"], properties: { x: { type: "string" } } },
					union: { anyOf: [{ type: "string" }], properties: { x: { type: "string" } } },
					fixed: { const: 5, items: { type: "string" } },
				},
			}),
		});
		expect(schema.properties).toEqual({
			choice: { enum: ["a"], properties: { x: { type: "string" } } },
			union: { anyOf: [{ type: "string" }], properties: { x: { type: "string" } } },
			fixed: { const: 5, enum: [5], items: { type: "string" } },
		});

		const bridge = projectAlongsideRoute([["typeless_root", raw({ properties: { x: { type: "string" } } })]]);
		expect(bridge.omissions).toEqual(["typeless_root: schema omitted (not_object)"]);
	});

	it("advertises exact constants and still rejects calls outside the original schema", async () => {
		const onCall = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
		const bridge = new PiMcpBridge({ tools: [routeTool, falsyTool], onCall });
		await withClient(bridge, async (client) => {
			const catalog = await client.listTools();
			const route = catalog.tools.find((tool) => tool.name === "pi_route");
			expect(route?.inputSchema.properties?.provider).toMatchObject({
				anyOf: [{ const: "codex-subscription" }, { const: "antigravity-acp" }],
			});
			const falsy = catalog.tools.find((tool) => tool.name === "pi_falsy");
			expect(falsy?.inputSchema.properties).toMatchObject({
				flag: { const: false },
				count: { const: 0 },
				nothing: { const: null },
			});

			for (const args of [
				{ provider: "other" },
				{ provider: "" },
				{ provider: null },
			]) {
				expect((await client.callTool({ name: "pi_route", arguments: args })).isError).toBe(true);
			}
			for (const args of [
				{ flag: true, count: 0, nothing: null },
				{ flag: false, count: 1, nothing: null },
				{ flag: false, count: 0, nothing: 0 },
				{ flag: false, count: 0 },
			]) {
				expect((await client.callTool({ name: "pi_falsy", arguments: args })).isError).toBe(true);
			}
			expect(onCall).not.toHaveBeenCalled();

			expect((await client.callTool({ name: "pi_route", arguments: {} })).isError).toBeFalsy();
			expect((await client.callTool({ name: "pi_route", arguments: { provider: "antigravity-acp" } })).isError).toBeFalsy();
			expect(
				(await client.callTool({ name: "pi_falsy", arguments: { flag: false, count: 0, nothing: null } })).isError,
			).toBeFalsy();
			expect(onCall).toHaveBeenCalledTimes(3);
		});
	});
});
