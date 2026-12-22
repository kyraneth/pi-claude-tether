// Steer-failure review, kept as regressions. Fixture pieces from account-failover-review6.test.ts.
import "./cli-path-fixture";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("cross-spawn", async () => {
  const { cliProbe } = await import("./cli-probe-fixture");
  return {
    spawn: vi.fn(() => cliProbe("2.1.263 (Claude Code)")),
    default: vi.fn(() => {
      const fixture=String.raw`
import os,sys,json
commands = os.fdopen(3)
assert json.loads(sys.stdin.readline())['type']=='user'
sys.stdout.write(commands.readline().replace('\\n','\n'));sys.stdout.flush()
sys.stdout.write(commands.readline());sys.stdout.flush()
assert json.loads(sys.stdin.readline())['request']['subtype']=='interrupt'
os.close(0)
sys.stdout.write(commands.readline());sys.stdout.flush()
commands.readline() # keep stdout alive, just as a child doing other work
`;
      const p=localSpawn("python3",["-c",fixture],{stdio:["pipe","pipe","pipe","pipe"]});
      (p.stdio[3] as import("node:stream").Writable).write((line({type:"system",subtype:"init"})+startCycle({input_tokens:7})+handoffToolUse("t","mcp__custom-tools__x",{})+endCycle("tool_use")).replaceAll("\n","\\n")+"\n");
      return p;
    }),
  };
});
import {spawn as localSpawn} from "node:child_process";
import {once} from "node:events";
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

it("actual failed steer on Node pipe while stdout remains open",async()=>{
 const options=opts("pipe",{onProviderStreamEvent:async()=>{},onResponse:async()=>{}});
 const messages=[{role:"user",content:"fixture"}];
 const first=await streamViaCli(model,{messages},options).result();
 const p=procAt(0);
 const closed=once(p,"close");
 let beforeClose, unhandled, returned;
 try {
   expect(first.stopReason).toBe("toolUse");
   dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:(r)=>{
     const control=p.stdio[3] as import("node:stream").Writable;
     control.write(receipt("t",(r.content[0] as {text:string}).text));
     control.write(result({subtype:"error_during_execution",is_error:true,usage:{input_tokens:10,output_tokens:5}}));
   }});
   unhandled=p.stdin.listenerCount("error")===0;
   const ioError=once(p.stdin,"error"); // capture instead of killing the test runner
   const pipeClosed=new Promise(resolve=>p.stdin.once("close",()=>resolve(true)));
   const writes=vi.spyOn(p.stdin,"write");
   streamViaCli(model,{messages:[...messages,first,{role:"toolResult",toolCallId:"t",toolName:"x",content:[{type:"text",text:"X"}]},{role:"user",content:"steer"}]},options);
   const [err]=await ioError;
   await pipeClosed;
   // A refused write only retires the process. The turn settles on the close its
   // retirement guarantees (interrupt grace, end, kill), with no outside help.
   await closed;
   await new Promise(resolve=>setImmediate(resolve));
   const idx=writes.mock.calls.findIndex(([s])=>String(s).includes("steer"));
   expect(idx).toBeGreaterThanOrEqual(0);
   returned=writes.mock.results[idx];
   beforeClose=results[1];
   console.log("PIPE",JSON.stringify({error:err.message,unhandled,stdinClosed:p.stdin.closed,returned,stops:results.map(x=>x.stopReason),childExit:p.exitCode}));
 } finally {p.kill();await closed}
 await streams[1]?.result();
 console.log("AFTER EXTERNAL KILL",results[1]?.stopReason,results[1]?.errorMessage);
 expect(beforeClose?.stopReason).toBe("error");
 expect(unhandled).toBe(false);
});
});
