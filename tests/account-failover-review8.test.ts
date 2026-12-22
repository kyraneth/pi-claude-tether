// Option B: the round-8 review probes, kept as regressions.
// Tool starts count before any gate; a stopped continuation never returns
// its process to the pool; Pi's own retry after a late rejection is a turn
// start.
/**
 * Pi-owned continuity: a warm CLI process survives proxied handoffs and turns.
 * Pi supplies the complete prompt and owns history; cold replacements replay it
 * without native Claude context, saved prompts, or on-disk transcript resumes.
 */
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
      const stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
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

vi.mock("node:child_process", () => ({
  execSync: vi.fn(() => Buffer.from("2.1.263 (Claude Code)")),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, mkdir: vi.fn(actual.mkdir), open: vi.fn(actual.open) };
});

import {Agent} from "@earendil-works/pi-agent-core";
import {AgentSession,SessionManager,SettingsManager,DefaultResourceLoader} from "@earendil-works/pi-coding-agent";
let active="";
import * as processManager from "../src/process-manager";


import {spawn as _probe} from "cross-spawn";
import {cliProbe as _cliProbe} from "./cli-probe-fixture";
const origVerify=processManager.verifyContextCli;
vi.spyOn(processManager,"verifyContextCli").mockImplementation(async (...args)=>{
 const v=await origVerify(...args);
 if(args[1]===accountConfigDir("b") && active.endsWith("preflight")){
   if(active==="fail_preflight")throw Error("CLI version failed");
   markAccountExhausted("b",Math.floor(Date.now()/1000)+5000)
 }
 return v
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
import { resetCliProcessesForTests } from "../src/cli-process";
import * as accounts from "../src/accounts";
import {CliProcess} from "../src/cli-process";
import * as _runtime from "../src/runtime-dir";
import { writeAccounts as _writeAccounts, accountConfigDir, isAccountExhausted, markAccountExhausted } from "../src/accounts";
import {
  dispatchHandoffCall as dispatchRawHandoffCall,
  resetHandoffBrokerForTests,
} from "../src/handoff-broker";
import type { HandoffCall } from "../src/handoff-broker";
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
const written = (proc: any): string[] =>
  (proc.stdin.write as any).mock.calls.map((c: any) => String(c[0]));
// Ordinary fixture calls model the CLI consuming the broker response. Transit
// race tests use dispatchRawHandoffCall and emit that receipt separately.
const _dispatchHandoffCall = (id: string, call: HandoffCall) => {
  dispatchRawHandoffCall(id, {
    ...call,
    respond: (r) => {
      call.respond(r);
      const i = (spawn as any).mock.calls.findIndex(
        (_args: any, n: number) => cliIdOf(n) === id,
      );
      procAt(i).stdout.write(
        line({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: call.toolUseId,
                content: r.content,
                is_error: !!r.isError,
              },
            ],
          },
        }),
      );
    },
  });
};

describe("persistent CLI process", () => {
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
 const rows = async () => {
    await flushRequestLedger();
    const { packageLedgerDir } = await import("../src/data-dir");
    const data=readFileSync(join(packageLedgerDir(), "retire.log"), "utf8").trim().split("\n").map(l=>JSON.parse(l));
    return data;
 };


// Consume the provider's actual completed stream through Pi's real agent loop,
// AgentSession and SessionManager. Test directory is isolated per case.
const totals=(n:number)=>({cache_creation_input_tokens:n});
const enable=()=>{vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default,b");vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","1")};
const configDirOf=(i:number)=>(spawn as any).mock.calls[i][2]?.env?.CLAUDE_CONFIG_DIR;
const rejected=(resetsAt:number|null=Math.floor(Date.now()/1000)+1000)=>line({type:"rate_limit_event",rate_limit_info:{status:"rejected",...(resetsAt===null?{}:{resetsAt}),rateLimitType:"seven_day"}});
const quotaResult=(u:any)=>result({is_error:true,subtype:"error_during_execution",errors:["You've hit your weekly limit"],usage:u});
/** A rejected request with zero output: the rate-limit event, an empty cycle and the error result. */
const zeroOutputRejection=(u:any,resetsAt?:number)=>rejected(resetsAt)+startCycle(u)+endCycle("end_turn",0)+quotaResult(u);

/** A real Pi agent loop with one Pi tool; the CLI hands it off, then `after` runs on the old process. */
async function toolLoop(after:(p:any)=>Promise<void>|void, before="", steer=false, detached="", noBroker=false, firstUsage=totals(10)){
 const settingsManager=SettingsManager.inMemory();
 const sessionManager=SessionManager.create(stateDir,stateDir);
 const resourceLoader=new DefaultResourceLoader({cwd:stateDir,agentDir:stateDir,settingsManager});
 const tool={name:"x",label:"x",description:"local counter",parameters:{type:"object",properties:{}},execute:vi.fn(async()=>{if(active==="drain_on")vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","1");
 if(active==="drain_off")vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","0");
 if(steer) agent.steer({role:"user",content:"steer",timestamp:Date.now()}); if(detached) procAt(0).stdout.write(detached);
 if(active==="closed_detached")procAt(0).kill();
 if(active==="b_detached"&&(spawn as any).mock.calls.length===2)procAt(1).stdout.write(rejected()+quotaResult({...totals(70),output_tokens:5}));
 if(active.startsWith("changed_"))markAccountExhausted("default",Math.floor(Date.now()/1000)+5000);return {content:[{type:"text",text:"X"}],details:{}}})};
 const onNotice=vi.fn();
 const seen:any[]=[];
 const agent=new Agent({initialState:{model},streamFn:(m,c,o)=>streamViaCli(m,c,opts("fo",{onNotice,signal:o?.signal,onResponse:async()=>{},onProviderStreamEvent:async(e:any)=>{
  if(active.startsWith("fail_")){
   seen.push([e.event?.type??e.frameType,e.event?.content_block]);
   if((e.event?.type??e.frameType)===active.slice(5))throw Error("server error 503");
  }
 }}))});
 const session:any=new AgentSession({agent,settingsManager,sessionManager,resourceLoader,cwd:stateDir,modelRuntime:{hasConfiguredAuth:()=>true,getModel:()=>model,getPhysicalModel:()=>model},baseToolsOverride:{x:tool}} as any);
 let autoRetry=false;
 session.subscribe((e:any)=>{ if(e.type==="auto_retry_start")autoRetry=true; });
 const pending=session.prompt("local fixture");await tick();
 const p=procAt(0);
 p.stdout.write(line({type:"system",subtype:"init"})+before+startCycle(firstUsage)+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use")+(active==="same_chunk_result"?ordinary:active==="same_chunk_notice"?rejected():"")); await tick();
 const response=vi.fn();
 if(!noBroker)dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:response});
 await tick();
 expect(tool.execute).toHaveBeenCalledTimes(1);if(noBroker)expect(response).not.toHaveBeenCalled();else if(!detached&&!["same_chunk_result","changed_inflight"].includes(active))expect(response).toHaveBeenCalledWith({content:[{type:"text",text:"X"}]});
 await after(p);
 await tick();
 const answer=async(i:number,u:any,body="done")=>{const q=procAt(i);q.stdout.write(line({type:"system",subtype:"init"})+startCycle(u)+text(body)+endCycle("end_turn")+result({usage:u}));await tick();};
 const settle=async()=>{await vi.runAllTimersAsync();await pending;
   return SessionManager.open(sessionManager.getSessionFile()!,stateDir).getEntries().filter((e:any)=>e.message?.role==="assistant").map((e:any)=>e.message);};
 return {tool,onNotice,answer,settle,autoRetry:()=>autoRetry,session,seen};
}
const quotaRows=async()=>(await rows()).filter((r:any)=>r.type==="account_quota_rejected");


const ordinary=zeroOutputRejection(totals(30));
const echo=receipt("t","X");
const init=line({type:"system",subtype:"init"});
beforeEach(()=>{active=""});
const q=(rs:any[])=>rs.map((r:any)=>[r.account,r.trigger,r.failover,r.destination,r.notAppliedReason]);
const _EXCHANGE="Account failover did not apply: the limit was reached during a tool exchange, so this turn was not moved.";
const _CONTINUE='The tool result is in Pi history; send "continue" to resume.';
const _finish=(p:any,u:any=totals(50))=>p.stdout.write(init+startCycle(u)+text("ok")+endCycle("end_turn")+result({usage:u}));

const _startTurn=(signal?:AbortSignal,hold?:Promise<void>)=>streamViaCli(model,{messages:[{role:"user",content:"x"}]},opts("non",{signal,onResponse:async()=>{},onProviderStreamEvent:async(e:any)=>{if(hold&&e.frameType==="result")await hold}}) as any);

const count=()=>vi.mocked(spawn).mock.calls.length;
const fail=quotaResult(totals(40));
const _reject=rejected()+fail;
const toolBody=startCycle(totals(10))+handoffToolUse("t","mcp__custom-tools__x",{});
const _toolStop=toolBody+endCycle("tool_use");
const _usr={role:"user",content:"x",timestamp:1};
const getObs=async (name:string,m:any,extra:any={})=>{
 const all=await rows();
 const qs=await quotaRows();
 console.log("OBS",name,JSON.stringify({stop:m?.stopReason,error:m?.errorMessage,retryable:m&&isRetryableAssistantError(m),marks:["default","b","c"].map(is=>isAccountExhausted(is)),spawns:count(),rows:q(qs),raw:all.filter(x=>x.type==="rate_limit").map(x=>[x.account,x.status]),...extra}));
 return qs;
};


const call2=handoffToolUse("t2","mcp__custom-tools__x",{});
const completed=result({usage:{...totals(40),output_tokens:10}});
// Round 8. Test the order at the user-visible stream, not just ledger settlement.
for(const v of ["prior","late","late_exit","clean","late_started"])it("observer retirement "+v,async()=>{
 enable();
 const during:any={};
 const run=await toolLoop(async p=>{
   p.stdout.write(echo);await tick();
   const started=v==="late_started";
   if(started){
     p.stdout.write(completed);await tick();const turn=JSON.parse(written(p).at(-1)!);
     expect(turn.message.role).toBe("user");p.stdout.write(line(turn));await tick();
   }
   active=started?"fail_content_block_start":"fail_message_start";
   p.stdout.write((v==="prior"?rejected():"")+startCycle(totals(30))+(started?call2:""));
   await tick();active="";
   during.error=results[1]?.errorMessage;during.interrupt=written(p).at(-1)?.includes("interrupt");
   during.mark=isAccountExhausted("default");during.spawns=count();
   if(v.startsWith("late"))p.stdout.write(rejected());
   if(v!=="late_exit")p.stdout.write(v==="clean"?completed:fail);
   p.stdout.end();await tick();p.emit("close",1);await tick();
   during.markAfter=isAccountExhausted("default");during.spawnsAfter=count();
   await vi.runAllTimersAsync();await tick();
 },"",v==="late_started");
 if(count()>1)await run.answer(1,totals(50));
 const msgs=await run.settle();
 const alt=count()>1&&configDirOf(1)===accountConfigDir("b");
 await getObs("RETIRE "+v,msgs[1],{during,seen:run.seen,alt,retry:run.autoRetry(),tools:run.tool.execute.mock.calls.length,history:msgs.map(x=>x.stopReason),input:count()>1&&written(procAt(1))[0]});
 const usages=msgs.map((m:any)=>[m.stopReason,m.usage?.cacheWrite,m.usage?.output]);
 if(v.startsWith("late")){
   // R: the rejection arrived
   // after the adapter published Pi's own retryable observer error. Pi's
   // retry is a fresh import, a turn start under option N, and starts on b.
   // Pinned: one tool execution, one rejection row, spend counted once.
   expect(alt).toBe(true);expect(run.autoRetry()).toBe(true);
   expect(run.tool.execute).toHaveBeenCalledTimes(1);
   expect(await quotaRows()).toHaveLength(1);
   expect(usages).toEqual([["toolUse",10,5],["error",v==="late_started"?60:30,null],["stop",50,5]]);
 }else{expect(alt).toBe(false);expect(run.autoRetry()).toBe(v==="clean");}
});
for(const v of ["confirmed","unconfirmed","empty","empty_result","clean"])it("pending steer "+v,async()=>{
 enable();
 const run=await toolLoop(async p=>{
   p.stdout.write(echo);await tick();
   p.stdout.write(completed);await tick();const turn=JSON.parse(written(p).at(-1)!);
   expect(turn.message.role).toBe("user");
   p.stdout.write(startCycle(totals(30))+call2+endCycle("tool_use")+(v==="clean"?"":rejected()));
   await tick();
   if(v.startsWith("empty"))p.stdout.write(result({num_turns:0,user_message_uuids:[turn.uuid]}));
   if(v==="empty_result"){
     active="fail_result";
     p.stdout.write(result({user_message_uuids:[turn.uuid],num_turns:1,is_error:true,subtype:"error_during_execution",errors:["You've hit your weekly limit"]}));
   }else if(v!=="unconfirmed"){
     active="fail_message_start";
     p.stdout.write(line(turn)+startCycle(totals(20)));
   }
   if(v!=="empty_result")p.stdout.write(fail);
   await tick();active="";await vi.runAllTimersAsync();await tick();
 },"",true);
 if(count()>1)await run.answer(1,totals(50));
 const msgs=await run.settle();
 const alt=count()>1&&configDirOf(1)===accountConfigDir("b");
 await getObs("PENDING "+v,msgs[1],{seen:run.seen,alt,retry:run.autoRetry(),tools:run.tool.execute.mock.calls.length,history:msgs.map(x=>x.stopReason)});
 // Totals derived from the frames: the drained turn's remainder (30/5)
 // plus the steer turn's own counters. Variants where an observer failure
 // follows the confirmed steer are tracked with late usage in the
 // usage-after-error issue and are pinned there.
 const usage=msgs.map((x:any)=>[x.stopReason,x.usage.cacheWrite,x.usage.output]);
 if(v==="unconfirmed")expect(usage).toEqual([["toolUse",10,5],["error",70,10]]);
 if(v==="empty_result")expect(usage).toEqual([["toolUse",10,5],["error",60,10]]);
 expect(alt).toBe(false); if(v!=="clean")expect(msgs[1].errorMessage).toContain("quota exceeded");
});
// "clean" ends the tool turn with a terminal that matches what was streamed.
const matched=result({usage:{...totals(10),output_tokens:5}});
for(const v of ["parallel","sequential","clean"])it("park and drain "+v,async()=>{
 enable();
 const order:any[]=[];
 const proto=CliProcess.prototype;
 const apply=proto.applyThinking,retire=proto.retire,attach=proto.attach;
 const pa=vi.spyOn(proto,"applyThinking").mockImplementation(function(this:CliProcess,...args){order.push(["apply",this.retired]);return apply.call(this,...args)});
 const pr=vi.spyOn(proto,"retire").mockImplementation(function(this:CliProcess,...args){order.push(["retire",args[0]]);return retire.call(this,...args)});
 const pt=vi.spyOn(proto,"attach").mockImplementation(function(this:CliProcess,...args){order.push(["attach",this.retired]);return attach.call(this,...args)});
 try{
   const first=streamViaCli(model,{messages:[_usr]},opts("parallel") as any);
   await tick();const p=procAt(0);_finish(p);await tick();
   const prev=[_usr,await first.result()];
   const context=(msg:string)=>({messages:[...prev,{role:"user",content:msg,timestamp:2}]});
   const other=()=>streamViaCli(model,context("other request"),opts("parallel") as any);
   let concurrent:any;
   const stopped=streamViaCli(model,context("asking for a tool"),opts("parallel",{onProviderStreamEvent:async(e:any)=>{
     if(e.event?.type==="message_stop"&&v!=="sequential")concurrent=other();
   }}) as any);
   await tick();expect(count()).toBe(1);
   p.stdout.write(_toolStop+(v==="clean"?matched:rejected()+fail));await tick();
   const m=await stopped.result();
   if(!concurrent){concurrent=other();await tick()}
   if(!results[2]&&count()===1&&p.stdin.end.mock.calls.length){p.stdout.end();await tick();p.emit("close",0);await tick()}
   if(count()>1)_finish(procAt(1));
   else if(written(p).at(-1)?.includes("other request"))_finish(p);
   await tick();
   const c=results[2];
   await getObs("PARALLEL "+v,m,{order,other:[c?.stopReason,c?.errorMessage],input:written(p),end:p.stdin.end.mock.calls.length});
   // Both requests' spend, each counted once on its own message.
   expect([m,c].map((x:any)=>[x.stopReason,x.usage.cacheWrite,x.usage.output])).toEqual(
     v==="clean"?[["toolUse",10,5],["stop",50,5]]:[["error",40,5],["stop",50,5]]);
   expect(c?.stopReason).toBe("stop");
 }finally{pa.mockRestore();pr.mockRestore();pt.mockRestore()}
});
// Known loss, kept as explicit regressions until the remainder of an ended
// tool turn has an accounting owner. A tool turn's terminal that reports more
// than was streamed (40/10 against 10/5) arrives after the request released
// the process: its 30/5 reaches neither Pi message, and the next independent
// turn on that process has the old turn's 10/5 deducted from its own result.
// These are expected to fail today; when the owner lands they pass and must
// become ordinary tests.
for(const [v,tail,follow,expected] of [
  ["remainder","larger","stream",[90,15]],
  ["result-only follow-up","larger","result",[90,15]],
  ["result-only follow-up after a matching terminal","matched","result",[60,10]],
] as const)it.fails("ended tool turn: spend is conserved ("+v+")",async()=>{
 enable();
 const first=streamViaCli(model,{messages:[_usr]},opts("conserve") as any);
 await tick();const p=procAt(0);_finish(p);await tick();
 const prev=[_usr,await first.result()];
 const context=(msg:string)=>({messages:[...prev,{role:"user",content:msg,timestamp:2}]});
 // The next independent request takes the parked process as soon as the tool
 // turn stops, before that turn's terminal arrives.
 let next:any;
 const stopped=streamViaCli(model,context("asking for a tool"),opts("conserve",{onProviderStreamEvent:async(e:any)=>{
   if(e.event?.type==="message_stop")next=streamViaCli(model,context("other request"),opts("conserve") as any);
 }}) as any);
 await tick();
 p.stdout.write(_toolStop+(tail==="larger"?completed:matched));await tick();
 const m=await stopped.result();
 await tick();
 expect(count()).toBe(1);expect(written(p).at(-1)).toContain("other request");
 if(follow==="stream")_finish(p);
 else p.stdout.write(result({result:"done",usage:{...totals(50),output_tokens:5}}));
 await tick();
 const c=await next.result();
 expect(c.stopReason).toBe("stop");
 // Everything after the warm-up turn: the tool turn's terminal plus the
 // next turn's own 50/5.
 expect([m.usage.cacheWrite+c.usage.cacheWrite,(m.usage.output??0)+(c.usage.output??0)]).toEqual(expected);
});
// A parked process's frames that arrive before the next user write belong to
// its old turn. A tool start among them must not make the new turn look like
// it started a tool: a zero-output rejection on the new turn still moves.
for(const v of ["stale_start","clean"])it("parked tool start "+v,async()=>{
 enable();
 const first=streamViaCli(model,{messages:[_usr]},opts("stale") as any);
 await tick();const p=procAt(0);_finish(p);await tick();
 const prev=[_usr,await first.result()];
 if(v==="stale_start")p.stdout.write(startCycle(totals(5))+handoffToolUse("old","mcp__custom-tools__x",{}));
 await tick();
 const st=streamViaCli(model,{messages:[...prev,{role:"user",content:"next",timestamp:2}]},opts("stale") as any);
 await tick();
 expect(count()).toBe(1);
 expect(written(p).at(-1)).toContain("next");
 p.stdout.write(_reject);await tick();
 if(count()>1)_finish(procAt(1));
 await tick();
 const m=await st.result();
 const qs=await getObs("STALE "+v,m);
 expect(count()).toBe(2);
 expect(configDirOf(1)).toBe(accountConfigDir("b"));
 expect(m.stopReason).toBe("stop");
 expect(q(qs)).toEqual([["default","result","moved","b",null]]);
});
for(const v of ["no_init","late_init","host","inventory","init","no_tool"])it("response gate "+v,async()=>{
 enable();
 const onResponse=vi.fn(async()=>{});
 const onProviderStreamEvent=vi.fn(async()=>{});
 const config=v==="host"?{mcpConfigPath:"/tmp/host.json"}:v==="inventory"?{mcpConfig:{schemaPath:"/tmp/schema.json",digest:"catalog-a",handoffSocket:"/tmp/handoff.sock",toolNames:["x"]}}:{};
 const st=streamViaCli(model,{messages:[_usr]},opts("gate",{...config,onResponse,onProviderStreamEvent}) as any);
 await tick();const p=procAt(0);
 p.stdout.write((v==="init"?init:"")+(v==="no_tool"?"":_toolStop)+(v==="late_init"?init:"")+_reject);
 await tick();const firstHooks=[onResponse.mock.calls.length,onProviderStreamEvent.mock.calls.length];
 if(count()>1)_finish(procAt(1));
 await tick();p.stdout.end();await tick();p.emit("close",1);await tick();
 const m=await st.result();
 await getObs("GATE "+v,m,{firstHooks,alt:count()>1&&configDirOf(1)===accountConfigDir("b"),input:count()>1&&written(procAt(1))[0],usage:m.usage.cacheWrite});
 expect(count()).toBe(v==="no_tool"?2:1);
 // The held start precedes the cumulative terminal: counted once.
 if(["no_init","late_init","host","init"].includes(v))expect(m.usage.cacheWrite).toBe(40);
 // Moved before any tool: the rejected attempt (40) plus b's answer (50).
 if(v==="no_tool")expect(m.usage.cacheWrite).toBe(90);
});
for(const v of ["sync","double","held_close","held","clean","text"])it("tail usage "+v,async()=>{
 enable();
 const spy=vi.spyOn(accounts,"markAccountExhausted");
 try{
 let release!:()=>void;
 const hold=new Promise<void>(r=>release=r);
 const onProviderStreamEvent=async(e:any)=>{if(e.event?.type==="message_stop")await hold};
 const st=streamViaCli(model,{messages:[_usr]},opts("tail",v.startsWith("held")?{onProviderStreamEvent}:{}) as any);
 await tick();const p=procAt(0);
 const total=result({usage:{...totals(90),output_tokens:15}});
 p.stdout.write(init+(v==="text"?startCycle(totals(10))+text("answer")+endCycle("end_turn"):_toolStop)+(v==="clean"?"":rejected())+total+(v==="double"?total:""));
 await tick();
 if(v==="held_close"){p.stdout.end();await tick();p.emit("close",0);await tick()}
 release();await tick();
 const m=await st.result();
 const all=await rows();const qs=await getObs("TAIL "+v,m,{usage:[m.usage.cacheWrite,m.usage.output],ordered:all.map(r=>[r.type,r.episodeId,r.triggerMode]),calls:spy.mock.calls});
 if(v==="clean"){expect(m.stopReason).toBe("toolUse");expect(qs).toHaveLength(0);return}
 expect([m.usage.cacheWrite,m.usage.output]).toEqual([90,15]);
 expect(spy).toHaveBeenCalledTimes(1);expect(qs).toHaveLength(1);
 expect(qs[0]).toMatchObject({episodeId:all.find(r=>r.type==="episode_start").episodeId,triggerMode:"spawn"});
 expect(m.stopReason).toBe(v==="text"?"stop":"error");
 }finally{spy.mockRestore()}
});
for(const v of ["end_turn","no_delta","max_tokens","clean"])it("live batch "+v,async()=>{
 enable();
 const run=await toolLoop(async p=>{
   p.stdout.write(echo);await tick();
   p.stdout.write((v==="clean"?"":rejected())+startCycle(totals(30))+call2+(v==="no_delta"?ev({type:"message_stop"}):endCycle(v==="clean"?"end_turn":v)));
   await tick();
   expect(await quotaRows()).toHaveLength(0);
   const response=vi.fn();
   dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t2",name:"x",arguments:{},respond:response});await tick();
   const body=response.mock.calls[0][0];
   if(v==="max_tokens")expect(body).toMatchObject({isError:true,content:[{type:"text",text:expect.stringContaining("output token limit")}]});
   else expect(body).toEqual({content:[{type:"text",text:"X"}]});
   const confirm=line({type:"user",message:{role:"user",content:[{type:"tool_result",tool_use_id:"t2",content:body.content,is_error:!!body.isError}]}});
   p.stdout.write(confirm+startCycle(totals(50))+text("done")+endCycle("end_turn")+result({usage:{...totals(90),output_tokens:15}}));
   await tick();p.stdout.end();await tick();p.emit("close",0);await tick();
 });
 const msgs=await run.settle();
 const qs=await getObs("LIVE8 "+v,msgs.at(-1),{history:msgs.map(x=>x.stopReason),usage:msgs.map(x=>[x.usage.cacheWrite,x.usage.output]),tools:run.tool.execute.mock.calls.length});
 expect(count()).toBe(1);expect(run.tool.execute).toHaveBeenCalledTimes(v==="max_tokens"?1:2);
 expect(msgs.at(-1).stopReason).toBe("stop");expect(qs).toHaveLength(v==="clean"?0:1);
});
});
