// Steer-failure review round 4, kept as regressions: a refused interrupt must not end accounting before stdout drains. Fixture pieces from account-failover-review6.test.ts.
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
tail = (commands.readline()+commands.readline()).encode()
os.close(0)
assert os.write(1,tail)==len(tail)
commands.readline() # exit cleanly once the parent saw the write fail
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

for(const hook of [true,false]) for(const split of [true,false]) it("one result, hook="+hook+", split="+split,async()=>{
 const options=opts("pipe",hook?{onProviderStreamEvent:async()=>{},onResponse:async()=>{}}:{});
 const messages=[{role:"user",content:"fixture"}];
 const first=await streamViaCli(model,{messages},options).result();
 const p=procAt(0);
 const closed=once(p,"close");
 const chunks:Buffer[]=[];
 p.stdout.on("data",(b:Buffer)=>chunks.push(b));
 const control=p.stdio[3];
 const ioError=once(p.stdin,"error");
 try {
   expect(first.stopReason).toBe("toolUse");
   expect(first.usage.input).toBe(7);
   // Larger than Node's first pipe read (64 KiB on the review machine).
   const finalText=split?"a".repeat(65536):"done";
   dispatchRawHandoffCall(cliIdOf(0),{toolUseId:"t",name:"x",arguments:{},respond:(r)=>{
     control.write(receipt("t",(r.content[0] as {text:string}).text));
     control.write(result({num_turns:1,result:finalText,usage:{input_tokens:10,output_tokens:9},modelUsage:{[model.id]:{inputTokens:10,outputTokens:9}}}));
   }});
   const stream=streamViaCli(model,{messages:[...messages,first,{role:"toolResult",toolCallId:"t",toolName:"x",content:[{type:"text",text:"X"}]},{role:"user",content:"steer"}]},options);
   const push=vi.spyOn(stream,"push");
   const [err]=await ioError;
   control.end();
   const [status]=await closed;
   const terminal=await stream.result();
   const frames=Buffer.concat(chunks).toString().trim().split("\n").map(x=>JSON.parse(x));
   const terminals=push.mock.calls.map(([e]:any[])=>e.type).filter((t:string)=>t==="error"||t==="done");
   expect(err.code).toBe("EPIPE");expect(status).toBe(0);
   expect(frames.map(f=>f.type)).toEqual(["user","result"]);
   expect(terminals).toEqual(["error"]);
   expect(terminal.usage).toMatchObject({input:3,output:4});
 } finally {if(p.exitCode===null)p.kill();await closed}
});
});
