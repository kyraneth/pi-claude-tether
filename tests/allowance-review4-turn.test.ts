// Allowance review round 4, kept as a regression: the real extension and
// failover path with synthetic CLI streams.
import "./cli-path-fixture";
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Same harness as multi-cycle: PassThrough stdout for readline, probes
// auto-complete, stream events captured.
vi.mock("cross-spawn", async () => {
  const { cliProbe } = await import("./cli-probe-fixture");
  return {
    spawn: vi.fn(() => cliProbe("2.1.283 (Claude Code)")),
    default: vi.fn(() => {
      const proc = new EventEmitter();
      const stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      (proc as any).stdin = stdin;
      (proc as any).stdout = stdout;
      (proc as any).stderr = stderr;
      (proc as any).killed = false;
      (proc as any).exitCode = null;
      (proc as any).kill = vi.fn(() => {
        (proc as any).killed = true;
      });
      (proc as any).pid = 99999;
      return proc;
    }),
  };
});

vi.mock("node:child_process", () => ({
  execSync: vi.fn(() => Buffer.from("1.0.0")),
}));

const { MockAssistantMessageEventStream } = vi.hoisted(() => {
  const MockAssistantMessageEventStream: any = vi.fn(function (this: any) {
    const events: any[] = [];
    this.push = vi.fn((event: any) => events.push(event));
    this.end = vi.fn();
    this._events = events;
  });
  return { MockAssistantMessageEventStream };
});

vi.mock("@earendil-works/pi-ai", () => ({
  AssistantMessageEventStream: MockAssistantMessageEventStream,
  createAssistantMessageEventStream: vi.fn(
    () => new MockAssistantMessageEventStream(),
  ),
  calculateCost: vi.fn(),
}));

vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  getBuiltinModels: vi.fn(() => []),
}));

import spawn from "cross-spawn";
import { resetCliProcessesForTests } from "../src/cli-process";
import { flushRequestLedger } from "../src/request-ledger";
import { packageLedgerDir } from "../src/data-dir";
import { accountConfigDir, writeAccounts } from "../src/accounts";
import register from "../index";
vi.mock("@earendil-works/pi-ai/compat",()=>({registerApiProvider:vi.fn()}));
vi.mock("../src/process-manager",async original=>({
  ...(await original<typeof import("../src/process-manager")>()),
  validateCliAuth:vi.fn(),validateCliPresence:vi.fn(),
  cliAuthStatus:async(dir:string)=>({loggedIn:true,email:dir===accountConfigDir("b")?"b@example.invalid":"default@example.invalid"})
}));

const model = {
  id: "claude-haiku-4-5",
  name: "Claude Haiku 4.5",
  api: "pi-claude-tether",
  provider: "pi-claude-tether",
  reasoning: true,
  input: "text",
  cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  contextWindow: 200000,
  maxTokens: 8192,
} as any;

const FUTURE_RESETSAT = 1893456000; // 2030-01-01T00:00:00Z, fixed test data
const WEEKLY_LIMIT_TEXT =
  "You've hit your weekly limit · resets Jan 1, 12am (Europe/Paris)";

let stateDir: string;
const childProcs = () => (spawn as any).mock.results.map((r: any) => r.value);
const spawnEnv = (index: number) =>
  (spawn as any).mock.calls[index]?.[2]?.env ?? {};

async function writeLine(proc: any, frame: unknown): Promise<void> {
  proc.stdout.write(JSON.stringify(frame) + "\n");
  await vi.advanceTimersByTimeAsync(0);
}

const rejectedEvent = (resetsAt: number) => ({
  type: "rate_limit_event",
  rate_limit_info: {
    status: "rejected",
    resetsAt,
    rateLimitType: "seven_day",
  },
});

const resultError = (
  text: string,
  usage = { input_tokens: 0, output_tokens: 0 },
) => ({
  type: "result",
  subtype: "error_during_execution",
  is_error: true,
  errors: [text],
  usage,
});

const resultSuccess = (text: string) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: text,
  usage: { input_tokens: 5, output_tokens: 3 },
});

async function initProc(proc: any): Promise<void> {
  // A fresh CLI acknowledges initialization; a warm one already did on an
  // earlier turn. Without this, pi's response hook holds every frame back.
  await writeLine(proc, {
    type: "system",
    subtype: "init",
    session_id: "test",
  });
}

async function textAnswer(proc: any, text: string): Promise<void> {
  await initProc(proc);
  const usage = {
    input_tokens: 5,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  for (const frame of [
    {
      type: "stream_event",
      event: {
        type: "message_start",
        message: { id: "msg-1", role: "assistant", model: "m", usage },
      },
    },
    {
      type: "stream_event",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
    },
    {
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      },
    },
    { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
    {
      type: "stream_event",
      event: {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 3 },
      },
    },
    { type: "stream_event", event: { type: "message_stop" } },
  ]) {
    await writeLine(proc, frame);
  }
  await writeLine(proc, resultSuccess(text));
}

function streamEvents(): any[] {
  return MockAssistantMessageEventStream.mock.instances[0]._events;
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "pcc-failover-"));
  resetCliProcessesForTests();
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.stubEnv("PI_CLAUDE_TETHER_STATE_DIR", stateDir);
  vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS", "default,b");
  vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNT", "");
  vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER", "");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(stateDir, { recursive: true, force: true });
});

// Adapted from tests/account-failover.test.ts: route through the actual extension too.
for(const removed of [false,true]){
 it("the serving account's push is journaled even if its declaration is removed mid-turn ("+removed+")",async()=>{
  vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","");
  vi.stubEnv("PI_CLAUDE_TETHER_FAILOVER","1");
  writeAccounts({accounts:[{name:"default"},{name:"b"}]});
  const lifecycle=new EventEmitter(),events=new EventEmitter(), branch:any[]=[];
  let stream:any, tool:any;
  const pi:any={
    on:lifecycle.on.bind(lifecycle),
    events:{emit:events.emit.bind(events),on:(k:string,h:any)=>{events.on(k,h);return ()=>events.off(k,h)}},
    registerTool:(t:any)=>{if(t.name==="provider_allowance")tool=t},registerCommand:vi.fn(),
    registerProvider:(_:any,p:any)=>{stream=p.streamSimple},
    appendEntry:(customType:string,data:unknown)=>branch.push({id:"e"+branch.length, type:"custom", customType,data})
  };
  register(pi);
  const ctx={sessionManager:{
    getSessionFile:()=>"stub.jsonl",getSessionId:()=>"test",getBranch:()=>branch,
    getLeafId:()=>branch.at(-1)?.id??null,getEntries:()=>branch,
  }};
  for(const handler of lifecycle.listeners("session_start"))await handler({type:"session_start"},ctx);
  const targets=["default","b"].map(selector=>({provider:model.provider,selector}));
  await tool.execute("resolve",{targets});
  stream(model,{messages:[{role:"user",content:"hello"}]},{onResponse:async()=>{}});
  await vi.advanceTimersByTimeAsync(0);
  expect(spawnEnv(0).CLAUDE_CONFIG_DIR).toBe(accountConfigDir("default"));
  const first=childProcs()[0];
  await initProc(first);
  await writeLine(first,rejectedEvent(FUTURE_RESETSAT));
  await writeLine(first,resultError(WEEKLY_LIMIT_TEXT));
  await vi.advanceTimersByTimeAsync(10);
  expect(childProcs()).toHaveLength(2);
  expect(spawnEnv(1).CLAUDE_CONFIG_DIR).toBe(accountConfigDir("b"));
  const second=childProcs()[1];
  if(removed)writeAccounts({accounts:[{name:"default"}]});
  await writeLine(second,{type:"rate_limit_event",rate_limit_info:{status:"allowed",rateLimitType:"five_hour",utilization:0.72,surpassedThreshold:0.5}});
  await textAnswer(second,"B-ANSWER");
  await vi.advanceTimersByTimeAsync(10);
  expect(streamEvents().filter(e=>e.type==="done")).toHaveLength(1);
  await flushRequestLedger();
  const ledger=readFileSync(join(packageLedgerDir(),"retire.log"),"utf8").trim().split("\n").map(line=>JSON.parse(line)).filter(r=>r.type==="rate_limit");
  expect(ledger.slice(-2).map(r=>[r.windowType,r.utilization])).toEqual([["seven_day",null],["five_hour",0.72]]);
  const rows=branch.filter(r=>r.data.event==="pi.provider.quota").map(r=>r.data.data);
  expect(rows.map(q=>[q.lane.selector,q.windows.rows[0].key])).toEqual([["default","seven_day"],["b","five_hour"]]);
  expect(branch.filter(r=>r.data.event==="tether.allowance_detail")).toHaveLength(1);
  if(!removed){
    const view=await tool.execute("read",{targets});
    expect(view.details.results.map((r:any)=>[r.target.selector,r.sources.flatMap((s:any)=>s.windows.map((w:any)=>[w.key,w.state]))])).toEqual([["default",[["seven_day","unbound"]]],["b",[["five_hour","unbound"]]]]);
  }
 });
}
