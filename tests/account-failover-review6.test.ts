// Option B: the round-6 review probes, kept as regressions.
// A rejected Claude Code turn after a tool exchange never continues on
// another account; a steer's new turn is judged on its own.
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
import * as accounts from "../src/accounts";
import { writeAccounts, accountConfigDir, isAccountExhausted, markAccountExhausted } from "../src/accounts";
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
 const agent=new Agent({initialState:{model},streamFn:(m,c,o)=>streamViaCli(m,c,opts("fo",{onNotice,signal:o?.signal,onResponse:async()=>{},onProviderStreamEvent:async(e:any)=>{if(active==="observer"&&e.event?.type==="message_start")throw Error("server error 503");}}))});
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


for(const name of ["503","default"])it("login recheck "+name,async()=>{
 enable();vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","");writeAccounts({accounts:[{name},{name:"b"}],default:name});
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
   const v=await origVerify(...args);expect(args[1]).toBe(accountConfigDir("b"));writeAccounts({accounts:[{name}],default:name});return v;
 });
 p.stdout.write(init+result({is_error:true,subtype:"error_during_execution",errors:["Failed to authenticate: this login reached its time limit and cannot be renewed"]}));await tick();
 await vi.runAllTimersAsync();await tick();
 if(count()===2)finish(procAt(1));await tick();await pending;
 await getObs("LOGIN "+name,results[0],{retry,order,second:count()===2?configDirOf(1)===accountConfigDir(name)?name:"other":"none"});
 expect(results[0].errorMessage).toContain("became unavailable");
 expect(retry).toBe(false);expect(count()).toBe(1);
});


for(const variant of ["bad","parallel","clean"])it("confirmed then malformed "+variant,async()=>{
 enable();
 const run=await toolLoop(async p=>{
   p.stdout.write(echo);await tick();
   p.stdout.write(startCycle(totals(30))+
    (variant==="parallel"?handoffToolUse("t2","mcp__custom-tools__x",{}):"")+
    rawHandoffToolUse("bad","mcp__custom-tools__x","{",variant==="parallel"?1:0)+endCycle("tool_use"));
   await tick();
   expect(written(p).at(-1)).toContain("interrupt");
   p.stdout.write(variant==="clean"?result({usage:totals(40)}):reject);
   await tick();p.stdout.end();await tick();p.emit("close",0);await tick();
 });
 if(count()>1)await run.answer(1,totals(50));
 const msgs=await run.settle();
 const extra={tools:run.tool.execute.mock.calls.length,alt:count()>1&&configDirOf(1)===accountConfigDir("b"),messages:msgs.map(x=>[x.stopReason,x.errorMessage]),retry:run.autoRetry(),import:count()>1&&written(procAt(1))[0]};
 await getObs("BAD "+variant,msgs.at(-1),extra);
 expect(extra.alt).toBe(false);
 if(variant!=="clean")expect(msgs.at(-1).stopReason).toBe("error");
});

const expired=result({is_error:true,subtype:"error_during_execution",errors:["Failed to authenticate: this login reached its time limit and cannot be renewed"]});
for(const variant of ["drain","steer","both","expired","control","observer","observer_control"])it("steer "+variant,async()=>{
 enable();
 if(variant==="expired"||variant==="control"){vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","503,b");vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNT","503")}
 const run=await toolLoop(async p=>{
  p.stdout.write(echo);await tick();
  expect(written(p).at(-1)).toContain("interrupt");
  p.stdout.write((["drain","both"].includes(variant)?reject:result({usage:totals(10)})));
  await tick();
  const turn=JSON.parse(written(p).at(-1)!);expect(turn.message.role).toBe("user");expect(JSON.stringify(turn.message.content)).toContain("steer");
  p.stdout.write(line(turn));await tick();
  if(variant.startsWith("observer")){
    active="observer";p.stdout.write((variant==="observer"?rejected():"")+startCycle(totals(30)));await tick();active="";
  }else if(variant==="drain")finish(p);
  else if(variant==="expired"||variant==="control")p.stdout.write((variant==="expired"?rejected():"")+expired);
  else p.stdout.write(reject);
  await tick();await vi.runAllTimersAsync();await tick();
 },"",true);
 if(count()>1)await run.answer(1,totals(50));
 const msgs=await run.settle();
 const qs=await getObs("STEER "+variant,results[1],{retry:run.autoRetry(),tools:run.tool.execute.mock.calls.length,messages:msgs.map(x=>x.stopReason)});
 expect(qs).toHaveLength(variant==="both"?2:variant.endsWith("control")?0:1);
 if(variant==="expired"||variant.startsWith("observer")){
   expect(results[1].errorMessage).not.toContain("during this tool exchange");
   if(variant.startsWith("observer"))expect(run.autoRetry()).toBe(true);
 }
 else if(variant==="control")expect(run.autoRetry()).toBe(true);
 else expect(count()).toBe(1);
});

for(const variant of ["success","abort","retire","eof","neutral"])it("no proxy "+variant,async()=>{
 enable();vi.stubEnv("PI_CLAUDE_TETHER_HANDOFF_PROXY","0");
 const signal=new AbortController();const st=startTurn(signal.signal);await tick();const p=procAt(0);
 p.stdout.write(init+toolStop);await tick();
 if(variant==="abort")signal.abort();
 if(variant==="retire")void retireAllCliProcesses("session_compact");
 if(variant!=="neutral")p.stdout.write(rejected()+rejected());
 if(variant!=="eof")p.stdout.write(result({usage:{...totals(10),output_tokens:5}}));
 await tick();p.stdout.end();await tick();p.emit("close",0);await tick();
 const m=await st.result();const qs=await getObs("NONPROXY "+variant,m,{content:m.content});
 expect(count()).toBe(1);expect(qs).toHaveLength(variant==="neutral"?0:1);
 expect(m.stopReason).toBe(variant==="abort"||variant==="retire"?"aborted":variant==="neutral"?"toolUse":"error");
 if(variant==="success")expect(m.errorMessage).toContain('Send "continue"');
});

it("live twice until notice-only answer",async()=>{
 enable();
 const spy=vi.spyOn(accounts,"markAccountExhausted");
 try{
 const run=await toolLoop(async p=>{
   p.stdout.write(echo);await tick();
   p.stdout.write(rejected()+startCycle(totals(30))+handoffToolUse("t2","mcp__custom-tools__x",{})+endCycle("tool_use"));
   await tick();
   expect(spy).not.toHaveBeenCalled();expect(await quotaRows()).toHaveLength(0);
   const response=vi.fn();
   dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t2",name:"x",arguments:{},respond:response});await tick();
   expect(response).toHaveBeenCalledWith({content:[{type:"text",text:"X"}]});
   p.stdout.write(receipt("t2","X")+rejected(null)+startCycle(totals(50))+text("ok")+endCycle("end_turn")+result({usage:{...totals(90),output_tokens:15}}));
   await tick();p.stdout.end();await tick();p.emit("close",0);await tick();
 },rejected());
 const msgs=await run.settle();
 const all=await rows();const qs=await getObs("LIVE twice",msgs.at(-1),{ordered:all.map(x=>[x.type,x.episodeId]),marks:spy.mock.calls});
 expect(spy).toHaveBeenCalledTimes(1);expect(qs).toHaveLength(1);
 const id=all.find(x=>x.type==="result").episodeId;
 expect(id).toBeTruthy();expect(qs[0]).toMatchObject({trigger:"request_ended",episodeId:id,outputBlocks:1,triggerMode:"handoff"});
 expect(all.filter(x=>x.episodeId===id).map(x=>x.type).slice(-3)).toEqual(["result","account_quota_rejected","episode_end"]);
 expect(run.tool.execute).toHaveBeenCalledTimes(2);
 }finally{spy.mockRestore()}
});
for(const variant of ["close","unconfirmed","expired","fresh"])it("wording "+variant,async()=>{
 enable();let m:any;
 if(variant==="fresh"){
   const st=startTurn();await tick();const p=procAt(0);p.stdout.write(init+rejected());await tick();p.stderr.emit("data",Buffer.from("server error 503"));p.stdout.end();await tick();p.emit("close",1);await tick();m=await st.result();
 }else{
 const run=await toolLoop(async p=>{
   if(variant!=="unconfirmed"){p.stdout.write(echo);await tick();}
   p.stdout.write(rejected());await tick();
   if(variant==="expired")p.stdout.write(expired);
   else {p.stdout.end();await tick();p.emit("close",1)}
   await tick();
 });
 m=(await run.settle()).at(-1);
 }
 const qs=await getObs("TEXT "+variant,m);
 expect(qs).toHaveLength(1);
 expect(isRetryableAssistantError(m)).toBe(variant==="fresh");
 if(variant==="close")expect(m.errorMessage).toContain("after confirming every");
 if(variant==="unconfirmed")expect(m.errorMessage).toContain("before confirming");
 if(variant==="expired")expect(m.errorMessage).toContain("next turn starts on account b");
});
});
