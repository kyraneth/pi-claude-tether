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

const {CliProcess}=await import("../src/cli-process");
afterEach(()=>vi.restoreAllMocks());
const msg={role:"user",content:"fixture"};
const terminals=(sp:any)=>sp.mock.calls.map(([e]:any[])=>e.type).filter((t:string)=>t==="error"||t==="done");

const init=line({type:"system",subtype:"init"});
const billed={input_tokens:10,output_tokens:9};
const fail=()=>Error("write EPIPE");
const done=init+startCycle({input_tokens:7})+endCycle("end_turn",9)+result({usage:billed,result:"finish"});
for(const order of ["stdin","child","close","reenter","response","observer","warm"])it("one terminal: "+order,async()=>{
 const attach=vi.spyOn(CliProcess.prototype,"attach");
 const opt=opts("race",{...(order==="response"?{onResponse:async()=>{}}:order==="observer"?{onProviderStreamEvent:async()=>{}}:{})});
 let stream=streamViaCli(model,{messages:[msg]},opt);await tick();
 const p=procAt(0),cli=attach.mock.contexts[0] as any;
 if(order==="warm"){
  p.stdout.write(done);await tick();expect(results[0].stopReason).toBe("stop");
  stream=streamViaCli(model,{messages:[msg,results[0],{role:"user",content:"again"}]},opt);await tick();
  expect(spawn).toHaveBeenCalledTimes(1);
 }
 const push=vi.spyOn(stream,"push");
 const gated=order==="response"||order==="observer";
 p.stdout.write(gated?done:init+startCycle({input_tokens:7}));
 if(order==="reenter")p.stdin.write.mockImplementation(()=>{p.stdin.emit("error",fail());return false});
 if(order==="child")p.emit("error",Error("child"));
 if(order==="close")p.emit("close",1);
 p.stdin.emit("error",fail());p.emit("error",Error("later"));p.stdout.end();p.emit("close",1);await tick();
 expect(terminals(push)).toEqual(["error"]);
 expect((await stream.result()).usage.input).toBe(gated?10:7);
 expect(cli.retired).toBe(true);
 if(order==="reenter")expect(p.stdin.write).toHaveBeenCalledTimes(2);
});
for(const park of ["handoff","idle"])it("parked "+park,async()=>{
 const attach=vi.spyOn(CliProcess.prototype,"attach");
 const opt=opts("parked");
 const stream=streamViaCli(model,{messages:[msg]},opt);const push=vi.spyOn(stream,"push");await tick();
 const p=procAt(0),cli=attach.mock.contexts[0] as any;
 p.stdout.write(park==="idle"?done:init+startCycle({input_tokens:7})+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use")); await tick();
 expect(cli.attached).toBe(false);expect(cli.retired).toBe(false);
 // A refused write ends the process on retirement's schedule; it is never reused.
 p.stdin.emit("error",fail());expect(cli.inputFailed).toBe(true);
 const next=streamViaCli(model,{messages:[msg,results[0],park==="idle"?{role:"user",content:"again"}:{role:"toolResult",toolCallId:"t",toolName:"x",content:[{type:"text",text:"X"}]}]},opt);
 const nextPush=vi.spyOn(next,"push");await tick();
 p.stdin.emit("error",fail());p.emit("error",fail());p.emit("close",1);await tick();
 expect(terminals(push)).toEqual(["done"]);
 if(park==="handoff"){
  // The in-flight handoff stays with its process, the only owner of its
  // result and spend: it ends without a receipt, and nothing is reimported.
  expect(spawn).toHaveBeenCalledTimes(1);expect(terminals(nextPush)).toEqual(["error"]);
  expect(results.at(-1)!.errorMessage).toMatch(/before confirming the tool-result receipt/);
  return;
 }
 // An idle process with refused input takes no new user turn: replaced.
 expect(terminals(nextPush)).toEqual([]);expect(spawn).toHaveBeenCalledTimes(2);
 procAt(1).stdout.write(done);await tick();expect(terminals(nextPush)).toEqual(["done"]);
});
for(const behavior of ["sync-echo","async-echo","throw","reject","reenter"])it("rejected drain then steer "+behavior,async()=>{
 const attach=vi.spyOn(CliProcess.prototype,"attach");
 const opt=opts("steering",{onNotice:vi.fn()});
 streamViaCli(model,{messages:[msg]},opt);await tick();
 const p=procAt(0),cli=attach.mock.contexts[0] as any;
 p.stdout.write(init+startCycle({input_tokens:7})+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use")); await tick();
 dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:vi.fn()});
 const second=streamViaCli(model,{messages:[msg,results[0],{role:"toolResult",toolCallId:"t",toolName:"x",content:[{type:"text",text:"X"}]},{role:"user",content:"steer"}]},opt);
 const push=vi.spyOn(second,"push");await tick();
 const ledger=vi.spyOn(cli.ledger,"accountQuotaRejected");
 const rejected=line({type:"rate_limit_event",rate_limit_info:{status:"rejected",rateLimitType:"seven_day"}});
 p.stdout.write(receipt("t","X")+rejected);if(behavior!=="sync-echo")await tick();
 let echo:string|undefined;
 p.stdin.write.mockImplementation((chunk:string)=>{
   if(!chunk.includes("steer"))return true;
   if(behavior==="throw")throw fail();
   if(behavior==="reenter"){p.stdin.emit("error",fail());return false}
   echo=line(JSON.parse(chunk));
   if(behavior==="sync-echo"){p.stdout.write(echo);expect(cli.hasPendingSteers).toBe(false);}
   return false;
 });
 p.stdout.write(result({subtype:"error_during_execution",is_error:true,usage:billed}));await tick();
 expect(ledger).toHaveBeenCalledTimes(1);expect((ledger.mock.calls[0][0] as any).trigger).toBe("steer_drain");
 if(behavior==="throw"||behavior==="reenter"){
  // A refused write only retires the process. The turn settles on the close its
  // retirement guarantees (interrupt grace, end, kill), with no outside help.
  if(behavior==="reenter"){expect(terminals(push)).toEqual([]);await vi.advanceTimersByTimeAsync(2_500);await tick();expect(p.kill).toHaveBeenCalled();}
  expect(terminals(push)).toEqual(["error"]);expect(results[1].usage).toMatchObject({input:3,output:4});
 }else{
  expect(terminals(push)).toEqual([]);
  if(behavior!=="sync-echo")p.stdout.write(echo);
  expect(cli.hasPendingSteers).toBe(false);
  p.stdout.write(startCycle({input_tokens:2})+endCycle("end_turn",3)+(behavior==="reject"?rejected:"")+result({result:"answer",usage:{input_tokens:2,output_tokens:3},...(behavior==="reject"?{subtype:"error_during_execution",is_error:true}:{})}));
  await tick();
  expect(terminals(push)).toEqual([behavior==="reject"?"error":"done"]);
  expect(ledger).toHaveBeenCalledTimes(behavior==="reject"?2:1);
  expect(results[1].usage).toMatchObject({input:5,output:7});
 }
});
for(const scope of ["observer","accepted"])it("distinguish "+scope,async()=>{
 const opt=opts("hooks",{onNotice:vi.fn(),onProviderStreamEvent:async(frame:any)=>{if(frame.frameType==="result"&&scope==="observer")throw fail()}});
 const stream=streamViaCli(model,{messages:[msg]},opt);const push=vi.spyOn(stream,"push");await tick();
 const p=procAt(0);
 p.stdout.write(init+startCycle({input_tokens:7})+endCycle("end_turn",9)+result({usage:billed,is_error:true,subtype:"error_during_execution",errors:[{toString:null}]}));await tick();
 expect(terminals(push)).toEqual(["error"]);
 expect(results[0].errorMessage).toContain(scope==="accepted"?"internal failure":"provider_stream_event handler failed");
 expect(results[0].usage).toMatchObject({input:10,output:9});
});
});
