// Option B: the round-5 review probes, kept as regressions.
// Each case records what Pi, the account marks and the request ledger
// observed; harness from the earlier review probes.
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
import * as accounts from "../src/accounts";
import {writeAccounts} from "../src/accounts";
import {spawn as probe} from "cross-spawn";
import {cliProbe} from "./cli-probe-fixture";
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
import { resetCliProcessesForTests, retireAllCliProcesses } from "../src/cli-process";
import { accountConfigDir, isAccountExhausted, markAccountExhausted } from "../src/accounts";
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
 const tool={name:"x",label:"x",description:"local counter",parameters:{type:"object",properties:{}},execute:vi.fn(async()=>{if(steer) agent.steer({role:"user",content:"steer",timestamp:Date.now()}); if(detached) procAt(0).stdout.write(detached);
 if(active==="closed_detached")procAt(0).kill();
 if(active==="b_detached"&&(spawn as any).mock.calls.length===2)procAt(1).stdout.write(rejected()+quotaResult({...totals(70),output_tokens:5}));
 if(active.startsWith("changed_"))markAccountExhausted("default",Math.floor(Date.now()/1000)+5000);return {content:[{type:"text",text:"X"}],details:{}}})};
 const onNotice=vi.fn();
 const agent=new Agent({initialState:{model},streamFn:(m,c,o)=>streamViaCli(m,c,opts("fo",{onNotice,signal:o?.signal,onResponse:async()=>{},onProviderStreamEvent:async()=>{}}))});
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
 return {tool,onNotice,answer,settle,autoRetry:()=>autoRetry,session};
}
const quotaRows=async()=>(await rows()).filter((r:any)=>r.type==="account_quota_rejected");


const ordinary=zeroOutputRejection(totals(30));
const echo=receipt("t","X");
const init=line({type:"system",subtype:"init"});
beforeEach(()=>{active=""});
const q=(rs:any[])=>rs.map((r:any)=>[r.account,r.trigger,r.failover,r.destination,r.notAppliedReason]);
const _EXCHANGE="Account failover did not apply: the limit was reached during a tool exchange, so this turn was not moved.";
const _CONTINUE='The tool result is in Pi history; send "continue" to resume.';
const finish=(p:any,u:any=totals(50))=>p.stdout.write(init+startCycle(u)+text("ok")+endCycle("end_turn")+result({usage:u}));

const startTurn=(signal?:AbortSignal,hold?:Promise<void>)=>streamViaCli(model,{messages:[{role:"user",content:"x"}]},opts("non",{signal,onResponse:async()=>{},onProviderStreamEvent:async(e:any)=>{if(hold&&e.frameType==="result")await hold}}) as any);

const count=()=>vi.mocked(spawn).mock.calls.length;
const fail=quotaResult(totals(40));
const reject=rejected()+fail;
const toolBody=startCycle(totals(10))+handoffToolUse("t","mcp__custom-tools__x",{});
const toolStop=toolBody+endCycle("tool_use");
const _usr={role:"user",content:"x",timestamp:1};
const getObs=async (name:string,m:any,extra:any={})=>{
 const all=await rows();
 const qs=await quotaRows();
 console.log("OBS",name,JSON.stringify({stop:m?.stopReason,error:m?.errorMessage,retryable:m&&isRetryableAssistantError(m),marks:["default","b","c"].map(is=>isAccountExhausted(is)),spawns:count(),rows:q(qs),raw:all.filter(x=>x.type==="rate_limit").map(x=>[x.account,x.status]),...extra}));
 return qs;
};

// Review 5: claim after observer gate / cancellation via extension lifecycle.
for(const variant of ["text","interrupt","live"])it("detach "+variant,async()=>{
 enable();
 if(variant==="interrupt")vi.stubEnv("PI_CLAUDE_TETHER_HANDOFF_PROXY","0");
 const spy=vi.spyOn(accounts,"markAccountExhausted");
 try{
 const st=startTurn();await tick();const p=procAt(0);
 p.stdout.write(init+(variant==="text"?rejected()+startCycle(totals(10))+text("hello")+endCycle("end_turn")+result({usage:{...totals(10),output_tokens:5}}):toolStop+rejected()+(variant==="interrupt"?fail:"")));
 await tick();const m=await st.result();
 if(variant==="live"){
   expect(await quotaRows()).toHaveLength(0);expect(spy).not.toHaveBeenCalled();
   const st2=streamViaCli(model,{messages:[{role:"user",content:"x"},m,{role:"toolResult",toolCallId:"t",toolName:"x",isError:false,content:[{type:"text",text:"X"}]}]},opts("non") as any);
   await tick();
   dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:vi.fn()});await tick();p.stdout.write(echo+fail);await tick();
   await st2.result();
 }
 p.stdout.end();await tick();p.emit("close",0);await tick();
 const all=await rows();const qs=await quotaRows(),source=all.find(x=>x.type==="result");
 console.log("DETACH",variant,JSON.stringify({stop:m.stopReason,blocks:m.content.length,marks:spy.mock.calls,source:source?.episodeId,rows:qs}));
 expect(spy).toHaveBeenCalledTimes(1);expect(qs).toHaveLength(1);
 expect(qs[0]).toMatchObject({episodeId:source.episodeId,triggerMode:source.triggerMode,outputBlocks:variant==="live"?0:m.content.length});
 }finally{spy.mockRestore()}
});
for(const variant of ["stream","assistant","rate","result","lifecycle","signal"])it("move "+variant,async()=>{
 enable();const ac=new AbortController();const st=startTurn(ac.signal);await tick();
 procAt(0).stdout.write(init+reject);await tick();const b=procAt(1);
 b.stdout.write(init);await tick();expect(await quotaRows()).toHaveLength(0);
 const cancel=variant==="lifecycle"||variant==="signal";
 if(variant==="lifecycle")void retireAllCliProcesses("session_compact");
 if(variant==="signal")ac.abort();
 await tick();
 b.stdout.write(variant==="stream"?startCycle(totals(1)):variant==="assistant"?line({type:"assistant",message:{content:[{type:"text",text:"hello"}]}}):variant==="rate"?line({type:"rate_limit_event",rate_limit_info:{status:"allowed"}}):result({is_error:true,errors:["interrupted"]}));
 await tick();b.stdout.end();await tick();b.emit("close",0);await tick();await vi.runAllTimersAsync();
 const m=await st.result();const qs=await getObs("MOVE "+variant,m);
 expect(qs).toHaveLength(1);expect(qs[0]).toMatchObject({failover:cancel?"not_applied":"moved",destination:cancel?null:"b"});
});
for(const name of ["503","b"])it("login recheck "+name,async()=>{
 enable();vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default");writeAccounts({accounts:[{name:"default"},{name}],default:"default"});
 vi.mocked(probe).mockImplementation((...args)=>Array.isArray(args[1])&&args[1].join(" ")==="auth status"?cliProbe(JSON.stringify({loggedIn:true})):cliProbe("2.1.263 (Claude Code)"));
 const settingsManager=SettingsManager.inMemory(),sessionManager=SessionManager.create(stateDir,stateDir);
 const resourceLoader=new DefaultResourceLoader({cwd:stateDir,agentDir:stateDir,settingsManager});
 const tool={name:"x",label:"x",description:"local counter",parameters:{type:"object",properties:{}},execute:vi.fn(async()=>({content:[{type:"text",text:"X"}],details:{}}))};
 const order:string[]=[];
 const agent=new Agent({initialState:{model},streamFn:(m,c,o)=>{
  order.push(c.messages.at(-1)?.role??"none");
  return streamViaCli(m,c,opts("d",{signal:o?.signal,onResponse:async()=>{},onProviderStreamEvent:async()=>{},}));
 }});
 const session:any=new AgentSession({agent,settingsManager,sessionManager,resourceLoader,cwd:stateDir,modelRuntime:{hasConfiguredAuth:()=>true,getModel:()=>model,getPhysicalModel:()=>model},baseToolsOverride:{x:tool}} as any);
 let retry=false;session.subscribe((e:any)=>{if(e.type==="auto_retry_start")retry=true});
 const pending=session.prompt("local fixture");await tick();
 const p=procAt(0);

 vi.mocked(processManager.verifyContextCli).mockImplementationOnce(async(...args)=>{
   const v=await origVerify(...args);writeAccounts({accounts:[{name:"default"}],default:"default"});return v;
 });
 p.stdout.write(init+result({is_error:true,subtype:"error_during_execution",errors:["Failed to authenticate: this login reached its time limit and cannot be renewed"]}));await tick();
 await vi.runAllTimersAsync();await tick();
 if(count()===2)finish(procAt(1));await tick();await pending;
 await getObs("LOGIN "+name,results[0],{retry,order,second:count()===2?configDirOf(1)===accountConfigDir("default")?"default":"other":"none"});
 expect(retry).toBe(false);expect(count()).toBe(1);
});
for(const to of [true,false])it("forecast toggle to "+to,async()=>{
 vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default");vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","");
 const file={accounts:[{name:"default"},{name:"b"}],default:"default",failover:!to};
 writeAccounts(file);
 const run=await toolLoop(async p=>{
   writeAccounts({...file,failover:to});
   p.stdout.write(echo+reject);await tick();
 });
 const m=(await run.settle()).at(-1);const next=run.session.prompt("continue");await tick();
 const actual=configDirOf(1)===accountConfigDir("b")?"b":"default";await run.answer(1,totals(50));await next;
 await getObs("GATE "+to,m,{actual});
 expect(m.errorMessage).toContain("The next turn starts on account "+actual+".");
});
// A fresh process importing Pi history, tool result included, is a turn
// start: a clean
// zero-output rejection there moves, the tool runs once and spend counts
// once; streamed output blocks the move. The "nothing streamed is not proof
// of no CLI work" shapes (top-level snapshot, output tokens without blocks)
// are tracked separately.
for(const name of ["proxy_off","cache_none"])for(const kind of ["plain","partial"])it(name+" "+kind,async()=>{
 enable();if(name==="proxy_off")vi.stubEnv("PI_CLAUDE_TETHER_HANDOFF_PROXY","0");
 const settingsManager=SettingsManager.inMemory(),sessionManager=SessionManager.create(stateDir,stateDir);
 const resourceLoader=new DefaultResourceLoader({cwd:stateDir,agentDir:stateDir,settingsManager});
 const tool={name:"x",label:"x",description:"local counter",parameters:{type:"object",properties:{}},execute:vi.fn(async()=>({content:[{type:"text",text:"X"}],details:{}}))};
 const order:string[]=[];
 const agent=new Agent({initialState:{model},streamFn:(m,c,o)=>{
  order.push(c.messages.at(-1)?.role??"none");
  return streamViaCli(m,c,opts("d",{signal:o?.signal,onResponse:async()=>{},onProviderStreamEvent:async()=>{},...(name==="cache_none"?{cacheRetention:"none"}:{})}));
 }});
 const session:any=new AgentSession({agent,settingsManager,sessionManager,resourceLoader,cwd:stateDir,modelRuntime:{hasConfiguredAuth:()=>true,getModel:()=>model,getPhysicalModel:()=>model},baseToolsOverride:{x:tool}} as any);
 let retry=false;session.subscribe((e:any)=>{if(e.type==="auto_retry_start")retry=true});
 const pending=session.prompt("local fixture");await tick();
 const p=procAt(0);
 p.stdout.write(init+toolStop);await tick();

 expect(tool.execute).not.toHaveBeenCalled();
 p.stdout.write(result({usage:{...totals(10),output_tokens:5}}));await tick();
 expect(tool.execute).toHaveBeenCalledTimes(1);
 expect(count()).toBe(2);
 const hidden=kind==="partial"?startCycle(totals(40))+text("partial"):"";
 const u={...totals(40),output_tokens:0};
 procAt(1).stdout.write(init+hidden+rejected()+quotaResult(u));await tick();
 const moved=count()===3;
 if(moved)finish(procAt(2),{...totals(50),output_tokens:5});
 await tick();await vi.runAllTimersAsync();await pending;
 const msgs=SessionManager.open(sessionManager.getSessionFile()!,stateDir).getEntries().filter((e:any)=>e.message).map((e:any)=>e.message);
 const ai=msgs.filter((m:any)=>m.role==="assistant");const usages=ai.map((m:any)=>[m.usage.cacheWrite,m.usage.output]);
 const history=Array.from({length:count()-1},(_,i)=>written(procAt(i+1))[0]);
 const qs=await getObs("COLD "+name+" "+kind,msgs.at(-1),{order,usages,tools:tool.execute.mock.calls.length,history,retry});
 expect(qs).toHaveLength(1);expect(retry).toBe(false);
 for(const h of history)expect(JSON.parse(h).message.content.map((b:any)=>b.text).join(" ")).toContain("TOOL RESULT (x, id=t, error=false): X");
 expect(tool.execute).toHaveBeenCalledTimes(1);
 if(kind==="plain"){expect(moved).toBe(true);expect(usages).toEqual([[10,5],[90,5]]);expect(history[0]).toBe(history[1]);}
 else expect(moved).toBe(false);
});
});
