/* eslint-disable @typescript-eslint/no-unused-vars -- the shared review fixture carries helpers this file does not use */
import {spawn as localSpawn} from "node:child_process";
import {once} from "node:events";
// Steer-failure review round 7, kept as regressions: input refused while a
// thinking change is in flight replaces the process; no user turn follows on
// it. Fixture pieces from account-failover-review6.test.ts.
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
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { streamViaCli as realProvider } from "../src/provider";
import { resetCliProcessesForTests, retireAllCliProcesses } from "../src/cli-process";
import {
  dispatchHandoffCall as dispatchRawHandoffCall,
  resetHandoffBrokerForTests,
} from "../src/handoff-broker";
import type { HandoffCall } from "../src/handoff-broker";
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

// The owned Pi engine (the devDependency), as everywhere in this suite. The
// review also ran these against Pi 1.10.0, with the same result.
const local = await import("@earendil-works/pi-ai/compat");

const {CliProcess,parkedCliProcessCount}=await import("../src/cli-process");
const {packageLedgerDir}=await import("../src/data-dir");
for (const stage of ["before-take","ack","no-ack","second-control","late-retire","after-park"])it("failed while applying thinking "+stage,async()=>{
  const attach=vi.spyOn(CliProcess.prototype,"attach");
  const order:string[]=[];
  vi.mocked(spawn).mockImplementationOnce(()=>{
      const fixture=String.raw`
import os,sys,json,signal
commands=os.fdopen(3)
assert json.loads(sys.stdin.readline())['type']=='user'
os.write(1,json.loads(commands.readline()).encode())
stage=sys.argv[1]
if stage not in ['before-take','after-park']:
    control=json.loads(sys.stdin.readline())
    assert control['request']['subtype']=='set_max_thinking_tokens'
else:
    commands.readline()
os.close(0)
print(json.dumps({'type':'control_request','request_id':'c','request':{'subtype':'can_use_tool','tool_name':'Read','input':{}}}),flush=True)
commands.readline()
if stage not in ['before-take','after-park','no-ack']:
    print(json.dumps({'type':'control_response','response':{'subtype':'success','request_id':control['request_id']}}),flush=True)
signal.pause()
`;
      return localSpawn("python3",["-c",fixture,stage],{stdio:["pipe","pipe","pipe","pipe"]});
  });
  const opt=opts("think-"+stage,{onProviderStreamEvent:async()=>{},onResponse:async()=>{}});
  const msg={role:"user",content:"fixture"};
  const init=line({type:"system",subtype:"init"});
  const done=init+startCycle({input_tokens:7})+text("first")+endCycle("end_turn",9)+result({usage:{input_tokens:7,output_tokens:9},result:"first"});
  const stream=streamViaCli(model,{messages:[msg]},{...opt,reasoning:"medium"});
  await tick();
  const p=procAt(0),cli:any=attach.mock.contexts[0];
  const closed=once(p,"close"),ioError=once(p.stdin,"error");
  const end=vi.spyOn(p.stdin,"end"),kill=vi.spyOn(p,"kill");
  const write=p.stdin.write.bind(p.stdin);
  vi.spyOn(p.stdin,"write").mockImplementation((s:any,...rest:any[])=>{
    const f=JSON.parse(s);order.push([f.request?.subtype??f.type,cli.inputFailed,p.stdin.destroyed].join(":"));return write(s,...rest);
  });
  try {
    p.stdio[3].write(line(done));
    const first=await stream.result();await tick();
    const next=()=>streamViaCli(model,{messages:[msg,first,{role:"user",content:"again"}]},{...opt,...(stage==="second-control"?{reasoning:"high"}:{})});
    let turn:any;
    if(stage==="before-take"||stage==="after-park")p.stdio[3].write("control\n");else turn=next();
    const [e]=await ioError;
    order.push("EPIPE parked "+parkedCliProcessCount());
    expect(e.code).toBe("EPIPE");expect(cli.inputFailed).toBe(true);
    if(stage==="before-take")turn=next();
    const ack=!!turn&&!["before-take","no-ack"].includes(stage);
    const read=ack?once(p.stdout,"data"):undefined;
    if(ack)p.stdio[3].write("ack\n");
    if(read)await read;
    await tick();
    order.push("attached "+cli.attached+" spawns "+vi.mocked(spawn).mock.calls.length);
    let retired;
    if(stage==="late-retire"){
      const {INTERRUPT_GRACE_MS}=await import("../src/cli-process");
      await vi.advanceTimersByTimeAsync(INTERRUPT_GRACE_MS);
      order.push("ended "+end.mock.calls.length);
      retired=cli.retire(["teardown"]);
    }
    // Advance only the actual grace and kill deadline (src/cli-process.ts:89-92), not cache expiry.
    if(stage!=="late-retire")await vi.advanceTimersByTimeAsync((await import("../src/cli-process")).INTERRUPT_GRACE_MS);
    await vi.advanceTimersByTimeAsync(500);const [,signal]=await closed;await retired;await tick();
    const spawns=vi.mocked(spawn).mock.calls.length;
    if(spawns===2)procAt(1).stdout.write(done);
    await tick();if(turn)await turn.result();await flushRequestLedger();
    const rows=readFileSync(join(packageLedgerDir(),"retire.log"),"utf8").trim().split("\n").map(x=>JSON.parse(x));
    // Refused input during the change: replaced, and the user gets an answer.
    if(stage!=="after-park"){expect(spawns).toBe(2);expect(results.at(-1)!.stopReason).toBe("stop");}
    expect(signal).toBe("SIGKILL");expect(kill).toHaveBeenCalledTimes(1);expect(end).toHaveBeenCalledTimes(1);
    expect(rows.filter(r=>r.type==="retire")).toHaveLength(1);
    if(turn)expect(results).toHaveLength(2);
  }finally{if(p.exitCode===null&&!p.signalCode)p.kill();await closed;vi.restoreAllMocks()}
})
});
