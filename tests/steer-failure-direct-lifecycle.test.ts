/* eslint-disable @typescript-eslint/no-unused-vars -- the shared review fixture carries handoff helpers this lifecycle file does not use */
import {spawn as localSpawn} from "node:child_process";
import {once} from "node:events";
// Steer-failure review round 6, kept as regressions: a refused write ends the
// process without deciding the turn; receipts, steer confirmation and the
// result already in the pipe still settle it. Fixture pieces from
// account-failover-review6.test.ts.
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
import { RequestLedger, flushRequestLedger } from "../src/request-ledger";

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


const {CliProcess}=await import("../src/cli-process");
const local=await import("@earendil-works/pi-ai/compat");
const terms=(sp:any)=>sp.mock.calls.map(([e]:any[])=>e.type).filter((t:string)=>t==="error"||t==="done");
const init=line({type:"system",subtype:"init"});
const msg={role:"user",content:"fixture"};
const done=init+startCycle({input_tokens:7})+text("first")+endCycle("end_turn",9)+result({usage:{input_tokens:7,output_tokens:9},result:"first"});
const fail=()=>Error("write EPIPE");
for(const fake of [true,false])for(const kind of ["warm","warm-abort","idle","retiring"]){
it("actual direct process "+kind+" fake="+fake,async()=>{
  if(fake)vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date"]});
  const tick=()=>fake?vi.advanceTimersByTimeAsync(0):new Promise(resolve=>setImmediate(resolve));
  const order:string[]=[];
  const attach=vi.spyOn(CliProcess.prototype,"attach");
  vi.mocked(spawn).mockImplementationOnce(()=>{
      const fixture=String.raw`
import os,sys,json,signal
commands=os.fdopen(3)
assert json.loads(sys.stdin.readline())['type']=='user'
os.close(0)
os.write(1,json.loads(commands.readline()).encode())
if sys.argv[1]=="idle":
    commands.readline()
    print(json.dumps({'type':'control_request','request_id':'c','request':{'subtype':'can_use_tool','tool_name':'Read','input':{}}}),flush=True)
signal.pause()
`;
      return localSpawn("python3",["-c",fixture,kind],{stdio:["pipe","pipe","pipe","pipe"]});
  });
  const ac=new AbortController();
  const options=opts("pipe",{onProviderStreamEvent:async()=>{},onResponse:async()=>{}});
  const firstStream=streamViaCli(model,{messages:[msg]},options);
  const firstPush=vi.spyOn(firstStream,"push");
  await tick();
  const p=procAt(0),cli=attach.mock.contexts[0] as any;
  const closed=once(p,"close"),ioError=once(p.stdin,"error");
  const origin=Date.now();
  const log=(msg:string)=>order.push(msg+" "+(Date.now()-origin));
  p.stdin.on("error",(e:any)=>log(e.code));
  p.stdout.on("end",()=>log("EOF")); p.on("exit",()=>log("exit"));p.on("close",()=>log("close"));
  const end=vi.spyOn(p.stdin,"end"),kill=vi.spyOn(p,"kill");
  let push=firstPush, stream=firstStream;
  try{
    if(kind==="retiring"){
      const data=once(p.stdout,"data");
      p.stdio[3].write(line(init+startCycle({input_tokens:7})));
      await data;await tick();
      void cli.retire(["test"]); // retirement's interrupt itself fails
    }else{
      p.stdio[3].write(line(done));
      const first=await firstStream.result();await tick();
      expect(cli.attached).toBe(false);expect(cli.retired).toBe(false);expect(terms(firstPush)).toEqual(["done"]);
      if(kind==="idle")p.stdio[3].write("go\n");
      else{
        stream=streamViaCli(model,{messages:[msg,first,{role:"user",content:"again"}]},{...options,signal:ac.signal});
        push=vi.spyOn(stream,"push");await tick();
        expect(spawn).toHaveBeenCalledTimes(1);expect(cli.attached).toBe(true);
      }
    }
    void stream.result().then(()=>log("settled"));
    const [e]=await ioError;expect(e.code).toBe("EPIPE");
    if(kind==="warm-abort"){log("abort");ac.abort()}
    if(fake)await vi.runAllTimersAsync();
    const [,signal]=await closed;await tick();
    const final=await stream.result();
    expect(signal).toBe("SIGKILL");expect(kill).toHaveBeenCalledTimes(1);expect(end).toHaveBeenCalledTimes(1);
    expect(terms(push)).toEqual([kind==="idle"?"done":"error"]);
    expect(final.stopReason).toBe(kind==="idle"?"stop":kind==="warm-abort"?"aborted":"error");
    expect(local.isRetryableAssistantError(final)).toBe(false);
  }finally{if(p.exitCode===null&&!p.signalCode)p.kill();await closed;vi.restoreAllMocks()}
})
}
for(const sequence of ["EOF","exit","close","retired+EOF","error+exit","error+EOF","retired+exit"])it("ordered mock "+sequence,async()=>{
 vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date"]});
 const attach=vi.spyOn(CliProcess.prototype,"attach");
 const stream=streamViaCli(model,{messages:[msg]},opts("mock",{onProviderStreamEvent:async()=>{}}));const push=vi.spyOn(stream,"push");
 await vi.advanceTimersByTimeAsync(0);
 const p=procAt(0),cli=attach.mock.contexts[0] as any;
 p.stdout.write(init+startCycle({input_tokens:7}));await vi.advanceTimersByTimeAsync(0);
 if(sequence.startsWith("retired"))void cli.retire(["prior"]);
 if(sequence.startsWith("error"))p.stdin.emit("error",fail());
 if(sequence.endsWith("EOF")){p.stdout.end();await vi.advanceTimersByTimeAsync(0)}
 if(sequence.endsWith("exit")){
   p.exitCode=1;p.emit("exit",1);
 }
 if(sequence==="close"){p.exitCode=1;p.emit("close",1)}
 if(!sequence.startsWith("error"))p.stdin.emit("error",fail());
 await vi.runAllTimersAsync();
 if(sequence.endsWith("exit")){p.stdout.end();p.emit("close",1)}
 await vi.advanceTimersByTimeAsync(0);
 expect(terms(push)).toEqual(["error"]);expect(results[0].usage.input).toBe(7);
 expect(cli.retired).toBe(true);expect(cli.alive).toBe(false);vi.restoreAllMocks()
});
});
