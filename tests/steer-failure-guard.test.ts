// Steer-failure review, kept as regressions. Fixture pieces from account-failover-review6.test.ts.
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
for(const event of ["error","close","message","response-gate","reentrant abort"])it("one terminal on "+event, async()=>{
 const spy=vi.spyOn(CliProcess.prototype,"attach");
 const c=new AbortController();
 const notice=vi.fn(()=>{if(event==="reentrant abort")c.abort()});
 const options=opts("guard",{onNotice:notice,signal:c.signal,...(event==="response-gate"?{onResponse:async()=>{}}:{})});
 const stream=streamViaCli(model,{messages:[msg]},options);
 const push=vi.spyOn(stream,"push"); await tick();
 const p=procAt(0),cli=spy.mock.contexts[0] as any;
 const sink=spy.mock.calls[0][0];
 p.stdout.write(line({type:"system",subtype:"init"})+startCycle({input_tokens:7}));
 if(event==="error"||event==="close"){
   cli.getStderr=()=>{throw Error("write EPIPE")};
   if(event==="error")p.emit("error",Error("child"));else p.emit("close",1);
 }else {
   p.stdout.write(line({type:"stream_event",event:{type:"content_block_start",content_block:{type:"tool_use",name:9,id:"bad"}}}));
 }
 await tick();
 sink.onMessage(JSON.parse(result({usage:{input_tokens:20}})));
 sink.onClose(1);sink.onError(Error("late")); await tick();
 expect(terminals(push)).toEqual(["error"]);
 expect(results[0].usage.input).toBe(7);
 expect(results[0].errorMessage).toContain("internal failure");
 expect(results[0].stopReason).toBe(event==="reentrant abort"?"aborted":"error");
 expect(notice).toHaveBeenCalledTimes(1);
});
it("old sink after replacement and mismatch retirement",async()=>{
 const spy=vi.spyOn(CliProcess.prototype,"attach");
 const stream=streamViaCli(model,{messages:[msg]},opts("replace"));
 const push=vi.spyOn(stream,"push"); await tick();
 const p=procAt(0);
 p.stdout.write(startCycle({input_tokens:7})+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use")); await tick();
 dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:vi.fn()});
 const second=streamViaCli(model,{messages:[msg,results[0],{role:"toolResult",toolCallId:"t",toolName:"x",content:[{type:"text",text:"X"}]}]},opts("replace"));
 const push2=vi.spyOn(second,"push");await tick();
 expect(spy.mock.contexts[1]).toBe(spy.mock.contexts[0]);
 const sink=spy.mock.calls[0][0], next=spy.mock.calls[1][0];
 expect(next).not.toBe(sink);
 sink.onMessage(JSON.parse(result({usage:{input_tokens:40}})));sink.onClose(1);sink.onError(Error("old"));
 await tick();expect(terminals(push2)).toEqual([]);
 p.stdout.write(receipt("t","wrong")+result({usage:{input_tokens:10,output_tokens:5}}));await tick();
 expect(terminals(push2)).toEqual([]);
 p.emit("close",1);await tick();next.onError(Error("late"));next.onClose(1);await tick();
 expect(terminals(push)).toEqual(["done"]);expect(terminals(push2)).toEqual(["error"]);
 expect(results[1].usage.input).toBe(3);
 expect(results[1].errorMessage).toContain("unverified");
});
it("old failover sink cannot end the replacement, which fails with combined usage",async()=>{
 vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default,b");vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","1");
 const spy=vi.spyOn(CliProcess.prototype,"attach");
 const stream=streamViaCli(model,{messages:[msg]},opts("failover",{onNotice:vi.fn()}));
 const push=vi.spyOn(stream,"push"); await tick();
 const rejected=line({type:"rate_limit_event",rate_limit_info:{status:"rejected",resetsAt:Math.floor(Date.now()/1000)+1000,rateLimitType:"seven_day"}});
 procAt(0).stdout.write(rejected+result({subtype:"error_during_execution",is_error:true,errors:["quota exceeded"],usage:{input_tokens:7}}));
 await tick();
 expect(spy).toHaveBeenCalledTimes(2);
 const sink=spy.mock.calls[0][0];sink.onMessage(JSON.parse(result({usage:{input_tokens:40}})));sink.onClose(1);sink.onError(Error("old"));
 await tick();expect(terminals(push)).toEqual([]);
 procAt(1).stdout.write(startCycle({input_tokens:3})+line({type:"stream_event",event:{type:"content_block_start",content_block:{type:"tool_use",name:9,id:"bad"}}}));
 await tick();spy.mock.calls[1][0].onClose(0);await tick();
 expect(terminals(push)).toEqual(["error"]);
 expect(results[0].usage.input).toBe(10);expect(results[0].errorMessage).toContain("internal failure");
});
it("characterize pre-sink control write throw (not a steer)",async()=>{
 const stream=streamViaCli(model,{messages:[msg]},opts("control"));
 const push=vi.spyOn(stream,"push");await tick();
 const p=procAt(0);
 p.stdin.write.mockImplementationOnce(()=>{throw Error("write EPIPE")});
 expect(()=>p.stdout.write(line({type:"control_request",request_id:"r",request:{subtype:"can_use_tool",tool_name:"mcp__custom-tools__x",input:{}}}))).toThrow("write EPIPE");
 await tick();expect(terminals(push)).toEqual([]);
 p.emit("close",1);await tick();expect(terminals(push)).toEqual(["error"]);
});
});
