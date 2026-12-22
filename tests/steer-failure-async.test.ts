// Steer-failure review round 2, kept as regressions. Fixture pieces from account-failover-review6.test.ts.
import "./cli-path-fixture";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("cross-spawn", async () => {
  const { cliProbe } = await import("./cli-probe-fixture");
  return {
    spawn: vi.fn(() => cliProbe("2.1.263 (Claude Code)")),
    default: vi.fn(() => {
      const proc = new EventEmitter();
      const stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
      const stdout = new PassThrough();
      const stderr = new EventEmitter();
      (proc as any).stdin = stdin;
      (proc as any).stdout = stdout;
      (proc as any).stderr = stderr;
      (proc as any).killed = false;
      (proc as any).exitCode = null;
      (proc as any).kill = vi.fn(() => {
        (proc as any).killed = true;
        // A real ChildProcess reports termination after signal delivery.
        Promise.resolve().then(() => {
          (proc as any).signalCode = "SIGKILL";
          proc.emit("exit", null, "SIGKILL");
          stdout.end();
          proc.emit("close", null, "SIGKILL");
        });
        return true;
      });
      (proc as any).pid = 4242;
      return proc;
    }),
  };
});

const streams:any[]=[];
function streamViaCli(...args:Parameters<typeof realProvider>) {
 const stream=realProvider(...args);
 const n=streams.push(stream)-1; stream.result().then(r=>results[n]=r);
 return stream;
}
const results:any[]=[];
import spawn from "cross-spawn";
import { streamViaCli as realProvider } from "../src/provider";
import { resetCliProcessesForTests } from "../src/cli-process";
import {
  dispatchHandoffCall as dispatchRawHandoffCall,
  resetHandoffBrokerForTests,
} from "../src/handoff-broker";
import { resetMcpConfigCache } from "../src/mcp-config";
import { flushRequestLedger } from "../src/request-ledger";

const model = {
  id: "claude-opus-5",
  name: "Claude Opus 5",
  api: "pi-claude-tether",
  provider: "pi-claude-tether",
  reasoning: true,
  input: "text",
  cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
} as any;


const line = (o: any) => JSON.stringify(o) + "\n";
const ev = (event: any) => line({ type: "stream_event", event });
const startCycle = (usage: any) =>
  ev({ type: "message_start", message: { usage } });
const text = (t: string) =>
  ev({
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  }) +
  ev({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: t },
  }) +
  ev({ type: "content_block_stop", index: 0 });
const rawHandoffToolUse = (id: string, name: string, raw: string, index = 0) =>
  ev({
    type: "content_block_start",
    index,
    content_block: { type: "tool_use", id, name, input: "" },
  }) +
  ev({
    type: "content_block_delta",
    index,
    delta: { type: "input_json_delta", partial_json: raw },
  }) +
  ev({ type: "content_block_stop", index });
const handoffToolUse = (id: string, name: string, args: any, index = 0) =>
  rawHandoffToolUse(id, name, JSON.stringify(args), index);
const endCycle = (stop: string, output = 5) =>
  ev({
    type: "message_delta",
    delta: { stop_reason: stop },
    usage: { output_tokens: output },
  }) + ev({ type: "message_stop" });
const result = (extra: any = {}) =>
  line({ type: "result", subtype: "success", is_error: false, ...extra });

const procAt = (i: number) => (spawn as any).mock.results[i].value;
const spawnArgs = (i: number) => (spawn as any).mock.calls[i][1] as string[];
const cliIdOf = (i: number) => {
  const a = spawnArgs(i);
  const k = a.indexOf("--session-id");
  return a[k + 1];
};
describe("persistent CLI process", async () => {
  let stateDir: string;
  const opts = (sessionId: string, extra: any = {}) => ({
    sessionId,
    mcpConfig: {
      schemaPath: "/tmp/schema.json",
      digest: "catalog-a",
      handoffSocket: "/tmp/handoff.sock",
    },
    ...extra,
  });

  beforeEach(async () => {
    await flushRequestLedger();
    vi.clearAllMocks(); streams.length=0; results.length=0;
    vi.useFakeTimers();
    resetCliProcessesForTests();
    resetHandoffBrokerForTests();
    resetMcpConfigCache();
    stateDir = mkdtempSync(join(tmpdir(), "pcc-persist-"));
    process.env.PI_CLAUDE_TETHER_STATE_DIR = stateDir;
    delete process.env.PI_CLAUDE_TETHER_KEEPALIVE_MS;
    delete process.env.PI_CLAUDE_TETHER_HANDOFF_PROXY;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await flushRequestLedger();
    resetCliProcessesForTests();
    await vi.advanceTimersByTimeAsync(0);
    await flushRequestLedger();
    vi.useRealTimers();
    delete process.env.PI_CLAUDE_TETHER_STATE_DIR;
    delete process.env.PI_CLAUDE_TETHER_KEEPALIVE_MS;
    delete process.env.PI_CLAUDE_TETHER_HANDOFF_PROXY;
    rmSync(stateDir, { recursive: true, force: true });
  });

    const receipt = (id: string, body: string) =>
      line({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: id,
              content: [{ type: "text", text: body }],
            },
          ],
        },
      });
 beforeEach(()=>{vi.stubEnv("XDG_STATE_HOME",stateDir);vi.stubEnv("PI_CODING_AGENT_DIR",stateDir)});
 const tick = () => vi.advanceTimersByTimeAsync(0);

// The owned Pi engine (the devDependency), as everywhere in this suite. The
// review also ran these against Pi 1.10.0, whose classifier retries more
// texts; the "server error" cases detect a retry on this engine too.

for(const version of ["1.5"]){
const installed=await import("@earendil-works/pi-coding-agent");
const core=await import("@earendil-works/pi-agent-core");

for(const stderr of ["","write EPIPE"])it("fresh "+version+" stderr="+stderr, async()=>{
const hook=true;
  const {AgentSession,SessionManager,SettingsManager,DefaultResourceLoader}=installed;
  const settingsManager=SettingsManager.inMemory(),sessionManager=SessionManager.create(stateDir,stateDir);
  const resourceLoader=new DefaultResourceLoader({cwd:stateDir,agentDir:stateDir,settingsManager});
  const tool={name:"x",label:"x",description:"local counter",parameters:{type:"object",properties:{}},execute:vi.fn(async()=>{
   agent.steer({role:"user",content:"steer",timestamp:Date.now()});
   return {content:[{type:"text",text:"X"}],details:{}}
  })};
  const onNotice=vi.fn(),observer=vi.fn(async()=>{}),onResponse=vi.fn(async()=>{});
  const agent=new core.Agent({initialState:{model},onResponse,onProviderStreamEvent:hook?observer:undefined,streamFn:(m:any,c:any,o:any)=>streamViaCli(m,c,opts("review",{onNotice,signal:o?.signal,onResponse:o?.onResponse,onProviderStreamEvent:o?.onProviderStreamEvent}))});
  const session=new AgentSession({agent,settingsManager,sessionManager,resourceLoader,cwd:stateDir,modelRuntime:{hasConfiguredAuth:()=>true,getModel:()=>model,getPhysicalModel:()=>model},baseToolsOverride:{x:tool}} as any);
  const retries:any[]=[];
  session.subscribe((e:any)=>{ if(e.type==="auto_retry_start")retries.push(e); });
  const pending=session.prompt("local fixture");await tick();
  const p=procAt(0);
  const init=line({type:"system",subtype:"init"});

if(stderr)p.stderr.emit("data",Buffer.from(stderr));
p.stdin.emit("error",Error("write EPIPE"));
p.emit("error",Error("late"));
  p.stdout.end();p.emit("close",1);await tick();
  await vi.runAllTimersAsync();await tick();
  const spawns=vi.mocked(spawn).mock.calls.length;
  if(spawns===2)procAt(1).stdout.write(init+startCycle({input_tokens:1})+text("retried")+endCycle("end_turn")+result({usage:{input_tokens:1,output_tokens:5}}));
  await tick();await pending;

console.log("FRESH",JSON.stringify({version,stderr,stops:results.map(x=>x.stopReason),error:results[0]?.errorMessage,retries:retries.length,spawns,tools:tool.execute.mock.calls.length}));
expect(retries).toHaveLength(stderr && version==="1.10"?1:0);
expect(tool.execute).not.toHaveBeenCalled();
// The user turn's result is owed after a refused write, so the input error
// waits for it or for close; the child's own later error ends the turn, as on main.
if(!stderr)expect(results[0].errorMessage).toBe("late");
});
for(const diagnostic of ["write EPIPE","server error"])for(const duplicate of [false]){
const hook=true,batch=duplicate?"split-duplicate":"split";
it("async "+version+" "+batch+" "+diagnostic,async()=>{
  const {AgentSession,SessionManager,SettingsManager,DefaultResourceLoader}=installed;
  const settingsManager=SettingsManager.inMemory(),sessionManager=SessionManager.create(stateDir,stateDir);
  const resourceLoader=new DefaultResourceLoader({cwd:stateDir,agentDir:stateDir,settingsManager});
  const tool={name:"x",label:"x",description:"local counter",parameters:{type:"object",properties:{}},execute:vi.fn(async()=>{
   agent.steer({role:"user",content:"steer",timestamp:Date.now()});
   return {content:[{type:"text",text:"X"}],details:{}}
  })};
  const onNotice=vi.fn(),observer=vi.fn(async()=>{}),onResponse=vi.fn(async()=>{});
  const agent=new core.Agent({initialState:{model},onResponse,onProviderStreamEvent:hook?observer:undefined,streamFn:(m:any,c:any,o:any)=>streamViaCli(m,c,opts("review",{onNotice,signal:o?.signal,onResponse:o?.onResponse,onProviderStreamEvent:o?.onProviderStreamEvent}))});
  const session=new AgentSession({agent,settingsManager,sessionManager,resourceLoader,cwd:stateDir,modelRuntime:{hasConfiguredAuth:()=>true,getModel:()=>model,getPhysicalModel:()=>model},baseToolsOverride:{x:tool}} as any);
  const retries:any[]=[];
  session.subscribe((e:any)=>{ if(e.type==="auto_retry_start")retries.push(e); });
  const pending=session.prompt("local fixture");await tick();
  const p=procAt(0);
  const init=line({type:"system",subtype:"init"});
  const usage=(n:number,o:number)=>({input_tokens:n,output_tokens:o,cache_creation_input_tokens:2*n,cache_read_input_tokens:3*n});
  p.stdout.write(init+startCycle(usage(7,0))+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use")); await tick();
  const response=vi.fn();
  dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:response});
  await tick();
  expect(tool.execute).toHaveBeenCalledTimes(1);expect(response).toHaveBeenCalledWith({content:[{type:"text",text:"X"}]});
  let failures=0;
  p.stdin.write.mockImplementation((chunk:string)=>{if(chunk.includes("steer")){failures++;process.nextTick(()=>p.stdin.emit("error",Error("write EPIPE")));return false}return true});
  p.stdout.write(receipt("t","X"));
  if(batch.startsWith("split"))await tick();
  const drain=result({subtype:"error_during_execution",is_error:true,errors:[diagnostic],usage:usage(10,9),modelUsage:{[model.id]:{inputTokens:10,outputTokens:9,cacheCreationInputTokens:20,cacheReadInputTokens:30}}});
  p.stdout.write(drain+(batch.endsWith("duplicate")?drain:""));
  await tick();
  // A refused write only retires the process. The turn settles on the close its
  // retirement guarantees (interrupt grace, end, kill), with no outside help.
  await vi.advanceTimersByTimeAsync(2_500);await tick();
  expect(failures).toBe(1);
  expect(results[1]?.stopReason).toBe("error");

  expect(observer.mock.calls.length>0).toBe(hook);
  expect(onResponse).toHaveBeenCalled();
  p.stdout.end();p.emit("close",1);await tick();
  await vi.runAllTimersAsync();await tick();
  const spawns=vi.mocked(spawn).mock.calls.length;
  if(spawns===2)procAt(1).stdout.write(init+startCycle({input_tokens:1})+text("retried")+endCycle("end_turn")+result({usage:{input_tokens:1,output_tokens:5}}));
  await tick();await pending;
  expect(retries).toHaveLength(0);
  expect(results[1]?.usage).toMatchObject({input:3,output:4,cacheWrite:6,cacheRead:9});
  expect(retries).toHaveLength(0);
  expect(spawns).toBe(1);
 });
}
}
});
