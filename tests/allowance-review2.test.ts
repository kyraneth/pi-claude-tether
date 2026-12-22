// Allowance review round 2, kept as regressions (fixture from the review:
// real adapter, pinned core reader and recorder, fake Pi session JSONL).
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
  selectorFor,
  type ClaudeAllowanceDeps,
  type AuthPrincipal,
} from "../src/allowance";
import { RequestLedger, flushRequestLedger } from "../src/request-ledger";
import { packageLedgerDir } from "../src/data-dir";
import { parseAccountSet } from "../src/accounts";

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
    rows: () => branch.map((row) => row.data),
    readDisk: () => readFileSync(file, "utf8"),
    tool: tools[0],
    command: commands[0],
  };
}


const who = (user: string) => ({ loggedIn: true, email: user+"@example.invalid" });
const quota = "pi.provider.quota", detail = "tether.allowance_detail";

it("a dotted account and a literal name that look alike get distinct selectors", async () => {
  const names = parseAccountSet(".work,account-2e776f726b");
  expect(new Set(names.map(selectorFor)).size).toBe(2);
  const f = fixture({ accounts: () => names });
  await f.tool.execute("literal", { targets: [{ provider, selector: names[1] }], refresh: true });
  expect(f.runs).toEqual(["account-2e776f726b"]);
  const broad = await f.tool.execute("all", { targets: [{ provider }] });
  expect(broad.details.results.map((r: any) => r.target.selector)).toEqual([selectorFor(".work"), names[1]]);
});

it("a dotted account's push lands on its own selector, never the look-alike's", async () => {
  const names = parseAccountSet("account-2e776f726b,.work");
  const f = fixture({ accounts: () => names });
  f.observeRateLimit(".work", push);
  await f.settled();
  expect(selectorFor(".work")).not.toBe(names[0]);
  expect(f.rows()[0].data.lane.selector).toBe(selectorFor(".work"));
  expect((await f.reader.read({ provider, selector: names[0] })).sources).toEqual([]);
});

it("a failed cache check does not suppress the next healthy refresh", async () => {
  let failed = false;
  const f = fixture({ authStatus: async () => (failed ? undefined : who("a")) });
  await f.reader.read(a, true);
  failed = true;
  await f.reader.read(a);
  failed = false;
  f.runs.length = 0;
  expect((await f.reader.read(a, true)).lastAttempt?.outcome).toBe("ok");
  expect(f.runs).toEqual(["default"]);
});

it("a report whose settlement check fails is never certified for the earlier login", async () => {
  let user = "A",
    failed = false;
  const f = fixture({
    authStatus: async () => (failed ? undefined : who(user)),
    runUsage: async () => {
      user = "B";
      failed = true;
      return report([{ kind: "weekly_all", percent: 88, severity: "normal", is_active: true }]);
    },
  });
  const result = await f.reader.read(a, true);
  expect(result.lastAttempt?.outcome).not.toBe("ok");
  // The report is journaled, not withheld.
  expect(f.rows().some((x) => x.event === quota && x.data.windows?.rows[0]?.usedPercent === 88)).toBe(true);
  failed = false;
  user = "A";
  for (const source of (await f.reader.read(a)).sources)
    expect(source.observation.windows?.rows[0]?.usedPercent).not.toBe(88);
});

it("a push joins the resolved login flagged unverified, and a check finding another login retires it", async () => {
  let user = "A";
  const f = fixture({ authStatus: async () => who(user) });
  await f.reader.read(a, true);
  user = "B";
  f.observeRateLimit("default", push);
  const pushed = f.rows().find((x) => x.event === quota && x.data.method === "stream-push")!.data;
  expect(pushed.uncertainty).toContain("unverified_binding");
  // The next check finds B: a new generation, which retires the joined push.
  const view = await f.reader.read(a);
  expect(view.sources.find((s) => s.observation.method === "stream-push")).toBeUndefined();
});

it("a push after a read leaves the report's weekly rows in place", async () => {
  const f = fixture();
  await f.reader.read(a, true);
  f.observeRateLimit("default", push);
  const view = await f.reader.read(a);
  const states = Object.fromEntries(view.sources.flatMap((s) => s.windows.map((w: any) => [w.key, w.state])));
  expect(states).toMatchObject({ weekly_all: "current", five_hour: "unbound" });
});

it("a push held across a branch change is not appended on the new branch", async () => {
  let release!: (v: AuthPrincipal) => void;
  const p = new Promise<AuthPrincipal>((r) => {
    release = r;
  });
  const f = fixture({ authStatus: async (name) => (name === "b" ? who("b") : p) });
  f.observeRateLimit("b", push);
  await f.settled();
  f.observeRateLimit("default", push);
  await Promise.resolve();
  f.navigate();
  release(who("a"));
  await f.settled();
  expect(f.rows().map((x) => x.event)).toEqual(["other-branch"]);
});

it("two hosts keep their own detail recorder", async () => {
  const first = fixture(),
    second = fixture();
  first.start("first");
  second.start("second");
  first.observeRateLimit("default", push);
  await first.settled();
  expect(first.rows().map((x) => x.event)).toEqual([quota, detail]);
  expect(second.rows()).toEqual([]);
});

it("a push queued before Pi's awaited session_start is not appended to the new session", async () => {
  const f = fixture();
  await f.reader.read(a, true);
  f.observeRateLimit("default", push);
  await f.start("replacement", true);
  await f.settled();
  expect(f.rows()).toEqual([]);
});

it("a complete report carried by an aborted child's error is recorded; the waiter stays cancelled", async () => {
  const c = new AbortController();
  const payload = report().stdout + "\n";
  let received = "";
  let done!: () => void;
  const closed = new Promise<void>((r) => {
    done = r;
  });
  vi.mocked(probe).mockImplementationOnce(((_cmd: string, _args: string[], opts: any) => {
    const child = localChild(
      process.execPath,
      ["-e", "process.stdin.resume(); process.stdout.write(" + JSON.stringify(payload) + ")"],
      { signal: opts.signal, stdio: ["pipe", "pipe", "ignore"] },
    );
    child.stdout.on("data", (chunk) => {
      received += chunk;
      if (received === payload) setImmediate(() => c.abort());
    });
    child.on("close", () => done());
    return child;
  }) as any);
  const f = fixture({ runUsage: (dir, signal) => runUsageReport(dir, signal) });
  const r = await f.reader.read(a, true, c.signal);
  await closed;
  await new Promise((resolve) => setImmediate(resolve));
  expect(r.lastAttempt?.outcome).toBe("cancelled");
  expect(f.rows().filter((x) => x.event === quota).map((x) => x.data.windows.rows[0].usedPercent)).toEqual([41]);
});

it("a complete weekly-only report retires an extra-usage meter Claude stopped reporting; the journal keeps it", async () => {
  let t = Date.now();
  let extra: any = { is_enabled: true, utilization: 73, currency: "USD", monthly_limit: 100, used_credits: 73 };
  // A qualified build's report is the vendor's full set (complete).
  const qualified = () => {
    const r = report(undefined, ["usage"], extra);
    return { ...r, stdout: r.stdout.replace("2.1.999", "2.1.321") };
  };
  const f = fixture({ now: () => ++t, runUsage: async () => qualified() });
  const first = await f.reader.read(a, true);
  expect(first.sources[0].windows.find((w: any) => w.key === "extra-usage")?.state).toBe("current");
  extra = null;
  const second = await f.reader.read(a, true);
  expect(second.sources.flatMap((s) => s.windows.filter((w: any) => w.state === "current").map((w: any) => w.key))).not.toContain("extra-usage");
  expect(f.rows().filter((x) => x.event === quota).flatMap((x) => x.data.windows.rows.map((r: any) => [r.key, r.usedPercent]))).toContainEqual(["extra-usage", 73]);
});

it("an empty extra_usage object is no credit evidence", async () => {
  const f = fixture({ runUsage: async () => report(null, ["usage"], {}) });
  const r = await f.reader.read(a, true);
  expect(r.lastAttempt?.outcome).not.toBe("ok");
  expect(f.rows()).toEqual([]);
});

it("pushed codes outside Claude Code's own are recorded as unknown in the ledger and the journal", async () => {
  const ledger = new RequestLedger({ piSessionId: "pi", cliSessionId: "cli", requestedModel: "test", pid: undefined, spawnCause: [], systemPromptBytes: 0, toolSchemaBytes: null });
  const info = { ...push, rateLimitType: "window@example.invalid", status: "s@example.invalid", overageStatus: "status@example.invalid", overageDisabledReason: "reason@example.invalid" };
  ledger.beginEpisode("spawn");
  ledger.observe({ type: "rate_limit_event", rate_limit_info: info });
  await flushRequestLedger();
  const log = readFileSync(join(packageLedgerDir(), "retire.log"), "utf8");
  expect(log).not.toContain("@example.invalid");
  const f = fixture();
  f.observeRateLimit("default", info);
  await f.settled();
  expect(f.rows()[1].data).toMatchObject({ windowType: "unknown", overageStatus: "unknown", overageDisabledReason: "unknown" });
  expect(f.readDisk()).not.toContain("@example.invalid");
});

it("a failed login check on a cold read reads nothing and is never a logout", async () => {
  const f = fixture({ authStatus: async () => undefined });
  const r = await f.reader.read(a, true);
  expect(r.lastAttempt).toMatchObject({ outcome: "unavailable", reason: "unverified_binding" });
  expect(f.runs).toEqual([]);
});

it("an unqualified build's report is partial: it retires no meter", async () => {
  let extra: any = { is_enabled: true, utilization: 73, currency: "USD", monthly_limit: 100, used_credits: 73 };
  let t = Date.now();
  const f = fixture({ now: () => ++t, runUsage: async () => report(undefined, ["usage"], extra) });
  await f.reader.read(a, true);
  extra = null;
  await f.reader.read(a, true);
  const last = f.rows().filter((x) => x.event === quota).at(-1)!.data;
  expect(last.windows.complete).toBe(false);
  expect(last.uncertainty).toContain("unverified_build");
});
