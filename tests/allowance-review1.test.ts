// Allowance review round 1, kept as regressions: the fixture uses the pinned
// core reader and recorder with a fake Pi session backed by scratch JSONL.
import { it, expect } from "vitest";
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
  const dir = mkdtempSync(join(tmpdir(), "review1-"));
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
  const start = (id: string) => {
    branch = [];
    file = join(dir, id + ".jsonl");
    pi.events.emit(
      "session_start",
      {},
      {
        sessionManager: {
          getSessionFile: () => file,
          getSessionId: () => id,
          getLeafId: () => branch.at(-1)?.id ?? null,
          getBranch: () => branch,
          getEntries: () => branch,
        },
      },
    );
  };
  start("initial");
  return {
    ...instance,
    runs,
    start,
    rows: () => branch.map((row) => row.data),
    readDisk: () => readFileSync(file, "utf8"),
    tool: tools[0],
    command: commands[0],
  };
}

// Allowance review round 1: each case below was a reproduced defect; these
// assert the corrected behaviour. The singular-path lane erasures go to
// pi-tether-core, which owns them.

it("a shared organization alone never proves the same user: the reading stays unverified", async () => {
  let user = "one";
  const f = fixture({
    authStatus: async () => ({ loggedIn: true, orgName: "SharedExample", subscriptionType: "team" }),
    runUsage: async () =>
      report([{ kind: "weekly_all", percent: user === "one" ? 41 : 88, severity: "normal", is_active: true }]),
  });
  await f.reader.read(a, true);
  user = "two";
  const r = await f.reader.read(a);
  for (const source of r.sources) expect(source.observation.lane.binding).not.toBe("verified");
});

it("two report rows for one meter are both journaled and neither is current", async () => {
  const f = fixture({
    runUsage: async () =>
      report([10, 90].map((percent) => ({ kind: "weekly_all", percent, severity: "normal", is_active: true }))),
  });
  const r = await f.reader.read(a, true);
  expect(f.rows()[0].data.uncertainty).toContain("conflicting_evidence");
  expect(f.rows()[0].data.windows.rows.map((v: any) => v.usedPercent)).toEqual([10, 90]);
  expect(r.sources[0].windows[0].state).not.toBe("current");
});

it("a push queued before a login change never joins the replacement login", async () => {
  let release!: (v: AuthPrincipal | undefined) => void;
  const pending = new Promise<AuthPrincipal | undefined>((r) => {
    release = r;
  });
  let first = true;
  const f = fixture({
    authStatus: async () => {
      if (first) {
        first = false;
        return pending;
      }
      return { loggedIn: true, email: "replacement@example.invalid" };
    },
  });
  f.observeRateLimit("default", { ...push, utilization: 0.6 });
  await Promise.resolve();
  f.observeRateLimit("default", push);
  f.accountChanged("default");
  release(undefined);
  await f.settled();
  const old = (await f.reader.read(a)).sources.find((s) => s.observation.windows?.rows[0]?.usedPercent === 72);
  if (old) {
    expect(old.observation.lane.binding).toBe("unverified");
    expect(old.windows[0].state).not.toBe("current");
  }
});

it("a push received before a session change is not appended to the replacement session", async () => {
  let release!: (v: AuthPrincipal) => void;
  const pending = new Promise<AuthPrincipal>((r) => {
    release = r;
  });
  const f = fixture({ authStatus: () => pending });
  f.observeRateLimit("default", push);
  await Promise.resolve();
  f.start("replacement");
  release({ loggedIn: true, email: "initial@example.invalid" });
  await f.settled();
  expect(f.rows()).toEqual([]);
});

it("a failed login check is never a logout and reads nothing", async () => {
  let failed = false;
  const f = fixture({
    authStatus: async () => (failed ? undefined : { loggedIn: true, email: "control@example.invalid" }),
  });
  await f.reader.read(a, true);
  f.runs.length = 0;
  failed = true;
  const r = await f.reader.read(a, true);
  // Core owns what an unproven login means for earlier readings.
  expect(r.lastAttempt).toMatchObject({ outcome: "unavailable", reason: "unverified_binding" });
  expect(f.runs).toEqual([]);
});

it("a report with no evidence at all is not a successful refresh", async () => {
  const f = fixture({ runUsage: async () => report(null) });
  const result = await f.reader.read(a, true);
  expect(result.lastAttempt?.outcome).not.toBe("ok");
  expect(f.rows()).toEqual([]);
});

it("a complete report is kept and flagged when init did not list the command", async () => {
  const f = fixture({ runUsage: async () => report(undefined, []) });
  await f.reader.read(a, true);
  expect(f.rows()).toHaveLength(1);
  expect(f.rows()[0].data.uncertainty).toContain("unverified_build");
});

it("a complete report that arrives as the waiter cancels is still recorded", async () => {
  const c = new AbortController();
  const f = fixture({
    runUsage: async () => {
      c.abort();
      return report();
    },
  });
  await f.reader.read(a, true, c.signal);
  await new Promise((resolve) => setImmediate(resolve));
  expect(f.rows().map((x) => x.event ?? "pi.provider.quota").length).toBeGreaterThan(0);
});

it("an unnamed push keeps its quota and detail on an unknown window", async () => {
  const f = fixture();
  f.observeRateLimit("b", { status: "rejected", isUsingOverage: true, surpassedThreshold: 0.9, resetsAt: push.resetsAt });
  await f.settled();
  expect(f.rows().map((x) => x.event)).toEqual(["pi.provider.quota", "tether.allowance_detail"]);
  const quota = f.rows()[0].data;
  expect(quota.windows.rows[0]).toMatchObject({ key: "unknown", severity: "exhausted", applicability: "unknown" });
  expect(quota.uncertainty).toContain("missing_field");
});

it("a dotted account name maps to a public selector and keeps its push", async () => {
  const names = parseAccountSet("default,.work");
  const f = fixture({ accounts: () => names });
  f.observeRateLimit(".work", push);
  await f.settled();
  expect(f.rows().map((x) => x.event)).toEqual(["pi.provider.quota", "tether.allowance_detail"]);
  expect(f.rows()[0].data.lane.selector).toBe(selectorFor(".work"));
  const result = await f.tool.execute("q", { targets: [{ provider }] });
  expect(result.details.results.map((r: any) => r.target.selector)).toEqual(["default", selectorFor(".work")]);
});

it("a model display name with spaces keeps its scoped meter", async () => {
  const f = fixture({
    runUsage: async () =>
      report([{ kind: "weekly_scoped", percent: 67, severity: "warning", scope: { model: { display_name: "Claude Sonnet" } } }]),
  });
  await f.reader.read(a, true);
  expect(f.rows()[0].data.windows.rows).toMatchObject([
    { key: "weekly_scoped:Claude-Sonnet", models: ["Claude-Sonnet"], usedPercent: 67 },
  ]);
});

it("extra_usage utilization is a meter of the report, never converted", async () => {
  const f = fixture({
    runUsage: async () =>
      report(null, ["usage"], { is_enabled: true, utilization: 73, currency: "USD", monthly_limit: null, used_credits: null }),
  });
  const r = await f.reader.read(a, true);
  expect(f.rows()[0].data.windows.rows).toMatchObject([{ key: "extra-usage", usedPercent: 73 }]);
  expect(f.rows()[0].data.credits.rows[0]).toMatchObject({ enabled: true, spent: null, cap: null });
  expect(r.sources[0].windows.find((w: any) => w.key === "extra-usage")?.state).toBe("current");
});

it("an overage reason outside Claude Code's codes is recorded as unknown, in the ledger and the journal", async () => {
  const ledger = new RequestLedger({
    piSessionId: "pi",
    cliSessionId: "cli",
    requestedModel: "test",
    pid: undefined,
    spawnCause: [],
    systemPromptBytes: 0,
    toolSchemaBytes: null,
  });
  ledger.beginEpisode("spawn");
  ledger.observe({
    type: "rate_limit_event",
    rate_limit_info: { ...push, overageDisabledReason: "Disabled for private@example.invalid" },
  });
  await flushRequestLedger();
  const log = readFileSync(join(packageLedgerDir(), "retire.log"), "utf8");
  expect(log).not.toContain("private@example.invalid");
  expect(log).toContain('"overageDisabledReason":"unknown"');
  const f = fixture({
    authStatus: async () => ({ loggedIn: true, email: "private@example.invalid", orgName: "FixturePrivateOrg" }),
  });
  f.observeRateLimit("default", { ...push, overageDisabledReason: "FixturePrivateOrg" });
  f.observeRateLimit("default", { ...push, overageDisabledReason: "org_level_disabled" });
  await f.settled();
  expect(f.readDisk()).not.toContain("FixturePrivateOrg");
  const reasons = f.rows().filter((x) => x.event === "tether.allowance_detail").map((x) => x.data.overageDisabledReason);
  expect(reasons).toEqual(["unknown", "org_level_disabled"]);
});
