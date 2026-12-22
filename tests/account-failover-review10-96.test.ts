// Round-10 merge-gate probes, kept as regressions.
// A stopped turn whose process another request took accounts every buffered
// frame before that request attaches; the steer-baseline reproduction gives 50 = 60 - 10.
/**
 * Pi-owned continuity: a warm CLI process survives proxied handoffs and turns.
 * Pi supplies the complete prompt and owns history; cold replacements replay it
 * without native Claude context, saved prompts, or on-disk transcript resumes.
 */
import "./cli-path-fixture";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  constants as _fsConstants,
  mkdtempSync,
  rmSync,
  readFileSync,
} from "node:fs";
import * as _fsPromises from "node:fs/promises";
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
import { streamViaCli } from "../src/provider";
import {
  resetCliProcessesForTests,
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

const _ourAssistant = (content: any) => ({
  role: "assistant",
  content,
  provider: "pi-claude-tether",
  api: "pi-claude-tether",
});

const line = (o: any) => JSON.stringify(o) + "\n";
const ev = (event: any) => line({ type: "stream_event", event });
const startCycle = (usage: any) =>
  ev({ type: "message_start", message: { usage } });
const _text = (t: string) =>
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
const _malformedToolUse = (id: string, index = 0) =>
  rawHandoffToolUse(
    id,
    "mcp__custom-tools__structured_output",
    '{"value":{"findings":[],"verified":[]}}}',
    index,
  );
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

    async function _prepare(extra: any = {}) {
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
    const _receipt = (id: string, body: string) =>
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
 async function _finishOld(old:any) {
   await tick();
   old.emit("close", 0);
   await tick();
 }
 const _rows = async () => {
    await flushRequestLedger();
    const { packageLedgerDir } = await import("../src/data-dir");
    const data=readFileSync(join(packageLedgerDir(), "retire.log"), "utf8").trim().split("\n").map(l=>JSON.parse(l));
    console.log("diagnostics",JSON.stringify(data.filter(r=>["handoff_unconfirmed","runtime_dir_removed","handoff_call_refused","user_frame_while_unconfirmed"].includes(r.type)).map(({type,trigger,reason,unconfirmedToolUseIds,heldFrames,processAlive,runtimeDirRemoved})=>({type,trigger,reason,unconfirmedToolUseIds,heldFrames,processAlive,runtimeDirRemoved}))));
    return data;
 };
 const billed=(n:number,s=n)=>({ cache_creation_input_tokens:n, cache_creation:{ephemeral_1h_input_tokens:s} });
 it("audit steer, second tool, then result only",async()=>{
    const {proc,uuid,next}=await steeredHandoff({},billed(100),billed(100));
    proc.stdout.write(line({type:"user",uuid,message:{role:"user",content:"steer"}})+startCycle(billed(10))+handoffToolUse("new","mcp__custom-tools__x",{})+endCycle("tool_use"));
    await tick();
    expect(doneOf(1).message.usage).toMatchObject({cacheWrite:10,cacheWrite1h:10});
    dispatchHandoffCall(cliIdOf(0),{toolUseId:"new",name:"x",arguments:{},respond:()=>{}});
    streamViaCli(model,{messages:[...next.messages,doneOf(1).message,{role:"toolResult",toolCallId:"new",toolName:"x",content:[{type:"text",text:"X"}]}]},opts("steered") as any);
    await tick();
    expect(spawn).toHaveBeenCalledTimes(1);
    proc.stdout.write(result({usage:billed(60),result:"done"}));
    await tick();
    console.log("steer-baseline",JSON.stringify(doneOf(2).message.usage));
    expect(doneOf(2).message.usage).toMatchObject({cacheWrite:50});
 });
});