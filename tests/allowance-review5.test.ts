// Allowance review round 5, kept as regressions (fixture from the review:
// real adapter, pinned core reader, tool and recorder, scratch Pi JSONL).
import { ExtensionRunner } from "@earendil-works/pi-coding-agent";



vi.mock("cross-spawn", () => ({ default: vi.fn(), spawn: vi.fn() }));
import { it, expect, vi } from "vitest";
import { appendFileSync, readFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { registerTetherUsage } from "pi-tether-core/usage";
import { registerAllowanceSurfaces } from "pi-tether-core/allowance";
import {
  createClaudeAllowance,
  type ClaudeAllowanceDeps,
} from "../src/allowance";


import { selectorFor, type AuthPrincipal } from "../src/allowance";

const provider = "pi-claude-tether",
  a = { provider, selector: "default" };
const push = {
  rateLimitType: "five_hour",
  status: "allowed",
  utilization: 0.72,
  resetsAt: Math.floor(Date.now() / 1000) + 3600,
  surpassedThreshold: 0.5,
  overageDisabledReason: "org_level_disabled",
};
const report = (
  limits: unknown = [
    { kind: "weekly_all", percent: 41, severity: "normal", is_active: true },
  ],
  commands = ["usage"],
  extra: unknown = null,
) => ({
  exitCode: 0,
  stdout: [
    {
      type: "system",
      subtype: "init",
      claude_code_version: "2.1.999",
      slash_commands: commands,
    },
    {
      type: "assistant",
      usage_report: { rate_limits: { limits, extra_usage: extra } },
    },
  ]
    .map((x) => JSON.stringify(x))
    .join("\n"),
});
function fixture(overrides: Partial<ClaudeAllowanceDeps> = {}) {
  const handlers = new Map<string, Set<any>>();
  const tools: any[] = [];
  const commands: any[] = [];
  const dir = mkdtempSync(join(tmpdir(), "review2-"));
  let branch: any[] = [];
  let file = join(dir, "initial.jsonl");
  const runs: string[] = [];
  const pi: any = {
    events: {
      on(key: string, fn: any) {
        if (!handlers.has(key)) handlers.set(key, new Set());
        handlers.get(key)!.add(fn);
        return () => handlers.get(key)!.delete(fn);
      },
      emit(key: string, ...args: any[]) {
        for (const fn of handlers.get(key) ?? []) fn(...args);
      },
    },
    registerTool(t: any) {
      tools.push(t);
    },
    registerCommand(name: string, c: any) {
      commands.push(c);
    },
    appendEntry(customType: string, data: unknown) {
      const row = { id: `e${branch.length}`, type: "custom", customType, data };
      branch.push(row);
      appendFileSync(file, JSON.stringify(row) + "\n");
    },
  };
  pi.on = pi.events.on;
  const usage = registerTetherUsage(pi, provider);
  const instance = createClaudeAllowance(pi, {
    recordDetail: (e, d) => usage.record(e, d),
    accounts: () => ["default", "b"],
    servingAccount: () => "b",
    configDir: (name) => name,
    authStatus: async (name) => ({
      loggedIn: true,
      email: `${name}@example.invalid`,
    }),
    runUsage: async (name) => {
      runs.push(name);
      return report();
    },
    ...overrides,
  });
  registerAllowanceSurfaces(pi);
  const start = (id: string, viaRunner=false) => {
    branch = [];
    file = join(dir, id + ".jsonl");
    const ctx = {
        sessionManager: {
          getSessionFile: () => file,
          getSessionId: () => id,
          getLeafId: () => branch.at(-1)?.id ?? null,
          getBranch: () => branch,
          getEntries: () => branch,
        },
      };
    if(viaRunner){
      // Same registration order; Pi awaits each handler, unlike EventEmitter.
      const runner=Object.assign(Object.create(ExtensionRunner.prototype),{
        extensions:[{handlers:new Map([["session_start",[...handlers.get("session_start")!]]])}],
        createContext:()=>ctx,emitError:(e:any)=>{throw Error(e.message)}
      });
      return runner.emit({type:"session_start",reason:"new"});
    }
    pi.events.emit("session_start",{},ctx);
  };
  start("initial");
  return {
    ...instance,
    navigate: () => {
      pi.events.emit('session_before_tree', {}, {});
      branch = [{ id: 'alternate-leaf', type: 'custom', data: { event:'other-branch' } }];
      pi.events.emit('session_tree', {}, {});
    },
    runs,
    start,
    paths: (id:string) => join(dir,id+".jsonl"),
    cancelNavigation: async () => {
      const runner=Object.assign(Object.create(ExtensionRunner.prototype),{
        extensions:[{handlers:new Map([["session_before_tree",[...handlers.get("session_before_tree")!,()=>({cancel:true})]]])}],
        createContext:()=>({}),emitError:(e:any)=>{throw Error(e.message)}
      });
      return runner.emit({type:"session_before_tree",preparation:{userWantsSummary:false}});
    },
    rows: () => branch.map((row) => row.data),
    readDisk: () => readFileSync(file, "utf8"),
    tool: tools[0],
    command: commands[0],
  };
}


const who = (user: string) => ({ loggedIn: true, email: user+"@example.invalid" });
const quota = "pi.provider.quota";

function gate<T>() {
  let open!: (value:T)=>void;
  const wait = new Promise<T>(resolve=>{open=resolve});
  return {open,wait};
}
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
function facts(view:Awaited<ReturnType<ReturnType<typeof fixture>["reader"]["read"]>>) {
  return view.sources.map(s=>[s.observation.lane.binding,s.windows[0]?.state,s.observation.windows?.rows[0]?.usedPercent]);
}



const weekly={kind:"weekly_all",percent:41,severity:"normal",is_active:true};
const scoped={...weekly,kind:"weekly_scoped",scope:{model:{display_name:"Sonnet"}},percent:37};
const extra={is_enabled:true,utilization:73,monthly_limit:1000,used_credits:730,currency:"USD"};
function qualified(limits:unknown,ex:unknown,commands=["usage"]){
  const r=report(limits,commands,ex);
  return {...r,stdout:r.stdout.replace("2.1.999","2.1.321")};
}

function runSequence(outputs:ReturnType<typeof report>[]){
  let t=Date.now()-100;
  return fixture({now:()=>++t,runUsage:async()=>outputs.shift()!});
}
for(const overlap of [false,true]) {
  it("a confirmed unchanged login never blocks the next login change from the push cache (overlap "+overlap+")",async()=>{
    const old=gate<AuthPrincipal>(), next=gate<AuthPrincipal>();
    const pending:Promise<AuthPrincipal>[]=[];
    const f=fixture({authStatus:()=>pending.shift()??Promise.resolve(who("B"))});
    pending.push(...[1,2,3].map(()=>Promise.resolve(who("A"))));
    expect(facts(await f.reader.read(a,true))).toEqual([["verified","current",41]]);
    const display=()=>f.tool.execute("lookup",{targets:[a]});
    pending.push(old.wait,next.wait);
    const first=display();
    await tick();
    const second=overlap?display():null;
    await tick();
    expect(pending.length).toBe(overlap?0:1);
    old.open(who("A"));
    const rA=(await first).details.results[0];
    expect(rA.lastAttempt.outcome).toBe("ok");
    expect(facts(rA)).toEqual([["verified","current",41]]);
    const finish=second??display();
    await tick();
    next.open(who("B"));
    const rB=(await finish).details.results[0];
    // B successfully replaced A. No failure, no stale result, no cold push.
    expect(rB).toMatchObject({sources:[],lastAttempt:null});
    f.observeRateLimit(a.selector,push);
    const q=f.rows().filter(x=>x.event===quota).at(-1).data;
    expect(q.lane.binding).toBe("verified");
    expect(q.uncertainty).toContain("unverified_binding");
    expect(f.readDisk()).toContain('"usedPercent":72');
    const result=await display();
    expect(result.content[0].text).not.toContain("41%");
    expect(result.content[0].text).toMatch(/window five_hour: used 72%.*view unbound/);
    // Re-send after that confirmation. Present in both trials.
    f.observeRateLimit(a.selector,{...push,utilization:0.81});
    expect((await display()).content[0].text).toMatch(/window five_hour: used 81%.*view unbound/);
  });
}

it("explicit escaped and literal selectors, reordered declarations, concurrent default change",async()=>{
  const names=["default",".b","b"], calls:string[]=[];
  const f=fixture({accounts:()=>names,servingAccount:()=>names[0],
    authStatus:async name=>{names.reverse();return who(name)},
    runUsage:async name=>{calls.push(name);return qualified([{...weekly,percent:name==="b"?81:name===".b"?17:22}],null)}});
  const targets=names.map(n=>({provider,selector:selectorFor(n)}));
  const result=await f.tool.execute("read",{targets,refresh:true});
  expect(calls.sort()).toEqual([...names].sort());
  expect(result.details.results.map((r:any)=>[r.target.selector,facts(r)])).toEqual(
    targets.map(t=>[t.selector,[["verified","current",t.selector==="b"?81:t.selector==="default"?22:17]]]));
  expect(f.readDisk()).not.toContain("@example.invalid");
});
for(const reset of ["2030-01-02T03:04:05",{},false]){
  it("partial extra with flawed reset "+JSON.stringify(reset),async()=>{
    const f=runSequence([qualified([weekly,scoped],extra),qualified([{...weekly,percent:86,resets_at:reset}],{utilization:"84%"})]);
    await f.reader.read(a,true);
    const answer=await f.tool.execute("read",{targets:[a],refresh:true});
    const last=f.rows().filter(x=>x.event===quota).at(-1).data;
    expect(last.windows).toMatchObject({complete:false,rows:[{usedPercent:86,resetsAt:null,resetSource:"none"}]});
    expect(last.uncertainty).toContain("invalid_field");
    expect(answer.content[0].text).toContain("window weekly_all: used 86%");
    expect(answer.content[0].text).toContain("window weekly_scoped:Sonnet: used 37%");
    expect(answer.content[0].text).toContain("window extra-usage: used 73%");
    expect(f.readDisk()).toContain('"spent":730');
    expect(f.readDisk()).not.toContain("84%");
  });
}

for(const reset of [null,"2030-01-02T03:04:05"]){
  it("named weekly row without percentage, severity, or usable reset: "+reset,async()=>{
    const f=runSequence([qualified([weekly],null),qualified([{kind:"weekly_all",resets_at:reset}],null)]);
    expect(facts(await f.reader.read(a,true))).toEqual([["verified","current",41]]);
    const answer=await f.tool.execute("read",{targets:[a],refresh:true});
    const last=f.rows().filter(x=>x.event===quota).at(-1).data;
    // Decided on the valueless-row question: a named row with no figure marks
    // the report partial, so the earlier reading stays visible, never
    // replaced by an unknown one.
    expect(last.windows).toEqual({complete:false,rows:[]});
    expect(last.uncertainty).toContain("missing_field");
    expect(last.uncertainty.includes("invalid_field")).toBe(reset!==null);
    expect(answer.content[0].text).toContain("weekly_all: used 41%");
    expect(answer.content[0].text).not.toMatch(/weekly_all: used unknown/);
    expect(f.readDisk()).toContain('"usedPercent":41');
  });
}
