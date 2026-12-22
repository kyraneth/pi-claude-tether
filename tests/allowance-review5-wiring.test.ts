// Allowance review round 5 wiring, kept as regressions.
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
import {spawnClaude} from "../src/process-manager";
import {once} from "node:events";
import {accountsPath,writeAccounts} from "../src/accounts";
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
if(process.argv[3]==='--input-format'||process.env.REVIEW_HOLD===(auth?'auth':'usage')){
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
for(const setup of ["normal","bad-config","missing-cli"])for(const hold of ["auth","usage"]){
  it("shutdown during "+hold+" ends the allowance child even after "+setup+" provider setup",async()=>{
    isolate();
    if(setup!=="missing-cli")installStub();
    if(setup==="bad-config")writeFileSync(accountsPath(),"{");
    const host=await runtime();
    expect(children).toHaveLength(setup==="normal"?1:0);
    if(setup==="missing-cli")installStub();
    if(setup==="bad-config")writeAccounts({accounts:[{name:"default"}]});
    vi.stubEnv("REVIEW_HOLD",hold);
    const started=new Promise<void>(r=>{ready=r});
    const pending=read(host.session,hold==="usage");
    try{
      await started;
      const p=children.at(-1)!;
      expect(p.args.slice(0,2)).toEqual(hold==="auth"?["auth","status"]:["-p","/usage"]);
      if(hold==="auth")expect(p.killSignal).toBe("SIGKILL");
      await host.dispose();
      // Ended outright, also when provider setup failed and only the
      // allowance surfaces registered; a SIGTERM-resistant child included.
      await p.close;
      expect(p.child.signalCode).toBe("SIGKILL");
    }finally{
      for(const p of children)p.child.kill("SIGKILL");
      await pending;
    }
  });
}
for(const mode of ["reload","new"]){
  it(mode+" leaves a working reader in the same process",async()=>{
    isolate();installStub();
    const host=await runtime();
    try{
      const result=await read(host.session,true);
      expect(result.content[0].text).toContain("41%");
      const old=children.filter(x=>x.killSignal==="SIGKILL")[0].signal;
      if(mode==="new")await host.newSession();else await host.session.reload();
      expect(old.aborted).toBe(true);
      const after=await read(host.session,true);
      expect(after.content[0].text).toContain("41%");
      expect(children.at(-1)!.signal).not.toBe(old);
      expect(children.at(-1)!.signal.aborted).toBe(false);
    }finally{await host.dispose()}
  });
}

it('an unrelated turn spawn is not owned by allowance shutdown',async()=>{
  isolate();installStub();
  const host=await runtime();
  const turn=spawnClaude('fixture'); // standalone; not in the provider retirement registry
  const closed=once(turn,'close');
  try{
    await once(turn.stdout!,'data');
    vi.stubEnv('REVIEW_HOLD','auth');
    const started=new Promise<void>(r=>{ready=r});
    const pending=read(host.session,false);
    await started;
    await host.dispose();
    await children.at(-1)!.close;
    await pending;
    expect(children.at(-1)!.child.signalCode).toBe('SIGKILL');
    expect(turn.killed).toBe(false);
    process.kill(turn.pid!,0);
  }finally{turn.kill('SIGKILL');await closed}
});

for(const drift of [false,true])it('a pull reads under the home its login check proved, even if the data root moves during dispatch ('+drift+')',async()=>{
  isolate();installStub();
  vi.stubEnv('PI_CLAUDE_TETHER_ACCOUNTS','default,b');
  const home=process.env.XDG_DATA_HOME!,other=mkdtempSync(join(tmpdir(),'second-home-'));
  const path=(base:string)=>join(base,'pi-claude-tether','accounts','b','claude-config');
  for(const base of [home,other]){
    mkdirSync(path(base),{recursive:true});
    const profile=base===home?{email:'local@example.invalid',percent:41}:{email:'other@example.invalid',percent:87};
    writeFileSync(join(path(base),'fixture.json'),JSON.stringify(profile));
  }
  vi.stubEnv('REVIEW_PROFILES','1');
  // Use one unchanged executable for both; it answers by CLAUDE_CONFIG_DIR.
  vi.stubEnv('PATH',packageCliBinDir());
  const host=await runtime();
  try{
    const dirs:string[]=[];
    onSpawn=(args,dir,killSignal)=>{
      if(args[0]==='auth' && killSignal!=='SIGKILL')return; // omit startup
      dirs.push(dir);
      // A host extension temporarily switches data roots while the second
      // status child is running, and restores it while /usage runs.
      if(drift && dirs.length===2)process.env.XDG_DATA_HOME=other;
      if(dirs.length===3)process.env.XDG_DATA_HOME=home;
    };
    const tool=host.session.extensionRunner.getToolDefinition('provider_allowance') as any;
    const query=(refresh:boolean)=>tool.execute('named',{targets:[{...targets[0],selector:'b'}],refresh});
    const answer=await query(true);
    expect(dirs).toEqual([home,home,home,home].map(path));
    for(const result of [answer,await query(false)]){
      expect(result.content[0].text).toMatch(/used 41%.*view current/);
      expect(result.content[0].text).not.toContain('87%');
      expect(result.details.results[0].sources[0].observation.lane).toMatchObject({binding:'verified',bindingBasis:'same-config-home',selector:'b'});
      expect(JSON.stringify(result)).not.toContain('@example.invalid');
    }
  }finally{process.env.XDG_DATA_HOME=home;await host.dispose()}
});
