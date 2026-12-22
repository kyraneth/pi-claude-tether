// Option B: the round-4 review probes, kept as regressions.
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
import {writeFileSync} from "node:fs";
import {writeAccounts,parseAccountSet,pickInitialAccount} from "../src/accounts";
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
import { resetCliProcessesForTests } from "../src/cli-process";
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
const CONTINUE='The tool result is in Pi history; send "continue" to resume.';
const finish=(p:any,u:any=totals(50))=>p.stdout.write(init+startCycle(u)+text("ok")+endCycle("end_turn")+result({usage:u}));

const startTurn=(signal?:AbortSignal,hold?:Promise<void>)=>streamViaCli(model,{messages:[{role:"user",content:"x"}]},opts("non",{signal,onResponse:async()=>{},onProviderStreamEvent:async(e:any)=>{if(hold&&e.frameType==="result")await hold}}) as any);

const count=()=>vi.mocked(spawn).mock.calls.length;
const fail=quotaResult(totals(40));
const reject=rejected()+fail;
const toolBody=startCycle(totals(10))+handoffToolUse("t","mcp__custom-tools__x",{});
const toolStop=toolBody+endCycle("tool_use");
const usr={role:"user",content:"x",timestamp:1};
const getObs=async (name:string,m:any,extra:any={})=>{
 const all=await rows();
 const qs=await quotaRows();
 console.log("OBS",name,JSON.stringify({stop:m?.stopReason,error:m?.errorMessage,retryable:m&&isRetryableAssistantError(m),marks:["default","b","c"].map(is=>isAccountExhausted(is)),spawns:count(),rows:q(qs),raw:all.filter(x=>x.type==="rate_limit").map(x=>[x.account,x.status]),...extra}));
 return qs;
};
for(const name of ["close_at_tool_stop","close_at_result","close_success","malformed_close","close_normal"])it(name,async()=>{
 enable();
 let release!:()=>void;
 const hold=new Promise<void>(r=>release=r);
 const st=streamViaCli(model,{messages:[usr]},opts("non",{onResponse:async()=>{},onProviderStreamEvent:async(e:any)=>{if(e.event?.type==="message_stop"||e.frameType==="result")await hold}}) as any);await tick();
 const p=procAt(0);
 if(name==="close_at_tool_stop"||name==="close_normal")p.stdout.write(init+toolStop+reject);
 if(name==="close_at_result")p.stdout.write(init+reject);
 if(name==="close_success")p.stdout.write(init+rejected()+startCycle(totals(10))+text("hello")+endCycle("end_turn")+result({usage:{...totals(10),output_tokens:5}}));
 if(name==="malformed_close")p.stdout.write(init+startCycle(totals(10))+rawHandoffToolUse("t","mcp__custom-tools__x","{")+endCycle("tool_use"));
 await tick();
 if(name==="close_normal"||name==="malformed_close"){release();await tick()}
 if(name==="malformed_close"){p.stdout.write(reject);await tick()}
 p.stdout.end();await tick();p.emit("close",1);await tick();
 release();await tick();if(count()>1)finish(procAt(1));await tick();
 const m=await st.result();
 const qs=await getObs(name,m);
 expect(isAccountExhausted("default")).toEqual(true);expect(qs).toHaveLength(1);
});
for (const name of ["success_then_warm","stale_after_preflight","aborted_first_frame","init_only","no_frame","turn_start_login","turn_start_quota","pending_preflight","no_reset_turn","valid_then_absent","all_marked_pinned_b"])it(name,async()=>{
 enable();active=name;const ac=new AbortController();
 if(name==="all_marked_pinned_b"){
   vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNT","b");for(const a of ["default","b"])markAccountExhausted(a,Math.floor(Date.now()/1000)+5000)
 }
 if(name==="stale_after_preflight"){vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default");writeAccounts({accounts:[{name:"default"},{name:"b"}],default:"default"});}
 if(name==="turn_start_login")vi.mocked(probe).mockImplementation((...args)=>Array.isArray(args[1])&&args[1].join(" ")==="auth status"?cliProbe(JSON.stringify({loggedIn:true})):cliProbe("2.1.263 (Claude Code)"));
 const st=startTurn(ac.signal);await tick();
 vi.mocked(processManager.verifyContextCli).mockImplementationOnce(async(...args)=>{
   const v=await origVerify(...args);
   if(name==="stale_after_preflight")writeAccounts({accounts:[{name:"default"}],default:"default"});
   if(name==="turn_start_login"||name==="turn_start_quota")markAccountExhausted("b",Math.floor(Date.now()/1000)+5000);
   if(name==="pending_preflight")writeAccounts({accounts:[{name:"b",pending:true},{name:"default"}],default:"default"});
   return v;
 });
 const p=procAt(0);
 const expired=result({is_error:true,subtype:"error_during_execution",errors:["Failed to authenticate: this login reached its time limit and cannot be renewed"]});
 p.stdout.write(init+(name==="turn_start_login"?expired:name==="success_then_warm"?rejected()+startCycle(totals(10))+text("hello")+endCycle("end_turn")+result({usage:{...totals(10),output_tokens:5}}):name==="no_reset_turn"?rejected(null)+fail:name==="valid_then_absent"?rejected()+rejected(null)+fail:reject));
 await tick();
 if(count()>1){
   const b=procAt(1);
   if(name==="aborted_first_frame"){ac.abort();await tick();b.stdout.write(result({is_error:true,errors:["interrupted"]}))}
   else if(name==="init_only"||name==="no_frame"){if(name==="init_only")b.stdout.write(init);b.stdout.end();await tick();b.emit("close",1)}
   else finish(b);
   await tick();
 }
 const m=await st.result();
 const qs=await getObs(name,m,{selected:pickInitialAccount(parseAccountSet(),true),declared:parseAccountSet(),first:configDirOf(0)===accountConfigDir("b")?"b":"default"});
 vi.mocked(processManager.verifyContextCli).mockReset().mockImplementation(origVerify);
 if(name==="success_then_warm"){
    // The success turn's rejection marked default when its episode ended,
    // so the next request selects b and retires the warm default process.
    const nxt=streamViaCli(model,{messages:[usr,m,{role:"user",content:"next",timestamp:2}]},opts("non") as any);await tick();
    procAt(0).emit("close",0);
    for(let i=0;i<20&&count()===1;i++)await tick();
    expect(count()).toBe(2);expect(configDirOf(1)).toBe(accountConfigDir("b"));
    finish(procAt(1));await tick();await nxt.result();
    await getObs(name+"_next",m);
    expect(q(qs)).toEqual([["default","request_ended","not_applied",null,"the Pi request ended without the quota error"]]);
 }else if(name==="turn_start_login"||name==="turn_start_quota"||name==="pending_preflight"){
    expect(count()).toBe(1);
 }else if(name==="stale_after_preflight")expect(m.errorMessage).not.toContain("next turn starts on account b");
 else if(name==="aborted_first_frame"||name==="no_frame")expect(qs[0]?.failover).toBe("not_applied");
 else if(name==="all_marked_pinned_b")expect(qs[0]?.account).toBe("b");
 else if(name==="no_reset_turn")expect(isAccountExhausted("default")).toBe(false);
 else if(name==="init_only")expect(qs[0]?.failover).toBe("not_applied");else expect(qs[0]?.failover).toBe("moved");
});

for(const name of ["cascade","login_affinity","invalid_stored","nonfinite_notice"])it(name,async()=>{
 enable();
 vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default,b,c");
 if(name==="invalid_stored")writeFileSync(join(stateDir,"account-exhausted-default.json"),JSON.stringify({resetsAt:Number.MAX_VALUE}));
 if(name==="login_affinity")vi.mocked(probe).mockImplementation((...args)=>Array.isArray(args[1])&&args[1].join(" ")==="auth status"?cliProbe(JSON.stringify({loggedIn:true})):cliProbe("2.1.263 (Claude Code)"));
 const spy=vi.spyOn(accounts,"markAccountExhausted");
 try{
 const st=streamViaCli(model,{messages:[usr]},opts("non",{onResponse:async()=>{},onProviderStreamEvent:async()=>{}}) as any);await tick();
 expect(configDirOf(0)).toEqual(accountConfigDir("default"));
 if(name==="nonfinite_notice"){
    procAt(0).stdout.write(init+'{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1e999}}\n'+fail);
    await tick();const m=await st.result();const qs=await getObs(name,m);
    expect(m.errorMessage).toContain("reset unknown");expect(spy).not.toHaveBeenCalled();expect(qs[0]?.resetsAt).toBeNull();return
 }
 const login=result({is_error:true,subtype:"error_during_execution",errors:["Failed to authenticate: this login reached its time limit and cannot be renewed"]});
 procAt(0).stdout.write(init+(name==="login_affinity"?login:reject));await tick();
 expect(configDirOf(1)).toEqual(accountConfigDir("b"));
 if(name==="login_affinity"){
    finish(procAt(1));await tick();const m=await st.result();
    const st2=streamViaCli(model,{messages:[usr,m,{role:"user",content:"next",timestamp:2}]},opts("non") as any);await tick();
    expect(count()).toBe(2);procAt(1).stdout.write(reject);await tick();
    if(count()>2){
       if(configDirOf(2)===accountConfigDir("default"))procAt(2).stdout.write(init+login);
       else finish(procAt(2));
    }
    await tick();if(count()>3)finish(procAt(3));await tick();const done=await st2.result();
    const qs=await getObs(name,done,{writes:spy.mock.calls.map(x=>x[0]),profiles:Array.from({length:count()},(_,i)=>["default","b","c"].find(x=>configDirOf(i)===accountConfigDir(x)))});
    expect(done.stopReason).toBe("stop");expect(configDirOf(2)).toBe(accountConfigDir("c"));
    expect(spy.mock.calls.map(x=>x[0])).toEqual(["b"]);
    expect(qs.map(x=>[x.account,x.triggerMode])).toEqual([["b","turn"]]);return
 }
 procAt(1).stdout.write(init+rejected()+rejected(null)+fail);await tick();expect(count()).toBe(3);expect(configDirOf(2)).toEqual(accountConfigDir("c"));
 finish(procAt(2));await tick();const m=await st.result();const qs=await getObs(name,m,{writes:spy.mock.calls.map(x=>x[0])});
 expect(spy.mock.calls.map(x=>x[0])).toEqual(["default","b"]);
 expect(qs.map(x=>[x.account,x.destination])).toEqual([["default","b"],["b","c"]]);
 const all=await rows();
 expect(qs.map(x=>x.episodeId)).toEqual(all.filter(x=>x.type==="result").slice(0,2).map(x=>x.episodeId));
 }finally{spy.mockRestore()}
});
for(const name of ["confirmed","no_reset","off","single","removed_before_result","overage","wrong_receipt","retry_words","unconfirmed","before_tool"])it(name,async()=>{
 enable();active=name;
 if(name==="off")vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","0");
 if(name==="single")vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default");
 if(name==="removed_before_result"){vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default");writeAccounts({accounts:[{name:"default"},{name:"b"},{name:"c"}],default:"default"})}
 const run=await toolLoop(async p=>{
    if(name==="removed_before_result")writeAccounts({accounts:[{name:"default"},{name:"c"}],default:"default"});
    const frames=(name==="unconfirmed"?"":name==="wrong_receipt"?receipt("t","WRONG"):echo)
      +(name==="no_reset"?rejected(null):name==="overage"?line({type:"rate_limit_event",rate_limit_info:{status:"rejected",isUsingOverage:true,resetsAt:Math.floor(Date.now()/1000)+5000}}):name==="before_tool"?"":rejected())
      +(name==="retry_words"?result({is_error:true,errors:["429 rate limit 503 overloaded server error"]}):fail);
    p.stdout.write(frames);await tick();
 },name==="before_tool"?rejected():"");
 if(count()>1)await run.answer(1,totals(50));
 const raw=await run.settle();const m=raw.at(-1);
 const selected=pickInitialAccount(parseAccountSet(),name!=="off");
 if(name==="removed_before_result"){
   const nxt=run.session.prompt("continue");await tick();
   console.log("NEXT",name,configDirOf(1)===accountConfigDir("c")?"c":"other");
   await run.answer(1,totals(50));await nxt;
 }
 const qs=await getObs(name,m,{selected,tools:run.tool.execute.mock.calls.length,autoRetry:run.autoRetry()});
 expect(count()).toBe(name==="removed_before_result"?2:1);expect(run.tool.execute).toHaveBeenCalledTimes(1);expect(run.autoRetry()).toBe(false);
 expect(qs).toHaveLength(1);expect(isAccountExhausted("default")).toBe(name!=="no_reset");
 if(!["wrong_receipt","unconfirmed","overage"].includes(name)){
   expect(m.errorMessage).toContain("during a tool exchange");expect(m.errorMessage).toContain(CONTINUE);
   expect(m.errorMessage).toContain(name==="single"?"still asks account default":"account "+selected+".");
 }
});
it("unfinished_tool",async()=>{
 enable();
 const st=startTurn();await tick();
 procAt(0).stdout.write(init+toolBody+reject);await tick();
 const m=await st.result();await getObs("unfinished_tool",m,{blocks:m.content.map((x:any)=>x.type)});
 expect(m.errorMessage).not.toContain("tool result is in Pi history");
});

for(const name of ["proxy_off","cache_none","proxy_off_interrupt","no_tool_history","without_stop_real","wrong_echo_after_good","wrong_echo_first"])it(name,async()=>{
 enable();
 const nonproxy=name.startsWith("proxy_off")||name==="cache_none";
 if(name.startsWith("proxy_off"))vi.stubEnv("PI_CLAUDE_TETHER_HANDOFF_PROXY","0");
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
 p.stdout.write(init+(name==="without_stop_real"?toolBody+reject:toolStop));await tick();
 if(nonproxy){
   expect(tool.execute).not.toHaveBeenCalled();
   p.stdout.write(name==="proxy_off_interrupt"?reject:result({usage:{...totals(10),output_tokens:5}}));await tick();
   if(name==="proxy_off_interrupt"){
     // The rejection ends the turn that asked for x: no call reaches Pi.
     expect(tool.execute).not.toHaveBeenCalled();expect(count()).toBe(1);
   }else{
     expect(tool.execute).toHaveBeenCalledTimes(1);expect(count()).toBe(2);
     procAt(1).stdout.write(init+reject);await tick();
     if(count()===3)finish(procAt(2));await tick();
   }
 }else if(name!=="without_stop_real"){
   const response=vi.fn();dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:response});await tick();expect(tool.execute).toHaveBeenCalledTimes(1);
   p.stdout.write((name==="wrong_echo_first"?"":echo)+(name.startsWith("wrong_echo")?receipt("t","WRONG"):"")+ordinary);
   await tick();
 }
 await vi.runAllTimersAsync();await pending;
 const msgs=SessionManager.open(sessionManager.getSessionFile()!,stateDir).getEntries().filter((e:any)=>e.message).map((e:any)=>e.message);const m=msgs.at(-1);
 const retire=(await rows()).filter(x=>x.type==="retire").map(x=>x.reasons);
 const profiles=Array.from({length:count()},(_,i)=>configDirOf(i)===accountConfigDir("b")?"b":"default");
 const qs=await getObs(name,m,{order,profiles,tools:tool.execute.mock.calls.length,history:msgs.map((x:any)=>x.role),retry,retire});
 // A wrong echo after a matching one finds no waiter: the ordinary quota error.
 if(name==="wrong_echo_first")expect(m.errorMessage).toContain("unverified tool-result receipt");
 if(name==="wrong_echo_after_good")expect(m.errorMessage).toContain("during a tool exchange");
 if(name==="without_stop_real")expect(m.errorMessage).not.toContain("tool result is in Pi history");
 // Not proxied: the CLI turn ended before Pi ran the tool, so the next
 // provider call is a fresh process importing Pi history. Its zero-output
 // rejection moves like any turn start; the tool still runs once.
 if(nonproxy&&name!=="proxy_off_interrupt"){expect(profiles).toEqual(["default","default","b"]);expect(tool.execute).toHaveBeenCalledTimes(1);expect(retry).toBe(false)}
 // The CLI that issued x was rejected while being interrupted for it: the
 // turn stops on that account with the quota error, and x never ran.
 if(name==="proxy_off_interrupt"){
   expect(profiles).toEqual(["default"]);expect(tool.execute).not.toHaveBeenCalled();expect(retry).toBe(false);
   expect(m.errorMessage).toContain("Claude Code had already started a tool call");
   expect(isAccountExhausted("default")).toBe(true);expect(q(qs)).toEqual([["default","result","not_applied",null,"Claude Code had already started a tool call, so this turn was not moved"]]);
 }
 if(name==="no_tool_history"){
    const nxt=session.prompt("continue");await tick();const str=written(procAt(1)).join("");
    console.log("PROMPT",JSON.stringify(str));finish(procAt(1));await tick();await nxt;
    expect(qs).toHaveLength(1);expect(tool.execute).toHaveBeenCalledTimes(1);
 }
});
it("preflight_removed_on_login",async()=>{
 enable();
 vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default");writeAccounts({accounts:[{name:"default"},{name:"b"}],default:"default"});
 vi.mocked(probe).mockImplementation((...args)=>Array.isArray(args[1])&&args[1].join(" ")==="auth status"?cliProbe(JSON.stringify({loggedIn:true})):cliProbe("2.1.263 (Claude Code)"));
 const st=startTurn();await tick();
 vi.mocked(processManager.verifyContextCli).mockImplementationOnce(async(...args)=>{
   const v=await origVerify(...args);writeAccounts({accounts:[{name:"default"}],default:"default"});return v;
 });
 procAt(0).stdout.write(init+result({is_error:true,subtype:"error_during_execution",errors:["Failed to authenticate: this login reached its time limit and cannot be renewed"]}));await tick();
 if(count()>1)finish(procAt(1));await tick();
 const m=await st.result();
 await getObs("preflight_removed_on_login",m,{declared:parseAccountSet(),spawnedOnB:count()===2&&configDirOf(1)===accountConfigDir("b")});
 expect(count()).toBe(1);
});
});
