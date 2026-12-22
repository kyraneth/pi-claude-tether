// Confirmed handoff exits use fixed text, cancellation never claims receipt
// confirmation, and genuine API errors stay retryable.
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
import {createEventBridge} from "../src/event-bridge";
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
import { CACHE_WRITE_1H_COVERAGE } from "../src/event-bridge";
import { resetCliProcessesForTests } from "../src/cli-process";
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
const doneOf = (n:number)=>({message:results[n]});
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

    async function prepare(extra: any = {}, waitBeforeCall=false) {
      const ctx = { messages: [{ role: "user", content: "challenge" }] };
      streamViaCli(model, ctx, opts("challenge") as any);
      await vi.advanceTimersByTimeAsync(0);
      const old = procAt(0);
      old.stdout.write(
        startCycle({ input_tokens: 1 }) +
          handoffToolUse("one", "mcp__custom-tools__x", {}) +
          handoffToolUse("two", "mcp__custom-tools__y", {}) +
          endCycle("tool_use"),
      );
      await vi.advanceTimersByTimeAsync(0);
      const answers: any[] = [];
      if(!waitBeforeCall) for (const [id, name] of [
        ["one", "x"],
        ["two", "y"],
      ])
        dispatchRawHandoffCall(cliIdOf(0), {
          toolUseId: id,
          name,
          arguments: {},
          respond: (r) => answers.push(r),
        });
      const next = {
        messages: [
          ...ctx.messages,
          doneOf(0).message,
          {
            role: "toolResult",
            toolCallId: "one",
            toolName: "x",
            content: [{ type: "text", text: "ONE" }],
          },
          {
            role: "toolResult",
            toolCallId: "two",
            toolName: "y",
            content: [{ type: "text", text: "TWO" }],
          },
        ],
      };
      streamViaCli(model, next, opts("challenge", extra) as any);
      await vi.advanceTimersByTimeAsync(0);
      return { old, next, answers };
    }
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
 beforeEach(()=>vi.stubEnv('XDG_STATE_HOME',stateDir));
 const tick = () => vi.advanceTimersByTimeAsync(0);
 async function finishOld(old:any) {
   await tick();
   old.emit("close", 0);
   await tick();
 }
 const rows = async () => {
    await flushRequestLedger();
    const { packageLedgerDir } = await import("../src/data-dir");
    const data=readFileSync(join(packageLedgerDir(), "retire.log"), "utf8").trim().split("\n").map(l=>JSON.parse(l));
    return data;
 };
 const billed=(n:number,s=n)=>({ cache_creation_input_tokens:n, cache_creation:{ephemeral_1h_input_tokens:s} });

 const spawnOne=async()=>{streamViaCli(model,{messages:[{role:"user",content:"go"}]},opts("new") as any); await tick();return procAt(0)};
 const coverage=(m:any)=>m.diagnostics?.find((d:any)=>d.type===CACHE_WRITE_1H_COVERAGE)?.details;
 const checkCost=(u:any,w:number,h?:number)=>{
    expect(u.cacheWrite).toBe(w);expect(u.cacheWrite1h).toBe(h);
    expect(u.cost.cacheWrite).toBe((6.25*(w-(h??0))+10*(h??0))/1e6);
 };
 const exhausted=()=>line({type:"rate_limit_event",rate_limit_info:{status:"rejected",resetsAt:Math.floor(Date.now()/1000)+1000,rateLimitType:"seven_day"}});
 const quota=(u:any)=>exhausted()+startCycle(u)+endCycle("end_turn",0)+result({is_error:true,subtype:"error_during_execution",errors:["quota"],usage:u});

// Consume the provider's actual completed stream through Pi's real agent loop,
// AgentSession and SessionManager. Test directory is isolated per case.
async function persist(n:number,reason:string,missing:number,retry=false) {
 const settingsManager=SettingsManager.inMemory();
 const sessionManager=SessionManager.create(stateDir,stateDir);
 const resourceLoader=new DefaultResourceLoader({cwd:stateDir,agentDir:stateDir,settingsManager});
 const agent=new Agent({initialState:{model},streamFn:()=>streams[n]});
 const session:any=new AgentSession({agent,settingsManager,sessionManager,resourceLoader,cwd:stateDir,modelRuntime:{hasConfiguredAuth:()=>true,getModel:()=>model,getPhysicalModel:()=>model},baseToolsOverride:{}} as any);
 let willRetry:any, start=false;
 session.subscribe((e:any)=>{ if(e.type==="agent_end")willRetry=e.willRetry; if(e.type==="auto_retry_start")start=true; });
 await agent.prompt("local fixture");
 const file=sessionManager.getSessionFile()!;
 const raw=readFileSync(file,"utf8").trim().split("\n").map(l=>JSON.parse(l)).filter(e=>e.message?.role==="assistant").map(e=>e.message);
 const reopened=SessionManager.open(file,stateDir).getEntries().filter((e:any)=>e.message?.role==="assistant").map((e:any)=>e.message);
 const m=raw.at(-1);
 expect(raw).toHaveLength(1);expect(reopened).toEqual(raw);
 expect(m.stopReason).toBe(reason);
 expect(m.diagnostics).toEqual(results[n].diagnostics);
 expect(m.usage).toEqual(results[n].usage);
 expect(m.diagnostics?.filter((d:any)=>d.type===CACHE_WRITE_1H_COVERAGE)??[]).toHaveLength(missing?1:0);
 if(missing>0)expect(coverage(m).unclassifiedWrites).toBe(missing);
 expect(willRetry).toBe(retry);
 if(retry){
   const decision=session._handlePostAgentRun();
   await vi.runAllTimersAsync();
   const cont=await decision;
   expect(start).toBe(true);expect(cont).toBe(true);
 }
 return m;
}
const totals=(n:number)=>({cache_creation_input_tokens:n});
const enable=()=>{vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default,b");vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","1")};
const apiError=result({is_error:true,subtype:"error_during_execution",errors:["API Error: 529 overloaded"]});
const both=receipt("one","ONE")+receipt("two","TWO");
const terminals=async(s:any)=>{const a=[];for await(const e of s)if(e.type==="done"||e.type==="error")a.push(e);return a;};
for(const mode of ["ordinary-error","ordinary-stderr","warm-error","ordinary-api","confirmed-api","confirmed-api-eof"])it(mode,async()=>{
  let n=0,p;
  if(mode.startsWith("confirmed")){
    n=1;p=(await prepare()).old;
    p.stdout.write(both);
    if(mode!=="confirmed-api-eof")await tick();
  }else{
    p=await spawnOne();
    if(mode==="warm-error"){
      p.stdout.write(startCycle({input_tokens:1})+text("hello")+endCycle("end_turn")+result());await tick();
      streamViaCli(model,{messages:[{role:"user",content:"go"},results[0],{role:"user",content:"more"}]},opts("new")); await tick();
      n=1;expect(spawn).toHaveBeenCalledTimes(1);
    }
  }
  if(mode.includes("api")){
    p.stdout.write(apiError);
    if(mode.endsWith("eof"))p.stdout.end();
  }else{
    if(mode.endsWith("stderr"))p.stderr.emit("data",Buffer.from("previous timeout"));
    p.emit("error",new Error("server error"));
  }
  await finishOld(p);
  expect(isRetryableAssistantError(results[n])).toBe(true);
  await persist(n,"error",0,true);
});
for(const mode of ["staged","partial","partial-close-first","mismatch","confirmed","cancel"])it("child-error "+mode,async()=>{
  const onNotice=vi.fn(), c=new AbortController();
  const {old}=await prepare({onNotice,signal:c.signal},mode==="staged");
  if(mode!=="staged")old.stdout.write(receipt("one","ONE"));
  if(mode==="confirmed"||mode==="cancel")old.stderr.emit("data",Buffer.from("stale timeout"));
  if(mode==="confirmed")old.stdout.write(receipt("two","TWO"));
  if(mode==="mismatch")old.stdout.write(receipt("two","WRONG"));
  if(mode==="cancel")c.abort();
  if(mode==="partial-close-first")old.emit("close",1);
  old.emit("error",new Error("server error"));old.emit("close",1);await tick();
  const failed=results[1], r=(await rows()).filter(r=>r.type==="handoff_unconfirmed");
  expect(await terminals(streams[1])).toHaveLength(1);
  expect(isRetryableAssistantError(failed)).toBe(false);expect(spawn).toHaveBeenCalledTimes(1);
  if(mode==="mismatch")expect(failed.errorMessage).toContain("unverified");
  if(mode==="confirmed"){expect(onNotice).toHaveBeenCalledTimes(1);expect(r).toHaveLength(0)}
  if(mode==="cancel"){expect(failed.stopReason).toBe("aborted");expect(failed.errorMessage).not.toContain("after confirming every")}
  if(mode==="staged"||mode.startsWith("partial")){
    expect(r).toHaveLength(1);expect(r[0].unconfirmedToolUseIds).toEqual(mode==="staged"?["one","two"]:["two"]);
    expect(r[0].trigger).toBe(mode==="partial-close-first"?"close_while_pending":"child_error");
  }
});
const update=(s:any)=>ev({type:"message_delta",usage:{cache_creation:s}});
const short=(n:number)=>({ephemeral_5m_input_tokens:n});
it("5m-only creates and clears conflict then 1h-only creates another; raw counters retained",async()=>{
 const p=await spawnOne();
 p.stdout.write(startCycle(billed(100,80))+update(short(70))+update(short(20))+endCycle("end_turn")+startCycle({...totals(50),cache_creation:short(35)})+update({ephemeral_1h_input_tokens:20})+text("ok")+endCycle("end_turn")+result());
 await tick();
 expect(coverage(results[0])).toMatchObject({tierConflicts:1,unclassifiedWrites:0,knownLongWrites:100});
 checkCost(results[0].usage,150,100);
 expect((await rows()).filter(x=>x.type==="request").map(x=>[x.usage.cacheWrite1h,x.usage.cacheWrite5m])).toEqual([[80,20],[20,35]]);
});
it("5m-only sets conflict, corrected to zero",async()=>{
 const b=createEventBridge({push:()=>{}},model);
 b.handleEvent({type:"message_start",message:{usage:billed(100,100)}} as any);
 const d=(n:number)=>b.handleEvent({type:"message_delta",usage:{cache_creation:short(n)}} as any);
 d(20);expect(coverage(b.getOutput())).toMatchObject({tierConflicts:1});d(0);expect(coverage(b.getOutput())).toBeUndefined();
});
it("orphan without other usage survives quota failover; interrupted tier conflict carried into Pi journal",async()=>{
 enable();const p=await spawnOne();p.stdout.write(quota({cache_creation:{ephemeral_1h_input_tokens:25}}));await tick();
 const q=procAt(1);
 q.stdout.write(startCycle(billed(100,80))+update(short(70)));q.stdout.end();await finishOld(q);
 const m=await persist(0,"error",-1);
 expect(coverage(m)).toMatchObject({
   coveredWrites:100,knownLongWrites:80,unclassifiedWrites:null,
   unattributedLongWrites:25,splitWithoutWriteTotal:1,tierConflicts:1,
 });
 expect(m.usage).toMatchObject({cacheWrite:null,cost:{cacheWrite:null,total:null}});
 expect(m.usage.cacheWrite1h).toBeUndefined();
});
for (const mode of ["later-close","later-error","later-eof","immediate-error","later-error-empty-stderr","later-close-no-content","later-close-ordinary-stderr"]) it("full Pi tool loop "+mode,async()=>{
 const settingsManager=SettingsManager.inMemory();
 const sessionManager=SessionManager.create(stateDir,stateDir);
 const resourceLoader=new DefaultResourceLoader({cwd:stateDir,agentDir:stateDir,settingsManager});
 const tool={name:"x",label:"x",description:"local counter",parameters:{type:"object",properties:{}},execute:vi.fn(async()=>({content:[{type:"text",text:"X"}],details:{}}))};
 const onNotice=vi.fn();const agent=new Agent({initialState:{model},streamFn:(m,c,o)=>streamViaCli(m,c,opts("loop",{onNotice,signal:o?.signal,onResponse:async()=>{},onProviderStreamEvent:async()=>{}}))});
 const session:any=new AgentSession({agent,settingsManager,sessionManager,resourceLoader,cwd:stateDir,modelRuntime:{hasConfiguredAuth:()=>true,getModel:()=>model,getPhysicalModel:()=>model},baseToolsOverride:{x:tool}} as any);
 let willRetry:any, start=false;
 session.subscribe((e:any)=>{ if(e.type==="agent_end")willRetry=e.willRetry; if(e.type==="auto_retry_start")start=true; });
 const pending=session.prompt("local fixture");await tick();
 const p=procAt(0); if(!mode.includes("empty"))p.stderr.emit("data",Buffer.from(mode.endsWith("ordinary-stderr")?"irrelevant":"previous timeout"));
 p.stdout.write(line({type:"system",subtype:"init"})+startCycle(totals(10))+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use")); await tick();
 const response=vi.fn();
 dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:response});
 await tick();
 expect(spawn).toHaveBeenCalledTimes(1);expect(tool.execute).toHaveBeenCalledTimes(1);expect(response).toHaveBeenCalledWith({content:[{type:"text",text:"X"}]});
 p.stdout.write(receipt("t","X"));
 if(!mode.endsWith("no-content"))p.stdout.write(startCycle(totals(30)));
 if(mode.startsWith("later"))await tick();
 if(mode.includes("error"))p.emit("error",new Error("server error"));
 if(mode.includes("eof")){p.stdout.end();await tick();}
 p.emit("close",1);await tick();await vi.runAllTimersAsync();
 const raw=SessionManager.open(sessionManager.getSessionFile()!,stateDir).getEntries().filter((e:any)=>e.message?.role==="assistant").map((e:any)=>e.message);
 const cont=(spawn as any).mock.calls.length>1;
 expect(raw).toHaveLength(2); expect(cont).toBe(start);expect(start).toBe(willRetry);
 if(cont){
  await tick();
  expect(spawn).toHaveBeenCalledTimes(2);
  const p2=procAt(1);
  expect(written(p2).join("")).toContain("TOOL RESULT");
  p2.stdout.write(line({type:"system",subtype:"init"})+startCycle({input_tokens:1})+text("done")+endCycle("end_turn")+result()); await tick();
  expect(tool.execute).toHaveBeenCalledTimes(1);
 }
 await pending;
 expect(cont).toBe(false);expect(raw[1].errorMessage).toContain("exited after confirming every");
});
});
