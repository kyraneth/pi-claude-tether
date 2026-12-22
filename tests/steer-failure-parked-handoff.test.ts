/* eslint-disable @typescript-eslint/no-unused-vars -- the shared review fixture carries helpers this file does not use */
import {spawn as localSpawn} from "node:child_process";
import {once} from "node:events";
// Steer-failure review round 7, kept as regressions: refused input while Pi
// runs a handed-off tool leaves the in-flight turn with its process, the only
// owner of its result and spend. Fixture pieces from
// account-failover-review6.test.ts.
import "./cli-path-fixture";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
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
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { streamViaCli as realProvider } from "../src/provider";
import { resetCliProcessesForTests, retireAllCliProcesses } from "../src/cli-process";
import {
  dispatchHandoffCall as dispatchRawHandoffCall,
  resetHandoffBrokerForTests,
} from "../src/handoff-broker";
import type { HandoffCall } from "../src/handoff-broker";
import { resetMcpConfigCache } from "../src/mcp-config";
import { RequestLedger, flushRequestLedger } from "../src/request-ledger";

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
const written = (proc: any): string[] =>
  (proc.stdin.write as any).mock.calls.map((c: any) => String(c[0]));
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
// review also ran these against Pi 1.10.0, with the same result.
const local = await import("@earendil-works/pi-ai/compat");

for(const version of ["1.5"]){
const installed=await import("@earendil-works/pi-coding-agent");
const core=await import("@earendil-works/pi-agent-core");


for(const split of ["one-write","after"])for(const queued of [true,false]){
it("failed while parking "+version+" "+split+" queued="+queued,async()=>{
const order:string[]=[];
const {parkedCliProcessCount}=await import("../src/cli-process");
const observeError=Promise.withResolvers<void>();
const {packageLedgerDir}=await import("../src/data-dir");
  const hook=true;
  const {AgentSession,SessionManager,SettingsManager,DefaultResourceLoader}=installed;
  const settingsManager=SettingsManager.inMemory(),sessionManager=SessionManager.create(stateDir,stateDir);
  const resourceLoader=new DefaultResourceLoader({cwd:stateDir,agentDir:stateDir,settingsManager});
  const tool={name:"x",label:"x",description:"local counter",parameters:{type:"object",properties:{}},execute:vi.fn(async()=>{
   order.push("tool parked "+parkedCliProcessCount());
   procAt(0).stdio[3].write("permission\n");await observeError.promise;
   order.push("return parked "+parkedCliProcessCount());if(queued)agent.steer({role:"user",content:"steer",timestamp:Date.now()});
   return {content:[{type:"text",text:"X"}],details:{}}
  })};
  const onNotice=vi.fn(),observer=vi.fn(async()=>{}),onResponse=vi.fn(async()=>{});
  const agent=new core.Agent({initialState:{model},onResponse,onProviderStreamEvent:hook?observer:undefined,streamFn:(m:any,c:any,o:any)=>streamViaCli(m,c,opts("review"+version+queued+split,{onNotice,signal:o?.signal,onResponse:o?.onResponse,onProviderStreamEvent:o?.onProviderStreamEvent}))});
  const session=new AgentSession({agent,settingsManager,sessionManager,resourceLoader,cwd:stateDir,modelRuntime:{hasConfiguredAuth:()=>true,getModel:()=>model,getPhysicalModel:()=>model},baseToolsOverride:{x:tool}} as any);
  const retries:any[]=[];
  session.subscribe((e:any)=>{ if(e.type==="auto_retry_start")retries.push(e); });
  vi.mocked(spawn).mockReset().mockImplementationOnce(()=>{
      const fixture=String.raw`
import os,sys,json
commands = os.fdopen(3)
assert json.loads(sys.stdin.readline())['type']=='user'
first=json.loads(commands.readline()).encode()
tail=json.loads(commands.readline()).encode()
request=json.loads(commands.readline()).encode()
assert os.write(1,first)==len(first)
commands.readline()
os.close(0)
first=request
if sys.argv[1]=="after":
    assert os.write(1,first)==len(first)
    commands.readline()
    assert os.write(1,tail)==len(tail)
else:
    assert os.write(1,first+tail)==len(first+tail)
`;
      const p=localSpawn("python3",["-c",fixture,split],{stdio:["pipe","pipe","pipe","pipe"]});
      return p;
  });
  vi.mocked(spawn).mockImplementationOnce(()=>{
    return localSpawn("python3",["-c",String.raw`
import os,sys,json
assert json.loads(sys.stdin.readline())['type']=='user'
os.write(1,json.loads(os.fdopen(3).readline()).encode())
`],{stdio:["pipe","pipe","pipe","pipe"]});
  });
  const pending=session.prompt("local fixture");await tick();
  const p=procAt(0);
  const init=line({type:"system",subtype:"init"});
  const usage=(n:number,o:number)=>({input_tokens:n,output_tokens:o,cache_creation_input_tokens:2*n,cache_read_input_tokens:3*n});
  const closed=once(p,"close");

  const err=once(p.stdin,"error"); p.stdin.on("error",(e:any)=>order.push(e.code));
  p.stdout.on("data",(b:Buffer)=>order.push("read "+b.length));
  const ledger=vi.spyOn(RequestLedger.prototype,"observe");
  const push=vi.spyOn(streams[0],"push");
  try{
    // One top-level tool call, then the CLI asks permission to run it.
    // The failed permission response leaves the tool result unclaimed; no MCP call.
    const request=line({type:"control_request",request_id:"c",request:{subtype:"can_use_tool",tool_name:"mcp__custom-tools__x",input:{}}});
    const first=init+startCycle(usage(7,0))+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use");
    const mu=(i:number,o:number)=>({inputTokens:i,outputTokens:o,cacheCreationInputTokens:2*i,cacheReadInputTokens:3*i});
    // The CLI's one terminal also accounts for auxiliary spend not streamed to Pi.
    const tail=result({num_turns:1,is_error:true,subtype:"error_during_execution",errors:["no permission response"+(split==="one-write"?"a".repeat(65536):"")],usage:usage(7,5),modelUsage:{[model.id]:mu(7,5),"claude-haiku-4-5":mu(3,4)}});
    p.stdio[3].write(line(first)+line(tail)+line(request));
    const [e]=await err;observeError.resolve();
    await streams[0].result();await tick();
    order.push("calls "+streams.length+" processes "+vi.mocked(spawn).mock.calls.length);
    if(split==="after")p.stdio[3].write("release\n");
    const [status]=await closed;
    await tick();
    const spawns=vi.mocked(spawn).mock.calls.length;
    if(spawns===2){const next=procAt(1),done=once(next,"close");next.stdio[3].write(line(init+startCycle(usage(1,0))+text("reimport")+endCycle("end_turn",2)+result({usage:usage(1,2),modelUsage:{[model.id]:mu(1,2)}})));const [exit]=await done;expect(exit).toBe(0)}
    await tick();await pending;await flushRequestLedger();
    const rows=readFileSync(join(packageLedgerDir(),"retire.log"),"utf8").trim().split("\n").map(x=>JSON.parse(x));
    const counts=results.map(({usage:u})=>[u.input,u.output,u.cacheWrite,u.cacheRead]);
    const sum=counts.reduce((a,b)=>a.map((v:number,i:number)=>v+b[i]));
    const saw=ledger.mock.calls.map(([m])=>m).filter((m:any)=>m.type==="result").map((m:any)=>m.modelUsage);
    const expected=spawns===2?[11,11,22,33]:[10,9,20,30];
    expect(status).toBe(0);expect(e.code).toBe("EPIPE");expect(tool.execute).toHaveBeenCalledTimes(1);expect(retries).toHaveLength(0);
    expect(saw[0]).toEqual({[model.id]:mu(7,5),"claude-haiku-4-5":mu(3,4)});
    expect(sum).toEqual(expected);
  }finally{if(p.exitCode===null&&!p.signalCode)p.kill();await closed;vi.restoreAllMocks()}
})
}
}
});
