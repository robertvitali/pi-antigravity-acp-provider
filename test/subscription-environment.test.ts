import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { AntigravityProcess, type AntigravityProcessOptions } from "../src/acp/process.js";

it("P: removes API credentials and endpoint overrides from child environments", async () => {
 const child = new AntigravityProcess({
  cwd: process.cwd(), command: process.execPath,
  args: ["-e", "console.log(JSON.stringify(Object.keys(process.env).filter(k=>/^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_CLOUD_PROJECT|AGY_ACP_CCPA_BASE_URL|NODE_OPTIONS|PYTHONPATH)$/.test(k))))"],
  env: { GEMINI_API_KEY:"fixture", GOOGLE_API_KEY:"fixture", GOOGLE_APPLICATION_CREDENTIALS:"fixture", GOOGLE_CLOUD_PROJECT:"fixture", AGY_ACP_CCPA_BASE_URL:"http://invalid.test", NODE_OPTIONS:"", PYTHONPATH:"fixture" }
 });
 let output="";
 child.child.stdout.on("data", chunk=>{output+=chunk.toString();});
 try { await child.exited; expect(JSON.parse(output)).toEqual([]); }
 finally { await child.close(); }
});

it("P: removes inherited harness overrides so the qualified runtime selects its bundled harness", async () => {
 const child = new AntigravityProcess({
  cwd: process.cwd(), command: process.execPath,
  args: ["-e", "console.log(JSON.stringify({override:Object.hasOwn(process.env,'ANTIGRAVITY_HARNESS_PATH')}))"],
  env: { ANTIGRAVITY_HARNESS_PATH: "/unqualified/localharness" }
 });
 let output = "";
 child.child.stdout.on("data", chunk => { output += chunk.toString(); });
 try { await child.exited; expect(JSON.parse(output)).toEqual({ override: false }); }
 finally { await child.close(); }
});

const excluded = [
 "SSH_AUTH_SOCK", "GH_TOKEN", "GIT_ASKPASS", "AWS_SECRET_ACCESS_KEY", "NPM_TOKEN",
 "ANTHROPIC_API_KEY", "AGY_ACP_CCPA_BASE_URL", "GOOGLE_GENAI_USE_VERTEXAI",
 "PI_ANTIGRAVITY_ACP_OAUTH_MODE", "NODE_OPTIONS", "UNRECOGNIZED_FUTURE_SETTING",
];
const extras = Object.fromEntries(excluded.map(name => [name, "fixture"]));
const project = (names: string[], matches: NodeJS.ProcessEnv = {}) =>
 `const keys=${JSON.stringify(names)}, want=${JSON.stringify(matches)}; console.log(JSON.stringify({present:keys.filter(k=>Object.hasOwn(process.env,k)),matches:Object.keys(want).filter(k=>process.env[k]===want[k])}));`;

function start(options: Omit<AntigravityProcessOptions, "cwd">, ambient: NodeJS.ProcessEnv) {
 const previous = process.env;
 process.env = ambient;
 try { return new AntigravityProcess({ cwd: process.cwd(), ...options }); }
 finally { process.env = previous; }
}

async function observe(child: AntigravityProcess) {
 try {
  const chunks: Buffer[] = [];
  for await (const chunk of child.child.stdout) chunks.push(Buffer.from(chunk));
  expect((await child.exited).code).toBe(0);
  return JSON.parse(Buffer.concat(chunks).toString()) as { present: string[]; matches: string[] };
 } finally { await child.close(); }
}

it("R/P: omitted env inherits permitted ambient settings, not unrelated or previously excluded names", async () => {
 const basic = { HOME: "/fixture-home", LANG: "fixture-locale" };
 const result = await observe(start({
  command: process.execPath, args: ["-e", project(excluded, basic)],
 }, { ...basic, ...extras }));
 expect(result.matches).toEqual(Object.keys(basic));
 expect(result.present).toEqual([]);
});

it("R/P: explicit Pi-shaped map forwards basics but not unrelated settings or Node's ambient coverage", async () => {
 const temporary = mkdtempSync(path.join(tmpdir(), "acp-coverage-"));
 try {
  const basic = { HOME: temporary, PATH: "", TMPDIR: temporary, SSL_CERT_FILE: "/fixture-ca", LANG: "" };
  const fixtureOnly = ["GEMINI_HOME", "AGY_ACP_FORCE_FILE_STORAGE", "LC_UNRECOGNIZED", "BROWSER", "XAUTHORITY"];
  const env = { ...basic, ...extras, ...Object.fromEntries(fixtureOnly.map(name => [name, "fixture"])) };
  const result = await observe(start({
   command: process.execPath, args: ["-e", project([...excluded, ...fixtureOnly, "NODE_V8_COVERAGE", "USER"], basic)], env,
  }, { USER: "fixture-ambient", NODE_V8_COVERAGE: temporary }));
  expect(result.matches).toEqual(Object.keys(basic));
  expect(result.present.includes("NODE_V8_COVERAGE"), "ambient coverage present").toBe(false);
  expect(result.present).toEqual([]);
 } finally { rmSync(temporary, { force: true, recursive: true }); }
});

// The default-launch fixture is a POSIX executable and never resolves an installed runtime.
it.skipIf(process.platform === "win32")("R/P: JS supervision distinguishes default Gemini resolution from explicit entry fixtures", async () => {
 const temporary = mkdtempSync(path.join(tmpdir(), "acp-environment-"));
 try {
  const entryPath = path.join(temporary, "environment.cjs");
  const wrapper = path.join(temporary, "fake-runtime");
  const basic = { HOME: temporary, GEMINI_HOME: path.join(temporary, "gemini") };
  const disallowed = ["AGY_ACP_FORCE_FILE_STORAGE", "PI_ANTIGRAVITY_OAUTH_CAPTURE_FILE", "AGY_ACP_BIN"];
  writeFileSync(entryPath, project([...disallowed, "GEMINI_HOME"], basic));
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  writeFileSync(wrapper, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(entryPath)}\n`, { mode: 0o700 });
  const env = { ...basic, AGY_ACP_FORCE_FILE_STORAGE: "1", PI_ANTIGRAVITY_OAUTH_CAPTURE_FILE: "fixture", AGY_ACP_BIN: wrapper };
  const ambient = { AGY_ACP_BIN: wrapper };
  const standalone = await observe(start({ env }, ambient));
  const generic = await observe(start({ entryPath, env }, ambient));
  expect(standalone.matches).toEqual(["HOME", "GEMINI_HOME"]);
  expect(standalone.present).toEqual(["GEMINI_HOME"]);
  expect(generic.matches).toEqual(["HOME"]);
  expect(generic.present).toEqual([]);
 } finally { rmSync(temporary, { force: true, recursive: true }); }
});
