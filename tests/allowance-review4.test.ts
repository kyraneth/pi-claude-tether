// Allowance review round 4, kept as regressions (fixture from the review:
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
const targetB={provider,selector:"b"};
function runSequence(outputs:ReturnType<typeof report>[]){
  let t=Date.now()-100;
  return fixture({now:()=>++t,runUsage:async()=>outputs.shift()!});
}
for(const [label,ex] of [["invalid percentage",{...extra,utilization:"84%"}],["malformed object",["x"]]] as const){
  it("qualified: an unreadable extra-usage figure ("+label+") makes the report partial; the earlier meter stays",async()=>{
    const f=runSequence([qualified([weekly],extra),qualified([weekly],ex)]);
    const read=()=>f.tool.execute("read",{targets:[a],refresh:true});
    const first=await read();
    expect(first.content[0].text).toContain("window extra-usage: used 73%");
    const second=await read();
    const row=f.rows().filter(x=>x.event===quota).at(-1).data;
    expect(row.uncertainty).toContain("invalid_field");
    expect(row.windows.complete).toBe(false);
    expect(second.content[0].text).toContain("window extra-usage: used 73%");
    expect(second.content[0].text).not.toContain("used 84%");
    expect(second.content[0].text).toContain("window weekly_all: used 41%");
    expect(f.readDisk()).toContain('"usedPercent":73');
  });
}
for(const [label,next] of [
  ["unqualified",report([weekly])],
  ["unlisted",qualified([weekly],null,[])],
  ["invalid limit",qualified([weekly,{kind:"bad",percent:"x"}],null)],
  ["conflict",qualified([weekly,{...weekly,percent:87}],null)],
  ["absent limits",qualified(null,{...extra,utilization:83})],
] as const){
  it("partial control: "+label+" keeps earlier meters and a joined five-hour push",async()=>{
    const f=runSequence([qualified([weekly,scoped],extra),next]);
    await f.reader.read(a,true);
    f.observeRateLimit(a.selector,push);
    const r=await f.tool.execute("next",{targets:[a],refresh:true});
    expect(f.rows().filter(x=>x.event===quota).at(-1).data.windows.complete).toBe(false);
    expect(r.content[0].text).toContain("window weekly_scoped:Sonnet: used 37%");
    expect(r.content[0].text).toContain("window extra-usage: used "+(label==="absent limits"?"83":"73")+"%");
    expect(r.content[0].text).toMatch(/window five_hour: used 72%.*\[view unbound/);
  });
}
it("qualified disabled state retires extra and weekly, never the push, and does not invent spend",async()=>{
  const f=runSequence([qualified([weekly],extra),qualified([],{is_enabled:false,utilization:null,monthly_limit:null,used_credits:null,currency:null})]);
  await f.reader.read(a,true);
  f.observeRateLimit(a.selector,push);
  const r=await f.tool.execute("next",{targets:[a],refresh:true});
  expect(r.content[0].text).not.toMatch(/window extra-usage:|window weekly_all:/);
  expect(r.content[0].text).toMatch(/window five_hour: used 72%.*\[view unbound/);
  const rows=f.rows().filter(x=>x.event===quota).map(x=>x.data);
  expect(rows[0].credits.rows[0]).toMatchObject({currency:"USD",scale:"minor",spent:730,cap:1000});
  expect(rows[1]).toMatchObject({windows:{complete:false},credits:null,uncertainty:expect.arrayContaining(["unverified_binding"])});
  expect(rows[2].credits.rows[0]).toMatchObject({enabled:false,spent:null,cap:null});
  expect(rows[2].windows).toEqual({complete:true,rows:[]});
});

for(const mode of ["signed-in","logged-out","fresh"]){
  it("a stale "+mode+" login answer never redirects a later push from the accepted login",async()=>{
    const slow=gate<AuthPrincipal>();
    let held=false;
    const f=fixture({authStatus:async()=>held?slow.wait:who("B")});
    held=true;
    const pending=f.reader.read(a);
    await tick();
    held=false;
    expect(facts(await f.reader.read(a,true))).toEqual([["verified","current",41]]);
    slow.open(mode==="logged-out"?{loggedIn:false}:who(mode==="fresh"?"B":"A"));
    const late=await pending;
    if(mode!=="fresh")expect(late.lastAttempt?.reason).toBe("superseded");
    f.observeRateLimit(a.selector,push);
    const journal=f.rows().filter(x=>x.event===quota).at(-1).data;
    expect(journal.windows.rows[0].usedPercent).toBe(72);
    expect(journal.lane.binding).toBe("verified");
    expect(journal.uncertainty).toContain("unverified_binding");
    const result=await f.tool.execute("confirm-B",{targets:[a]});
    expect(result.content[0].text).toContain("window weekly_all: used 41%");
    expect(result.content[0].text).toMatch(/window five_hour: used 72%.*\[view unbound/);
  });
}

it("settlement with a concurrent successful cache-only check cannot use it to adopt B's report for A",async()=>{
  const read=gate<ReturnType<typeof report>>(),cache=gate<AuthPrincipal>(),settle=gate<undefined>();
  let count=0;
  const f=fixture({authStatus:async()=>{
    const n=++count;
    if(n===3)return cache.wait;
    if(n===4)return settle.wait;
    return who("A");
  },runUsage:()=>read.wait});
  const flight=f.reader.read(a,true);
  await tick();
  f.observeRateLimit(a.selector,push);
  expect(count).toBe(2);
  const lookup=f.reader.read(a);
  await tick();
  read.open(qualified([{...weekly,percent:88}],null));
  await tick();
  expect(count).toBe(4);
  cache.open(who("A"));
  expect(facts(await lookup)).toEqual([["verified","unbound",72]]);
  settle.open(undefined);
  const r=await flight;
  expect(r.lastAttempt?.reason).toBe("unverified_binding");
  // An unanswered check is not proof the login changed: nothing is shown as
  // current while continuity is unknown, and B's 88 is never adopted for A.
  expect(facts(r)).toEqual([]);
  // A later check confirming A restores A's own pushed window, still unbound.
  expect(facts(await f.reader.read(a))).toEqual([["verified","unbound",72]]);
  // The settlement whose check went unanswered is journalled once, as unverified.
  expect(f.rows().filter(x=>x.event===quota).map(x=>[x.data.lane.binding,x.data.windows.rows[0].usedPercent])).toEqual([["verified",72],["unverified",88]]);
});
it("an unavailable resolve hides earlier recordings until the same login is confirmed, even after an unrelated superseded pull",async()=>{
  const old=gate<ReturnType<typeof report>>();
  let slow=true,failed=false;
  const f=fixture({authStatus:async()=>failed?undefined:who("A"),runUsage:()=>slow?old.wait:Promise.resolve(report())});
  const flight=f.reader.read(a,true);
  await tick();
  f.navigate();
  expect((await flight).lastAttempt?.reason).toBe("superseded");
  slow=false;
  expect(facts(await f.reader.read(a,true))).toEqual([["verified","current",41]]);
  old.open(qualified([{...weekly,percent:88}],extra));
  await tick();
  expect(facts(await f.reader.read(a))).toEqual([["verified","current",41]]);
  expect(f.rows().filter(x=>x.event===quota).map(x=>x.data.windows.rows[0].usedPercent)).toEqual([41]);
  failed=true;
  const unknown=await f.reader.read(a);
  expect(unknown.lastAttempt?.reason).toBe("unverified_binding");
  // Continuity unknown: no amount is shown as current.
  expect(facts(unknown)).toEqual([]);
  failed=false;
  // The same login confirmed: the earlier reading returns, never B's late 88.
  expect(facts(await f.reader.read(a))).toEqual([["verified","current",41]]);
  expect(f.rows().filter(x=>x.event===quota).map(x=>x.data.windows.rows[0].usedPercent)).toEqual([41]);
});
it("normal logout and epoch changes clear only their own cache, including in-flight checks",async()=>{
  const slow=gate<AuthPrincipal>();
  let status:Promise<AuthPrincipal>|AuthPrincipal=who("A");
  const f=fixture({authStatus:async name=>name==="default"?status:who("B")});
  await f.reader.read(a,true);
  await f.reader.read(targetB,true);
  status={loggedIn:false};
  await f.reader.read(a);
  f.observeRateLimit(a.selector,push);
  const last=()=>f.rows().filter(x=>x.event===quota).at(-1).data;
  expect(last().lane.binding).toBe("unverified");
  status=who("A");
  expect(facts(await f.reader.read(a))).toEqual([]);
  status=slow.wait;
  const late=f.reader.read(a);
  await tick();
  f.accountChanged(a.selector);
  slow.open(who("A"));
  expect((await late).lastAttempt?.reason).toBe("superseded");
  f.observeRateLimit(a.selector,push);
  expect(last().lane.binding).toBe("unverified");
  status=who("A");
  expect(facts(await f.reader.read(a))).toEqual([]);
  f.observeRateLimit("b",push);
  expect(facts(await f.reader.read(targetB))).toContainEqual(["verified","unbound",72]);
});
it("two selectors including dotted look-alike: invalidation during pull preserves other lane",async()=>{
  const names=["account-2e776f726b",".work"];
  const dotted={provider,selector:selectorFor(".work")},literal={provider,selector:names[0]};
  let aborted=false;
  const f=fixture({accounts:()=>names,runUsage:async(name,signal)=>{
    if(name===".work"){f.accountChanged(name);aborted=signal.aborted}
    return report();
  }});
  await f.reader.read(literal,true);
  await f.reader.read(dotted);
  f.observeRateLimit(".work",push);
  f.observeRateLimit(names[0],{...push,utilization:0.6});
  expect(facts(await f.reader.read(dotted))).toEqual([["verified","unbound",72]]);
  const r=await f.tool.execute("refresh",{targets:[dotted],refresh:true});
  expect(r.details.results[0].lastAttempt.reason).toBe("superseded");
  expect(aborted).toBe(true);
  expect(facts(await f.reader.read(literal)).sort()).toEqual([["verified","current",41],["verified","unbound",60]]);
});
it("a zone-less reset is unknown, but the row's percentage is kept and flagged",async()=>{
  const row={...weekly,group:"weekly",percent:86,scope:null};
  const f=runSequence([qualified([weekly],null),qualified([{...row,resets_at:"2030-01-02T03:04:05"}],null)]);
  await f.reader.read(a,true);
  const r=await f.tool.execute("read",{targets:[a],refresh:true});
  const last=f.rows().filter(x=>x.event===quota).at(-1).data;
  expect(last.windows.rows).toMatchObject([{key:"weekly_all",usedPercent:86,resetsAt:null,resetSource:"none"}]);
  expect(last.uncertainty).toContain("invalid_field");
  expect(r.content[0].text).toMatch(/window weekly_all: used 86%.*\[view current/);
  const control=runSequence([qualified([{...row,resets_at:null}],null)]);
  expect(facts(await control.reader.read(a,true))).toEqual([["verified","current",86]]);
});
it("a cold push during the first resolve is provisional: the confirmed resolve still reads /usage",async()=>{
  const slow=gate<AuthPrincipal>();
  const f=fixture({authStatus:async()=>slow.wait});
  const first=f.reader.read(a,true);
  await tick();
  f.observeRateLimit(a.selector,push);
  slow.open(who("A"));
  const r=await first;
  expect(r.lastAttempt?.reason ?? null).toBeNull();
  expect(f.runs.length).toBe(1);
  expect(facts(r)).toContainEqual(["verified","current",41]);
  // The push is journalled once, and never as a verified current reading.
  expect(f.rows().filter(x=>x.event===quota).map(x=>x.data.windows.rows[0].usedPercent)).toEqual([72,41]);
});
it("control: push before login check, cancelled navigation, alias, no probes",async()=>{
  let checks=0;
  const f=fixture({authStatus:async()=>{checks++;return who("A")}});
  f.observeRateLimit(a.selector,{...push,rateLimitType:"seven_day_oi"});
  expect(checks).toBe(0);
  expect(await f.cancelNavigation()).toEqual({cancel:true});
  const rows=f.rows();
  expect(rows[0].data.lane.binding).toBe("unverified");
  expect(rows[0].data.windows.rows[0].key).toBe("seven_day_oi");
  expect(rows[1].data).toMatchObject({meterKey:"seven_day_oi",quotaRef:rows[0].data.observationId});
  expect(facts(await f.reader.read(a))).toEqual([]);
});
// A named /usage row with neither a figure nor a severity (only an unreadable
// or absent reset) is the vendor saying nothing about that meter now: the
// report is partial, and the earlier reading stays as last observed.
for(const [label,row] of [
  ["unreadable reset",{kind:"weekly_all",resets_at:"2026-12-20 10:00",is_active:true}],
  ["null reset",{kind:"weekly_all",resets_at:null,is_active:true}],
] as const){
  it("qualified: a valueless row ("+label+") keeps the earlier reading as last observed",async()=>{
    const f=runSequence([qualified([weekly],null),qualified([row],null)]);
    const read=()=>f.tool.execute("read",{targets:[a],refresh:true});
    const first=await read();
    expect(first.content[0].text).toMatch(/window weekly_all: used 41%[^\n]*\[view current, age /);
    const second=await read();
    const last=f.rows().filter(x=>x.event===quota).at(-1).data;
    expect(last.uncertainty).toContain("missing_field");
    expect(last.windows.complete).toBe(false);
    expect(last.windows.rows).toEqual([]);
    // Carried over a partial report it was not part of: last observed, with
    // its age, never current.
    const carried=second.content[0].text.split("\n").filter((line:string)=>line.includes("window weekly_all: used 41%"));
    expect(carried.length).toBeGreaterThan(0);
    for(const line of carried)expect(line).toMatch(/\[view last observed, age \d+ms\]/);
  });
}
