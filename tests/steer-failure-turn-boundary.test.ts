// Steer-failure review round 3, kept as regressions: single results around a steer are counted as main counts them (overlapping copies of the drained result are a separate, deferred case).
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

afterEach(()=>vi.restoreAllMocks());
const msg={role:"user",content:"fixture"};
const terminals=(sp:any)=>sp.mock.calls.map(([e]:any[])=>e.type).filter((t:string)=>t==="error"||t==="done");

const init=line({type:"system",subtype:"init"});
const usage=(n:number,o:number)=>({input_tokens:n,output_tokens:o,cache_creation_input_tokens:2*n,cache_read_input_tokens:3*n});
const modelUsage=(n:number,o:number)=>({[model.id]:{inputTokens:n,outputTokens:o,cacheCreationInputTokens:2*n,cacheReadInputTokens:3*n}});
const counts=(n:number,o:number)=>({input:n,output:o,cacheWrite:2*n,cacheRead:3*n});
const handoff=(toolId:string,i:number,o:number)=>startCycle(usage(i,0))+handoffToolUse(toolId,"mcp__custom-tools__x",{})+endCycle("tool_use",o);
const history=(toolId:string,steer:string)=>[{role:"toolResult",toolCallId:toolId,toolName:"x",content:[{type:"text",text:"X"}]},{role:"user",content:steer}];
const beginHandoff=async(p:any,messages:any[],opt:any,toolId:string)=>{
 dispatchRawHandoffCall(cliIdOf(0),{toolUseId:toolId,name:"x",arguments:{},respond:vi.fn()});
 const push=vi.spyOn(streamViaCli(model,{messages},opt),"push");await tick();
 p.stdout.write(receipt(toolId,"X"));await tick();
 return push;
}
const old="00000000-0000-4000-8000-000000000001",other="00000000-0000-4000-8000-000000000002";
const snap=(i:number,o:number)=>result({num_turns:1,is_error:true,subtype:"error_during_execution",user_message_uuid:old,usage:usage(i,o),modelUsage:modelUsage(i,o)});
const getSteer=(p:any)=>JSON.parse(written(p).filter(s=>s.includes("steer")).at(-1)!);
for(const hook of [false,true])for(const scenario of [
 "uuid-only","echo-only","nonsteer-no-frame","nonsteer-rate","nonsteer-stream","missing-id","warm","empty-then-close"
])it(scenario+" observer="+hook,async()=>{
 const opt=opts("boundary",hook?{onProviderStreamEvent:async()=>{}}:{});
 streamViaCli(model,{messages:[msg]},opt);await tick();
 const p=procAt(0);
 p.stdout.write(init+handoff("t",7,5));await tick();
 expect(results[0].usage).toMatchObject(counts(7,5));
 const h=[msg,results[0],...history("t","steer-one")];
 const push=await beginHandoff(p,h,opt,"t");
 const firstSnap=JSON.parse(snap(10,9));
 if(scenario==="late-counter"){
   delete firstSnap.usage.cache_read_input_tokens;
   delete firstSnap.modelUsage;
 }
 p.stdout.write(line(firstSnap));await tick();
 const steer=getSteer(p);
 expect(steer.uuid).toBeTruthy();expect(terminals(push)).toEqual([]);
 const close=async()=>{p.stdout.end();p.emit("close",0);await tick()};
 if(scenario.startsWith("nonsteer")||scenario==="missing-id"){
    // New completed CLI turn not attributable to the steer. Its process counters
    // are the previous process counters plus its independently reported spend.
    const extra=scenario==="nonsteer-stream"?startCycle(usage(2,0))+endCycle("end_turn",1):scenario==="nonsteer-rate"?line({type:"rate_limit_event",rate_limit_info:{status:"allowed"}}):"";
    p.stdout.write(extra+result({num_turns:1,result:"not the steer",...(scenario==="missing-id"?{}:{user_message_uuid:other}),usage:usage(2,1),modelUsage:modelUsage(12,10)}));
    await tick();await close();
    expect(terminals(push)).toEqual(["error"]);
    expect(results[1].content).toEqual([]);
    expect(results[1].usage).toMatchObject(counts(5,5));return;
 }
 if(scenario==="empty-then-close"){
   p.stdout.write(result({num_turns:0,user_message_uuids:[steer.uuid]}));await tick();
   expect(terminals(push)).toEqual([]);await close();
   expect(terminals(push)).toEqual(["error"]);
   expect(results[1].usage).toMatchObject(counts(3,4));return;
 }
 if(scenario==="late-counter"){
   const late=JSON.parse(snap(10,9));delete late.modelUsage;
   p.stdout.write(line(late));await tick();
   p.stdout.write(result({num_turns:1,result:"new answer",user_message_uuid:steer.uuid,usage:usage(2,1)}));await tick();
   expect(terminals(push)).toEqual(["done"]);
   expect(results[1].usage).toMatchObject(counts(5,5));return;
 }
 const grew=scenario.startsWith("growth-");
 if(grew||scenario==="copy-then-uuid") {
   p.stdout.write(grew?snap(12,10):snap(10,9));await tick();
   expect(terminals(push)).toEqual([]);
 }
 if(scenario==="growth-then-close"){
   await close();expect(terminals(push)).toEqual(["error"]);
   expect(results[1].usage).toMatchObject(counts(5,5));return;
 }
 if(scenario==="two-steers"||scenario.startsWith("growth-then-tool")){
    const mainOnly=scenario.endsWith("-main-only");
    p.stdout.write(line(steer)+handoff("t2",2,1));await tick();
    expect(terminals(push)).toEqual(["done"]);expect(results[1].stopReason).toBe("toolUse");
    const h2=[...h,results[1],...history("t2","steer-two")];
    const third=await beginHandoff(p,h2,opt,"t2");
    const d=result({num_turns:1,user_message_uuid:steer.uuid,usage:usage(6,4),modelUsage:mainOnly?undefined:modelUsage(grew?18:16,grew?14:13)});
    p.stdout.write(d);await tick();
    const steer2=getSteer(p);expect(steer2.uuid).not.toBe(steer.uuid);p.stdout.write(d);await tick();
    expect(terminals(third)).toEqual([]);
    p.stdout.write(result({num_turns:1,user_message_uuid:steer2.uuid,result:"last",usage:usage(1,1),modelUsage:mainOnly?undefined:modelUsage(grew?19:17,grew?15:14)}));await tick();
    
    expect(terminals(third)).toEqual(["done"]);expect(spawn).toHaveBeenCalledTimes(1);
    expect(results[1].usage).toMatchObject(grew?counts(7,6):counts(5,5));
    expect(results[2].usage).toMatchObject(counts(5,4));return;
 }
 const echo=scenario==="echo-only";
 p.stdout.write((echo?line(steer):"")+result({num_turns:1,result:"new answer",...(echo?{}:{user_message_uuid:steer.uuid}),usage:usage(2,1),...(!grew?{modelUsage:modelUsage(12,10)}:{})}));await tick();
 expect(terminals(push)).toEqual(["done"]);
 expect(results[1].content[0]?.text).toBe("new answer");
 if(scenario==="warm"){
    const third=vi.spyOn(streamViaCli(model,{messages:[...h,results[1],{role:"user",content:"later"}]},opt),"push");
    await tick();expect(spawn).toHaveBeenCalledTimes(1);
    p.stdout.write(result({num_turns:1,result:"next answer",usage:usage(3,3),modelUsage:modelUsage(15,13)}));await tick();
    expect(terminals(third)).toEqual(["done"]);expect(results[2].usage).toMatchObject(counts(3,3));
 }
 
 expect(results[1].usage).toMatchObject(grew?counts(7,6):counts(5,5));
 expect(results[1].usage.transport.reason.includes("counter sources disagree")).toBe(grew);
});
});
