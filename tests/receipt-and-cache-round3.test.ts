// Coverage reaches Pi's persisted session and a handoff exit is not retried.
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
const dispatchHandoffCall = (id: string, call: HandoffCall) => {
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
 if(missing)expect(coverage(m).unclassifiedWrites).toBe(missing);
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
it("result-only Pi persistence",async()=>{
 const p=await spawnOne();p.stdout.write(result({result:"OK",usage:billed(100,80)}));await tick();
 const m=await persist(0,"stop",100); checkCost(m.usage,100);
});
it("provider error Pi persistence",async()=>{
 const p=await spawnOne();p.stdout.write(startCycle(totals(30))+endCycle("end_turn")+result({is_error:true,errors:["no"],usage:totals(30)}));await tick();
 await persist(0,"error",30);
});
it("abort Pi persistence",async()=>{
 const c=new AbortController(); streamViaCli(model,{messages:[{role:"user",content:"go"}]},opts("new",{signal:c.signal})); await tick();
 const p=procAt(0); p.stdout.write(startCycle(totals(30)));c.abort();p.stdout.write(result({is_error:true,usage:totals(30)}));await tick();
 await persist(0,"aborted",30);
});
it("mixed failover to success Pi persistence",async()=>{
 enable();const p=await spawnOne();p.stdout.write(quota(totals(30)));await tick();
 procAt(1).stdout.write(startCycle(billed(50,20))+text("ok")+endCycle("end_turn")+result({usage:billed(50,20)}));await tick();
 const m=await persist(0,"stop",30);checkCost(m.usage,80,20); expect(coverage(m).coveredWrites).toBe(50);
});
it("all exhausted failPiRequest Pi persistence",async()=>{
 enable();const p=await spawnOne();p.stdout.write(quota(totals(30)));await tick();
 procAt(1).stdout.write(quota(billed(50,20))); await tick();
 const m=await persist(0,"error",30);checkCost(m.usage,80,20);expect(coverage(m).coveredWrites).toBe(50);
});
it("failover to abort Pi persistence",async()=>{
 enable();const c=new AbortController(); streamViaCli(model,{messages:[{role:"user",content:"go"}]},opts("new",{signal:c.signal})); await tick();
 procAt(0).stdout.write(quota(totals(30)));await tick();
 const p=procAt(1);p.stdout.write(startCycle(billed(50,20))); c.abort();p.stdout.write(result({is_error:true,usage:billed(50,20)}));await tick();
 const m=await persist(0,"aborted",30);checkCost(m.usage,80,20);
});
it("complete failover clears temporary warning",async()=>{
 enable();const p=await spawnOne();p.stdout.write(quota(billed(30,0)));await tick();
 procAt(1).stdout.write(startCycle(billed(50,20))+text("ok")+endCycle("end_turn")+result({usage:billed(50,20)}));await tick();
 const m=await persist(0,"stop",0);checkCost(m.usage,80,20);
});
it("stable correction with unrelated diagnostic",()=>{
 const b=createEventBridge({push:()=>{}},model); const out=b.getOutput();
 const other={type:"other",timestamp:Date.now(),details:{}};out.diagnostics=[other];
 const start=(u:any)=>b.handleEvent({type:"message_start",message:{usage:u}} as any);
 const delta=(u:any)=>b.handleEvent({type:"message_delta",usage:u} as any);
 start(totals(70)); const ts=out.diagnostics![1].timestamp;vi.setSystemTime(new Date(ts+1));
 delta(totals(90));expect(out.diagnostics).toHaveLength(2); expect(out.diagnostics![1].timestamp).toBe(ts);expect(coverage(out).unclassifiedWrites).toBe(90);
 delta(billed(90,20));expect(out.diagnostics).toEqual([other]);
 start({cache_creation:{ephemeral_1h_input_tokens:25}}); expect(out.diagnostics).toHaveLength(2);expect(coverage(out).splitWithoutWriteTotal).toBe(1);
 delta(totals(40));expect(out.diagnostics).toEqual([other]);checkCost(out.usage,130,45);
});
for (const mode of ["missing","mismatch","close"]) it(mode+" with job-503 directory, pending B, held write and warning",async()=>{
 const {runtimeDir,cleanupRuntimeDir}=await import("../src/runtime-dir");
 const {renameSync}=await import("node:fs"); cleanupRuntimeDir();
 const base=mkdtempSync(join(tmpdir(),"job-503-"));vi.stubEnv("TMPDIR",base);
 const dir=runtimeDir();
 try {
  const onNotice=vi.fn(); const {old}=await prepare({onNotice,onResponse:async()=>{},onProviderStreamEvent:async()=>{}});
  renameSync(dir,dir+".moved");
  old.stderr.emit("data",Buffer.from("timeout 503"));
  old.stdout.write(receipt("one","ONE")+startCycle(totals(30))+ (mode==="missing"?result({usage:totals(30)}):mode==="mismatch"?receipt("two","NO"):""));
  await finishOld(old);
  const m=await persist(1,"error",30);expect(isRetryableAssistantError(m)).toBe(false);expect(m.errorMessage).not.toContain(dir);expect(onNotice.mock.calls.flat().filter((s:string)=>s.includes(dir))).toHaveLength(1);
 } finally {cleanupRuntimeDir();rmSync(base,{recursive:true,force:true})}
});
it("still waiting on B when child emits error before close",async()=>{
 const {old}=await prepare();
 old.stdout.write(receipt("one","ONE")+startCycle(totals(30)));
 old.stderr.emit("data",Buffer.from("old timeout"));
 old.emit("error",new Error("child process error"));await finishOld(old);
 const unconfirmed=(await rows()).filter(i=>i.type==="handoff_unconfirmed");
 expect(unconfirmed).toHaveLength(1);
 expect(unconfirmed[0]).toMatchObject({trigger:"child_error",unconfirmedToolUseIds:["two"]});
 await persist(1,"error",30);
});
it("confirmed close with stale stderr",async()=>{
 const {old}=await prepare({onResponse:async()=>{},onProviderStreamEvent:async()=>{}});
 old.stderr.emit("data",Buffer.from("old timeout"));
 old.stdout.write(receipt("one","ONE")+receipt("two","TWO")+startCycle(totals(30))+endCycle("end_turn")+result());
 old.emit("close",0);await tick();
 expect((await rows()).filter(i=>i.type==="handoff_unconfirmed")).toHaveLength(0);
 await persist(1,"error",30);
});
it("interrupted observer close with confirmed receipt and stale stderr",async()=>{
 let unblock:any;const ready=new Promise<void>(r=>unblock=r);
 const ctx={messages:[{role:"user",content:"go"}]};streamViaCli(model,ctx,opts("drain") as any);await tick();
 const old=procAt(0);old.stderr.emit("data",Buffer.from("warning: job-503-old"));
 old.stdout.write(startCycle({input_tokens:1,cache_creation_input_tokens:0})+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use"));await tick();
 dispatchHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:()=>{}});
 const observer=vi.fn(()=>ready);
 streamViaCli(model,{messages:[...ctx.messages,doneOf(0).message,{role:"toolResult",toolCallId:"t",toolName:"x",content:[{type:"text",text:"X"}]},{role:"user",content:"QUEUED"}]},opts("drain",{onResponse:async()=>{},onProviderStreamEvent:observer}) as any);
 await tick();old.stdout.write(result({result:"old answer",usage:totals(30)}));await tick();
 expect(observer).toHaveBeenCalledTimes(1);old.emit("close",0);unblock();await tick();
 expect(written(old).join("")).not.toContain("QUEUED");
 expect((await rows()).filter(i=>i.type==="handoff_unconfirmed")).toHaveLength(0);
 await persist(1,"error",30);
});
it("incomplete cycle orphan split raw evidence",async()=>{
 const p=await spawnOne();p.stdout.write(startCycle({cache_creation:{ephemeral_1h_input_tokens:25}}));p.stdout.end();await finishOld(p);
 expect(coverage(results[0])).toMatchObject({splitWithoutWriteTotal:1,unattributedLongWrites:25});
 expect(results[0].usage.cacheWrite1h??0).toBe(0);
});
it("5m and 1h disagree with total",async()=>{
 const p=await spawnOne();const u={cache_creation_input_tokens:100,cache_creation:{ephemeral_1h_input_tokens:80,ephemeral_5m_input_tokens:70}};
 p.stdout.write(startCycle(u)+text("ok")+endCycle("end_turn")+result({usage:u}));await tick();
 expect(results[0].usage).toMatchObject({cacheWrite:100,cacheWrite1h:80});
 expect(coverage(results[0])).toMatchObject({tierConflicts:1,unclassifiedWrites:0});
});

for (const mode of ["missing","child-error","confirmed"]) it("full Pi tool loop "+mode,async()=>{
 const settingsManager=SettingsManager.inMemory();
 const sessionManager=SessionManager.create(stateDir,stateDir);
 const resourceLoader=new DefaultResourceLoader({cwd:stateDir,agentDir:stateDir,settingsManager});
 const tool={name:"x",label:"x",description:"local counter",parameters:{type:"object",properties:{}},execute:vi.fn(async()=>({content:[{type:"text",text:"X"}],details:{}}))};
 const agent=new Agent({initialState:{model},streamFn:(m,c,o)=>streamViaCli(m,c,opts("loop",{signal:o?.signal,onResponse:async()=>{},onProviderStreamEvent:async()=>{}}))});
 const session:any=new AgentSession({agent,settingsManager,sessionManager,resourceLoader,cwd:stateDir,modelRuntime:{hasConfiguredAuth:()=>true,getModel:()=>model,getPhysicalModel:()=>model},baseToolsOverride:{x:tool}} as any);
 let willRetry:any, start=false;
 session.subscribe((e:any)=>{ if(e.type==="agent_end")willRetry=e.willRetry; if(e.type==="auto_retry_start")start=true; });
 const pending=session.prompt("local fixture");await tick();
 const p=procAt(0); p.stderr.emit("data",Buffer.from("previous timeout"));
 p.stdout.write(line({type:"system",subtype:"init"})+startCycle(totals(10))+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use")); await tick();
 const response=vi.fn();
 dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:response});
 await tick();
 expect(spawn).toHaveBeenCalledTimes(1);expect(tool.execute).toHaveBeenCalledTimes(1);expect(response).toHaveBeenCalledWith({content:[{type:"text",text:"X"}]});
 if(mode==="confirmed") p.stdout.write(receipt("t","X"));
 p.stdout.write(startCycle(totals(30)));
 if(mode==="child-error")p.emit("error",new Error("child process error"));
 p.emit("close",1);await tick();await vi.runAllTimersAsync();
 const raw=SessionManager.open(sessionManager.getSessionFile()!,stateDir).getEntries().filter((e:any)=>e.message?.role==="assistant").map((e:any)=>e.message);
 const cont=(spawn as any).mock.calls.length>1;
 expect(raw.map(m=>coverage(m)?.unclassifiedWrites)).toEqual([10,30]);
 // No automatic reimport after a handoff exit, whatever the stderr says.
 expect(cont).toBe(false);
 expect(willRetry).toBe(false);
 expect(start).toBe(false);
 if(cont){
  await tick();
  expect(spawn).toHaveBeenCalledTimes(2);
  const p2=procAt(1);
  expect(written(p2).join("")).toContain("TOOL RESULT");
  p2.stdout.write(line({type:"system",subtype:"init"})+startCycle({input_tokens:1})+text("done")+endCycle("end_turn")+result()); await tick();
  expect(tool.execute).toHaveBeenCalledTimes(1);
 }
 await pending;
});
});
