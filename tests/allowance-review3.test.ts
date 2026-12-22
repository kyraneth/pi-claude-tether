// Allowance review round 3, kept as regressions (fixture from the review:
// real adapter, pinned core reader and recorder, fake Pi session JSONL,
// local Node children in place of Claude).
import { ExtensionRunner } from "@earendil-works/pi-coding-agent";
import { spawn as localChild } from "node:child_process";
import { spawn as probe } from "cross-spawn";
import { runUsageReport } from "../src/process-manager";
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
import { RequestLedger, flushRequestLedger } from "../src/request-ledger";
import { packageLedgerDir } from "../src/data-dir";
import { formatRateLimitStatus } from "../src/rate-limit";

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
const changed=()=> report([{kind:"weekly_all",percent:88,severity:"normal",is_active:true}]);
const extraReport=()=>report(undefined, ["usage"], {is_enabled:true, utilization:73, currency:"USD",monthly_limit:null,used_credits:null});
function facts(view:Awaited<ReturnType<ReturnType<typeof fixture>["reader"]["read"]>>) {
  return view.sources.map(s=>[s.observation.lane.binding,s.windows[0]?.state,s.observation.windows?.rows[0]?.usedPercent]);
}


it("a report read while the login changed to B is never current for A", async () => {
  let user = "A";
  const f = fixture({ authStatus: async () => who(user), runUsage: async () => { user = "B"; return changed(); } });
  const r = await f.reader.read(a, true);
  expect(r.lastAttempt?.outcome).not.toBe("ok");
  user = "A";
  for (const [, , percent] of facts(await f.reader.read(a))) expect(percent).not.toBe(88);
});

it("a push starts no login check; after an outside switch the next check retires it", async () => {
  let user = "A", checks = 0;
  const f = fixture({ authStatus: async () => { checks++; return who(user); } });
  await f.reader.read(a, true);
  const before = checks;
  f.observeRateLimit("default", { ...push, utilization: 0.6 });
  user = "B";
  f.observeRateLimit("default", push);
  expect(checks).toBe(before);
  const pushed = f.rows().filter((x) => x.event === quota && x.data.method === "stream-push");
  expect(pushed.map((x) => x.data.uncertainty.includes("unverified_binding"))).toEqual([true, true]);
  const view = await f.reader.read(a);
  expect(view.sources.find((s) => s.observation.method === "stream-push")).toBeUndefined();
});

it("a joined push is rendered as unbound, never as a verified current reading", async () => {
  const f = fixture();
  await f.reader.read(a, true);
  f.observeRateLimit("default", push);
  const r = await f.tool.execute("read", { targets: [a] });
  expect(r.content[0].text).toMatch(/window five_hour: used 72%.*\[view unbound/);
  expect(r.content[0].text).toMatch(/window weekly_all: .*\[view current/);
});

for (const mode of ["branch", "start"] as const) {
  it(`a pull superseded by a ${mode} change writes nothing to the new owner`, async () => {
    const usage = gate<ReturnType<typeof report>>();
    const f = fixture({ runUsage: async () => usage.wait });
    const pending = f.reader.read(a, true);
    await tick();
    const disk = () => { try { return f.readDisk(); } catch { return ""; } };
    const before = disk();
    if (mode === "branch") f.navigate(); else f.start("replacement");
    expect((await pending).lastAttempt?.reason).toBe("superseded");
    usage.open(extraReport());
    await tick();
    const after = mode === "branch" ? disk().slice(before.length) : disk();
    expect(after).not.toContain("pi.provider.quota");
    expect(after).not.toContain("tether.allowance_detail");
  });
}

it("extra-usage utilization is shown on the public surface and in structured results", async () => {
  const f = fixture({ runUsage: async () => extraReport() });
  const r = await f.tool.execute("read", { targets: [a], refresh: true });
  expect(r.details.results[0].lastAttempt.outcome).toBe("ok");
  expect(r.content[0].text).toMatch(/window extra-usage: used 73%/);
  expect(JSON.stringify(r.details)).toMatch(/"usedPercent":73[,}]/);
});

it("a complete report written before abort is recorded even if the pipe drains after it", async () => {
  const c = new AbortController(), closed = gate<void>();
  const payload = report().stdout + "\n";
  vi.mocked(probe).mockImplementationOnce(((_cmd: string, _args: string[], opts: any) => {
    const child = localChild(process.execPath, ["-e", "process.stdin.resume(); process.stdout.write(" + JSON.stringify(payload) + ",()=>process.send('ready'))"], { signal: opts.signal, stdio: ["pipe", "pipe", "ignore", "ipc"] });
    child.on("message", () => { c.abort(); child.stdout!.resume(); });
    queueMicrotask(() => child.stdout!.pause());
    child.on("close", () => closed.open());
    return child;
  }) as any);
  const f = fixture({ runUsage: (dir, signal) => runUsageReport(dir, signal) });
  const r = await f.reader.read(a, true, c.signal);
  await closed.wait;
  await tick();
  expect(r.lastAttempt?.outcome).toBe("cancelled");
  expect(f.rows().filter((x) => x.event === quota).map((x) => x.data.windows.rows[0].usedPercent)).toEqual([41]);
});

it("a report flushed on SIGTERM after abort is recorded", async () => {
  const c = new AbortController(), closed = gate<void>();
  const payload = report().stdout + "\n";
  const [init, frame] = payload.trimEnd().split("\n");
  let received = "";
  vi.mocked(probe).mockImplementationOnce(((_cmd: string, _args: string[], opts: any) => {
    const code = "const {port1}=new MessageChannel();port1.on('message',()=>{});process.on('SIGTERM',()=>{process.stdout.write(" + JSON.stringify(frame + "\n") + ",()=>process.exit(0))});process.stdout.write(" + JSON.stringify(init + "\n") + ")";
    const child = localChild(process.execPath, ["-e", code], { signal: opts.signal, stdio: opts.stdio });
    child.stdout!.on("data", (chunk) => { received += chunk; if (received === init + "\n") setImmediate(() => c.abort()); });
    child.on("close", () => closed.open());
    return child;
  }) as any);
  const f = fixture({ runUsage: (dir, signal) => runUsageReport(dir, signal) });
  const r = await f.reader.read(a, true, c.signal);
  await closed.wait;
  await tick();
  expect(r.lastAttempt?.outcome).toBe("cancelled");
  expect(f.rows().filter((x) => x.event === quota).map((x) => x.data.windows.rows[0].usedPercent)).toEqual([41]);
});

it("an aborted partial report creates no facts", async () => {
  const c = new AbortController();
  const f = fixture({ runUsage: async () => { c.abort(); throw Object.assign(Error("partial"), { stdout: extraReport().stdout.slice(0, -1) }); } });
  expect((await f.reader.read(a, true, c.signal)).lastAttempt?.outcome).toBe("cancelled");
  await tick();
  expect(f.rows()).toEqual([]);
});

it("the seven_day_oi spelling is kept in the request log", async () => {
  const info = { ...push, rateLimitType: "seven_day_oi", status: "allowed_warning" };
  expect(formatRateLimitStatus(info)).toContain("7d incl. overage");
  const ledger = new RequestLedger({ piSessionId: "pi", cliSessionId: "cli", requestedModel: "test", pid: undefined, spawnCause: [], systemPromptBytes: 0, toolSchemaBytes: null });
  ledger.beginEpisode("spawn");
  ledger.observe({ type: "rate_limit_event", rate_limit_info: info });
  await flushRequestLedger();
  const rows = readFileSync(join(packageLedgerDir(), "retire.log"), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)).filter((x) => x.type === "rate_limit" && x.processId === ledger.processId);
  expect(rows.map((x) => x.windowType)).toEqual(["seven_day_oi"]);
});

it("a push is recorded on arrival, whatever a later cancelled navigation does", async () => {
  const f = fixture();
  await f.reader.read(a, true);
  f.observeRateLimit("default", push);
  expect(await f.cancelNavigation()).toEqual({ cancel: true });
  expect(f.rows().filter((x) => x.event === quota).map((x) => x.data.method)).toContain("stream-push");
});
