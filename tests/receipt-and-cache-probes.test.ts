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
  calculateCost: vi.fn(),
}));

import spawn from "cross-spawn";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { streamViaCli } from "../src/provider";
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

/** Named directory loss: fixed, non-retryable text; the path only in a notice. */
function expectNamedDirectoryLoss(error: any, dir: string, notices: string) {
  expect(error.errorMessage).toContain("runtime directory is missing or no longer accessible");
  expect(error.errorMessage).not.toContain(dir);
  expect(isRetryableAssistantError(error)).toBe(false);
  expect(notices).toContain(`runtime directory ${dir} is missing`);
}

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

    async function prepare(extra: any = {}) {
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
      for (const [id, name] of [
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
 it("audit overage must fail before replay",async()=>{
    vi.stubEnv("PI_CLAUDE_TETHER_ALLOW_USAGE_CREDITS","0");
    const {old}=await prepare();
    old.stdout.write(line({type:"rate_limit_event",rate_limit_info:{isUsingOverage:true}})+result());
    await finishOld(old);
    expect(spawn).toHaveBeenCalledTimes(1);
 });
 it("audit late corrupt echo in same chunk",async()=>{
    const {old}=await prepare();
    old.stdout.write(receipt("one","ONE")+result()+receipt("two","CORRUPT"));
    await finishOld(old);
    expect(spawn).toHaveBeenCalledTimes(1);
 });
 it("audit close with Pi response hooks should log",async()=>{
    const {old}=await prepare({onResponse:async()=>{},onProviderStreamEvent:async()=>{}});
    old.stdout.write(receipt("one","ONE")+startCycle({input_tokens:20}));
    old.stdout.end();
    await finishOld(old);
    expect(spawn).toHaveBeenCalledTimes(1);expect((await rows()).filter(r=>r.type==="handoff_unconfirmed")).toHaveLength(1);
 });
 it("audit confirmed plus close same stack should not reimport",async()=>{
    const {old}=await prepare();
    old.stdout.write(receipt("one","ONE")+receipt("two","TWO")+startCycle({input_tokens:20})+text("already answered")+endCycle("end_turn")+result());
    old.emit("close", 0);
    await tick();
    expect((await rows()).filter(r=>r.type==="handoff_unconfirmed")).toHaveLength(0);
    expect(spawn).toHaveBeenCalledTimes(1);
 });
 it("audit absent first split must not exceed total",async()=>{
    const ctx={messages:[{role:"user",content:"go"}]};
    streamViaCli(model,ctx,opts("split") as any);
    await tick();
    const proc=procAt(0);
    proc.stdout.write(startCycle({cache_creation_input_tokens:1000})+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use"));
    await tick();
    dispatchHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:()=>{}});
    streamViaCli(model,{messages:[...ctx.messages,doneOf(0).message,{role:"toolResult",toolCallId:"t",toolName:"x",content:[{type:"text",text:"X"}]}]},opts("split") as any);
    await tick();
    proc.stdout.write(startCycle(billed(50))+text("ok")+endCycle("end_turn")+result({usage:billed(1050)}));
    await tick();
    expect(doneOf(1).message.usage).toMatchObject({cacheWrite:50,cacheWrite1h:50});
 });
 it("audit unconfirmed first sibling, second result already executed",async()=>{
    const {old}=await prepare();
    old.stdout.write(receipt("two","TWO")+result());
    await finishOld(old);
    expect(spawn).toHaveBeenCalledTimes(1);
 });

 it("audit previously confirmed interrupted turn process_ended without missing receipt",async()=>{
    let unblock:any;
    const ready=new Promise<void>(r=>unblock=r);
    const ctx={messages:[{role:"user",content:"go"}]};
    streamViaCli(model,ctx,opts("drain") as any);
    await tick();
    const old=procAt(0);
    old.stdout.write(startCycle({input_tokens:1})+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use"));
    await tick();
    dispatchHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:()=>{}});
    const observer=vi.fn(()=>ready);
    streamViaCli(model,{messages:[...ctx.messages,doneOf(0).message,{role:"toolResult",toolCallId:"t",toolName:"x",content:[{type:"text",text:"X"}]},{role:"user",content:"QUEUED"}]},opts("drain",{onResponse:async()=>{},onProviderStreamEvent:observer}) as any);
    await tick();
    old.stdout.write(result({result:"old answer"}));
    await tick();
    expect(observer).toHaveBeenCalledTimes(1);
    old.emit("close",0);
    unblock();
    await tick();
    expect((await rows()).filter(r=>r.type==="handoff_unconfirmed")).toHaveLength(0);
    expect(spawn).toHaveBeenCalledTimes(1);
 });
 it("audit missing runtime and pre-delivery echo",async()=>{
    const {runtimeDir}=await import("../src/runtime-dir");
    const {renameSync}=await import("node:fs");
    const onNotice=vi.fn(),ctx={messages:[{role:"user",content:"go"}]};
    streamViaCli(model,ctx,opts("early") as any);
    await tick();
    const old=procAt(0);
    old.stdout.write(startCycle({input_tokens:1})+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use"));
    await tick();
    const dir=runtimeDir();
    renameSync(dir,dir+".moved");
    try {
       old.stdout.write(line({type:"user",message:{role:"user",content:[{type:"tool_result",tool_use_id:"t",is_error:true,content:"pi is not reachable: ENOENT"}]}}));
       streamViaCli(model,{messages:[...ctx.messages,doneOf(0).message,{role:"toolResult",toolCallId:"t",toolName:"x",content:[{type:"text",text:"X"}]}]},opts("early",{onNotice}) as any);
       await tick();
       old.stdout.write(startCycle({input_tokens:20})+endCycle("end_turn")+result());
       await finishOld(old);
       expect(spawn).toHaveBeenCalledTimes(1);
       // Only the directory notice: no recovery or success notice.
       for (const [message] of onNotice.mock.calls) expect(message).toMatch(/runtime directory .* is missing/);
    } finally { renameSync(dir+".moved",dir) }
 });

 it("audit process close without EOF captures unresolved waiter",async()=>{
    const {old}=await prepare();
    old.stdout.write(receipt("one","ONE"));
    old.emit("close",1);
    await tick();
    const rs=(await rows()).filter(r=>r.type==="handoff_unconfirmed");
    expect(rs).toHaveLength(1);
    expect(rs[0].unconfirmedToolUseIds).toEqual(["two"]);
 });
 it("audit lifecycle settlement before close captures unresolved waiter",async()=>{
    const {old}=await prepare();
    old.stdout.write(receipt("one","ONE"));
    const p=retireAllCliProcesses();
    await finishOld(old);await p;
    const rs=(await rows()).filter(r=>r.type==="handoff_unconfirmed");
    expect(rs).toHaveLength(1);
    expect(rs[0].unconfirmedToolUseIds).toEqual(["two"]);
 });
 it("audit metadata and separate normal echoes",async()=>{
    const {old}=await prepare();
    old.stdout.write(receipt("one","ONE")); await tick();
    old.stdout.write(receipt("two","TWO")); await tick();
    old.stdout.write(startCycle({input_tokens:2})+text("fine")+endCycle("end_turn")+result());
    await tick();
    expect(doneOf(1).message.content[0].text).toBe("fine");
    expect((await rows()).filter(r=>r.type.includes("unconfirmed"))).toEqual([]);
 });
 it("audit metadata, one terminal row, no arguments or bodies",async()=>{
    const {old}=await prepare();
    const args={private:"MARKER-ARG"};
    old.stdout.write(receipt("one","ONE")+startCycle({input_tokens:2})+handoffToolUse("t","mcp__custom-tools__x",args)+endCycle("tool_use"));
    dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:args,respond:()=>{}});
    old.stdout.write(receipt("t","MARKER-ERROR")+result({result:"MARKER-RESULT"}));
    await finishOld(old);
    const rs=await rows();
    for(const t of ["handoff_unconfirmed","user_frame_while_unconfirmed","handoff_call_refused"]) expect(rs.filter(r=>r.type===t)).toHaveLength(1);
    expect(JSON.stringify(rs)).not.toContain("MARKER-");
    expect(rs.find(r=>r.type==="handoff_unconfirmed")).toMatchObject({unconfirmedToolUseIds:["two"],heldToolUseIds:["t"]});
 });
 it("audit untagged refusal still records waiters",async()=>{
    const {old}=await prepare();
    old.stdout.write(receipt("one","ONE"));
    dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"",name:"x",arguments:{},respond:()=>{}});
    old.stdout.write(result());await finishOld(old);
    expect((await rows()).find(r=>r.type==="handoff_call_refused")).toMatchObject({unconfirmedToolUseIds:["two"]});
 });
 it("audit mismatch after runtime disappears",async({onTestFinished})=>{
    const warn=vi.spyOn(console,"warn").mockImplementation(()=>{});onTestFinished(()=>warn.mockRestore());
    const {old}=await prepare();
    const {runtimeDir}=await import("../src/runtime-dir");
    const {renameSync}=await import("node:fs");
    const dir=runtimeDir();
    renameSync(dir,dir+".moved");
    try {
      old.stdout.write(receipt("one","wrong"));
      await finishOld(old);
      const rs=(await rows()).filter(r=>r.type==="runtime_dir_removed");
      expect(rs).toHaveLength(1);
      expectNamedDirectoryLoss(MockStream.mock.instances[1]._events.find((e:any)=>e.type==="error").error,dir,warn.mock.calls.flat().join("\n"));
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {renameSync(dir+".moved",dir)}
 });
 it("audit split omitted in earlier episode, explicit short writes in last",async()=>{
    const ctx={messages:[{role:"user",content:"go"}]};
    streamViaCli(model,ctx,opts("split") as any);
    await tick();
    const proc=procAt(0);
    proc.stdout.write(startCycle({cache_creation_input_tokens:1000})+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use"));
    await tick();
    dispatchHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:()=>{}});
    streamViaCli(model,{messages:[...ctx.messages,doneOf(0).message,{role:"toolResult",toolCallId:"t",toolName:"x",content:[{type:"text",text:"X"}]}]},opts("split") as any);
    await tick();
    proc.stdout.write(startCycle(billed(50,0))+text("ok")+endCycle("end_turn")+result({usage:billed(1050,1000)}));
    await tick();
    expect(doneOf(1).message.usage).toMatchObject({cacheWrite:50,cacheWrite1h:0});
 });
 it("audit partial delta revises total but not split",async()=>{
    streamViaCli(model,{messages:[{role:"user",content:"go"}]},opts("short") as any);
    await tick();
    procAt(0).stdout.write(startCycle(billed(100))+text("ok")+ev({type:"message_delta",delta:{stop_reason:"end_turn"},usage:{cache_creation_input_tokens:50}})+ev({type:"message_stop"})+result({usage:billed(50)}));
    await tick();
    expect(doneOf(0).message.usage).toMatchObject({cacheWrite:50,cacheWrite1h:50});
 });
 it("audit never allocated and cleaned dir",async()=>{
    const {runtimeDir,removedRuntimeDir,cleanupRuntimeDir}=await import("../src/runtime-dir");
    cleanupRuntimeDir();
    expect(removedRuntimeDir()).toBeUndefined();
    runtimeDir();
    expect(removedRuntimeDir()).toBeUndefined();
    cleanupRuntimeDir();
    expect(removedRuntimeDir()).toBeUndefined();
 });
 it("audit removed runtime + hooked EOF names the missing directory outside the error text",async({onTestFinished})=>{
    const warn=vi.spyOn(console,"warn").mockImplementation(()=>{});onTestFinished(()=>warn.mockRestore());
    const {old}=await prepare({onResponse:async()=>{},onProviderStreamEvent:async()=>{}});
    const {runtimeDir}=await import("../src/runtime-dir");
    const {renameSync}=await import("node:fs");
    const dir=runtimeDir();
    renameSync(dir,dir+".moved");
    try {
       old.stdout.write(receipt("one","ONE")+startCycle({input_tokens:20}));
       old.stdout.end();
       await finishOld(old);
       const e=MockStream.mock.instances[1]._events.find((e:any)=>e.type==="error");
       expectNamedDirectoryLoss(e.error,dir,warn.mock.calls.flat().join("\n"));
    } finally {renameSync(dir+".moved",dir)}
 });
 it("streams the 1h split only from requests; a result envelope's turn-wide split is never attributed",async()=>{
    const {proc,uuid}=await steeredHandoff({},{cache_creation_input_tokens:100},billed(100));
    proc.stdout.write(startCycle(billed(50,0))+text("ok")+endCycle("end_turn")+result({num_turns:1,user_message_uuid:uuid,usage:billed(150,100),result:"ok"}));
    await tick();
    const u=doneOf(1).message.usage;
    expect(u.cacheWrite1h??0).toBeLessThanOrEqual(u.cacheWrite);
    expect(u.cacheWrite1h??0).toBe(0);
 });
 it("carries a failed attempt's streamed 1h writes across account failover once",async()=>{
    vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default,b");
    vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","1");
    const ctx={messages:[{role:"user",content:"go"}]};
    streamViaCli(model,ctx,opts("accounts-streamed") as any); await tick();
    procAt(0).stdout.write(line({type:"rate_limit_event",rate_limit_info:{status:"rejected",resetsAt:Math.floor(Date.now()/1000)+1000,rateLimitType:"seven_day"}})+startCycle({input_tokens:2,...billed(30,20)})+ev({type:"message_delta",delta:{stop_reason:"end_turn"},usage:{output_tokens:0}})+ev({type:"message_stop"})+result({is_error:true,subtype:"error_during_execution",errors:["quota"],usage:{input_tokens:2,...billed(30,20)}}));
    await tick();
    expect(spawn).toHaveBeenCalledTimes(2);
    const proc=procAt(1);
    proc.stdout.write(startCycle({input_tokens:3,...billed(70,50)})+text("ok")+endCycle("end_turn")+result());
    await tick();
    expect(doneOf(0).message.usage).toMatchObject({cacheWrite:100,cacheWrite1h:70});
 });

});
