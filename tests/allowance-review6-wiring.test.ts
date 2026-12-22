// Allowance review round 6 wiring, kept as regressions (round 5 fixture).
// Real Pi runtime, extension factory, core, account store, process manager, cross-spawn
// and Node child. Only the CLI is local, with a scratch private bin and PATH.
import { it, vi, expect, afterEach } from "vitest";
import { Agent } from "@earendil-works/pi-agent-core";
import { AgentSession, createAgentSessionRuntime, SessionManager, SettingsManager, DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type {ChildProcess} from "node:child_process";
import register from "../index";

import {packageCliBinDir} from "../src/data-dir";

const targets=[{provider:"pi-claude-tether",selector:"default"}];
const children:{child:ChildProcess,signal:AbortSignal,killSignal:string,close:Promise<void>,args:string[]}[]=[];
let ready:()=>void;
let onSpawn:((args:string[],dir:string,killSignal:string)=>void)|undefined;
vi.mock("cross-spawn",async(importOriginal)=>{
  const actual=await importOriginal<any>();
  return {...actual,default:actual.default,spawn:(cmd:string,args:string[],options:any)=>{
    const child=actual.spawn(cmd,args,options);
    const close=new Promise<void>(r=>child.once("close",()=>r()));
    children.push({child,signal:options.signal,killSignal:options.killSignal,args,close});
    child.once("spawn",()=>onSpawn?.(args,options.env.CLAUDE_CONFIG_DIR,options.killSignal));
    child.stdout.on("data",(buf:Buffer)=>{if(String(buf).includes("ready"))ready()});
    return child;
  }};
});
afterEach(async()=>{
  onSpawn=undefined;
  vi.unstubAllEnvs();
  for(const p of children.splice(0)){p.child.kill("SIGKILL");await p.close}
});
function installStub(){
  const bin=packageCliBinDir();
  mkdirSync(bin,{recursive:true});
  writeFileSync(join(bin,"claude"),`#!${process.execPath}
const auth=process.argv[2]==='auth';
const dir=process.env.CLAUDE_CONFIG_DIR;
const profile=process.env.REVIEW_PROFILES && dir.endsWith('/accounts/b/claude-config')
  ?JSON.parse(require('node:fs').readFileSync(dir+'/fixture.json','utf8'))
  :{email:'local@example.invalid',percent:41};
if(auth&&process.env.R6_WAIT){
  const {port1}=new MessageChannel();port1.on("message",()=>{});
  process.on("SIGUSR2",()=>port1.close());
  console.log(JSON.stringify({ready:true,loggedIn:true,...(process.env.R6_WAIT==='anonymous'?{}:{email:profile.email})}));
}else if(process.argv[3]==='--input-format'||process.env.REVIEW_HOLD===(auth?'auth':'usage')){
  const {port1}=new MessageChannel();port1.on('message',()=>{});
  if(!auth)process.on('SIGTERM',()=>process.stdout.write('term'));
  process.stdout.write('ready');
}else if(auth)console.log(JSON.stringify({loggedIn:true,email:profile.email}));
else console.log(JSON.stringify({type:'assistant',usage_report:{rate_limits:{limits:[{kind:'weekly_all',percent:profile.percent}]}}}));
`,{mode:0o700});
}
async function runtime(){
  const cwd=mkdtempSync(join(tmpdir(),"review5-"));
  const agentDir=process.env.PI_CODING_AGENT_DIR!;
  const make=async(opts:any)=>{
    const settingsManager=SettingsManager.inMemory();
    const resourceLoader=new DefaultResourceLoader({cwd,agentDir,settingsManager,noExtensions:true,noSkills:true,noThemes:true,noPromptTemplates:true,extensionFactories:[register]});
    await resourceLoader.reload();
    expect(resourceLoader.getExtensions().errors).toEqual([]);
    const agent=new Agent({streamFn:()=>{throw Error('no inference')}});
    const modelRuntime={registerProvider:vi.fn(),hasConfiguredAuth:()=>false,getModel:()=>undefined,getPhysicalModel:()=>undefined};
    const session=new AgentSession({agent,settingsManager,sessionManager:opts.sessionManager,sessionStartEvent:opts.sessionStartEvent,resourceLoader,cwd,modelRuntime,baseToolsOverride:{}} as any);
    await session.bindExtensions({onError:err=>{throw Error(err.error)}});
    return {session,services:{cwd,agentDir,settingsManager,resourceLoader,modelRuntime},diagnostics:[]} as any;
  };
  return createAgentSessionRuntime(make,{cwd,agentDir,sessionManager:SessionManager.inMemory(cwd)});
}
function read(session:AgentSession,refresh:boolean){
  const tool=session.extensionRunner.getToolDefinition("provider_allowance") as any;
  expect(tool).toBeDefined();
  return tool.execute("read",{targets,refresh});
}
function isolate(){
  vi.stubEnv("PATH",mkdtempSync(join(tmpdir(),"empty-bin-")));
  vi.stubEnv("XDG_DATA_HOME",mkdtempSync(join(tmpdir(),"private-cli-")));
  vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS","default");
}

function waitReady(){return new Promise<void>(r=>{ready=r})}
for(const stale of ["same","anonymous"])it("a late status answer from the old branch never refuses the new refresh: "+stale,async()=>{
  isolate();installStub();
  const host=await runtime();
  try{
    const s=host.session, mgr=s.sessionManager;
    const target=mgr.appendCustomEntry("anchor",{});
    mgr.appendCustomEntry("second",{});
    const warm=await read(s,false);
    expect(warm.details.results[0].lastAttempt).toBeNull();
    vi.stubEnv("R6_WAIT",stale);
    const started=waitReady(), previous=read(s,false);
    await started;
    const old=children.at(-1)!;
    expect(old.args.slice(0,2)).toEqual(["auth","status"]);
    delete process.env.R6_WAIT;
    expect((await s.navigateTree(target)).cancelled).toBe(false);
    expect(mgr.getLeafId()).toBe(target);
    let status=0;
    onSpawn=(args)=>{
      if(args[0]==="auth" && ++status===1) process.env.R6_WAIT="same";
    };
    const dispatch=waitReady(), current=read(s,true);
    await dispatch;
    const fresh=children.at(-1)!;
    expect(status).toBe(2);
    delete process.env.R6_WAIT;
    expect(old.child.kill("SIGUSR2")).toBe(true);
    expect((await previous).details.results[0].lastAttempt.reason).toBe("superseded");
    expect(fresh.child.kill("SIGUSR2")).toBe(true);
    const result=await current;
    expect(status).toBe(3);
    // A stale answer never refuses the refresh: the pull reads its own binding's home.
    const missed=false;
    const pulls=()=>children.filter(p=>p.args[1]==="/usage").length;
    expect(pulls()).toBe(missed?0:1);
    expect(result.details.results[0].lastAttempt.outcome).toBe(missed?"unavailable":"ok");
    if(missed) expect(result.details.results[0].lastAttempt.reason).toBe("superseded");
    else expect(result.content[0].text).toContain("used 41%");
    expect(JSON.stringify(mgr.getEntries()).includes('"usedPercent":41')).toBe(!missed);
    expect((await read(s,true)).content[0].text).toContain("used 41%");
    expect(pulls()).toBe(missed?1:2);
  }finally{await host.dispose()}
});

for(const mode of ["reload","new"])for(const hold of ["auth","usage"])
it(mode+" terminates an outstanding "+hold+" before using a new reader",async()=>{
  isolate();installStub();
  const host=await runtime();
  try{
    vi.stubEnv("REVIEW_HOLD",hold);
    const started=waitReady(), pending=read(host.session,hold==="usage");
    await started;
    const held=children.at(-1)!;
    expect(held.args[1]).toBe(hold==="usage"?"/usage":"status");
    delete process.env.REVIEW_HOLD;
    if(mode==="new")await host.newSession();else await host.session.reload();
    await held.close;
    expect(held.child.signalCode).toBe("SIGKILL");
    expect(held.signal.aborted).toBe(true);
    await pending;
    const after=await read(host.session,true);
    expect(after.content[0].text).toContain("used 41%");
    expect(children.at(-1)!.signal.aborted).toBe(false);
  }finally{await host.dispose()}
});
