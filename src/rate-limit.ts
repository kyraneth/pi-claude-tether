/** Account rate-limit state from Claude Code's single-window event. */

// Claude Code's window names. "seven_day_oi" is accepted defensively.
function windowAbbreviation(window: unknown): string | undefined {
  switch (window) {
    case "five_hour":
      return "5h";
    case "seven_day":
      return "7d";
    case "seven_day_overage_included":
    case "seven_day_oi":
      return "7d_oi";
    case "overage":
      return "overage";
  }
}

/** Pi's status row is plain text. Programmatic consumers use rateLimitHeaders. */
export function formatRateLimitStatus(
  info: Record<string, unknown>,
  account?: string,
): string | undefined {
  const state =
    info.status === "rejected"
      ? "limited"
      : info.status === "allowed_warning"
        ? "near limit"
        : undefined;
  if (state === undefined) return undefined;

  const window = windowAbbreviation(info.rateLimitType);
  const label = window === "7d_oi" ? "7d incl. overage" : window;
  const status = `Claude${account ? ` ${account}` : ""} · ${label ? `${label} ` : ""}${state}`;
  if (state !== "limited" || typeof info.resetsAt !== "number") return status;

  const reset = new Date(info.resetsAt * 1000);
  if (!Number.isFinite(reset.getTime())) return status;
  return `${status} · resets ${reset.toISOString().slice(5, 16).replace("T", " ")} UTC`;
}

/**
 * Opt-in to allow turns billed to usage credits/overage (default: fail
 * them). Same name as dmmulroy/pi-claude-tether and @pi-plugins/claude-cli,
 * where PI_CLAUDE_TETHER_ALLOW_USAGE_CREDITS=1 likewise continues after an
 * overage charge instead of stopping the call.
 */
export function allowUsageCredits(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (env.PI_CLAUDE_TETHER_ALLOW_USAGE_CREDITS ?? "") === "1";
}

/**
 * True when the CLI reports this turn was billed to overage/usage credits.
 * The CLI's own field; anything else (absent, false, truthy non-boolean)
 * means plan billing, never an inferred allowance percentage.
 */
export function isOverageBilled(info: unknown): boolean {
  return (
    !!info &&
    typeof info === "object" &&
    (info as { isUsingOverage?: unknown }).isUsingOverage === true
  );
}

/**
 * The CLI's single-window rate-limit state as `anthropic-ratelimit-unified-*`
 * response headers, for Pi's after_provider_response (the provider-call
 * options.onResponse hook).
 *
 * Exact shape of elidickinson/pi-claude-bridge 0.9.3's passthrough
 * (`package/src/rate-limit.ts` rateLimitResponse: status, reset,
 * representative-claim, overage-status/reset, per-window utilization/reset
 * triplets), so quota extensions that read the built-in anthropic
 * provider's headers accept this provider without other changes. The
 * bridge's SDK event carries several windows at once; the CLI's
 * stream-json event carries one, so the single reported window supplies
 * its window's pair. Only observed values travel: absent numerics are
 * omitted, never zeroed. Header values are strings, as ProviderResponse
 * headers require.
 */
export function rateLimitHeaders(
  info: Record<string, unknown>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const text = (value: unknown): string | undefined =>
    typeof value === "string" && value.length > 0 ? value : undefined;
  const num = (value: unknown): string | undefined =>
    typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : undefined;
  const set = (name: string, value: string | undefined): void => {
    if (value !== undefined)
      headers[`anthropic-ratelimit-unified-${name}`] = value;
  };
  set("status", text(info.status));
  set("reset", num(info.resetsAt));
  // The window-agnostic claim, verbatim ("five_hour", "seven_day",
  // "overage"): clients do time math on the window triplets, not this.
  set("representative-claim", text(info.rateLimitType));
  set("overage-status", text(info.overageStatus));
  // The reported window supplies its own utilization/reset pair.
  const abbreviation = windowAbbreviation(info.rateLimitType);
  if (abbreviation !== undefined) {
    set(`${abbreviation}-utilization`, num(info.utilization));
    set(`${abbreviation}-reset`, num(info.resetsAt));
  }
  return headers;
}

/** A reset time only when it is a finite epoch second that names a real date. */
export function validResetsAt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Number.isFinite(new Date(value * 1000).getTime()) ? value : undefined;
}

/** ISO text for a stored reset, never throwing on an unreadable one. */
export function resetText(resetsAt: number | null | undefined): string {
  const valid = validResetsAt(resetsAt);
  return valid === undefined ? "reset unknown" : new Date(valid * 1000).toISOString();
}

/** What a `rejected` rate-limit event says, through one validating projection. */
export type RateLimitRejection = {
  resetsAt?: number;
  rateLimitType?: string;
  overageDisabledReason?: string;
};

export function rejectionOf(info: unknown): RateLimitRejection | undefined {
  const rate = info as Record<string, unknown> | null;
  if (!rate || typeof rate !== "object" || rate.status !== "rejected") return undefined;
  return {
    resetsAt: validResetsAt(rate.resetsAt),
    rateLimitType: typeof rate.rateLimitType === "string" ? rate.rateLimitType : undefined,
    overageDisabledReason:
      typeof rate.overageDisabledReason === "string" ? rate.overageDisabledReason : undefined,
  };
}

/**
 * Claude Code 2.1.321's own enumerations for pushed rate-limit detail. A value
 * outside them is recorded as "unknown", never as its raw text: the field is
 * public and a free-form string could carry identity.
 */
export const OVERAGE_DISABLED_REASONS: ReadonlySet<string> = new Set([
  "overage_not_provisioned", "org_level_disabled", "org_level_disabled_until",
  "out_of_credits", "seat_tier_level_disabled", "member_level_disabled",
  "seat_tier_zero_credit_limit", "group_zero_credit_limit", "member_zero_credit_limit",
  "org_service_level_disabled", "no_limits_configured", "fetch_error", "unknown",
]);
export const OVERAGE_STATUSES: ReadonlySet<string> = new Set(["allowed", "allowed_warning", "rejected"]);
export const RATE_LIMIT_TYPES: ReadonlySet<string> = new Set([
  "five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet",
  "seven_day_overage_included", "seven_day_oi", "overage",
]);

/** A known public code, "unknown" for any other present value, null when absent. */
export function knownCode(value: unknown, known: ReadonlySet<string>): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && known.has(value) ? value : "unknown";
}
