// Allowance review round 4 wiring, kept as regressions: the real factory,
// tool and shutdown handlers; local Node children stand in for Claude.
import { it, vi, expect } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn as probe } from "cross-spawn";
import register from "../index";
import {spawn as localChild} from "node:child_process";
import {validateCliAuth} from "../src/process-manager";
import { streamViaCli } from "../src/provider";

import { writeAccounts, accountsPath } from "../src/accounts";
import {writeFileSync} from "node:fs";
vi.mock("cross-spawn", () => ({
  default: vi.fn(() => {
    throw Error("no turns");
  }),
  spawn: vi.fn(),
}));
vi.mock("../src/process-manager", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/process-manager")>()),
  validateCliPresence: vi.fn(),
  validateCliAuth: vi.fn(),
}));
vi.mock("../src/provider", () => ({ streamViaCli: vi.fn() }));
vi.mock("@earendil-works/pi-ai/compat", () => ({
  registerApiProvider: vi.fn(),
}));
const provider="pi-claude-tether";
const targets=[{provider,selector:"default"}];
function fake(text:string){
  const proc=Object.assign(new EventEmitter(),{stdout:new PassThrough(),kill:()=>true});
  queueMicrotask(()=>{proc.stdout.end(text+"\n");proc.emit("close",0)});
  return proc;
}
function host(){
  const lifecycle=new EventEmitter(),events=new EventEmitter();
  let stream:any, tool:any;
  const branch:any[]=[];
  const pi:any={
    on:lifecycle.on.bind(lifecycle),
    events:{emit:events.emit.bind(events),on:(k:string,h:any)=>{events.on(k,h);return ()=>events.off(k,h)}},
    registerTool:(t:any)=>{if(t.name==="provider_allowance")tool=t},registerCommand:vi.fn(),
    registerProvider:(_:any,p:any)=>{stream=p.streamSimple},
    appendEntry:(customType:string,data:unknown)=>branch.push({id:"e"+branch.length, type:"custom", customType,data})
  };
  vi.mocked(validateCliAuth).mockClear();
  register(pi);
  const startupSignal=vi.mocked(validateCliAuth).mock.calls[0][0];
  const ctx={sessionManager:{
    getSessionFile:()=>"stub.jsonl",getSessionId:()=>"test",getBranch:()=>branch,
    getLeafId:()=>branch.at(-1)?.id??null,getEntries:()=>branch,
  }};
  return {tool, startupSignal, branch,
    emit:async(type:string)=>{for(const handler of lifecycle.listeners(type))await handler({type},ctx)},
    turn:()=>{stream({}, {messages:[]}, {});return vi.mocked(streamViaCli).mock.calls.at(-1)![2]!}
  };
}

for(const mode of ["display","dispatch","settlement","usage"]){
  it("shutdown while "+mode+" is pending ends the allowance child", async()=>{
    process.env.PI_CLAUDE_TETHER_ACCOUNTS="default";
    let ready!:()=>void,done!:()=>void;
    const started=new Promise<void>(r=>{ready=r}), closed=new Promise<void>(r=>{done=r});
    let child!:ReturnType<typeof localChild>, signal:AbortSignal|undefined, statuses=0;
    const calls:string[][]=[];
    vi.mocked(probe).mockImplementation(((_cmd:string,args:string[],options:any)=>{
      calls.push(args);
      const auth=args[0]==="auth";
      if(auth)statuses++;
      const hold=auth ? statuses===({display:1,dispatch:2,settlement:3} as Record<string,number>)[mode] : mode==="usage";
      if(!hold) return fake(JSON.stringify(auth?{loggedIn:true,email:"fixture@example.invalid"}:{type:"assistant",usage_report:{rate_limits:{limits:[{kind:"weekly_all",percent:41}]}}}));
      signal=options.signal;
      const code="const {port1}=new MessageChannel();port1.on('message',()=>{});"+
        (auth?"":"process.on('SIGTERM',()=>process.stdout.write('term'));")+"process.stdout.write('ready')";
      child=localChild(process.execPath,["-e",code],{signal,killSignal:options.killSignal,stdio:options.stdio});
      child.stdout!.on("data",chunk=>{if(chunk==="ready")ready()});
      child.on("close",()=>done());
      return child;
    }) as any);
    const h=host();
    await h.emit("session_start");
    const result=h.tool.execute("read",{targets,refresh:mode!=="display"});
    try {
      await started;
      await h.emit("session_shutdown");
      expect(h.startupSignal?.aborted).toBe(true);
      expect(calls.at(-1)?.slice(0,2)).toEqual(mode==="usage"?["-p","/usage"]:["auth","status"]);
      expect(signal).toBeDefined();
      // Ended at shutdown, even a child that ignores SIGTERM.
      await closed;
      expect(child.signalCode).toBe("SIGKILL");
    } finally {
      if(child){ child.kill("SIGKILL"); await closed; }
      await result;
    }
  });
}

it("a detached pull closing after shutdown starts no new child",async()=>{
  process.env.PI_CLAUDE_TETHER_ACCOUNTS="default";
  const c=new AbortController();
  let afterShutdown=false, first=true, release!:()=>void, notify!:()=>void;
  const started=new Promise<void>(r=>{notify=r});
  let child:ReturnType<typeof localChild>|undefined, signal:AbortSignal|undefined, done!:()=>void;
  const closed=new Promise<void>(r=>{done=r});
  const calls:string[][]=[];
  const payload=JSON.stringify({type:"assistant",usage_report:{rate_limits:{limits:[{kind:"weekly_all",percent:41}]}}});
  vi.mocked(probe).mockImplementation(((_cmd:string,args:string[],options:any)=>{
    if(afterShutdown){
      calls.push(args);
      signal=options.signal;
      child=localChild(process.execPath,["-e","const {port1}=new MessageChannel();port1.on('message',()=>{})"],{signal,stdio:options.stdio});
      child.on("close",()=>done());
      return child;
    }
    if(args[0]==="auth")return fake(JSON.stringify({loggedIn:true,email:"fixture@example.invalid"}));
    if(!first)return fake(payload);
    first=false;
    // Hold only the first usage child's close. The child error arrives synchronously on abort.
    const proc=Object.assign(new EventEmitter(),{stdout:new PassThrough(),kill:()=>true});
    options.signal.addEventListener("abort",()=>proc.emit("error",Error("aborted")));
    release=()=>{proc.stdout.end(payload+"\n");proc.emit("close",null)};
    notify();
    return proc;
  }) as any);
  const h=host();
  await h.emit("session_start");
  const pending=h.tool.execute("first",{targets,refresh:true},c.signal);
  await started;
  c.abort();
  expect((await pending).details.results[0].lastAttempt.reason).toBe("cancelled");
  const replacement=await h.tool.execute("replacement",{targets,refresh:true});
  expect(replacement.details.results[0].lastAttempt.outcome).toBe("ok");
  await h.emit("session_shutdown");
  afterShutdown=true;
  try {
    release();
    await new Promise<void>(r=>setImmediate(r));
    await new Promise<void>(r=>setImmediate(r));
    expect(calls).toEqual([]);
    expect(signal).toBeUndefined();
  } finally {
    if(child){child.kill("SIGKILL");await closed}
  }
});

for(const change of ["stable","removed","unreadable"]){
  it("a push from the serving account is recorded with settings "+change+" during the turn",async()=>{
    delete process.env.PI_CLAUDE_TETHER_ACCOUNTS;
    writeAccounts({accounts:[{name:"default"},{name:"b"}],default:"b"});
    vi.mocked(probe).mockReset();
    const h=host();
    await h.emit("session_start");
    const turn=h.turn();
    turn.onServingAccount!("b");
    const data={rateLimitType:"five_hour",status:"allowed",utilization:0.72,surpassedThreshold:0.5};
    turn.onRateLimit!({...data,utilization:0.60},"b");
    if(change==="removed")writeAccounts({accounts:[{name:"default"}]});
    if(change==="unreadable")writeFileSync(accountsPath(),"{");
    turn.onRateLimit!(data,"b");
    expect(probe).not.toHaveBeenCalled();
    const rows=h.branch.filter(r=>r.data.event==="pi.provider.quota").map(r=>[r.data.data.lane.selector,r.data.data.windows.rows[0].usedPercent]);
    expect(rows).toEqual([["b",60],["b",72]]);
    expect(h.branch.filter(r=>r.data.event==="tether.allowance_detail")).toHaveLength(rows.length);
    await h.emit("session_shutdown");
  });
}
