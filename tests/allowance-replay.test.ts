/**
 * Claude allowance reader: `/usage` reports and pushed `rate_limit_event`s
 * through pi-tether-core's reader, per account. Design rev5 §13 P4.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createClaudeAllowance,
  parseUsageOutput,
  STREAM_SCOPE,
  USAGE_REPORT_SCOPE,
  type ClaudeAllowanceDeps,
} from "../src/allowance";
import type { Result } from "pi-tether-core/allowance";

const NOW = Date.parse("2026-12-15T00:00:00Z");
const HOUR = 3600_000;

function bus() {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  return {
    events: {
      emit(channel: string, data: unknown) {
        for (const handler of handlers.get(channel) ?? []) handler(data);
      },
      on(channel: string, handler: (data: unknown) => void) {
        if (!handlers.has(channel)) handlers.set(channel, new Set());
        handlers.get(channel)!.add(handler);
        return () => handlers.get(channel)!.delete(handler);
      },
    },
  };
}

const line = (o: unknown) => JSON.stringify(o) + "\n";
const init = (build = "2.1.321", commands = ["usage"]) =>
  line({ type: "system", subtype: "init", claude_code_version: build, slash_commands: commands });
const weekly = (percent: number, model?: string) => ({
  kind: model ? "weekly_scoped" : "weekly_all",
  group: "weekly",
  percent,
  resets_at: new Date(NOW + 72 * HOUR).toISOString(),
  scope: model ? { model: { display_name: model }, surface: null } : null,
  severity: "normal",
  is_active: !model,
});
const extra = { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null };
const report = (limits: unknown, extraUsage: unknown = extra) =>
  init() +
  line({
    type: "assistant",
    message: { model: "<synthetic>", content: [{ type: "text", text: "usage" }] },
    usage_report: { session: {}, rate_limits: { limits, extra_usage: extraUsage } },
  }) +
  line({ type: "result", subtype: "success", is_error: false });
const push = (window: string, utilization: number, resetsAt = NOW + 2 * HOUR, extraInfo = {}) => ({
  status: "allowed",
  rateLimitType: window,
  utilization,
  resetsAt: Math.floor(resetsAt / 1000),
  ...extraInfo,
});

let outputs: Record<string, string[]>;
let serving: string;
let principals: Record<string, { loggedIn: boolean; email?: string }>;
let runs: string[];
let recorded: Array<[string, any]>;

function make(overrides: Partial<ClaudeAllowanceDeps> = {}) {
  const pi = bus();
  const allowance = createClaudeAllowance(pi, {
    accounts: () => ["default", "b"],
    servingAccount: () => serving,
    configDir: (account) => `/profiles/${account}`,
    authStatus: async (dir) => principals[dir.split("/").pop()!],
    runUsage: async (dir) => {
      const account = dir.split("/").pop()!;
      runs.push(account);
      return { stdout: outputs[account]?.shift() ?? "", exitCode: 0 };
    },
    recordDetail: (event, data) => {
      recorded.push([event, data]);
      return { journal: "recorded", trace: "off" };
    },
    ...overrides,
  });
  return { pi, allowance };
}

const views = (result: Result, scope: string) =>
  Object.fromEntries(
    result.sources
      .filter((s) => s.observation.sourceScope === scope)
      .flatMap((s) => s.windows.map((v) => [v.key, v.state])),
  );
const observation = (result: Result, scope: string) =>
  result.sources.find((s) => s.observation.sourceScope === scope)?.observation;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  outputs = {};
  serving = "default";
  principals = {
    default: { loggedIn: true, email: "a@example.test" },
    b: { loggedIn: true, email: "b@example.test" },
  };
  runs = [];
  recorded = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe("Claude allowance reader", () => {
  it("keeps a pushed five-hour window beside a weekly report; the report neither refreshes nor deletes it", async () => {
    const { allowance } = make();
    await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" });
    allowance.observeRateLimit("default", push("five_hour", 0.4));
    await allowance.settled();
    const pushed = observation(await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" }), STREAM_SCOPE)!;
    vi.setSystemTime(NOW + 1000);
    outputs.default = [report([weekly(30), weekly(10, "Fable")])];
    const r = await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" }, true);
    // The push joined the resolved login flagged unverified_binding: shown, never as verified.
    expect(views(r, STREAM_SCOPE)).toEqual({ five_hour: "unbound" });
    expect(observation(r, STREAM_SCOPE)!.uncertainty).toContain("unverified_binding");
    expect(views(r, USAGE_REPORT_SCOPE)).toEqual({ weekly_all: "current", "weekly_scoped:Fable": "current" });
    expect(observation(r, STREAM_SCOPE)!.observationId).toBe(pushed.observationId);
    expect(observation(r, STREAM_SCOPE)!.receivedAt).toBe(pushed.receivedAt);
    const report1 = observation(r, USAGE_REPORT_SCOPE)!;
    expect(report1.method).toBe("cli-read");
    expect(report1.credits).toEqual({ complete: true, rows: [expect.objectContaining({ key: "extra-usage", enabled: false, currency: null, scale: "minor", cap: null, spent: null })] });
    expect(report1.paygEnabled).toBe(false);
    expect(report1.uncertainty).toEqual(["clock_first_receipt"]);
  });

  it("without a push the five-hour window is unknown, never invented from the report", async () => {
    const { allowance } = make();
    outputs.default = [report([weekly(30)])];
    const r = await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" }, true);
    expect(views(r, STREAM_SCOPE)).toEqual({});
    expect(Object.keys(views(r, USAGE_REPORT_SCOPE))).toEqual(["weekly_all"]);
  });

  it("limits: null keeps earlier report windows; an authoritative [] retires only the report's", async () => {
    const { allowance } = make();
    outputs.default = [report([weekly(30)]), report(null), report([])];
    const target = { provider: "pi-claude-tether", selector: "default" };
    await allowance.reader.read(target, true);
    allowance.observeRateLimit("default", push("five_hour", 0.4));
    vi.setSystemTime(NOW + 1000);
    const kept = await allowance.reader.read(target, true);
    expect(views(kept, USAGE_REPORT_SCOPE)).toMatchObject({ weekly_all: "current" });
    vi.setSystemTime(NOW + 2000);
    const retired = await allowance.reader.read(target, true);
    expect(views(retired, USAGE_REPORT_SCOPE).weekly_all ?? "retired").not.toBe("current");
    expect(views(retired, STREAM_SCOPE)).toEqual({ five_hour: "unbound" });
  });

  it("an elapsed reset bars the pushed window from being current", async () => {
    const { allowance } = make();
    allowance.observeRateLimit("default", push("five_hour", 0.9, NOW + HOUR));
    await allowance.settled();
    vi.setSystemTime(NOW + 2 * HOUR);
    const r = await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" });
    expect(views(r, STREAM_SCOPE).five_hour).not.toBe("current");
  });

  it("keeps each account's evidence in its own lane; reading b does not clear default", async () => {
    const { allowance } = make();
    await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" });
    allowance.observeRateLimit("default", push("five_hour", 0.4));
    await allowance.settled();
    outputs.b = [report([weekly(70)])];
    await allowance.reader.read({ provider: "pi-claude-tether", selector: "b" }, true);
    allowance.observeRateLimit("b", push("seven_day", 0.7));
    await allowance.settled();
    const a = await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" });
    expect(views(a, STREAM_SCOPE)).toEqual({ five_hour: "unbound" });
    expect(views(a, USAGE_REPORT_SCOPE)).toEqual({});
    const b = await allowance.reader.read({ provider: "pi-claude-tether", selector: "b" });
    expect(views(b, STREAM_SCOPE)).toEqual({ seven_day: "unbound" });
    expect(views(b, USAGE_REPORT_SCOPE)).toEqual({ weekly_all: "current" });
    expect(runs).toEqual(["b"]);
  });

  it("an omitted selector reads the account that actually served, not the next failover", async () => {
    const { allowance } = make();
    serving = "b";
    outputs.b = [report([weekly(70)])];
    const r = await allowance.reader.read({ provider: "pi-claude-tether" }, true);
    expect(runs).toEqual(["b"]);
    expect(observation(r, USAGE_REPORT_SCOPE)!.lane.selector).toBe("b");
  });

  it("a login change on one account drops only that account's evidence", async () => {
    const { allowance } = make();
    await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" });
    allowance.observeRateLimit("default", push("five_hour", 0.4));
    await allowance.settled();
    outputs.b = [report([weekly(70)])];
    await allowance.reader.read({ provider: "pi-claude-tether", selector: "b" }, true);
    allowance.accountChanged("b");
    const b = await allowance.reader.read({ provider: "pi-claude-tether", selector: "b" });
    expect(b.sources).toEqual([]);
    const a = await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" });
    expect(views(a, STREAM_SCOPE)).toEqual({ five_hour: "unbound" });
  });

  it("a logged-out account is unavailable and never runs /usage", async () => {
    principals.b = { loggedIn: false };
    const { allowance } = make();
    const r = await allowance.reader.read({ provider: "pi-claude-tether", selector: "b" }, true);
    expect(runs).toEqual([]);
    expect(r.lastAttempt).toMatchObject({ outcome: "unavailable", reason: "logged_out" });
  });

  it("text-only output and a CLI without /usage are unavailable, not current", async () => {
    const { allowance } = make();
    outputs.default = [init() + line({ type: "result", subtype: "success" }), init("2.1.321", [])];
    const target = { provider: "pi-claude-tether", selector: "default" };
    const textOnly = await allowance.reader.read(target, true);
    expect(textOnly.lastAttempt).toMatchObject({ outcome: "unavailable", reason: "source_unavailable" });
    vi.setSystemTime(NOW + 1000);
    const unsupported = await allowance.reader.read(target, true);
    expect(unsupported.lastAttempt).toMatchObject({ outcome: "unavailable", reason: "unsupported" });
    expect(unsupported.sources).toEqual([]);
  });

  it("a reading from an unqualified build is kept and flagged, never withheld", async () => {
    const { allowance } = make();
    outputs.default = [report([weekly(30)]).replace("2.1.321", "2.1.999")];
    const r = await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" }, true);
    expect(observation(r, USAGE_REPORT_SCOPE)!.uncertainty).toContain("unverified_build");
    expect(views(r, USAGE_REPORT_SCOPE)).toEqual({ weekly_all: "current" });
  });

  it("two report rows claiming one meter are a conflict, never one replacing the other", async () => {
    const { allowance } = make();
    outputs.default = [report([weekly(10, "Fable"), weekly(90, "Fable")])];
    const r = await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" }, true);
    const quota = observation(r, USAGE_REPORT_SCOPE)!;
    expect(quota.uncertainty).toContain("conflicting_evidence");
    // Both rows are kept; core marks the key a conflict and shows neither as current.
    expect(quota.windows!.complete).toBe(false);
    expect(quota.windows!.rows.map((row) => [row.key, row.usedPercent])).toEqual([
      ["weekly_scoped:Fable", 10],
      ["weekly_scoped:Fable", 90],
    ]);
    expect(views(r, USAGE_REPORT_SCOPE)["weekly_scoped:Fable"]).not.toBe("current");
  });

  it("records threshold and overage detail once, beside the pushed quota", async () => {
    const { allowance } = make();
    await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" });
    allowance.observeRateLimit(
      "default",
      push("seven_day", 0.9, NOW + HOUR, {
        status: "allowed_warning",
        surpassedThreshold: 0.75,
        overageStatus: "rejected",
        overageDisabledReason: "org_level_disabled",
        isUsingOverage: false,
      }),
    );
    await allowance.settled();
    const r = await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" });
    const quota = observation(r, STREAM_SCOPE)!;
    expect(recorded).toHaveLength(1);
    expect(recorded[0][0]).toBe("tether.allowance_detail");
    expect(recorded[0][1]).toMatchObject({
      quotaRef: quota.observationId,
      windowType: "seven_day",
      surpassedThreshold: 75,
      overageStatus: "rejected",
      overageDisabledReason: "org_level_disabled",
      isUsingOverage: false,
    });
    expect(quota.windows!.rows[0]).toMatchObject({ usedPercent: 90, severity: "warning" });
  });

  it("one pushed window never retires another: each event names only its own", async () => {
    const { allowance } = make();
    await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" });
    allowance.observeRateLimit("default", push("five_hour", 0.4));
    vi.setSystemTime(NOW + 1000);
    allowance.observeRateLimit("default", push("seven_day", 0.6));
    await allowance.settled();
    const r = await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" });
    expect(views(r, STREAM_SCOPE)).toEqual({ five_hour: "unbound", seven_day: "unbound" });
  });

  it("a severity Claude Code has not been seen to send is unknown, not ok", async () => {
    const { allowance } = make();
    outputs.default = [report([{ ...weekly(95), severity: "critical" }])];
    const r = await allowance.reader.read({ provider: "pi-claude-tether", selector: "default" }, true);
    expect(observation(r, USAGE_REPORT_SCOPE)!.windows!.rows[0].severity).toBe("unknown");
  });

  it("parses /usage output without trusting text", () => {
    expect(parseUsageOutput("not json\n" + report([weekly(1)]))).toMatchObject({ build: "2.1.321", offersUsage: true });
    expect(parseUsageOutput(init()).report).toBeUndefined();
  });
});
