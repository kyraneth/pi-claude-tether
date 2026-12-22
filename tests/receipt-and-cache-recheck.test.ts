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

const { MockStream } = vi.hoisted(() => {
  const MockStream: any = vi.fn(function (this: any) {
    const events: any[] = [];
    this.push = vi.fn((event: any) => events.push(event));
    this.end = vi.fn();
    this._events = events;
  });
  return { MockStream };
});

vi.mock("@earendil-works/pi-ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@earendil-works/pi-ai")>()),
  AssistantMessageEventStream: MockStream,
  createAssistantMessageEventStream: vi.fn(() => new MockStream()),

}));

import spawn from "cross-spawn";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { streamViaCli } from "../src/provider";
import { CACHE_WRITE_1H_COVERAGE, createEventBridge } from "../src/event-bridge";
import {
  resetCliProcessesForTests,
  retireAllCliProcesses,
} from "../src/cli-process";
import {
  dispatchHandoffCall as dispatchRawHandoffCall,
  resetHandoffBrokerForTests,
} from "../src/handoff-broker";
import type { HandoffCall, HandoffResult } from "../src/handoff-broker";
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
const doneOf = (n: number) =>
  MockStream.mock.instances[n]._events.find((e: any) => e.type === "done");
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
    vi.clearAllMocks();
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
    async function steeredHandoff(extra: any = {}, first: any = {}, drain: any = {}) {
      const ctx = { messages: [{ role: "user", content: "go" }] };
      streamViaCli(model, ctx, opts("steered", extra) as any);
      await vi.advanceTimersByTimeAsync(0);
      const proc = procAt(0);
      proc.stdout.write(
        startCycle({ input_tokens: 1, ...first }) +
          handoffToolUse("steer-tool", "mcp__custom-tools__x", {}) +
          endCycle("tool_use"),
      );
      await vi.advanceTimersByTimeAsync(0);
      const answers: HandoffResult[] = [];
      dispatchHandoffCall(cliIdOf(0), {
        toolUseId: "steer-tool",
        name: "x",
        arguments: {},
        respond: (r) => answers.push(r),
      });
      const next = {
        messages: [
          ...ctx.messages,
          doneOf(0).message,
          {
            role: "toolResult",
            toolCallId: "steer-tool",
            toolName: "x",
            content: [{ type: "text", text: "r" }],
            isError: false,
          },
          { role: "user", content: "steer first" },
          {
            role: "user",
            content: [
              { type: "text", text: "steer second" },
              { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
            ],
          },
        ],
      };
      streamViaCli(model, next, opts("steered", extra) as any);
      await vi.advanceTimersByTimeAsync(0);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(answers).toEqual([{ content: [{ type: "text", text: "r" }] }]);
      expect(
        written(proc)
          .map((w) => JSON.parse(w))
          .filter((m) => m.type === "user"),
      ).toHaveLength(1);
      expect(written(proc).join("")).toContain('"interrupt"');
      proc.stdout.write(
        result({ subtype: "error_during_execution", is_error: true, usage: drain }),
      );
      await vi.advanceTimersByTimeAsync(0);
      const users = written(proc)
        .map((w: string) => JSON.parse(w))
        .filter((m: any) => m.type === "user");
      expect(users).toHaveLength(2);
      const steer = users[1];
      expect(steer.uuid).toEqual(expect.any(String));
      expect(steer.message.content).toEqual([
        { type: "text", text: "USER:" },
        { type: "text", text: "steer first" },
        { type: "text", text: "USER:" },
        { type: "text", text: "steer second" },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" },
        },
      ]);
      return { proc, next, uuid: steer.uuid };
    }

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

 const err=(n:number)=>MockStream.mock.instances[n]._events.find((e:any)=>e.type==="error")?.error;
 const spawnOne=async()=>{streamViaCli(model,{messages:[{role:"user",content:"go"}]},opts("new") as any); await tick();return procAt(0)};
 const coverage=(m:any)=>m.diagnostics?.find((d:any)=>d.type===CACHE_WRITE_1H_COVERAGE)?.details;
 const checkCost=(u:any,w:number,h?:number)=>{
    expect(u.cacheWrite).toBe(w);expect(u.cacheWrite1h).toBe(h);
    expect(u.cost.cacheWrite).toBe((6.25*(w-(h??0))+10*(h??0))/1e6);
 };
 it("banks once per cycle, clamps correction before more known short writes",async()=>{
    const proc=await spawnOne();
    proc.stdout.write(startCycle(billed(100))+ev({type:"message_delta",usage:{cache_creation_input_tokens:40}})+endCycle("end_turn")+
     startCycle(billed(80,0))+endCycle("end_turn")+startCycle(billed(90,30))+text("ok")+endCycle("end_turn")+result({usage:billed(210)}));
    await tick();checkCost(doneOf(0).message.usage,210,70);
    expect(doneOf(0).message.usage.transport.reconciliation).toMatchObject({
      cacheWrite1h:70,results:[{cacheCreation1hTokens:210}],
    });
    // The first request's split (100) exceeds its corrected writes (40):
    // contradictory counters are bounded and flagged, never priced as long.
    expect(coverage(doneOf(0).message)).toMatchObject({unclassifiedWrites:0,longBeyondWrites:60});
 });
 it("banks through applyResult, next stream does not double a previous split",async()=>{
    const {proc,uuid}=await steeredHandoff({}, {cache_creation_input_tokens:0}, {cache_creation_input_tokens:0});
    proc.stdout.write(startCycle(billed(100,60))+endCycle("end_turn")+result({num_turns:1,user_message_uuid:"previous",usage:billed(100)})+
    line({type:"user",uuid,message:{role:"user",content:"steer"}})+startCycle(billed(50,20))+text("ok")+endCycle("end_turn")+
    result({num_turns:1,user_message_uuid:uuid,usage:billed(50),result:"ok"}));
    await tick();checkCost(doneOf(1).message.usage,150,80);
 });
 it("stream-only failure with held sibling and corrections",async()=>{
    const {old}=await prepare({onResponse:async()=>{}});
    old.stdout.write(receipt("one","ONE")+startCycle(billed(100))+ev({type:"message_delta",usage:{cache_creation_input_tokens:40}})+endCycle("end_turn")+startCycle(billed(50,0)));
    old.stdout.end();await finishOld(old);checkCost(err(1).usage,90,40);
 });
 it("envelope-only isolated turn with exact split",async()=>{
    const proc=await spawnOne();
    proc.stdout.write(result({result:"ok",usage:billed(100,80)}));
    await tick();checkCost(doneOf(0).message.usage,100);
    // No request reported a split: flagged on this answer, not guessed.
    expect(coverage(doneOf(0).message)).toMatchObject({cacheWrite:100,knownLongWrites:0,coveredWrites:0,unclassifiedWrites:100});
 });
 it("mixed modelUsage plus split; ledger",async()=>{
    const proc=await spawnOne();
    proc.stdout.write(startCycle(billed(40,20))+text("ok")+endCycle("end_turn")+result({usage:billed(40,20),modelUsage:{a:{cacheCreationInputTokens:40},b:{cacheCreationInputTokens:60}}}));
    await tick();checkCost(doneOf(0).message.usage,100,20);
    expect(coverage(doneOf(0).message)).toMatchObject({cacheWrite:100,knownLongWrites:20,coveredWrites:40,unclassifiedWrites:60});
 });
 it("no orphan 1h split may take other cycle's known short writes",async()=>{
    const proc=await spawnOne();
    proc.stdout.write(startCycle({cache_creation:{ephemeral_1h_input_tokens:25}})+endCycle("end_turn")+startCycle(billed(50,0))+text("ok")+endCycle("end_turn"));
    proc.stdout.end();await finishOld(proc);
    const m=err(0);
    // pi-tether-core 0.1.5: unknown writes keep a priced lower bound, flagged partial.
    expect(m.usage).toMatchObject({cacheWrite:null,cost:{cacheWrite:null,partial:true}});
    expect(m.usage.cost.total).toBeGreaterThan(0);
    expect(m.usage.transport.reason).toMatch(/list price is partial \(lower bound\): missing counters or rates for .*cacheWrite/);
    expect(m.usage.cacheWrite1h).toBeUndefined();
    expect(coverage(m)).toMatchObject({
      coveredWrites:50,knownLongWrites:0,splitWithoutWriteTotal:1,unattributedLongWrites:25,
    });
 });
 it("unknown 1h stays null in the normalized reconciliation",async()=>{
    const proc=await spawnOne();
    proc.stdout.write(result({result:"ok",usage:billed(100,80)}));
    await tick();
    const u=doneOf(0).message.usage;
    expect(u.cacheWrite1h).toBeUndefined();
    expect(u.transport.reconciliation.cacheWrite1h).toBeNull();
 });
 it("an unattributable split leaves a reconciled write total's 1h unknown, not 0",async()=>{
    const proc=await spawnOne();
    proc.stdout.write(startCycle({input_tokens:1,cache_creation:{ephemeral_1h_input_tokens:25}})+text("ok")+endCycle("end_turn")+
      result({result:"ok",usage:{input_tokens:1,output_tokens:5,cache_read_input_tokens:0,cache_creation_input_tokens:50}}));
    await tick();
    const m=doneOf(0).message;
    expect(m.usage.cacheWrite).toBe(50);
    expect(m.usage.cacheWrite1h).toBeUndefined();
    expect(m.usage.transport.reconciliation.cacheWrite1h).toBeNull();
    expect(coverage(m)).toMatchObject({cacheWrite:50,splitWithoutWriteTotal:1,unattributedLongWrites:25});
 });
 it("covered writes are flagged when the answer's write total is unknown",async()=>{
    const proc=await spawnOne();
    proc.stdout.write(startCycle(billed(50,10))+endCycle("end_turn")+startCycle({input_tokens:1})+text("ok")+endCycle("end_turn"));
    proc.stdout.end();await finishOld(proc);
    const m=err(0);
    // pi-tether-core 0.1.5: unknown writes keep a priced lower bound, flagged partial.
    expect(m.usage).toMatchObject({cacheWrite:null,cost:{cacheWrite:null,partial:true}});
    expect(m.usage.cost.total).toBeGreaterThan(0);
    expect(m.usage.transport.reason).toMatch(/list price is partial \(lower bound\): missing counters or rates for .*cacheWrite/);
    expect(coverage(m)).toMatchObject({cacheWrite:null,coveredWrites:50,unclassifiedWrites:null,splitWithoutWriteTotal:0});
 });
 it("the answer's 1h never exceeds a lower reconciled write total",()=>{
    // At the provider boundary maxUsage preserves observed writes. Exercise
    // the bridge's defensive cap directly with a lower terminal total.
    const bridge=createEventBridge({push:()=>{}},model);
    bridge.handleEvent({type:"message_start",message:{usage:billed(100)}});
    expect(bridge.getOutput().usage).toMatchObject({cacheWrite:100,cacheWrite1h:100});
    bridge.applyResult({type:"result",subtype:"success",usage:{cache_creation_input_tokens:40}});
    expect(bridge.getOutput().usage).toMatchObject({cacheWrite:40,cacheWrite1h:40});
 });
 const exhausted=()=>line({type:"rate_limit_event",rate_limit_info:{status:"rejected",resetsAt:Math.floor(Date.now()/1000)+1000,rateLimitType:"seven_day"}});
 const quota=(u:any)=>exhausted()+startCycle(u)+endCycle("end_turn",0)+result({is_error:true,subtype:"error_during_execution",errors:["quota"],usage:u});
 it("streamed zero only on failed account is still known",async()=>{
    vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default,b");vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","1");
    const proc=await spawnOne();proc.stdout.write(quota(billed(30,0))); await tick();
    procAt(1).stdout.write(startCycle({input_tokens:2,cache_creation_input_tokens:0})+text("ok")+endCycle("end_turn")+result());await tick();
    checkCost(doneOf(0).message.usage,30,0);
 });
 it("two failed accounts then handoff and continuation bill once",async()=>{
    vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default,b,c");vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","1");
    const first=await spawnOne();first.stdout.write(quota(billed(30,20)));await tick();
    procAt(1).stdout.write(quota(billed(50,10)));await tick();
    const proc=procAt(2);
    proc.stdout.write(startCycle({input_tokens:3,...billed(70,50)})+handoffToolUse("new","mcp__custom-tools__x",{})+endCycle("tool_use"));
    await tick();checkCost(doneOf(0).message.usage,150,80);
    dispatchHandoffCall(cliIdOf(2),{toolUseId:"new",name:"x",arguments:{},respond:()=>{}});
    streamViaCli(model,{messages:[{role:"user",content:"go"},doneOf(0).message,{role:"toolResult",toolCallId:"new",toolName:"x",content:[{type:"text",text:"X"}]}]},opts("new") as any);
    await tick();expect(spawn).toHaveBeenCalledTimes(3);
    proc.stdout.write(startCycle(billed(50,35))+text("done")+endCycle("end_turn")+result({usage:billed(120,85)}));
    await tick();checkCost(doneOf(1).message.usage,50,35);
 });
 it("split without total on success must not convert known short writes from failed account",async()=>{
    vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default,b");vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","1");
    const proc=await spawnOne();proc.stdout.write(quota(billed(30,0))); await tick();
    procAt(1).stdout.write(startCycle({cache_creation:{ephemeral_1h_input_tokens:25}})+text("ok")+endCycle("end_turn")+result());await tick();
    const m=doneOf(0).message;
    // pi-tether-core 0.1.5: unknown writes keep a priced lower bound, flagged partial.
    expect(m.usage).toMatchObject({cacheWrite:null,cost:{cacheWrite:null,partial:true}});
    expect(m.usage.cost.total).toBeGreaterThan(0);
    expect(m.usage.transport.reason).toMatch(/list price is partial \(lower bound\): missing counters or rates for .*cacheWrite/);
    expect(m.usage.cacheWrite1h).toBeUndefined();
    expect(coverage(m)).toMatchObject({
      coveredWrites:30,knownLongWrites:0,splitWithoutWriteTotal:1,unattributedLongWrites:25,
    });
 });
 it("all rejected accounts carry on failure",async()=>{
    vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default,b");vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","1");
    const proc=await spawnOne();proc.stdout.write(quota(billed(30,20))); await tick();
    procAt(1).stdout.write(quota(billed(50,10)));await tick();
    checkCost(err(0).usage,80,30);
 });
 it("close same stack as lifecycle settlement must not forget B",async()=>{
    const {old}=await prepare();old.stdout.write(receipt("one","ONE"));
    const p=retireAllCliProcesses();old.emit("close",1);await tick();await p;
    const r=await rows();
    expect(r.find(i=>i.type==="handoff_unconfirmed")?.unconfirmedToolUseIds).toEqual(["two"]);
 });
 it("confirmed plus close same stack with hooks should not claim a missing echo",async()=>{
    const {old}=await prepare({onResponse:async()=>{},onProviderStreamEvent:async()=>{}});
    old.stdout.write(receipt("one","ONE")+receipt("two","TWO")+startCycle(billed(50,0))+text("already answered")+endCycle("end_turn")+result());
    old.emit("close", 0);await tick();
    expect(spawn).toHaveBeenCalledTimes(1);expect(err(1)?.errorMessage).toContain("exited after confirming every handed-off tool result");
 });
 it("confirmed but interrupted observer sees close, no claim of missing echo",async()=>{
    let unblock:any;
    const ready=new Promise<void>(r=>unblock=r);
    const ctx={messages:[{role:"user",content:"go"}]};
    streamViaCli(model,ctx,opts("drain") as any);await tick();
    const old=procAt(0);
    old.stdout.write(startCycle({input_tokens:1})+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use"));await tick();
    dispatchHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:()=>{}});
    const observer=vi.fn(()=>ready);
    streamViaCli(model,{messages:[...ctx.messages,doneOf(0).message,{role:"toolResult",toolCallId:"t",toolName:"x",content:[{type:"text",text:"X"}]},{role:"user",content:"QUEUED"}]},opts("drain",{onResponse:async()=>{},onProviderStreamEvent:observer}) as any);
    await tick();old.stdout.write(result({result:"old answer"}));await tick();
    expect(observer).toHaveBeenCalledTimes(1);old.emit("close",0);unblock();await tick();
    expect(spawn).toHaveBeenCalledTimes(1);expect(err(1)?.errorMessage).toContain("exited after confirming every handed-off tool result");
 });
 it("host retry classifier must not reinterpret a deleted run directory as a transient provider status",async({onTestFinished})=>{
    const warn=vi.spyOn(console,"warn").mockImplementation(()=>{});onTestFinished(()=>warn.mockRestore());
    const {runtimeDir,cleanupRuntimeDir}=await import("../src/runtime-dir");
    const {renameSync}=await import("node:fs");
    cleanupRuntimeDir();
    const base=mkdtempSync(join(tmpdir(),"job-503-"));
    vi.stubEnv("TMPDIR",base);
    const dir=runtimeDir();
    try {
      const {old}=await prepare();
      renameSync(dir,dir+".moved");
      old.stdout.write(receipt("one","ONE")+result());
      await finishOld(old);
      const error=err(1);
      // The path (here containing 503) stays out of the classifier input.
      expect(error.errorMessage).not.toContain(dir);
      expect(error.errorMessage).toContain("runtime directory is missing or no longer accessible");
      expect(spawn).toHaveBeenCalledTimes(1);expect(isRetryableAssistantError(error)).toBe(false);
      expect(warn.mock.calls.flat().join("\n")).toContain(`runtime directory ${dir} is missing`);
    } finally {cleanupRuntimeDir();rmSync(base,{recursive:true,force:true})}
 });
 it("one wrong-name call while both wait shows both unresolved IDs",async()=>{
    const {old}=await prepare({},true);
    dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"one",name:"wrong",arguments:{},respond:()=>{}});
    await finishOld(old);
    expect((await rows()).find(i=>i.reason==="name_mismatch")?.unconfirmedToolUseIds).toEqual(["one","two"]);
 });
});
