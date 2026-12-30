import { afterEach, beforeAll, expect, it as test, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, symlink, rename } from "node:fs/promises";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AntigravityAcpError } from "../src/acp/errors.js";
import { AntigravityProcess, resolveHistorySupervisorLaunch } from "../src/acp/process.js";
import { createHistorySpawnGuard, requireHistorySpawnRoots, type HistorySpawnRoots } from "./fixtures/history-spawn-guard.js";

const { spawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
let providerSpawn: ReturnType<typeof createHistorySpawnGuard<ChildProcess>> | undefined;
vi.mock("node:child_process", async (importOriginal) => {
 const actual = await importOriginal<typeof import("node:child_process")>();
 const guardedSpawn = (...args: Parameters<NonNullable<typeof providerSpawn>>) => {
  if (!providerSpawn) throw new Error("History spawn guard is not armed");
  return providerSpawn(...args);
 };
 return { ...actual, spawn: guardedSpawn, default: { ...actual, spawn: guardedSpawn } };
});

beforeAll(() => {
 // Prove the provider import is intercepted before any test can start Python.
 const stopped = new Error("History spawn interception check");
 providerSpawn = () => { throw stopped; };
 try {
  expect(() => new AntigravityProcess({cwd:process.cwd(), command:process.execPath, args:["-e","process.exit(0)"], env:{}})).toThrow(stopped);
 } finally { providerSpawn = undefined; }
});

// This opt-in supervisor is qualified only for the fixed macOS interpreter.
const it = process.platform === "darwin" ? test : test.skip;
const script = fileURLToPath(new URL("../src/acp/history-supervisor.py", import.meta.url));
const homes: string[] = [];
const children: AntigravityProcess[] = [];
afterEach(async () => {
 await Promise.all(children.splice(0).map(child => child.close()));
 await Promise.all(homes.splice(0).map(home => rm(home, { recursive:true, force:true })));
});
async function fixture() {
 const directory = await mkdtemp(path.join(tmpdir(), "acp-history-")); homes.push(directory);
 const roots = { osHome: path.join(directory, "home"), geminiHome: path.join(directory, "gemini") };
 const home = roots.geminiHome;
 await mkdir(roots.osHome);
 const profile = path.join(home, "antigravity-acp");
 for (const name of ["conversations", "brain", "../artifacts"]) await mkdir(path.join(profile, name), {recursive:true});
 for (const name of ["acp_token.json", "settings.json", "unrelated"]) await writeFile(path.join(profile,name), `sentinel:${name}`);
 await writeFile(path.join(home,"artifacts","keep"), "shared");
 return {home, profile, roots};
}
function historyEnv({ osHome, geminiHome }: HistorySpawnRoots): NodeJS.ProcessEnv {
 return { HOME: osHome, GEMINI_HOME: geminiHome };
}
function launch(roots:HistorySpawnRoots, code:string, env = historyEnv(roots)) {
 const launch = resolveHistorySupervisorLaunch();
 providerSpawn = createHistorySpawnGuard(spawn, request => requireHistorySpawnRoots(request, roots));
 try {
  const child = new AntigravityProcess({ ...launch, cwd:process.cwd(), args:[...launch.args,"--command",process.execPath,"-e",code], env });
  children.push(child); return child;
 } finally { providerSpawn = undefined; }
}
function spawnRunner(roots:HistorySpawnRoots, args:string[], options:SpawnOptions) {
 const guardedSpawn = createHistorySpawnGuard(spawn, request => requireHistorySpawnRoots(request, roots));
 return guardedSpawn("/usr/bin/python3", ["-I","-B",script,...args], { ...options, env:historyEnv(roots) });
}

test.each([
 ["HOME", "missing"], ["HOME", "substituted"],
 ["GEMINI_HOME", "missing"], ["GEMINI_HOME", "substituted"],
] as const)("rejects a %s root when %s before forwarding the spawn", async (name, change) => {
 const { roots } = await fixture();
 const fallback = path.join(roots.osHome,".gemini","antigravity-acp","conversations");
 await mkdir(fallback,{recursive:true});
 const sentinel = path.join(fallback,"keep.db");
 await writeFile(sentinel,"safe");
 const env = historyEnv(roots);
 if (change === "missing") delete env[name];
 else env[name] = name === "HOME" ? roots.geminiHome : roots.osHome;
 // No genuine spawn is available to this probe, even if the guard regresses.
 const forward = vi.fn();
 const guardedSpawn = createHistorySpawnGuard(forward, request => requireHistorySpawnRoots(request, roots));
 expect(() => guardedSpawn("/usr/bin/python3",["-I","-B",script,"--command",process.execPath,"-e","process.exit(0)"],{env})).toThrow("History spawn refused: disposable roots do not match");
 expect(forward).not.toHaveBeenCalled();
 expect(await readFile(sentinel,"utf8")).toBe("safe");
});
const storage = "AGY_ACP_FORCE_FILE_STORAGE";

it.each([["R/P: canonical explicit", "1", true], ["R: noncanonical explicit", "true", false]] as const)(
 "%s storage with the guarded Python supervisor", async (_label, value, forwardStorage) => {
  const { roots } = await fixture();
  const env = { ...historyEnv(roots), [storage]: value, SSH_AUTH_SOCK: "fixture", BROWSER: "fixture" };
  const code = `const [home,gemini] = process.argv.slice(1); console.log(JSON.stringify({home:process.env.HOME===home,gemini:process.env.GEMINI_HOME===gemini,storage:process.env.${storage}==='1',storagePresent:Object.hasOwn(process.env,'${storage}'),unrelated:['SSH_AUTH_SOCK','BROWSER'].filter(name=>Object.hasOwn(process.env,name))}));`;
  const child = launch(roots, `process.argv.push(${JSON.stringify(roots.osHome)},${JSON.stringify(roots.geminiHome)});\n${code}`, env);
  const chunks: Buffer[] = [];
  for await (const chunk of child.child.stdout) chunks.push(Buffer.from(chunk));
  expect((await child.exited).code).toBe(0);
  expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual({
   home: true, gemini: true, storage: forwardStorage, storagePresent: forwardStorage, unrelated: [],
  });
 });

it("R: rejects an identifiable direct history launch missing an interpreter flag", () => {
 const forward = vi.fn(() => { throw new Error("fixture spawn boundary"); });
 providerSpawn = forward;
 let error: unknown;
 try {
  new AntigravityProcess({ cwd: process.cwd(), command: "/usr/bin/python3", args: ["-B", script, "--command", process.execPath], env: {} });
 } catch (cause) { error = cause; }
 finally { providerSpawn = undefined; }
 expect(forward.mock.calls.length).toBe(0);
 expect(error instanceof AntigravityAcpError && error.code === "spawn", "spawn error").toBe(true);
 expect(error instanceof Error && !("cause" in error), "no cause").toBe(true);
});

test.each([
 ["managed prefix under a differently named executable", "fixture-interpreter", ["-I", "-B", script]],
 ["free-threaded Python with a separate hash policy", "python3.13t", ["--check-hash-based-pycs", "always", script]],
 ["PyPy with a combined flag and a separate option value", "pypy3", ["-IX", "dev", "--", script]],
 ["case-insensitive interpreter name with an unknown option", "PyThOnW.ExE", ["--fixture-unknown", script]],
] as const)("R: refuses a history launch with %s", (_label, command, prefix) => {
 const forward = vi.fn(() => { throw new Error("fixture spawn boundary"); });
 providerSpawn = forward;
 let error: unknown;
 try {
  new AntigravityProcess({ cwd: process.cwd(), command, args: [...prefix, "--command", process.execPath], env: {} });
 } catch (cause) { error = cause; }
 finally { providerSpawn = undefined; }
 expect(forward.mock.calls.length).toBe(0);
 expect(error instanceof AntigravityAcpError && error.code === "spawn", "spawn error").toBe(true);
 expect(error instanceof Error && !("cause" in error), "no cause").toBe(true);
});

test.each([
 ["another script", ["--check-hash-based-pycs", "always", "-W", script, "-Xdev", "--", "fixture.py", script]],
 ["an inline command", ["-IBc", "pass", script]],
 ["a module", ["-m", "fixture_module", script]],
] as const)("R: passes the packaged path as data to %s without GEMINI_HOME", (_label, args) => {
 const stopped = new Error("fixture spawn boundary");
 const forward = vi.fn((_command: string, _args: readonly string[], options: SpawnOptions) => {
  expect(Object.hasOwn(options.env!, "GEMINI_HOME")).toBe(false);
  throw stopped;
 });
 providerSpawn = forward;
 try {
  expect(() => new AntigravityProcess({
   cwd: process.cwd(), command: "python3", args: [...args], env: { GEMINI_HOME: "/fixture-gemini" },
  })).toThrow(stopped);
  expect(forward).toHaveBeenCalledTimes(1);
 } finally { providerSpawn = undefined; }
});

it.each(["browser", "manual"] as const)("R: refuses a %s Google sign-in through the exact history launch", async (googleLogin) => {
 const { roots } = await fixture();
 const launch = resolveHistorySupervisorLaunch();
 const forward = vi.fn(() => { throw new Error("fixture spawn boundary"); });
 // Complete sign-in settings, so only the combination itself can cause the refusal.
 const env = { ...historyEnv(roots), BROWSER: "/fixture-browser", PI_ANTIGRAVITY_OAUTH_CAPTURE_FILE: "/fixture-capture", PATH: "/fixture-path" };
 providerSpawn = forward;
 let error: unknown;
 try {
  new AntigravityProcess({ ...launch, cwd: process.cwd(), args: [...launch.args, "--command", process.execPath], env, googleLogin });
 } catch (cause) { error = cause; }
 finally { providerSpawn = undefined; }
 expect(forward.mock.calls.length).toBe(0);
 expect(error instanceof AntigravityAcpError && error.code === "spawn", "spawn error").toBe(true);
 expect(error instanceof Error && !("cause" in error), "no cause").toBe(true);
});

it("R/P: ambient history launch keeps the roots but cannot select storage", async () => {
 const { roots } = await fixture();
 const launch = resolveHistorySupervisorLaunch();
 const stopped = new Error("fixture spawn boundary");
 let storageAbsent = false;
 let error: unknown;
 // This ambient-policy probe can never forward to Python.
 providerSpawn = createHistorySpawnGuard(() => { throw stopped; }, request => {
  requireHistorySpawnRoots(request, roots);
  storageAbsent = !Object.hasOwn(request.options.env!, storage);
 });
 const previous = process.env;
 process.env = { ...historyEnv(roots), [storage]: "1" };
 try {
  new AntigravityProcess({ ...launch, cwd: process.cwd(), args: [...launch.args, "--command", process.execPath] });
 } catch (cause) { error = cause; }
 finally { process.env = previous; providerSpawn = undefined; }
 expect(error === stopped, "disposable roots reached the stop-only guard").toBe(true);
 expect(storageAbsent).toBe(true);
});

async function ready(child:AntigravityProcess) {
 await new Promise<void>((resolve,reject) => {
 const timer = setTimeout(()=>reject(new Error(`not ready: ${child.stderrTail}`)),7000);
 child.child.stdout.on("data",chunk=>{ if(chunk.toString().includes("READY")){clearTimeout(timer);resolve();} });
 child.exited.then(exit=>{clearTimeout(timer);reject(new Error(`early exit: ${JSON.stringify(exit)}`));});
 });
}
const writer = (id:string) => `const fs=require('fs'); const p=process.env.GEMINI_HOME+'/antigravity-acp'; fs.writeFileSync(p+'/conversations/${id}.db','history'); fs.mkdirSync(p+'/brain/${id}'); fs.writeFileSync(p+'/brain/${id}/data','history'); console.log('READY'); setInterval(()=>{},1000);`;
it("cleans owned history after close and preserves credentials and unrelated files", async()=>{
 const {home,profile,roots}=await fixture(); const child=launch(roots,writer("one")); await ready(child); await child.close();
 expect((await child.exited).code).toBe(0);
 expect(await readdir(path.join(profile,"conversations"))).toEqual([]); expect(await readdir(path.join(profile,"brain"))).toEqual([]);
 for(const name of ["acp_token.json","settings.json","unrelated"]) expect(await readFile(path.join(profile,name),"utf8")).toBe(`sentinel:${name}`);
 expect(await readFile(path.join(home,"artifacts","keep"),"utf8")).toBe("shared");
},15000);
it("keeps concurrent runtimes active and delays cleanup until the last exits",async()=>{
 const {profile,roots}=await fixture(); const a=launch(roots,writer("a")); await ready(a); const b=launch(roots,writer("b")); await ready(b);
 await a.close(); expect(await readdir(path.join(profile,"conversations"))).toEqual(expect.arrayContaining(["a.db","b.db"]));
 await b.close(); expect(await readdir(path.join(profile,"conversations"))).toEqual([]);
},20000);
it("removes pre-response startup history after a runtime failure",async()=>{
 const {profile,roots}=await fixture(); const child=launch(roots,writer("failed").replace("setInterval(()=>{},1000);","process.exit(23);"));
 const exit=await child.exited; expect(exit.code).toBe(23); expect(await readdir(path.join(profile,"conversations"))).toEqual([]);
},15000);

async function until(check:()=>Promise<boolean>, ms=5000) {
 const end=Date.now()+ms;
 while(Date.now()<end) { if(await check()) return; await new Promise(resolve=>setTimeout(resolve,25)); }
 throw new Error("condition timed out");
}
function processAlive(pid:number) { try {process.kill(pid,0);return true;} catch {return false;} }
it("unlinks nested symlinks without touching their targets",async()=>{
 const {home,profile,roots}=await fixture(); const outside=path.join(home,"outside"); await mkdir(outside); await writeFile(path.join(outside,"keep"),"safe");
 await symlink(outside,path.join(profile,"brain","link"));
 const child=launch(roots,writer("safe")); await ready(child); await child.close();
 expect(await readFile(path.join(outside,"keep"),"utf8")).toBe("safe"); expect(await readdir(path.join(profile,"brain"))).toEqual([]);
},15000);
it("refuses a symlinked history root before deleting either history root",async()=>{
 const {home,profile,roots}=await fixture(); await writeFile(path.join(profile,"conversations","keep.db"),"safe");
 await rename(path.join(profile,"brain"),path.join(home,"outside")); await symlink(path.join(home,"outside"),path.join(profile,"brain"));
 const child=launch(roots,"process.exit(0)"); expect((await child.exited).code).toBe(75);
 expect(await readFile(path.join(profile,"conversations","keep.db"),"utf8")).toBe("safe");
},10000);
it("fails closed on corrupt records without launching or deleting history",async()=>{
 const {profile,roots}=await fixture(); const coord=path.join(profile,".pi-history-cleanup"); await mkdir(coord,{mode:0o700});
 await writeFile(path.join(coord,"a".repeat(32)+".json"),"broken"); await writeFile(path.join(profile,"conversations","keep.db"),"safe");
 const child=launch(roots,writer("never")); expect((await child.exited).code).toBe(75);
 expect(await readdir(path.join(profile,"conversations"))).toEqual(["keep.db"]);
},10000);
it("a live or reused owner conservatively blocks cleanup without blocking concurrency",async()=>{
 const {profile,roots}=await fixture(); const coord=path.join(profile,".pi-history-cleanup"); await mkdir(coord,{mode:0o700});
 await writeFile(path.join(coord,"b".repeat(32)+".json"),JSON.stringify({version:1,supervisor:process.pid,group:null}));
 await writeFile(path.join(profile,"conversations","keep.db"),"safe"); const child=launch(roots,writer("owned")); await ready(child); await child.close();
 expect(await readdir(path.join(profile,"conversations"))).toEqual(expect.arrayContaining(["keep.db","owned.db"]));
 expect(processAlive(process.pid)).toBe(true);
},15000);
it("gate EOF before START never launches ACP",async()=>{
 const {profile,roots}=await fixture();
 const runner=spawnRunner(roots,["--runner","3","--command",process.execPath,"-e",writer("never")],{stdio:["ignore","ignore","pipe","pipe"]});
 const exited=new Promise(resolve=>runner.once("exit",resolve));
 (runner.stdio[3] as import("node:stream").Writable).end(); expect(await exited).toBe(0); expect(await readdir(path.join(profile,"conversations"))).toEqual([]);
},10000);
it("recovers after supervisor SIGKILL and clears unreturned history on next launch",async()=>{
 const {profile,roots}=await fixture(); const child=launch(roots,writer("crashed")); await ready(child);
 const coord=path.join(profile,".pi-history-cleanup"); const name=(await readdir(coord)).find(name=>name.endsWith(".json"))!;
 const lease=JSON.parse(await readFile(path.join(coord,name),"utf8")); expect(lease.group).toBeGreaterThan(1);
 process.kill(child.pid!,"SIGKILL"); await child.exited;
 await until(async()=>{try {process.kill(-lease.group,0);return false;}catch{return true;}},5000);
 expect(await readdir(path.join(profile,"conversations"))).toContain("crashed.db");
 const next=launch(roots,writer("next")); await ready(next); expect(await readdir(path.join(profile,"conversations"))).toEqual(["next.db"]); await next.close();
 expect(await readdir(path.join(profile,"conversations"))).toEqual([]);
},20000);
it("waits for and kills a surviving descendant after the ACP leader exits",async()=>{
 const {home,profile,roots}=await fixture();
 const code=`const fs=require('fs'),cp=require('child_process'); const c=cp.spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});console.log('UP');setInterval(()=>{},1000)"],{stdio:['ignore','pipe','ignore']});c.stdout.once('data',()=>{fs.writeFileSync(process.env.GEMINI_HOME+'/descendant',String(c.pid));process.exit(0)});`;
 const child=launch(roots,code); const exit=await child.exited; expect(exit.code,exit.stderrTail).toBe(0);
 const pid=Number(await readFile(path.join(home,"descendant"),"utf8")); expect(processAlive(pid)).toBe(false);
 expect(await readdir(path.join(profile,"conversations"))).toEqual([]);
},15000);
it("close waits through lock contention, reports deferral, and recovers on next launch",async()=>{
 const {profile,roots}=await fixture(); const child=launch(roots,writer("blocked")); await ready(child);
 const lock=path.join(profile,".pi-history-cleanup","lock");
 const holder=spawn("/usr/bin/python3",["-I","-B","-c","import fcntl,sys,time; f=open(sys.argv[1],'r+'); fcntl.flock(f,fcntl.LOCK_EX); print('LOCKED',flush=True); time.sleep(12)",lock],{env:historyEnv(roots)});
 try {
 await new Promise<void>(resolve=>holder.stdout.once("data",()=>resolve()));
 const start=Date.now(); await child.close(); const exit=await child.exited;
 expect(Date.now()-start).toBeGreaterThan(4500); expect(Date.now()-start).toBeLessThan(10000);
 expect(exit.code).toBe(75); expect(exit.stderrTail).toContain("admission lock timed out");
 expect(await readdir(path.join(profile,"conversations"))).toContain("blocked.db");
 } finally {holder.kill("SIGKILL");await new Promise(resolve=>holder.once("exit",resolve));}
 const next=launch(roots,writer("next")); await ready(next); await next.close(); expect(await readdir(path.join(profile,"conversations"))).toEqual([]);
},20000);

it("registers the runtime group before the first runtime instruction",async()=>{
 const {roots}=await fixture();
 const code=`const fs=require('fs'),p=process.env.GEMINI_HOME+'/antigravity-acp/.pi-history-cleanup'; const records=fs.readdirSync(p).filter(n=>n.endsWith('.json')).map(n=>JSON.parse(fs.readFileSync(p+'/'+n)));process.exit(records.some(r=>r.group===process.ppid)?0:42);`;
 const child=launch(roots,code); expect((await child.exited).code).toBe(0);
},10000);
it("cleans history after the controlling process disappears",async()=>{
 const {home,profile,roots}=await fixture();
 const code=`const fs=require('fs'),cp=require('child_process');
 const [osHome,geminiHome]=process.argv.slice(1);
 const {HOME,GEMINI_HOME}=process.env;
 if (!osHome || !geminiHome || HOME!==osHome || GEMINI_HOME!==geminiHome) throw new Error('History spawn refused: disposable roots do not match');
 const c=cp.spawn('/usr/bin/python3',['-I','-B',${JSON.stringify(script)},'--command',process.execPath,'-e',${JSON.stringify(writer("controller"))}],{env:{HOME,GEMINI_HOME}});
 fs.writeFileSync(GEMINI_HOME+'/supervisor',String(c.pid));c.stdout.pipe(process.stdout);c.stderr.pipe(process.stderr);`;
 const controller=spawn(process.execPath,["-e",code,roots.osHome,roots.geminiHome],{env:historyEnv(roots)});
 try {
 await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error("controller not ready")),7000);controller.stdout.on("data",chunk=>{if(chunk.toString().includes("READY")){clearTimeout(timer);resolve();}});});
 controller.kill("SIGKILL");
 await until(async()=> (await readdir(path.join(profile,"conversations"))).length===0);
 const supervisor=Number(await readFile(path.join(home,"supervisor"),"utf8")); await until(async()=>!processAlive(supervisor));
 } finally {controller.kill("SIGKILL");}
},15000);
it("serializes admission against final cleanup without serializing runtime lifetimes",async()=>{
 const {profile,roots}=await fixture(); const a=launch(roots,writer("first")); await ready(a);
 const lock=path.join(profile,".pi-history-cleanup","lock");
 const holder=spawn("/usr/bin/python3",["-I","-B","-c","import fcntl,sys; f=open(sys.argv[1],'r+'); fcntl.flock(f,fcntl.LOCK_EX); print('LOCKED',flush=True); sys.stdin.read()",lock],{env:historyEnv(roots)});
 try {
 await new Promise<void>(resolve=>holder.stdout.once("data",()=>resolve()));
 const closed=a.close(); const b=launch(roots,writer("second")); const started=ready(b);
 await new Promise(resolve=>setTimeout(resolve,100)); holder.stdin.end();
 await Promise.all([closed,started]); expect(await readdir(path.join(profile,"conversations"))).toContain("second.db");
 await b.close(); expect(await readdir(path.join(profile,"conversations"))).toEqual([]);
 } finally {holder.kill("SIGKILL");}
},15000);

it("refuses cleanup after the profile is renamed and replaced",async()=>{
 const {home,profile,roots}=await fixture(); const child=launch(roots,writer("moved")); await ready(child);
 const moved=path.join(home,"moved-profile"); await rename(profile,moved); await mkdir(profile);
 await child.close(); const exit=await child.exited;
 expect(exit.code).toBe(75); expect(await readFile(path.join(moved,"conversations","moved.db"),"utf8")).toBe("history");
},15000);
it("refuses cleanup when the stable lock inode has been replaced",async()=>{
 const {home,profile,roots}=await fixture(); const child=launch(roots,writer("locked")); await ready(child);
 const lock=path.join(profile,".pi-history-cleanup","lock"); await rename(lock,path.join(home,"old-lock")); await writeFile(lock,"");
 await child.close(); expect((await child.exited).code).toBe(75); expect(await readdir(path.join(profile,"conversations"))).toContain("locked.db");
},15000);
it("does not reap its group leader before sending the final group signal",async()=>{
 const code=`import importlib.util,sys\nspec=importlib.util.spec_from_file_location('history',sys.argv[1]); m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)\nevents=[]\nm.signal_group=lambda pid,sig: events.append('signal')\nm.alive=lambda *args,**kwargs: events.count('signal') < 2\nclass Runner:\n pid=999999\n def poll(self): events.append('reap');return 0\n def wait(self,**kwargs): events.append('reap');return 0\nm.drain(Runner())\nassert 'signal' in events and 'reap' in events\nassert max(i for i,e in enumerate(events) if e=='signal') < min(i for i,e in enumerate(events) if e=='reap'), events\n`;
 const {roots}=await fixture();
 const probe=spawn("/usr/bin/python3",["-I","-B","-c",code,script],{env:historyEnv(roots)}); let error="";probe.stderr.on("data",chunk=>{error+=chunk.toString();});
 expect(await new Promise(resolve=>probe.once("exit",resolve)),error).toBe(0);
},10000);


it("forwards input and output bytes without protocol alteration",async()=>{
 const {roots}=await fixture(); const child=launch(roots,"console.log('READY');process.stdin.on('data',chunk=>process.stdout.write(chunk));"); await ready(child);
 const payload=Buffer.from(JSON.stringify({jsonrpc:"2.0",id:1,method:"session/prompt",text:"π".repeat(10000)})+"\n");
 const echoed=new Promise<Buffer>((resolve,reject)=>{let data=Buffer.alloc(0); const timer=setTimeout(()=>reject(new Error("echo timed out")),5000); child.child.stdout.on("data",chunk=>{data=Buffer.concat([data,chunk]);if(data.length>=payload.length){clearTimeout(timer);resolve(data);}});});
 child.child.stdin.write(payload); expect(await echoed).toEqual(payload); await child.close();
},15000);
it("refuses cleanup after a history root is renamed and replaced",async()=>{
 const {home,profile,roots}=await fixture(); const child=launch(roots,writer("moved")); await ready(child);
 await rename(path.join(profile,"brain"),path.join(home,"moved-brain")); await mkdir(path.join(profile,"brain"));
 await child.close(); expect((await child.exited).code).toBe(75);
 expect(await readFile(path.join(home,"moved-brain","moved","data"),"utf8")).toBe("history");
 expect(await readdir(path.join(profile,"conversations"))).toContain("moved.db");
},15000);
it("refuses cleanup after its coordination directory is renamed and replaced",async()=>{
 const {home,profile,roots}=await fixture(); const child=launch(roots,writer("coord")); await ready(child);
 await rename(path.join(profile,".pi-history-cleanup"),path.join(home,"old-coord")); await mkdir(path.join(profile,".pi-history-cleanup"),{mode:0o700});
 await child.close(); expect((await child.exited).code).toBe(75); expect(await readdir(path.join(profile,"conversations"))).toContain("coord.db");
},15000);

it("drains descendants when the supervisor disappears during the gate status report",async()=>{
 const {home,roots}=await fixture();
 const code=`const fs=require('fs'),cp=require('child_process');const child=cp.spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});console.log('UP');setInterval(()=>{},1000)"],{stdio:['ignore','pipe','ignore']});child.stdout.once('data',()=>{fs.writeFileSync(process.env.GEMINI_HOME+'/orphan',String(child.pid));process.exit(0)});`;
 const runner=spawnRunner(roots,["--runner","3","4","--command",process.execPath,"-e",code],{detached:true,stdio:["ignore","ignore","pipe","pipe","pipe"]});
 const exited=new Promise(resolve=>runner.once("exit",resolve)); let orphan:number|undefined;
 try {
 (runner.stdio[4] as import("node:stream").Duplex).destroy();
 (runner.stdio[3] as import("node:stream").Writable).write("START\n");
 await until(async()=>{try{orphan=Number(await readFile(path.join(home,"orphan"),"utf8"));return true;}catch{return false;}});
 await exited; await until(async()=>!processAlive(orphan!),2000); expect(processAlive(orphan!)).toBe(false);
 } finally {
 if(orphan && processAlive(orphan)) process.kill(orphan,"SIGKILL");
 (runner.stdio[3] as import("node:stream").Writable).end();
 if(runner.exitCode===null && runner.signalCode===null) runner.kill("SIGKILL");
 }
},10000);

it("reports a dead owner's surviving group and never signals it",async()=>{
 const {profile,roots}=await fixture(); const coord=path.join(profile,".pi-history-cleanup"); await mkdir(coord,{mode:0o700});
 const survivor=spawn(process.execPath,["-e","console.log('READY');setInterval(()=>{},1000)"],{detached:true,env:historyEnv(roots)});
 const exited=new Promise(resolve=>survivor.once("exit",resolve));
 try {
 await new Promise<void>(resolve=>survivor.stdout.once("data",()=>resolve()));
 const name="c".repeat(32)+".json";
 await writeFile(path.join(coord,name),JSON.stringify({version:1,supervisor:2147483647,group:survivor.pid}));
 await writeFile(path.join(profile,"conversations","keep.db"),"safe");
 const child=launch(roots,"process.exit(0)"); const exit=await child.exited;
 expect(exit.code).toBe(75); expect(exit.stderrTail).toContain("recorded runtime group remains present");
 expect(await readFile(path.join(profile,"conversations","keep.db"),"utf8")).toBe("safe");
 expect(await readdir(coord)).toContain(name); expect(processAlive(survivor.pid!)).toBe(true);
 } finally {survivor.kill("SIGKILL");await exited;}
},10000);
