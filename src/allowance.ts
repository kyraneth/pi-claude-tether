/**
 * Claude subscription allowance for pi-tether-core's allowance reader.
 *
 * Two independent sources, kept apart by `sourceScope`:
 * - `usage-report/v1`: an on-demand `/usage` read in a separate, isolated
 *   Claude Code process under the account's own CLAUDE_CONFIG_DIR. It runs a
 *   local command with zero inference (qualified on Claude Code 2.1.321) and
 *   returns the server's current weekly meters and extra-usage state.
 * - `stream/v1`: the single-window `rate_limit_event` Claude Code pushes during
 *   a turn, observed on the account that served it.
 *
 * The lane is the account (`selector`): core keeps each account's evidence in
 * its own slot. Its generation is minted from the CLI's own `auth status`
 * principal, held in memory as a one-way digest, and changes with every login
 * or logout through this tether. Core's public surfaces show every declared
 * account when none is named; for core's singular resolver, an omitted
 * selector is the account that actually served this session's latest turn,
 * never the next failover. Nothing here reads
 * credentials, persists readings or runs at import or registration.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  createAllowanceReader,
  isCode,
  isoToEpochMs,
  ratioToPercent,
  unixSecondsToMs,
  type AllowanceBinding,
  type AllowancePull,
  type AllowanceReader,
  type AllowanceReaderHost,
  type AllowanceRequestBridge,
  type Coverage,
  type Credit,
  type Lane,
  type Meter,
  type Quota,
  type ReasonCode,
} from "pi-tether-core/allowance";
import {
  OVERAGE_DISABLED_REASONS,
  OVERAGE_STATUSES,
  RATE_LIMIT_TYPES,
  knownCode,
} from "./rate-limit.js";

export const ALLOWANCE_PROVIDER = "pi-claude-tether";
export const USAGE_REPORT_SCOPE = "usage-report/v1";
export const STREAM_SCOPE = "stream/v1";
/**
 * Claude Code builds on which `/usage` was qualified as a local, inference-free
 * read. Readings from other builds are kept and
 * flagged `unverified_build`, never withheld.
 */
export const QUALIFIED_USAGE_BUILDS: ReadonlySet<string> = new Set(["2.1.321"]);

/**
 * Core selectors are public codes. A declared name core refuses (one starting
 * with ".") maps to "+" and its hex spelling: "+" is outside the account
 * alphabet ([A-Za-z0-9._-]) but legal for core, so no declared name can
 * collide with a mapped one.
 */
export function selectorFor(account: string): string {
  return isCode(account) ? account : `+${Buffer.from(account, "utf8").toString("hex")}`;
}

/** A meter key or model code: whitespace runs become "-", so the value survives. */
function codeOf(value: string): string | null {
  const code = value.trim().replace(/\s+/gu, "-");
  return isCode(code) ? code : null;
}

export type AuthPrincipal = {
  loggedIn: boolean;
  email?: string;
  orgName?: string;
  authMethod?: string;
  subscriptionType?: string | null;
};

export type ClaudeAllowanceDeps = {
  /** Declared accounts; a selector outside this set is not a lane. */
  accounts(): string[];
  /** The account that actually served this session's latest turn, else the selected one. */
  servingAccount(): string;
  configDir(account: string): string;
  /** `stop` is the extension's lifetime: once aborted, no child starts and a running one is ended. */
  authStatus(configDir: string, stop?: AbortSignal): Promise<AuthPrincipal | undefined>;
  runUsage(
    configDir: string,
    signal: AbortSignal,
    stop?: AbortSignal,
  ): Promise<{ stdout: string; exitCode: number | null }>;
  /** Aborted at extension shutdown. */
  stop?: AbortSignal;
  /** Where `tether.allowance_detail` points are recorded (core's `record`), per instance. */
  recordDetail?: RateLimitDetailRecorder;
  now?(): number;
};

export type RateLimitDetailRecorder = (event: string, data: unknown) => Coverage;

export type ClaudeAllowance = {
  reader: AllowanceReader;
  /**
   * A `rate_limit_event` from a process serving `account`. Recorded as a pushed
   * observation, plus a `tether.allowance_detail` point for threshold and
   * overage detail the portable quota does not carry. Never throws.
   */
  observeRateLimit(
    account: string,
    info: unknown,
    refs?: { processRef?: string | null; episodeRef?: string | null; request?: AllowanceRequestBridge },
  ): void;
  /** A login or logout through this tether: that account's readings are a new generation. */
  accountChanged(account: string): void;
  /** Resolves once every push received so far has been applied (they apply on arrival). */
  settled(): Promise<void>;
};


const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;
const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function accountLane(account: string, verified: boolean): Lane {
  return {
    selector: selectorFor(account),
    scopeRef: null,
    binding: verified ? "verified" : "unverified",
    bindingBasis: verified ? "same-config-home" : "none",
  };
}

/** Claude Code's meter severities that have been observed; anything else is unknown. */
function reportSeverity(value: unknown): Meter["severity"] {
  if (value === "normal") return "ok";
  if (value === "warning") return "warning";
  return "unknown";
}

function streamSeverity(value: unknown): Meter["severity"] {
  if (value === "allowed") return "ok";
  if (value === "allowed_warning") return "warning";
  if (value === "rejected") return "exhausted";
  return "unknown";
}

/** A report row as a meter; `flawed` when a field was unreadable but the row still is. */
function meterFromReportRow(row: unknown): { meter: Meter; flawed: boolean } | null {
  if (!isRecord(row)) return null;
  const kind = text(row.kind);
  if (kind === null) return null;
  const scope = isRecord(row.scope) ? row.scope : null;
  const modelName = scope && isRecord(scope.model) ? text(scope.model.display_name) : null;
  const surfaceName = scope ? text(scope.surface) : null;
  const model = modelName === null ? null : codeOf(modelName);
  const surface = surfaceName === null ? null : codeOf(surfaceName);
  if ((modelName !== null && model === null) || (surfaceName !== null && surface === null)) return null;
  if (row.scope != null && scope === null) return null;
  const percent = num(row.percent);
  if (row.percent != null && percent === null) return null;
  // An unreadable reset (say, no timezone) is unknown, never guessed; the
  // row's percentage still stands.
  const resetsAt = isoToEpochMs(row.resets_at);
  const flawed = row.resets_at != null && resetsAt === null;
  // A scoped meter is distinct from the unscoped one of the same kind.
  const key = codeOf([kind, model ?? "", surface ?? ""].join(":").replace(/:+$/, ""));
  if (key === null) return null;
  const meter: Meter = {
    key,
    pool: text(row.group),
    // The report names a group ("weekly") but not whether the window rolls or
    // follows a calendar, nor its exact length.
    kind: "unknown",
    models: model === null ? null : [model],
    surface,
    applicability: row.is_active === true ? "applies" : "unknown",
    durationMins: null,
    resetsAt,
    resetSource: resetsAt === null ? "none" : "vendor-absolute",
    anchor: null,
    usedPercent: percent,
    usedCount: null,
    remainingPercent: null,
    remainingCount: null,
    limit: null,
    unit: null,
    severity: reportSeverity(row.severity),
  };
  return { meter, flawed };
}

/**
 * One `usage_report` as a portable observation, or undefined when it carries
 * no rate-limit evidence at all (`rate_limits: null`: the CLI could not fetch).
 * `limits: null` keeps earlier windows; `limits: []` is an authoritative empty set.
 */
export function usageReportQuota(
  report: unknown,
  lane: Lane,
  receivedAt: number,
  build: string | null,
): Quota | undefined {
  if (!isRecord(report) || !isRecord(report.rate_limits)) return undefined;
  const rateLimits = report.rate_limits;
  const uncertainty = new Set<ReasonCode>(["clock_first_receipt"]);
  // A build `/usage` was not qualified on may report only part of the set.
  const qualified = build !== null && QUALIFIED_USAGE_BUILDS.has(build);
  if (!qualified) uncertainty.add("unverified_build");

  let windows: Quota["windows"] = null;
  if (Array.isArray(rateLimits.limits)) {
    const rows: Meter[] = [];
    const seen = new Set<string>();
    let complete = true;
    for (const raw of rateLimits.limits) {
      const parsed = meterFromReportRow(raw);
      if (parsed === null) {
        complete = false;
        uncertainty.add("invalid_field");
        continue;
      }
      const { meter, flawed } = parsed;
      if (flawed) uncertainty.add("invalid_field");
      // A named row with neither a figure nor a severity says nothing about
      // its meter now. It marks the set partial, so the earlier reading stays
      // as last observed instead of being replaced by an unknown one.
      if (meter.usedPercent === null && meter.severity === "unknown") {
        complete = false;
        uncertainty.add("missing_field");
        continue;
      }
      // Two rows claiming one meter both stay: core marks the key a conflict
      // and shows neither as current.
      if (seen.has(meter.key)) {
        complete = false;
        uncertainty.add("conflicting_evidence");
      }
      seen.add(meter.key);
      rows.push(meter);
    }
    // Complete: this report is the vendor's full set of rows. False only with
    // positive evidence otherwise (unparsed or conflicting rows, an
    // unqualified build), named in `uncertainty`.
    windows = { complete: complete && qualified, rows };
  } else if (rateLimits.limits != null) {
    uncertainty.add("invalid_field");
  }

  // A present but unreadable extra-usage figure is positive evidence the set
  // is partial: its earlier meter must age, not be retired.
  const partial = () => {
    uncertainty.add("invalid_field");
    if (windows !== null) windows = { ...windows, complete: false };
  };
  let credits: Quota["credits"] = null;
  let paygEnabled: boolean | null = null;
  const extra = rateLimits.extra_usage;
  const extraKnown =
    isRecord(extra) &&
    (typeof extra.is_enabled === "boolean" || num(extra.used_credits) !== null ||
      num(extra.monthly_limit) !== null || num(extra.utilization) !== null);
  if (isRecord(extra) && extraKnown) {
    const enabled = typeof extra.is_enabled === "boolean" ? extra.is_enabled : null;
    paygEnabled = enabled;
    const row: Credit = {
      key: "extra-usage",
      currency: text(extra.currency),
      // Claude Code documents extra-usage amounts in minor units of `currency`.
      scale: "minor",
      balance: null,
      reserved: null,
      available: null,
      spent: num(extra.used_credits),
      spentSince: null,
      spendScope: "unknown",
      cap: num(extra.monthly_limit),
      remainingCap: null,
      uncapped: null,
      enabled,
      resetsAt: null,
    };
    credits = { complete: true, rows: [row] };
    // Its share of the cap, as the CLI reports it: a meter of the same report,
    // present only when it carries a figure, never converted into an amount.
    const utilization = num(extra.utilization);
    if (utilization !== null) {
      const meter: Meter = {
        key: "extra-usage",
        pool: "extra_usage",
        kind: "unknown",
        models: null,
        surface: null,
        applicability: "unknown",
        durationMins: null,
        resetsAt: null,
        resetSource: "none",
        anchor: null,
        usedPercent: utilization,
        usedCount: null,
        remainingPercent: null,
        remainingCount: null,
        limit: null,
        unit: null,
        severity: "unknown",
      };
      windows = windows === null
        ? { complete: false, rows: [meter] }
        : { complete: windows.complete, rows: [...windows.rows, meter] };
    } else if (extra.utilization != null) partial();
  } else if (extra != null && (!isRecord(extra) || extra.utilization != null)) {
    partial();
  }
  // Nothing at all to show is no reading, not an empty successful one.
  if (windows === null && credits === null && paygEnabled === null) return undefined;

  return {
    schema: "pi-provider-quota/v1",
    observationId: randomUUID(),
    provider: ALLOWANCE_PROVIDER,
    lane,
    receivedAt,
    uncertainty: [...uncertainty],
    method: "cli-read",
    sourceKind: "refreshed",
    // The report carries no timestamp.
    clock: { observedAt: receivedAt, basis: "first-receipt", precision: "ms" },
    sourceScope: USAGE_REPORT_SCOPE,
    sequence: null,
    windows,
    credits,
    paygEnabled,
    refusalRef: null,
  };
}

/** A pushed single-window `rate_limit_event` as a portable observation, or undefined if unnamed. */
export function rateLimitQuota(info: unknown, lane: Lane, receivedAt: number): Quota | undefined {
  if (!isRecord(info)) return undefined;
  // An unnamed or unrecognised window is still this push's evidence, on a
  // row of its own.
  const named = text(info.rateLimitType);
  const window = named !== null && RATE_LIMIT_TYPES.has(named) ? named : "unknown";
  const resetsAt = unixSecondsToMs(info.resetsAt);
  const meter: Meter = {
    key: window,
    pool: null,
    kind: "unknown",
    models: null,
    surface: null,
    // The window that governed the request this event answered.
    applicability: window === "unknown" ? "unknown" : "applies",
    durationMins: null,
    resetsAt,
    resetSource: resetsAt === null ? "none" : "vendor-absolute",
    anchor: null,
    usedPercent: ratioToPercent(info.utilization),
    usedCount: null,
    remainingPercent: null,
    remainingCount: null,
    limit: null,
    unit: null,
    severity: streamSeverity(info.status),
  };
  return {
    schema: "pi-provider-quota/v1",
    observationId: randomUUID(),
    provider: ALLOWANCE_PROVIDER,
    lane,
    receivedAt,
    uncertainty:
      window === "unknown"
        ? ["clock_first_receipt", named === null ? "missing_field" : "unknown_code"]
        : ["clock_first_receipt"],
    method: "stream-push",
    sourceKind: "pushed",
    clock: { observedAt: receivedAt, basis: "first-receipt", precision: "ms" },
    sourceScope: STREAM_SCOPE,
    sequence: null,
    // One window per event: it updates that row and never retires the others.
    windows: { complete: false, rows: [meter] },
    credits: null,
    paygEnabled: null,
    refusalRef: null,
  };
}

/** The `/usage` stream-json output: build, whether `usage` is offered, and the report frame. */
export function parseUsageOutput(stdout: string): {
  build: string | null;
  offersUsage: boolean | null;
  report: unknown;
} {
  let build: string | null = null;
  let offersUsage: boolean | null = null;
  let report: unknown;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(frame)) continue;
    if (frame.type === "system" && frame.subtype === "init") {
      build = text(frame.claude_code_version);
      if (Array.isArray(frame.slash_commands)) offersUsage = frame.slash_commands.includes("usage");
    }
    if ("usage_report" in frame) report = frame.usage_report;
  }
  return { build, offersUsage, report };
}

function principalDigest(account: string, configDir: string, status: AuthPrincipal, epoch: number): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        account,
        configDir,
        status.email ?? null,
        status.orgName ?? null,
        status.authMethod ?? null,
        status.subscriptionType ?? null,
        epoch,
      ]),
    )
    .digest("hex")
    .slice(0, 32);
}

export function createClaudeAllowance(pi: AllowanceReaderHost, deps: ClaudeAllowanceDeps): ClaudeAllowance {
  const now = deps.now ?? Date.now;
  /** Bumped by every login or logout through this tether, per account. */
  const epochs = new Map<string, number>();
  /**
   * The config home each resolved binding was checked under. Core passes
   * `pull` the exact object `resolve` returned, so a pull reads under that
   * home; the entry goes with the binding.
   */
  const homes = new WeakMap<AllowanceBinding, { configDir: string; epoch: number }>();

  const accountOf = (selector: string | null | undefined): string | undefined =>
    selector == null ? deps.servingAccount() : deps.accounts().find((name) => selectorFor(name) === selector);

  const reader = createAllowanceReader(pi, {
    provider: ALLOWANCE_PROVIDER,
    // Declared account names from local configuration only; listing them
    // never reads or fetches an account.
    selectors: () => deps.accounts().map(selectorFor),
    /**
     * One login check per call. Core resolves at dispatch and again at
     * settlement, and owns what a mismatch means, including which answer a
     * push joins.
     */
    async resolve(target): Promise<AllowanceBinding> {
      if (deps.stop?.aborted) throw new Error("Claude allowance stopped");
      const account = accountOf(target.selector);
      if (account === undefined || !deps.accounts().includes(account))
        throw new Error("not a declared Claude account");
      const epoch = epochs.get(account) ?? 0;
      const configDir = deps.configDir(account);
      const status = await deps.authStatus(configDir, deps.stop);
      // No answer, or a login or logout through the tether meanwhile: no continuity proof.
      if (status === undefined || (epochs.get(account) ?? 0) !== epoch)
        throw new Error("Claude login check did not answer");
      if (status.loggedIn !== true) {
        const binding = { lane: accountLane(account, false), generation: `logged-out:${account}:${epoch}` };
        homes.set(binding, { configDir, epoch });
        return binding;
      }
      // Only an individual principal tells one login from another: an
      // organization or plan is shared by its members.
      const identified = !!status.email;
      const generation = identified
        ? principalDigest(account, configDir, status, epoch)
        : `unidentified:${account}:${epoch}:${randomUUID()}`;
      const binding = { lane: accountLane(account, identified), generation };
      homes.set(binding, { configDir, epoch });
      return binding;
    },
    async pull(binding, signal): Promise<AllowancePull> {
      const account = accountOf(binding.lane.selector);
      if (account === undefined || deps.stop?.aborted)
        return { at: now(), outcome: "unavailable", reason: "superseded" };
      if (binding.generation.startsWith("logged-out:")) return { at: now(), outcome: "unavailable", reason: "logged_out" };
      // Read under the exact home the login check proved, never a re-derived
      // one, and never across a login change through the tether.
      const home = homes.get(binding);
      if (home === undefined || home.epoch !== (epochs.get(account) ?? 0))
        return { at: now(), outcome: "unavailable", reason: "superseded" };
      let stdout: string;
      let exitCode: number | null = null;
      let failed = false;
      try {
        ({ stdout, exitCode } = await deps.runUsage(home.configDir, signal, deps.stop));
      } catch (error) {
        // A cancelled or failed child can still have delivered a complete
        // report (its drained output); partial output never parses as one.
        stdout = isRecord(error) && typeof error.stdout === "string" ? error.stdout : "";
        failed = true;
      }
      const { build, offersUsage, report } = parseUsageOutput(stdout);
      const quota = usageReportQuota(report, binding.lane, now(), build);
      // A complete report is evidence even if the waiter has gone or the build
      // did not list the command: core records it and settles separately.
      if (quota) {
        if (offersUsage === false) {
          if (!quota.uncertainty.includes("unverified_build")) quota.uncertainty.push("unverified_build");
          if (quota.windows) quota.windows = { ...quota.windows, complete: false };
        }
        return quota;
      }
      if (signal.aborted) return { at: now(), outcome: "cancelled", reason: "cancelled" };
      if (failed) return { at: now(), outcome: "failed", reason: "read_failed" };
      if (offersUsage === false) return { at: now(), outcome: "unavailable", reason: "unsupported" };
      // Text-only output (no report, or `rate_limits: null`): nothing current to show.
      if (exitCode !== 0 && exitCode !== null) return { at: now(), outcome: "failed", reason: "read_failed" };
      return { at: now(), outcome: "unavailable", reason: "source_unavailable" };
    },
    compare(previous, next) {
      // Only receipt order on one process clock; no vendor sequence or time.
      const a = previous.clock?.observedAt;
      const b = next.clock?.observedAt;
      if (typeof a !== "number" || typeof b !== "number") return "unknown";
      return b > a ? "newer" : b < a ? "older" : "equal";
    },
  });

  return {
    reader,
    /**
     * `account` is the one that served the turn, as the provider knows it; it
     * is recorded even if the declarations have changed since.
     * A push carries no proof of which login served it. Core joins it to the
     * lane's accepted login, flagged `unverified_binding` so it shows as
     * uncertain, never as verified; only core knows which login check won.
     * With none accepted it stays on this tether epoch's unverified fallback.
     * Applied on arrival, so core records it in the current owner. It is
     * partial, so it never retires a report's meters.
     */
    observeRateLimit(account, info, refs) {
      try {
        const epoch = epochs.get(account) ?? 0;
        const fallback: AllowanceBinding = {
          lane: accountLane(account, false),
          generation: `push:${account}:${epoch}`,
        };
        const quota = rateLimitQuota(info, fallback.lane, now());
        if (!quota) return;
        reader.observePush(fallback, quota, refs?.request);
        const detail = info as Record<string, unknown>;
        const threshold = ratioToPercent(detail.surpassedThreshold);
        const overageStatus = knownCode(detail.overageStatus, OVERAGE_STATUSES);
        const disabledReason = knownCode(detail.overageDisabledReason, OVERAGE_DISABLED_REASONS);
        const using = typeof detail.isUsingOverage === "boolean" ? detail.isUsingOverage : null;
        if (threshold === null && overageStatus === null && disabledReason === null && using === null) return;
        const write = refs?.request?.record.bind(refs.request) ?? deps.recordDetail;
        write?.("tether.allowance_detail", {
          observationId: randomUUID(),
          provider: ALLOWANCE_PROVIDER,
          at: quota.receivedAt,
          processRef: refs?.processRef ?? null,
          episodeRef: refs?.episodeRef ?? null,
          quotaRef: quota.observationId,
          meterKey: quota.windows?.rows[0]?.key ?? null,
          windowType: quota.windows?.rows[0]?.key ?? null,
          surpassedThreshold: threshold,
          overageStatus,
          overageDisabledReason: disabledReason,
          isUsingOverage: using,
          sourceValue: null,
          sourceUnit: null,
        });
      } catch {
        // Telemetry never changes the turn (design §7.3); the ledger keeps the raw row.
      }
    },
    accountChanged(account) {
      epochs.set(account, (epochs.get(account) ?? 0) + 1);
      // Only this account's slot: the others keep their evidence.
      reader.invalidate(selectorFor(account));
    },
    async settled() {
      // Pushes are applied on arrival; nothing is pending.
    },
  };
}
