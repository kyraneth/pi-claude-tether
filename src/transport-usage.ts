import { applyTetherUsage, type TetherUsageInput } from "pi-tether-core/usage";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ClaudeModelUsage, ClaudeUsage } from "./types.js";
import { isNewerThanTestedCli } from "./context-policy.js";

const fields = [
  ["input_tokens", "inputTokens", "input"],
  ["output_tokens", "outputTokens", "output"],
  ["cache_read_input_tokens", "cacheReadInputTokens", "cacheRead"],
  ["cache_creation_input_tokens", "cacheCreationInputTokens", "cacheWrite"],
] as const;

type Counter = (typeof fields)[number][0];
export type UsageCounts = Partial<Record<Counter, number>>;
export const ZERO_USAGE: Required<UsageCounts> = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

export function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function amount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function mapCounts(
  fn: (key: Counter, i: number) => number | undefined,
): UsageCounts {
  const counts: UsageCounts = {};
  fields.forEach(([key], i) => {
    const value = count(fn(key, i));
    if (value !== undefined) counts[key] = value;
  });
  return counts;
}

export function usageCounts(usage?: ClaudeUsage): UsageCounts {
  return mapCounts((key) => usage?.[key]);
}

/**
 * Combine independent spends (cycles, episodes, failover attempts).
 *
 * A counter missing from either included spend stays unknown. Only an
 * absent scope (`undefined`, not a scope that reported no counters) is the
 * identity. In particular, a sum of disjoint observations stays incomplete
 * when a later cycle reports the missing fields.
 */
export function addUsage(a: UsageCounts | undefined, b: UsageCounts | undefined): UsageCounts {
  if (a === undefined) return { ...b };
  if (b === undefined) return { ...a };
  return mapCounts((key) => {
    const x = a[key];
    const y = b[key];
    return x === undefined || y === undefined ? undefined : x + y;
  });
}

/**
 * Reconcile alternate totals for the same spend (stream-observed vs
 * result-derived, main-turn vs process delta). An observed counter is kept
 * even when the other source lacks it: selecting a genuine observation
 * invents nothing. Only a negative remainder forbids this fallback (see
 * subtractReported); the caller clears such counters from the selection.
 */
export function maxUsage(a: UsageCounts, b: UsageCounts): UsageCounts {
  return mapCounts((key) => {
    const x = a[key], y = b[key];
    return x === undefined ? y : y === undefined ? x : Math.max(x, y);
  });
}

/**
 * Subtract spend already surfaced by Pi for this same turn.
 *
 * A counter the turn total lacks stays unknown. A remainder below zero is
 * source disagreement (the total moved backwards past what was reported),
 * not a zero: the counter stays unknown and the raw negative is returned
 * as evidence. The caller flags the disagreement and must not repopulate
 * the counter from another source.
 */
export function subtractReported(
  a: UsageCounts,
  reported: UsageCounts,
): { remaining: UsageCounts; negative: Partial<Record<keyof UsageCounts, number>> } {
  const remaining: UsageCounts = {};
  const negative: Partial<Record<keyof UsageCounts, number>> = {};
  for (const [key] of fields) {
    const total = a[key], earlier = reported[key];
    // The first episode has an explicit zero baseline. A missing earlier
    // tally in a later episode cannot justify charging the whole prompt.
    if (total === undefined || earlier === undefined) continue;
    const remainder = total - earlier;
    if (remainder < 0) negative[key] = remainder;
    else remaining[key] = remainder;
  }
  return { remaining, negative };
}

/** Capture only whitelisted numeric fields, never vendor-provided keys or bodies. */
export function modelSnapshot(modelUsage?: Record<string, ClaudeModelUsage>) {
  const rows = Object.values(modelUsage ?? {}).map((row) => ({
    tokens: mapCounts((_key, i) => row?.[fields[i]![1]]),
    costUsd: amount(row?.costUSD) ?? null,
  }));
  // Preserve the sum of observed values for comparison, but do not use a
  // subtotal as a complete process baseline.
  const totals = mapCounts((key) => {
    const values = rows.flatMap(row => row.tokens[key] ?? []);
    return values.length ? values.reduce((sum, n) => sum + n, 0) : undefined;
  });
  const complete = mapCounts((key) => rows.every((row) => row.tokens[key] !== undefined) ? totals[key] : undefined);
  return { rows, totals, complete };
}

export function processDelta(
  current: UsageCounts,
  baseline: UsageCounts,
): UsageCounts {
  // An absent or reset baseline is not zero. Raw counters remain evidence;
  // charging them as this turn would charge some earlier turns again.
  return mapCounts((key) =>
    current[key] !== undefined && baseline[key] !== undefined
      ? current[key] - baseline[key]
      : undefined,
  );
}

export function resultCost(value: unknown) {
  return amount(value);
}

export function applyClaudeUsage(
  output: AssistantMessage,
  model: Model<any>,
  counts: UsageCounts,
  contextTokens: number | undefined,
  versions: readonly (string | undefined)[],
  basis: string,
  reconciliation: Record<string, unknown>,
  uncertainReconciliation: boolean,
) {
  const input = counts.input_tokens ?? null;
  const outputTokens = counts.output_tokens ?? null;
  const cacheRead = counts.cache_read_input_tokens ?? null;
  const cacheWrite = counts.cache_creation_input_tokens ?? null;
  const totalTokens = count(
    fields.reduce((total, [key]) => total + (counts[key] ?? 0), 0),
  );
  const versionVerified = versions.some(
    (version) => version !== undefined && isNewerThanTestedCli(version),
  )
    ? false
    : versions.length > 0 && versions.every((version) => version !== undefined)
      ? true
      : null;
  const reasons = [
    "Claude does not report a separate reasoning counter; output includes any reported reasoning",
  ];
  if (fields.some(([key]) => counts[key] === undefined))
    reasons.push("some token counters were not reported or attributable");
  if (contextTokens === undefined)
    reasons.push("latest prompt occupancy not reported");
  if (versionVerified !== true)
    reasons.push(
      versionVerified === false
        ? "Claude CLI version is newer than tested"
        : "Claude CLI version unobserved",
    );
  if (uncertainReconciliation)
    reasons.push(
      "Claude counter sources disagree or are incomplete; see reconciliation",
    );
  // Pi's catalog prices are an estimate, not the subscription charge. Keep
  // the existing per-component pricing (including extended cache writes).
  const priced = fields.some(([, , key]) => model.cost[key] > 0);
  const nativeCost = output.usage.cost;
  const cost: TetherUsageInput["cost"] = priced
    ? {
        input: input === null ? null : nativeCost.input,
        output: outputTokens === null ? null : nativeCost.output,
        cacheRead: cacheRead === null ? null : nativeCost.cacheRead,
        cacheWrite: cacheWrite === null ? null : nativeCost.cacheWrite,
        total: fields.every(([key]) => counts[key] !== undefined)
          ? nativeCost.total
          : null,
        basis: "list-price-estimate",
      }
    : undefined;
  const data: TetherUsageInput = {
    input,
    output: outputTokens,
    cacheRead,
    cacheWrite,
    reasoning: null,
    contextTokens: contextTokens ?? null,
    // Do not mistake a known subtotal for a full turn total.
    totalTokens: fields.every(([key]) => counts[key] !== undefined)
      ? (totalTokens ?? null)
      : null,
    basis,
    versionVerified,
    reason: reasons.join("; "),
    reconciliation: {
      ...reconciliation,
      cacheWrite1h: output.usage.cacheWrite1h ?? null,
      ...(priced ? { priceTable: { source: "pi-catalog", model: model.id } } : {}),
    },
    cost,
  };
  applyTetherUsage(output, data);
}
