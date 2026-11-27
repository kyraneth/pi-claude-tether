import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  formatRateLimitStatus,
  allowUsageCredits,
  isOverageBilled,
  rateLimitHeaders,
} from "../src/rate-limit";

describe("formatRateLimitStatus", () => {
  it("does not mistake the overage status for the plan status", () => {
    expect(
      formatRateLimitStatus({ status: "allowed", overageStatus: "rejected" }),
    ).toBeUndefined();
  });
  it("labels a warning without calling it blocked", () => {
    expect(
      formatRateLimitStatus({
        status: "allowed_warning",
        rateLimitType: "seven_day",
      }),
    ).toBe("Claude · 7d near limit");
  });
  it("does not invent a window or reset when either is unusable", () => {
    expect(
      formatRateLimitStatus({
        status: "rejected",
        rateLimitType: {},
        resetsAt: Infinity,
      }),
    ).toBe("Claude · limited");
  });
});

describe("allowUsageCredits", () => {
  beforeEach(() => {
    vi.stubEnv("PI_CLAUDE_TETHER_ALLOW_USAGE_CREDITS", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is off unless explicitly opted in", () => {
    expect(allowUsageCredits()).toBe(false);
    vi.stubEnv("PI_CLAUDE_TETHER_ALLOW_USAGE_CREDITS", "0");
    expect(allowUsageCredits()).toBe(false);
  });

  it('is on for exactly "1"', () => {
    vi.stubEnv("PI_CLAUDE_TETHER_ALLOW_USAGE_CREDITS", "1");
    expect(allowUsageCredits()).toBe(true);
  });

  it("rejects broader truthy spellings", () => {
    for (const value of ["true", "yes", "TRUE", "on"]) {
      vi.stubEnv("PI_CLAUDE_TETHER_ALLOW_USAGE_CREDITS", value);
      expect(allowUsageCredits()).toBe(false);
    }
  });
});

describe("isOverageBilled", () => {
  it("is true only when the CLI says isUsingOverage", () => {
    expect(isOverageBilled({ isUsingOverage: true })).toBe(true);
    expect(isOverageBilled({ isUsingOverage: false })).toBe(false);
    // rateLimitType "overage" alone is the approaching window, not proof
    // this turn was billed to credits.
    expect(isOverageBilled({ rateLimitType: "overage" })).toBe(false);
    expect(isOverageBilled({ isUsingOverage: "yes" })).toBe(false);
    expect(isOverageBilled({})).toBe(false);
    expect(isOverageBilled(undefined)).toBe(false);
    expect(isOverageBilled("overage")).toBe(false);
  });
});

describe("rateLimitHeaders", () => {
  it("maps the single-window event onto the unified family", () => {
    // Exact elidickinson/pi-claude-bridge 0.9.3 shape (rateLimitResponse):
    // status, reset, verbatim representative-claim, the reported window's
    // utilization/reset pair, and the overage status. No per-window
    // status, no inferred percentages.
    expect(
      rateLimitHeaders({
        status: "allowed",
        resetsAt: 1788331200,
        rateLimitType: "five_hour",
        utilization: 0.12,
        overageStatus: "rejected",
        isUsingOverage: false,
      }),
    ).toEqual({
      "anthropic-ratelimit-unified-status": "allowed",
      "anthropic-ratelimit-unified-reset": "1788331200",
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
      "anthropic-ratelimit-unified-5h-utilization": "0.12",
      "anthropic-ratelimit-unified-5h-reset": "1788331200",
      "anthropic-ratelimit-unified-overage-status": "rejected",
    });
  });

  it("maps the overage window onto the overage headers", () => {
    expect(
      rateLimitHeaders({
        status: "allowed_warning",
        resetsAt: 1700001000,
        rateLimitType: "overage",
        utilization: 1.01,
        isUsingOverage: true,
      }),
    ).toEqual({
      "anthropic-ratelimit-unified-status": "allowed_warning",
      "anthropic-ratelimit-unified-reset": "1700001000",
      "anthropic-ratelimit-unified-representative-claim": "overage",
      "anthropic-ratelimit-unified-overage-utilization": "1.01",
      "anthropic-ratelimit-unified-overage-reset": "1700001000",
    });
  });

  it("maps the seven-day windows onto their triplets", () => {
    expect(
      rateLimitHeaders({
        status: "rejected",
        resetsAt: 1788331200,
        rateLimitType: "seven_day",
        utilization: 1.01,
        isUsingOverage: false,
      }),
    ).toMatchObject({
      "anthropic-ratelimit-unified-representative-claim": "seven_day",
      "anthropic-ratelimit-unified-7d-utilization": "1.01",
      "anthropic-ratelimit-unified-7d-reset": "1788331200",
    });
    expect(
      rateLimitHeaders({
        status: "allowed",
        resetsAt: 1788331200,
        rateLimitType: "seven_day_overage_included",
        utilization: 0.55,
      }),
    ).toMatchObject({
      "anthropic-ratelimit-unified-7d_oi-utilization": "0.55",
      "anthropic-ratelimit-unified-7d_oi-reset": "1788331200",
    });
  });

  it("omits absent numerics instead of zeroing them", () => {
    expect(
      rateLimitHeaders({ status: "allowed", rateLimitType: "seven_day" }),
    ).toEqual({
      "anthropic-ratelimit-unified-status": "allowed",
      "anthropic-ratelimit-unified-representative-claim": "seven_day",
    });
  });

  it("ignores unknown windows and non-finite values", () => {
    expect(rateLimitHeaders({})).toEqual({});
    expect(
      rateLimitHeaders({
        status: "allowed",
        resetsAt: NaN,
        rateLimitType: "weekly_scoped",
        utilization: "1.01",
      }),
    ).toEqual({
      "anthropic-ratelimit-unified-status": "allowed",
      "anthropic-ratelimit-unified-representative-claim": "weekly_scoped",
    });
  });
});
