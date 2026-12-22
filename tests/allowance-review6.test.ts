// Allowance review round 6, kept as regressions (fixture from the review:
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


import { type AuthPrincipal } from "../src/allowance";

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
function fixture(overrides: Partial<ClaudeAllowanceDeps>, make=createClaudeAllowance) {
  const handlers = new Map<string, Set<any>>();
  const tools: any[] = [];
  const commands: any[] = [];
  const dir = mkdtempSync(join(tmpdir(), "review2-"));
  let branch: any[] = [];
  let file = join(dir, "initial.jsonl");
  const runs: string[] = []; let clock=Date.now()-100;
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
  const instance = make(pi, {
    recordDetail: (e, d) => usage.record(e, d),
    now:()=>++clock, // avoid equal clock ticks for changing figures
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




// A push after a stale, discarded login answer joins the lane's accepted
// generation (core's join, which knows which answers it discarded) and is
// shown, flagged as an unverified binding.
const versions=[["head",createClaudeAllowance]] as const;
const anonymous={loggedIn:true};
const A=who("A");
const quotaRows=(f:ReturnType<typeof fixture>)=>f.rows().filter(x=>x.event===quota).map(x=>x.data.windows.rows[0].usedPercent);
for(const [version,make] of versions){
  for(const status of ["identified","unidentified"])for(const order of ["display-first","dispatch-first","simultaneous"]){
    it([version,status,order,"concurrent refresh & display, same branch"].join(" "),async()=>{
      const answer=status==="identified"?A:anonymous;
      const dispatch=gate<AuthPrincipal>(), display=gate<AuthPrincipal>();
      let checks=0;
      const f=fixture({authStatus:()=>{
        checks++;
        if(checks===2)return dispatch.wait;
        if(checks===3)return display.wait;
        return Promise.resolve(answer);
      }},make);
      const refresh=f.tool.execute("refresh",{targets:[a],refresh:true});
      await tick();expect(checks).toBe(2);
      const other=f.tool.execute("display",{targets:[a]});
      await tick();expect(checks).toBe(3);
      if(order==="display-first"){display.open(answer);await other;dispatch.open(answer)}
      else if(order==="dispatch-first"){dispatch.open(answer);await refresh;display.open(answer)}
      else {dispatch.open(answer);display.open(answer)}
      const [r]=await Promise.all([refresh,other]);
      const rejected=status==="unidentified" && order==="display-first";
      expect(checks).toBe(rejected?3:4);
      expect(f.runs).toEqual(rejected?[]:["default"]);
      expect(quotaRows(f)).toEqual(rejected?[]:[41]);
      if(!rejected)expect(f.readDisk()).toContain('"usedPercent":41');
      if(status==="identified")expect(r.content[0].text).toContain("used 41%");
      else expect(r.details.results[0].lastAttempt.reason).toBe("superseded");
    });
  }
  for(const when of ["during dispatch","after fresh refresh"]){
    for(const old of ["other","no-email","logged-out","same"]){
      it(version+" stale "+old+" status across branch "+when,async()=>{
        const stale=gate<AuthPrincipal>(), dispatch=gate<AuthPrincipal>();
        const pending:Promise<AuthPrincipal>[]=[];
        let checks=0;
        const f=fixture({authStatus:()=>{checks++;return pending.shift()??Promise.resolve(A)}},make);
        const query=(refresh=false)=>f.tool.execute("read",{targets:[a],refresh});
        await query();
        pending.push(stale.wait);
        const prior=query();
        await tick();expect(checks).toBe(2);
        f.navigate();
        pending.push(Promise.resolve(A),dispatch.wait);
        const fresh=query(true);
        await tick();expect(checks).toBe(4);
        if(when==="after fresh refresh"){dispatch.open(A);await fresh}
        stale.open(old==="other"?who("B"):old==="no-email"?anonymous:old==="logged-out"?{loggedIn:false}:A);
        expect((await prior).details.results[0].lastAttempt.reason).toBe("superseded");
        if(when==="during dispatch")dispatch.open(A);
        const answer=await fresh;
        expect(checks).toBe(5);
        // A stale answer never refuses a refresh: the pull reads its own binding's home.
        const refused=false;
        expect(f.runs).toEqual(refused?[]:["default"]);
        expect(quotaRows(f)).toEqual(refused?[]:[41]);
        if(refused)expect(answer.details.results[0].lastAttempt.reason).toBe("superseded");
        else expect(answer.content[0].text).toContain("used 41%");
        f.observeRateLimit(a.selector,push);
        expect(f.readDisk()).toContain('"usedPercent":72');
        const next=await query();
        expect(next.content[0].text).toContain("used 72%");
        if(!refused)expect(next.content[0].text).toContain("used 41%");
        f.observeRateLimit(a.selector,{...push,utilization:0.81});
        expect((await query()).content[0].text).toContain("used 81%");
      });
    }
  }
  for(const old of ["same","no-email"]){
    it(version+" stale settlement during a later dispatch, same branch: "+old,async()=>{
      const stale=gate<AuthPrincipal>(), dispatch=gate<AuthPrincipal>();
      let checks=0, percent=41;
      const runs:number[]=[];
      const f=fixture({authStatus:()=>{
        checks++;
        if(checks===3)return stale.wait;
        if(checks===8)return dispatch.wait;
        return Promise.resolve(A);
      },runUsage:async()=>{
        runs.push(percent);
        return report([{kind:"weekly_all",percent,severity:"normal",is_active:true}]);
      }},make);
      const c=new AbortController();
      const prior=f.tool.execute("old",{targets:[a],refresh:true},c.signal);
      await tick();expect(checks).toBe(3);
      c.abort();
      expect((await prior).details.results[0].lastAttempt?.outcome).toBe("cancelled");
      const query=()=>f.tool.execute("read",{targets:[a],refresh:true});
      const next=await query();
      expect(checks).toBe(6);
      expect(next.content[0].text).toContain("used 41%");
      percent=66;
      const fresh=query();
      await tick();expect(checks).toBe(8);
      stale.open(old==="same"?A:anonymous);
      await tick();
      dispatch.open(A);
      const r=await fresh;
      expect(checks).toBe(9);
      const refused=false;
      expect(runs).toEqual(refused?[41,41]:[41,41,66]);
      expect(quotaRows(f)).toEqual(runs);
      expect(f.readDisk().includes('"usedPercent":66')).toBe(!refused);
      if(refused){
        expect(r.details.results[0].lastAttempt.reason).toBe("superseded");
        expect(r.content[0].text).toContain("used 41%");
      }else expect(r.content[0].text).toContain("used 66%");
      expect((await query()).content[0].text).toContain("used 66%");
    });
    it(version+" late settlement of cancelled flight, replaced by successful refresh: "+old,async()=>{
      const stale=gate<AuthPrincipal>();
      let checks=0;
      const f=fixture({authStatus:()=>++checks===3?stale.wait:Promise.resolve(A)},make);
      const c=new AbortController();
      const prior=f.tool.execute("old",{targets:[a],refresh:true},c.signal);
      await tick();expect(checks).toBe(3);
      c.abort();
      expect((await prior).details.results[0].lastAttempt?.outcome).toBe("cancelled");
      const next=await f.tool.execute("new",{targets:[a],refresh:true});
      expect(checks).toBe(6);
      expect(next.content[0].text).toContain("used 41%");
      stale.open(old==="same"?A:anonymous);
      await tick();
      f.observeRateLimit(a.selector,push);
      expect(quotaRows(f)).toEqual([41,41,72]);
      expect(f.rows().filter(x=>x.event===quota).at(-1).data.uncertainty).toContain("unverified_binding");
      expect(f.readDisk()).toContain('"usedPercent":72');
      const display=await f.tool.execute("display",{targets:[a]});
      expect(display.content[0].text).toContain("used 41%");
      expect(display.content[0].text).toContain("used 72%");
      const view=facts(await f.reader.read(a));
      expect(view).toContainEqual(["verified","unbound",72]);
      f.observeRateLimit(a.selector,{...push,utilization:0.81});
      expect((await f.tool.execute("confirm",{targets:[a]})).content[0].text).toMatch(/used 81%.*view unbound/);
    });
  }
}
