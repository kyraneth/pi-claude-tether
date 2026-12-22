// Round-10 merge-gate probes, kept as regressions.
// A stopped turn whose process another request took accounts every buffered
// frame before that request attaches; the steer-baseline reproduction gives 50 = 60 - 10.
// Option B: the round-9 review probes, kept as regressions:
// marks from a late usable reset, spend kept through a taken process, a
// confirming steer result and a confirmed steer's next handoff.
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
const _configDirOf=(i:number)=>(spawn as any).mock.calls[i][2]?.env?.CLAUDE_CONFIG_DIR;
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
 if(steer && tool.execute.mock.calls.length===1) agent.steer({role:"user",content:"steer",timestamp:Date.now()}); if(detached) procAt(0).stdout.write(detached);
 if(active==="closed_detached")procAt(0).kill();
 if(active==="b_detached"&&(spawn as any).mock.calls.length===2)procAt(1).stdout.write(rejected()+quotaResult({...totals(70),output_tokens:5}));
 if(active.startsWith("changed_"))markAccountExhausted("default",Math.floor(Date.now()/1000)+5000);return {content:[{type:"text",text:"X"}],details:{}}})};
 const onNotice=vi.fn();
 const seen:any[]=[];
 const agent=new Agent({initialState:{model},streamFn:(m,c,o)=>streamViaCli(m,c,opts("fo",{onNotice,signal:o?.signal,onResponse:async()=>{},onProviderStreamEvent:active==="sync"?undefined:async(e:any)=>{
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
const _completed=result({usage:{...totals(40),output_tokens:10}});
// Round 9. Provider counters vs known per-turn and disjoint CLI totals.
const use=(w:number,o:number)=>({...totals(w),output_tokens:o,input_tokens:0,cache_read_input_tokens:0});
const payment=(msgs:any[])=>msgs.map(m=>[m.stopReason,m.usage.cacheWrite,m.usage.output]);
const sum=(msgs:any[])=>msgs.reduce(([w,o],m)=>[w+m.usage.cacheWrite,o+m.usage.output],[0,0]);
const observe=async(name:string,msgs:any[],extra:any={})=>getObs(name,msgs.find(m=>m.stopReason==="error")??msgs.at(-1),{pi:payment(msgs),sum:sum(msgs),ledger:(await rows()).filter(r=>r.type==="result").map(r=>[r.usage.cacheWrite,r.usage.output]),...extra});

const snapshot=(w:number,o:number)=>({model:{cacheCreationInputTokens:w,outputTokens:o,inputTokens:0,cacheReadInputTokens:0}});
for(const v of ["multi","multi_tool","multi_no_observer"])it("response "+v,async()=>{
 enable();
 const st=streamViaCli(model,{messages:[_usr]},opts("gate",{onResponse:async()=>{},onProviderStreamEvent:v.endsWith("no_observer")?undefined:async()=>{},...(v==="inventory"?{mcpConfig:{schemaPath:"/tmp/schema.json",digest:"catalog-a",handoffSocket:"/tmp/handoff.sock",toolNames:["x"]}}:{})}) as any);
 await tick();const p=procAt(0);
 const move=v.startsWith("move");
 p.stdout.write((v==="init"?init:"")+(v==="success_no_reject"?"":rejected())+
   startCycle(use(15,0))+endCycle("end_turn",2)+startCycle(use(10,0))+(v==="multi_tool"||v==="error"?handoffToolUse("t","mcp__custom-tools__x",{}):move?"":text("answer"))+endCycle(v==="multi_tool"||v==="error"?"tool_use":"end_turn",move?0:5)+
   (move||v==="error"?quotaResult(use(40,move?0:10)):result({usage:use(40,10)})));
 await tick(); if(count()>1)_finish(procAt(1),use(50,5));
 await tick(); p.stdout.end();await tick();p.emit("close",0);await tick();
 const m=await st.result();
 await observe("response "+v,[m]);
 expect(await quotaRows()).toHaveLength(1);expect(m.stopReason).toBe("error");expect(sum([m])).toEqual(move?[90,5]:[40,10]);
});
for(const v of ["sync_multi","async_multi","sync_multi_success","sync_multi_process","async_throw"])it("steer "+v,async()=>{
 enable();active=v.startsWith("sync")?"sync":"";
 const run=await toolLoop(async p=>{
   p.stdout.write(echo);await tick();
   p.stdout.write(result({usage:use(40,10),modelUsage:snapshot(40,10)}));await tick();const turn=JSON.parse(written(p).at(-1)!);
   expect(turn.message.role).toBe("user");
   if(v==="sync_echo"){p.stdout.write(line(turn));await tick()}
   const txt=v==="sync_text";
   p.stdout.write(startCycle(use(20,0))+endCycle("end_turn",3)+startCycle(use(30,0))+(txt?text("answer"):call2)+endCycle(txt?"end_turn":"tool_use")+rejected());
   await tick();
   if(v.endsWith("empty"))p.stdout.write(result({num_turns:0,user_message_uuids:[turn.uuid]}));
   if(v==="async_throw")active="fail_message_delta";
   p.stdout.write(result({user_message_uuids:[turn.uuid],num_turns:1,...(v.endsWith("process")?{modelUsage:snapshot(130,25)}:{usage:use(90,15)}),...(v.endsWith("success")?{}:{is_error:true,subtype:"error_during_execution",errors:["You've hit your weekly limit"]})}));
   await tick();p.stdout.end();await tick();p.emit("close",1);await tick();
 },"",true);
 const msgs=await run.settle();
 await observe("steer "+v,msgs,{tools:run.tool.execute.mock.calls.length});
 expect(run.tool.execute).toHaveBeenCalledTimes(1);expect(await quotaRows()).toHaveLength(1);expect(sum(msgs)).toEqual([130,25]);
});
for(const v of ["process","third","queued_echo"])it("confirmed steer "+v,async()=>{
 enable();active=v==="sync"?"sync":"";
 const turnUsage=v==="smaller"?use(40,8):use(90,15);
 const run=await toolLoop(async p=>{
   p.stdout.write(echo);await tick();
   p.stdout.write(result({usage:use(40,10),modelUsage:snapshot(40,10)}));await tick();const turn=JSON.parse(written(p).at(-1)!);
   expect(turn.message.role).toBe("user");if(v!=="queued_echo")p.stdout.write(line(turn));await tick();
   p.stdout.write(startCycle(use(30,0))+call2+endCycle("tool_use"));await tick();
   if(v==="queued_echo"){p.stdout.write(line(turn));await tick()}
   const response=vi.fn();dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t2",name:"x",arguments:{},respond:response});await tick();
   expect(response).toHaveBeenCalledWith({content:[{type:"text",text:"X"}]});
   p.stdout.write(receipt("t2","X"));await tick();
   if(v==="third"){
      p.stdout.write(startCycle(use(20,0))+handoffToolUse("t3","mcp__custom-tools__x",{})+endCycle("tool_use"));await tick();
      dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t3",name:"x",arguments:{},respond:response});await tick();expect(response).toHaveBeenCalledTimes(2);
      p.stdout.write(receipt("t3","X"));await tick();
   }
   if(v==="process")p.stdout.write(rejected()+result({is_error:true,subtype:"error_during_execution",errors:["quota"],modelUsage:snapshot(130,25)}));
   else p.stdout.write((v==="full"?startCycle(use(60,0))+endCycle("end_turn",10):"")+(v==="clean"?result({result:"done",usage:turnUsage}):rejected()+quotaResult(turnUsage)));
   await tick();p.stdout.end();await tick();p.emit("close",1);await tick();
 },"",true);
 const msgs=await run.settle();
 await observe("confirmed steer "+v,msgs,{tools:run.tool.execute.mock.calls.length});
 expect(run.tool.execute).toHaveBeenCalledTimes(v==="third"?3:2);expect(await quotaRows()).toHaveLength(1);expect(sum(msgs)).toEqual(v==="smaller"?[80,18]:[130,25]);
});
for(const v of ["late_duplicates","late_after_terminal"])it("reset "+v,async()=>{
 enable();const mark=vi.spyOn(accounts,"markAccountExhausted");
 try{
 const run=await toolLoop(async p=>{
   p.stdout.write(echo);await tick();active="fail_message_start";
   const first=v==="early_valid"||v==="both_valid"?rejected():rejected(null);
   const second=v==="no_reset"||v==="early_valid"?rejected(null):rejected();
   p.stdout.write(first+(v==="both_early"?second:"")+startCycle(use(30,0)));
   await tick();active="";
   expect(results[1].stopReason).toBe("error");
   const late=rejected(1e30)+second+rejected(Math.floor(Date.now()/1000)+2000)+rejected(null);
   p.stdout.write(v==="late_after_terminal"?quotaResult(use(40,5))+late:late+quotaResult(use(40,5)));
   p.stdout.end();await tick();p.emit("close",1);await tick();
 });
 const msgs=await run.settle();const record=await quotaRows();
 await observe("reset "+v,msgs,{tools:run.tool.execute.mock.calls.length,marksCalled:mark.mock.calls,reset:record.map(r=>r.resetsAt),rawResets:(await rows()).filter(r=>r.type==="rate_limit").map(r=>r.resetsAt)});
 expect(sum(msgs)).toEqual([40,5]);expect(isAccountExhausted("default")).toBe(v!=="no_reset");
 expect(mark).toHaveBeenCalledTimes(v==="no_reset"?0:1);expect(record).toHaveLength(1);
 }finally{mark.mockRestore()}
});
for(const v of ["taken_cycle","taken_process","taken_empty","taken_duplicate","parked_empty"])it("reclaim "+v,async()=>{
 enable();
 const order:any[]=[];
 const proto=CliProcess.prototype;
 const apply=proto.applyThinking,retire=proto.retire,attach=proto.attach;
 const pa=vi.spyOn(proto,"applyThinking").mockImplementation(function(this:CliProcess,...args){order.push(["apply",this.retired]);return apply.call(this,...args)});
 const pr=vi.spyOn(proto,"retire").mockImplementation(function(this:CliProcess,...args){order.push(["retire",args[0]]);return retire.call(this,...args)});
 const pt=vi.spyOn(proto,"attach").mockImplementation(function(this:CliProcess,...args){order.push(["attach",this.retired]);return attach.call(this,...args)});
 const detach=proto.detach;
 const pd=vi.spyOn(proto,"detach").mockImplementation(function(this:CliProcess){order.push(["detach"]);return detach.call(this)});
 try{
   const first=streamViaCli(model,{messages:[_usr]},opts("parallel") as any);
   await tick();const p=procAt(0);p.stdout.write(init+startCycle(use(50,0))+text("ok")+endCycle("end_turn")+result({usage:use(50,5),modelUsage:snapshot(50,5)}));await tick();
   const prev=[_usr,await first.result()];
   const context=(msg:string)=>({messages:[...prev,{role:"user",content:msg,timestamp:2}]});
   const other=()=>streamViaCli(model,context("other request"),opts("parallel") as any);
   let concurrent:any;
   const tail=()=>{order.push(["tail"]);p.stdout.write(rejected()+
   (v==="taken_cycle"?startCycle(use(55,0))+endCycle("end_turn",7):"")+
   (v.endsWith("_empty")?result({num_turns:0}):"")+
   (v==="taken_process"?result({is_error:true,subtype:"error_during_execution",errors:["quota"],modelUsage:snapshot(140,20)}):quotaResult(use(90,15)))+
   (v==="taken_duplicate"?quotaResult(use(90,15)):""))};
   const stopped=streamViaCli(model,context("asking for a tool"),opts("parallel",{onProviderStreamEvent:async(e:any)=>{
     if(e.event?.type==="message_stop"){
       if(v==="early")tail();
       else void Promise.resolve().then(()=>Promise.resolve().then(tail));
       if(v!=="parked_empty")concurrent=other();
     }
   }}) as any);
   await tick();expect(count()).toBe(1);
   p.stdout.write(_toolStop);await tick();
   const m=await stopped.result();
   if(!concurrent){concurrent=other();await tick()}
   if(!results[2]&&count()===1&&p.stdin.end.mock.calls.length){p.stdout.end();await tick();p.emit("close",0);await tick()}
   if(count()>1)_finish(procAt(1),use(50,5));
   else if(written(p).at(-1)?.includes("other request")){
    if(v==="taken_process")p.stdout.write(result({result:"done",modelUsage:snapshot(190,25)}));
    else _finish(p,use(50,5));
   }
   await tick();
   const c=results[2];expect(c).toBeDefined();
   await observe("reclaim "+v,[results[0],m,c],{order});
   expect(await quotaRows()).toHaveLength(1);expect(m.stopReason).toBe("error");expect(c.stopReason).toBe("stop");expect(sum([results[0],m,c])).toEqual([190,25]);
 }finally{pa.mockRestore();pr.mockRestore();pt.mockRestore();pd.mockRestore()}
});
});
