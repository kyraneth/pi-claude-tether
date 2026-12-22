/** Metadata-only measurement. retire.log remains the single JSONL owner. */
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { packageLedgerDir } from "./data-dir.js";
import { OVERAGE_DISABLED_REASONS, OVERAGE_STATUSES, RATE_LIMIT_TYPES, knownCode } from "./rate-limit.js";
import type { ReceiptImageDerivative, ReceiptImageHeader } from "./receipt-image.js";
import type { ErrorTruncation } from "./receipt-error.js";
import type { ReimportDegradation } from "./pi-context.js";

// One ordered, best-effort writer. No request awaits it; no rotation or limits.
// Disk/write failure, host process.exit() or SIGKILL can lose pending rows;
// ordinary observed child exits/lifecycles are covered, not hard-exit durability.
let pending = Promise.resolve();
const retirementCauses = new Map<string, string[]>();
export function lastRetirementCause(piSessionId: string | undefined): string[] {
  return (piSessionId && retirementCauses.get(piSessionId)) || ["firstProcess"];
}
function append(row: Record<string, unknown>): void {
  try {
    const path = packageLedgerDir();
    const line =
      JSON.stringify({ at: new Date().toISOString(), ...row }) + "\n";
    pending = pending
      .then(async () => {
        await mkdir(path, { recursive: true });
        const file = await open(
          join(path, "retire.log"),
          constants.O_WRONLY |
            constants.O_APPEND |
            constants.O_CREAT |
            constants.O_NONBLOCK,
          0o600,
        );
        try {
          // Also secure a pre-existing retire.log, not just newly created files.
          await file.chmod(0o600);
          await file.write(line);
        } finally {
          await file.close();
        }
      })
      .catch(() => {
        /* diagnostics must never affect a request */
      });
  } catch {
    /* diagnostics only */
  }
}

/** Test/proof readback seam, never used on the request path. */
export function flushRequestLedger(): Promise<void> {
  return pending;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function string(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Explicit projection: never serialize envelopes, content, args or results. */
function usage(value: any) {
  return {
    input: number(value?.input_tokens),
    cacheRead: number(value?.cache_read_input_tokens),
    cacheWrite: number(value?.cache_creation_input_tokens),
    output: number(value?.output_tokens),
    cacheWrite1h: number(value?.cache_creation?.ephemeral_1h_input_tokens),
    cacheWrite5m: number(value?.cache_creation?.ephemeral_5m_input_tokens),
  };
}

export interface ReceiptContentMetadata {
  representation: "string" | "blocks" | "other";
  blockKinds: Array<"text" | "image" | "other">;
  images: Array<{
    blockIndex: number;
    declaredMediaType: ReceiptImageHeader["mediaType"] | "other";
    header: ReceiptImageHeader | null;
  }>;
  isError: boolean;
  textChars: number;
  textBytes: number;
  rawBytes: number;
  rawSha256: string;
  canonicalBytes: number;
  canonicalSha256: string;
}
export interface HandoffReceiptMismatch {
  toolUseId: string;
  kinds: Array<"error_status" | "representation" | "content_length" | "content_hash">;
  expected: ReceiptContentMetadata;
  observed: ReceiptContentMetadata;
}

/** A rejected CLI turn: the terminal that ended it and what the CLI reported. */
export type QuotaRejectionDetails = {
  trigger: string;
  window: string | null;
  resetsAt: number | null;
  outputBlocks: number;
};
export type LedgerEpisode = { episodeId: string | null; triggerMode: EpisodeMode | null };
export type EpisodeMode = "spawn" | "turn" | "handoff";
export class RequestLedger {
  static toolCatalogStaged(toolCount: number): void {
    append({ type: "tool_catalog_staged", toolCount });
  }

  static cliVersionUnqualified(version: string, testedMin: string, testedMax: string): void {
    append({ type: "cli_version_unqualified", version, testedMin, testedMax });
  }

  static accountStoreMigrated(): void {
    append({ type: "account_store_migrated" });
  }

  /** A logical request can be refused before a Claude process exists. */
  static toolSamplingDegradation(details: {
    piSessionId: string | undefined;
    requestedModel: string;
    tools: string[];
    outcome: "proceed" | "refuse";
  }): void {
    append({ type: "tool_sampling_degradation", ...details, piSessionId: details.piSessionId ?? null });
  }

  static budgetThinkingDegradation(details: {
    piSessionId: string | undefined;
    requestedModel: string;
    requestedEffort: string | undefined;
    maxOutputTokens: number | undefined;
    outcome: "proceed" | "refuse";
  }): void {
    append({ type: "budget_thinking_degradation", ...details, piSessionId: details.piSessionId ?? null });
  }

  readonly processId = randomUUID();
  private episodeId: string | null = null;
  private mode: EpisodeMode | null = null;
  private detached: Array<{ type: string; fields: Record<string, unknown> }> =
    [];
  private request:
    | {
        requestId: string;
        startedAt: string;
        startedEpisodeId: string | null;
        startedTriggerMode: EpisodeMode | null;
        receivedDetached: boolean;
        physicalModel: string | null;
        usage: ReturnType<typeof usage>;
      }
    | undefined;

  constructor(
    private readonly metadata: {
      piSessionId: string | undefined;
      cliSessionId: string;
      requestedModel: string;
      /** The CLI's pid; may arrive after construction (see notePid). */
      pid: number | undefined;
      /** The process-group anchor's pid, when the CLI runs under one. */
      anchorPid?: number;
      /** The anchor's sentinel; may arrive after construction (see notePid). */
      sentinelPid?: number;
      spawnCause: string[];
      systemPromptBytes: number;
      toolSchemaBytes: number | null;
      requestedCacheRetention?: "none" | "short" | "long" | "default";
      reimportDegradation?: ReimportDegradation;
      initToolInventoryScope?: "names-and-connection-not-wire-schemas";
      unforwardedPreferredStrictTools?: number;
      /** Account name, set only when multiple profiles are declared. */
      account?: string;
    },
  ) {
    this.record("process_spawn", {
      systemPromptBytes: metadata.systemPromptBytes,
      toolSchemaBytes: metadata.toolSchemaBytes,
      requestedCacheRetention: metadata.requestedCacheRetention,
      reimportDegradation: metadata.reimportDegradation,
      initToolInventoryScope: metadata.initToolInventoryScope,
      unforwardedPreferredStrictTools: metadata.unforwardedPreferredStrictTools,
    });
  }

  private record(type: string, fields: Record<string, unknown> = {}): void {
    // The account name rides every row when multiple profiles are declared,
    // so a reader can tell which subscription answered. Single-profile
    // ledgers keep their exact prior shape (no account key at all).
    const account =
      this.metadata.account !== undefined
        ? { account: this.metadata.account }
        : {};
    // The anchor's pid rides every row when the CLI runs under one; without
    // an anchor the rows keep their exact prior shape.
    const anchor =
      this.metadata.anchorPid !== undefined
        ? { anchorPid: this.metadata.anchorPid }
        : {};
    const sentinel =
      this.metadata.sentinelPid !== undefined
        ? { sentinelPid: this.metadata.sentinelPid }
        : {};
    append({
      type,
      processId: this.processId,
      pid: this.metadata.pid ?? null,
      ...anchor,
      ...sentinel,
      piSessionId: this.metadata.piSessionId ?? null,
      cliSessionId: this.metadata.cliSessionId,
      requestedModel: this.metadata.requestedModel,
      episodeId: this.episodeId,
      triggerMode: this.mode,
      spawnCause: this.metadata.spawnCause,
      ...account,
      ...fields,
    });
  }

  /** The CLI's pid, once its anchor reports it. Later rows carry it. */
  notePid(pid: number | undefined, sentinelPid?: number): void {
    if (pid !== undefined) this.metadata.pid = pid;
    if (sentinelPid !== undefined) this.metadata.sentinelPid = sentinelPid;
  }

  beginEpisode(mode: EpisodeMode): void {
    this.episodeId = randomUUID();
    this.mode = mode;
    this.record("episode_start");
    this.flushDetached();
  }
  endEpisode(): void {
    this.record("episode_end");
    this.episodeId = null;
    this.mode = null;
  }
  private measurement(type: string, fields: Record<string, unknown>): void {
    const stamped = { at: new Date().toISOString(), ...fields };
    if (this.episodeId) this.record(type, stamped);
    else this.detached.push({ type, fields: stamped });
  }
  private flushDetached(): void {
    for (const row of this.detached)
      this.record(row.type, { ...row.fields, receivedDetached: true });
    this.detached = [];
  }
  retire(reasons: string[], handoffReceiptMismatch?: HandoffReceiptMismatch): void {
    if (this.metadata.piSessionId && this.metadata.requestedCacheRetention !== "none")
      retirementCauses.set(this.metadata.piSessionId, reasons);
    this.flushDetached();
    this.record("retire", { reasons, ...(handoffReceiptMismatch ? { handoffReceiptMismatch } : {}) });
  }
  toolResultLoss(toolUseId: string, loss: ErrorTruncation): void {
    this.record("tool_result_vendor_truncation", { toolUseId, ...loss });
  }
  toolResultErrorNormalized(toolUseId: string): void {
    this.record("tool_result_error_normalized", { toolUseId });
  }
  toolResultImageDerivative(toolUseId: string, images: ReceiptImageDerivative[]): void {
    const resized = images.some(({ original, echoed }) => original.width !== echoed.width || original.height !== echoed.height);
    this.record(resized ? "tool_result_image_resized" : "tool_result_image_reencoded", { toolUseId, images, evidence: "header-dimensions-only" });
  }
  /** A tools/call the process refused; ids only, never arguments. */
  handoffCallRefused(
    toolUseId: string | null,
    reason: "unmatched" | "untagged_ambiguous" | "name_mismatch",
    unconfirmed: string[] = [],
  ): void {
    this.record("handoff_call_refused", {
      toolUseId,
      reason,
      unconfirmedToolUseIds: unconfirmed,
    });
  }
  /** A user frame that did not echo a result still awaiting its receipt. */
  userFrameWhileUnconfirmed(shape: {
    waitingFor: string[];
    role: string | null;
    parentToolUseId: boolean;
    contentKind: string;
    blockTypes: string[];
    toolResultIds: string[];
    replayed: boolean;
  }): void {
    this.record("user_frame_while_unconfirmed", shape);
  }
  /**
   * A turn ended with a delivered tool result the CLI never echoed.
   * Records the held frames by kind (never bodies); the turn fails.
   */
  handoffUnconfirmed(details: {
    unconfirmedToolUseIds: string[];
    heldFrames: Record<string, number>;
    heldToolUseIds: string[];
    trigger: string;
    processAlive: boolean;
    stderrBytes: number;
    runtimeDirRemoved: boolean;
  }): void {
    this.record("handoff_unconfirmed", details);
  }
  /** The private runtime directory was deleted while this process used it. */
  runtimeDirRemoved(trigger: string): void {
    this.record("runtime_dir_removed", { trigger });
  }
  /** `observed: false`: the CLI's own exit was not seen (group force-killed or anchor lost), so code is unknown. */
  exit(code: number | null, observed = true): void {
    this.flushDetached();
    this.record("process_exit", observed ? { exitCode: code } : { exitCode: code, exitObserved: false });
  }

  /** One subscription-quota rejection per CLI turn, and what became of the turn. */
  accountQuotaRejected(
    details: QuotaRejectionDetails & {
      failover: "moved" | "not_applied" | "off";
      /** The account the turn moved to; null unless moved. */
      destination: string | null;
      notAppliedReason: string | null;
    },
    /** The episode the rejection ended, when recorded after it closed. */
    episode?: LedgerEpisode,
  ): void {
    this.record("account_quota_rejected", { ...details, ...(episode ?? {}) });
  }
  /** The open episode, to record a row about it after it closes. */
  currentEpisode(): LedgerEpisode {
    return { episodeId: this.episodeId, triggerMode: this.mode };
  }

  /** Called once at stdout ingress, even detached; never on buffered replay. */
  observe(msg: any): void {
    if (!msg || msg.parent_tool_use_id) return;
    if (msg.type === "stream_event") {
      const event = msg.event;
      if (!event || typeof event !== "object") return;
      if (event.type === "message_start") {
        this.request = {
          requestId: randomUUID(),
          startedAt: new Date().toISOString(),
          startedEpisodeId: this.episodeId,
          startedTriggerMode: this.mode,
          receivedDetached: this.episodeId === null,
          physicalModel: string(event.message?.model),
          usage: usage(event.message?.usage),
        };
      } else if (event.type === "message_delta" && this.request) {
        const delta = usage(event.usage);
        // message_delta fields are final counters for this request, NOT additions.
        for (const key of Object.keys(delta) as Array<keyof typeof delta>) {
          if (delta[key] !== null) this.request.usage[key] = delta[key];
        }
      } else if (event.type === "message_stop" && this.request) {
        this.measurement("request", {
          ...this.request,
          usage: this.request.usage,
        });
        this.request = undefined;
      }
    } else if (msg.type === "system" && msg.subtype === "init") {
      this.measurement("process_init", {
        physicalModel: string(msg.model),
        reportedCliSessionId: string(msg.session_id),
      });
    } else if (msg.type === "result") {
      const modelUsage = Object.entries(msg.modelUsage ?? {}).map(
        ([model, value]: [string, any]) => ({
          physicalModel: model,
          input: number(value?.inputTokens),
          cacheRead: number(value?.cacheReadInputTokens),
          cacheWrite: number(value?.cacheCreationInputTokens),
          output: number(value?.outputTokens),
          costUsd: number(value?.costUSD),
        }),
      );
      // This is a separate raw envelope row, NEVER added to request usage.
      const observedUnexpectedCacheWrite = this.metadata.requestedCacheRetention === "none" &&
        ((number(msg.usage?.cache_creation_input_tokens) ?? 0) > 0 || modelUsage.some((row) => (row.cacheWrite ?? 0) > 0));
      this.measurement("result", {
        ...(observedUnexpectedCacheWrite ? { observedUnexpectedCacheWrite: true } : {}),
        usage: usage(msg.usage),
        cumulativeModelUsage: modelUsage,
        totalCostUsd: number(msg.total_cost_usd),
        numTurns: number(msg.num_turns),
        reportedCliSessionId: string(msg.session_id),
      });
    } else if (msg.type === "rate_limit_event") {
      const info = msg.rate_limit_info;
      this.measurement("rate_limit", {
        utilization: number(info?.utilization),
        windowType: knownCode(info?.rateLimitType, RATE_LIMIT_TYPES),
        resetsAt: number(info?.resetsAt),
        status: knownCode(info?.status, OVERAGE_STATUSES),
        overageStatus: knownCode(info?.overageStatus, OVERAGE_STATUSES),
        // Kept at the original event: the highest warning threshold
        // passed, as the CLI's fraction of the limit, and why overage is off.
        surpassedThreshold: number(info?.surpassedThreshold),
        overageDisabledReason: knownCode(info?.overageDisabledReason, OVERAGE_DISABLED_REASONS),
        isUsingOverage:
          typeof info?.isUsingOverage === "boolean"
            ? info.isUsingOverage
            : null,
      });
    }
  }
}
