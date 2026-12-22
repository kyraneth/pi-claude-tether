// Option B: a quota rejection after a
// tool exchange never moves the turn; every rejection marks its own account
// and is recorded exactly once. Harness from the earlier review probes.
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

// Count the provider's marks; the real implementation still writes them.
vi.mock("../src/accounts", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, markAccountExhausted: vi.fn(actual.markAccountExhausted) };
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
import { resetCliProcessesForTests } from "../src/cli-process";
import { accountConfigDir, isAccountExhausted, markAccountExhausted } from "../src/accounts";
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
 beforeEach(()=>vi.stubEnv('XDG_STATE_HOME',stateDir));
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
 const agent=new Agent({initialState:{model},streamFn:(m,c,o)=>streamViaCli(m,c,opts("fo",{onNotice,signal:o?.signal,onResponse:async()=>{},onProviderStreamEvent:async()=>{}}))});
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
const ledgerRows=async()=>rows();
const quotaRows=async()=>(await rows()).filter((r:any)=>r.type==="account_quota_rejected");


const ordinary=zeroOutputRejection(totals(30));
const echo=receipt("t","X");
const init=line({type:"system",subtype:"init"});
beforeEach(()=>{active=""});
const q=(rs:any[])=>rs.map((r:any)=>[r.account,r.trigger,r.failover,r.destination,r.notAppliedReason]);
const EXCHANGE="Account failover did not apply: the limit was reached during a tool exchange, so this turn was not moved.";
const CONTINUE='The tool result is in Pi history; send "continue" to resume.';
const finish=(p:any,u:any=totals(50))=>p.stdout.write(init+startCycle(u)+text("ok")+endCycle("end_turn")+result({usage:u}));

// ---- 1-2: after a tool exchange, never move; mark once, record once, say continue ----
for(const [name,after,before=""] of [
 ["confirmed exchange",echo+rejected()+quotaResult({...totals(40),output_tokens:5})],
 ["notice with the tool stop, error after the echo",echo+quotaResult(totals(30))],
 ["receipt mismatch, then the rejection",receipt("t","WRONG")+ordinary],
 ["rejection repeated without a reset",echo+rejected()+rejected(null)+quotaResult(totals(30))],
])it(`${name}: no move, one mark, one record`,async()=>{
 enable();active=name.startsWith("notice")?"same_chunk_notice":name;
 const run=await toolLoop(async p=>{vi.mocked(markAccountExhausted).mockClear();p.stdout.write(after);await tick()},before);
 const raw=await run.settle();const last=raw.at(-1);
 expect((spawn as any).mock.calls).toHaveLength(1);
 expect(run.tool.execute).toHaveBeenCalledTimes(1);
 expect(isRetryableAssistantError(last)).toBe(false);
 expect(run.autoRetry()).toBe(false);
 expect(isAccountExhausted("default")).toBe(true);
 expect(isAccountExhausted("b")).toBe(false);
 const rows=await quotaRows();
 expect(rows).toHaveLength(1);
 expect(rows[0]).toMatchObject({account:"default",failover:"not_applied",destination:null,resetsAt:expect.any(Number)});
 // One mark, on the rejecting process's account.
 expect(vi.mocked(markAccountExhausted).mock.calls.map(c=>c[0])).toEqual(["default"]);
 if(name.startsWith("receipt")){
   // The mismatch ended the Pi request before the rejection arrived: the
   // retired process settles it, outside any episode.
   expect(last.errorMessage).toContain("unverified tool-result receipt");
   expect(rows[0]).toMatchObject({trigger:"after_retirement",notAppliedReason:"no Pi request was attached when it ended"});
 }else{
   // The row joins the episode whose terminal settled it.
   const starts=(await ledgerRows()).filter((r:any)=>r.type==="episode_start");
   expect(rows[0]).toMatchObject({trigger:"result",episodeId:starts.at(-1).episodeId});
   expect(last.errorMessage).toContain(EXCHANGE);
   expect(last.errorMessage).toContain(`The next turn starts on account b. ${CONTINUE}`);
 }
});

it("the next message after a refused move starts on the ready account from Pi history, tool not rerun",async()=>{
 enable();active="next";
 const run=await toolLoop(async p=>{p.stdout.write(echo+rejected()+quotaResult({...totals(40),output_tokens:5}));await tick()});
 await run.settle();
 const next=run.session.prompt("continue");await tick();
 expect((spawn as any).mock.calls).toHaveLength(2);
 expect(configDirOf(1)).toBe(accountConfigDir("b"));
 expect(written(procAt(1)).join("")).toContain("X");
 await run.answer(1,totals(50),"resumed");await next;
 expect(run.tool.execute).toHaveBeenCalledTimes(1);
 expect(await quotaRows()).toHaveLength(1);
});

it("a rejection whose process exits while Pi runs the tool is recorded once against that process's account",async()=>{
 enable();active="closed_detached";
 const run=await toolLoop(async()=>{await vi.advanceTimersToNextTimerAsync();await tick()},"",false,rejected()+quotaResult({...totals(40),output_tokens:5}));
 const n=(spawn as any).mock.calls.length;
 if(n>1)await run.answer(n-1,totals(50));
 await run.settle();
 expect(isAccountExhausted("default")).toBe(true);
 expect(q(await quotaRows())).toEqual([["default","process_exit","not_applied",null,"no Pi request was attached when it ended"]]);
});

it("the error is worded after the mark: a rejected account is never named for the next turn",async()=>{
 enable();active="worded";
 markAccountExhausted("b",Math.floor(Date.now()/1000)+5000);
 const run=await toolLoop(async p=>{p.stdout.write(echo+rejected()+quotaResult(totals(30)));await tick()});
 const last=(await run.settle()).at(-1);
 expect(last.errorMessage).not.toContain("next turn starts on account default");
 expect(last.errorMessage).toContain("Every declared account is marked exhausted");
 expect(q(await quotaRows())).toEqual([["default","result","not_applied",null,"the limit was reached during a tool exchange, so this turn was not moved"]]);
});

// ---- 3-4: turn start, unchanged from main; the move is recorded when it happens ----
const startTurn=(signal?:AbortSignal,hold?:Promise<void>)=>streamViaCli(model,{messages:[{role:"user",content:"x"}]},opts("non",{signal,onResponse:async()=>{},onProviderStreamEvent:async(e:any)=>{if(hold&&e.frameType==="result")await hold}}) as any);
it("turn start moves once and records moved when the replacement answers, with the source episode",async()=>{
 enable();
 const st=startTurn();await tick();
 procAt(0).stdout.write(init+rejected()+quotaResult(totals(0)));await tick();
 expect((spawn as any).mock.calls).toHaveLength(2);
 expect(await quotaRows()).toEqual([]);
 finish(procAt(1));await tick();
 const m=await st.result();
 expect(m.errorMessage).toBeUndefined();
 const rows=await quotaRows();
 expect(q(rows)).toEqual([["default","result","moved","b",null]]);
 expect(rows[0]).toMatchObject({triggerMode:"spawn",episodeId:expect.any(String)});
 const source=(await ledgerRows()).filter((r:any)=>r.type==="rate_limit"&&r.status==="rejected");
 expect(rows[0].episodeId).toBe(source[0].episodeId);
});
it("a turn-start rejection held by Pi's observer while the child closes is recorded once",async()=>{
 enable();
 let release!:()=>void;const hold=new Promise<void>(r=>release=r);
 const st=startTurn(undefined,hold);await tick();const p=procAt(0);
 p.stdout.write(init+rejected()+quotaResult(totals(0)));await tick();
 p.stdout.end();await tick();p.emit("close",1);await tick();release();await tick();
 if((spawn as any).mock.calls.length>1)finish(procAt(1));
 await tick();await vi.runAllTimersAsync();await st.result();
 // The attached request owned the terminal: its decision is the one record.
 expect((spawn as any).mock.calls).toHaveLength(2);
 expect(q(await quotaRows())).toEqual([["default","result","moved","b",null]]);
});
for(const name of ["mark_preflight","remove_preflight"])it(`a destination made unavailable during preflight (${name}) is not spawned`,async()=>{
 enable();active=name;
 if(name==="remove_preflight")vi.mocked(processManager.verifyContextCli).mockImplementationOnce(async(...args)=>{const v=await origVerify(...args);vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default");return v});
 const st=startTurn();await tick();
 const first=(spawn as any).mock.calls.length;
 procAt(first-1).stdout.write(init+rejected()+quotaResult(totals(0)));await tick();await vi.runAllTimersAsync();
 const m=await st.result();
 expect((spawn as any).mock.calls).toHaveLength(first);
 expect(m.errorMessage).toContain("account b became unavailable before the move could start");
 expect(q(await quotaRows())).toEqual([["default","result","not_applied",null,"account b became unavailable before the move could start"]]);
});
it("a replacement that fails to start, or a request aborted before it starts, records not_applied once",async()=>{
 enable();
 const make=(spawn as any).getMockImplementation();
 const st=startTurn();await tick();
 (spawn as any).mockImplementationOnce((...a:any[])=>{const p=make(...a);p.pid=undefined;queueMicrotask(()=>{p.emit("error",Object.assign(new Error("spawn claude ENOENT"),{code:"ENOENT"}));p.emit("close",-2)});return p});
 procAt(0).stdout.write(init+rejected()+quotaResult(totals(0)));await tick();await vi.runAllTimersAsync();
 await st.result();
 expect(q(await quotaRows())).toEqual([["default","result","not_applied",null,"the replacement Claude Code ended before answering"]]);
});
it("an abort right after the move claims the rejection still records it once",async()=>{
 enable();
 const ac=new AbortController();
 const st=startTurn(ac.signal);await tick();const p=procAt(0);
 p.stdin.end.mockImplementation(()=>ac.abort());
 p.stdout.write(init+rejected()+quotaResult(totals(0)));await tick();await vi.runAllTimersAsync();
 await st.result();
 expect(isAccountExhausted("default")).toBe(true);
 expect(await quotaRows()).toEqual([expect.objectContaining({account:"default",failover:"not_applied"})]);
});
it("every account marked at turn start: the pinned account is still asked",async()=>{
 enable();
 const later=Math.floor(Date.now()/1000)+5000;
 markAccountExhausted("default",later);markAccountExhausted("b",later);
 const st=startTurn();await tick();
 expect(configDirOf(0)).toBe(accountConfigDir("default"));
 procAt(0).stdout.write(init+rejected()+quotaResult(totals(0)));await tick();await vi.runAllTimersAsync();
 const m=await st.result();
 expect((spawn as any).mock.calls).toHaveLength(1);
 expect(m.errorMessage).toMatch(/all 2 Claude accounts exhausted|quota exceeded/);
});

// ---- 5: independent fixes ----
it("an unreadable reset marks nothing, is recorded, and formats without throwing",async()=>{
 enable();
 const st=startTurn();await tick();
 procAt(0).stdout.write(init+rejected(Number.MAX_VALUE)+quotaResult(totals(0)));await tick();await vi.runAllTimersAsync();
 const m=await st.result();
 expect(m.errorMessage).toContain("reset unknown");
 expect(m.errorMessage).not.toContain("Invalid time value");
 expect(isAccountExhausted("default")).toBe(false);
 expect(await quotaRows()).toEqual([expect.objectContaining({account:"default",resetsAt:null,failover:"not_applied"})]);
 markAccountExhausted("b",Number.MAX_VALUE);
 expect(isAccountExhausted("b")).toBe(false);
});
});
