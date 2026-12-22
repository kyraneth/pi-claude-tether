import { endStreamWithError } from "pi-tether-core/pi-stream";
import { requestSignature, matchesPrefix } from "pi-tether-core/request";
/** Pi owns prompts, tools and history. Claude is a disposable live transport.
 * Reuse a parked process only while its acknowledged Pi history matches. Every
 * replacement imports the full Pi transcript; disk sessions are never resumed.
 * MCP handoffs execute through Pi and return receipts to that same live turn.
 */

import {
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { piSystemPrompt } from "./pi-context.js";
import {
  parseAccountSet,
  pickInitialAccount,
  failoverEnabled,
  accountConfigDir,
  isSingleDefaultAccountSet,
  isAccountExhausted,
  isAccountPending,
  selectFailoverAccount,
  accountResetTimes,
} from "./accounts.js";

import {
  spawnClaude,
  cliAuthStatus,
  isCliLoginReady,
  DEFAULT_MCP_TOOL_TIMEOUT_MS,
  verifyContextCli,
  captureStderr,
  registerProcess,
  cleanupSystemPromptFile,
  sendInterrupt,
} from "./process-manager.js";
import { anchorPidOf, sentinelPidOf } from "./process-group.js";
import {
  addCacheWriteSplit,
  createEventBridge,
  NO_CACHE_WRITE_SPLIT,
  type CacheWriteSplit,
} from "./event-bridge.js";
import type { ClaudeResultMessage } from "./types.js";
import {
  addUsage,
  applyClaudeUsage,
  count,
  maxUsage,
  modelSnapshot,
  processDelta,
  resultCost,
  subtractReported,
  usageCounts,
  type UsageCounts,
  ZERO_USAGE,
} from "./transport-usage.js";
import {
  resolveCliGeneration,
  usesAdaptiveThinking,
} from "./thinking-config.js";
import { isHandoffClaudeTool, mapClaudeToolNameToPi } from "./tool-mapping.js";
import { assertNoLegacySession } from "./session-map.js";
import { writeSessionMcpConfig, removeSessionMcpConfig } from "./mcp-config.js";
import {
  CliProcess,
  getCliLifecycleRevision,
  parkCliProcess,
  takeParkedCliProcess,
  reclaimParkedCliProcess,
  INTERRUPT_GRACE_MS,
  type EpisodeSink,
} from "./cli-process.js";
import type { HandoffResult } from "./handoff-broker.js";
import { handoffSecretFile } from "./handoff-broker.js";
import { removedRuntimeDir } from "./runtime-dir.js";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import {
  RequestLedger,
  lastRetirementCause,
  type HandoffReceiptMismatch,
} from "./request-ledger.js";
import type { LedgerEpisode, QuotaRejectionDetails } from "./request-ledger.js";
import {
  allowUsageCredits,
  isOverageBilled,
  rateLimitHeaders,
  resetText,
} from "./rate-limit.js";

function schemaBytes(path: string | undefined): number | null {
  if (!path) return null;
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

/** Field names of the parked-process signature, in order. */
const SIGNATURE_FIELDS = [
  "model",
  "systemPrompt",
  "cwd",
  "mcpConfigPath",
  "schemaPath",
  "toolSchemaDigest",
  "maxOutputTokens",
  "cacheRetention",
  "handoffSocket",
  "allowHandoff",
  "settings",
  // The Claude account profile: a warm process is never reused across accounts.
  "account",
] as const;

/**
 * Name the changed launch/history fields without recording their values.
 * These reasons also identify the replacement process's spawn cause.
 */
function retireReasons(r: {
  forceFullReplay: boolean;
  stale: boolean;
  historyMatches: boolean;
  previous: string;
  next: string;
  turnActive: boolean;
}): string[] {
  const reasons: string[] = [];
  if (r.forceFullReplay) reasons.push("forceFullReplay");
  if (r.stale) reasons.push("staleHistory");
  if (!r.historyMatches) reasons.push("historyMismatch");
  if (r.previous !== r.next) {
    const a = JSON.parse(r.previous) as unknown[];
    const b = JSON.parse(r.next) as unknown[];
    SIGNATURE_FIELDS.forEach((name, i) => {
      if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) reasons.push(name);
    });
  }
  if (reasons.length === 0)
    reasons.push(r.turnActive ? "handoffDeltaNotContinuable" : "deltaShape");
  return reasons;
}
import {
  piContext as normalizePiContext,
  historyHash,
  replayPiMessages,
  summarizeReimportDegradation,
} from "./pi-context.js";

/** Empty CLI result boundaries cannot acknowledge a submitted Pi user turn. */

/**
 * How long a parked CLI process waits for the next turn before it is retired.
 * By default exactly as long as its prompt cache lives: a
 * process kept past that would rebuild the cache anyway, and one retired
 * earlier throws away a warm cache the next turn could have read.
 * PI_CLAUDE_TETHER_KEEPALIVE_MS overrides;
 * `0`/`off` parks nothing, as before 0.7.0 (handoffs still keep it alive).
 */
function keepaliveMs(cli: CliProcess): number {
  const raw = (process.env.PI_CLAUDE_TETHER_KEEPALIVE_MS ?? "")
    .trim()
    .toLowerCase();
  if (raw === "0" || raw === "off" || raw === "false" || raw === "none")
    return 0;
  const n = Number(raw);
  if (raw !== "" && Number.isFinite(n) && n > 0) return n;
  // A turn that reported no usage still left whatever it cached at the default TTL.
  const expires = cli.cacheExpiresAt ?? Date.now() + cli.cacheTtlMs;
  return Math.max(0, expires - Date.now());
}

/**
 * Bound a parked handoff by the same default budget as the CLI MCP call.
 * An explicit shorter park still interrupts and retires the CLI without
 * stopping Pi's tool.
 */
const HANDOFF_WAIT_MS =
  Number(process.env.PI_CLAUDE_TETHER_HANDOFF_WAIT_MS) > 0
    ? Number(process.env.PI_CLAUDE_TETHER_HANDOFF_WAIT_MS)
    : DEFAULT_MCP_TOOL_TIMEOUT_MS;

/** Kill switch for the proxied handoff (falls back to interrupt-and-reimport). */
function handoffProxyAllowed(): boolean {
  return process.env.PI_CLAUDE_TETHER_HANDOFF_PROXY !== "0";
}

// Response-hook replay must not register an MCP tool-use twice, even when
// held frames move to the next episode. Weak references do not retain history.
const observedHandoffFrames = new WeakSet<object>();
const observedProviderFrames = new WeakSet<object>();
const MISSING_CLI_WIRE_EVENTS = Object.freeze([
  "http_status",
  "http_headers",
  "sse_ping",
  "subagent_frames",
]);
type EpisodeFrame = Parameters<EpisodeSink["onMessage"]>[0];

// Match only the CLI's explicit non-renewable sign-in rejection (including
// the CLI's known headless sign-in hint). Refresh races are not expiry.
const EXPIRED_LOGIN =
  "Failed to authenticate: this login reached its time limit and cannot be renewed";
const HEADLESS_LOGIN_HINT = ". Run `claude auth login` to sign in again";
const HEADLESS_SETUP_TOKEN_HINT =
  ", or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs";

function isExpiredLogin(message: unknown): boolean {
  if (typeof message !== "string") return false;
  const text = message.trim().replace(/\.$/, "");
  return (
    text === EXPIRED_LOGIN ||
    text === EXPIRED_LOGIN + HEADLESS_LOGIN_HINT ||
    text === EXPIRED_LOGIN + HEADLESS_LOGIN_HINT + HEADLESS_SETUP_TOKEN_HINT
  );
}

function isExpiredLoginEnvelope(
  msg: Extract<EpisodeFrame, { type: "assistant" }>,
): boolean {
  const content = msg.message?.content;
  return (
    !msg.parent_tool_use_id &&
    msg.error === "authentication_failed" &&
    content?.length === 1 &&
    content[0]?.type === "text" &&
    Object.values(usageCounts(msg.message?.usage)).every((value) => value === 0) &&
    isExpiredLogin(content[0].text)
  );
}

function isErrorResult(r: any): boolean {
  return (
    r.subtype !== "success" ||
    r.is_error === true ||
    typeof r.error === "string" ||
    (Array.isArray(r.errors) && r.errors.length > 0)
  );
}

/** Only known bookkeeping can precede a provably zero-effect auth failure. */
function isPreAuthBookkeeping(msg: EpisodeFrame): boolean {
  return (
    (msg.type === "system" && msg.subtype === "init") ||
    msg.type === "rate_limit_event" ||
    (msg.type === "assistant" && isExpiredLoginEnvelope(msg)) ||
    (msg.type === "result" && isErrorResult(msg)) ||
    (msg.type === "user" &&
      msg.isReplay === true &&
      !msg.parent_tool_use_id &&
      !("tool_use_result" in msg) &&
      Array.isArray(msg.message?.content) &&
      msg.message.content.every((block) => block?.type === "text" || block?.type === "image"))
  );
}

export function isResponseBoundaryFrame(msg: any, initSeen: boolean): boolean {
  return (
    initSeen &&
    ((msg.type === "stream_event" && !msg.parent_tool_use_id) ||
      (msg.type === "result" && !isErrorResult(msg)))
  );
}

/** Extended stream options: pi's SimpleStreamOptions plus host plumbing. */
type StreamViaCLiOptions = SimpleStreamOptions & {
  cwd?: string;
  /** Host-supplied `--mcp-config` file used verbatim. */
  mcpConfigPath?: string;
  /**
   * The staged custom-tool schema and the handoff socket. The provider writes
   * one config file per CLI session from these so the schema server can route
   * proxied tool calls back to that session.
   */
  mcpConfig?: {
    schemaPath: string;
    digest: string;
    /** Names from the tether-staged catalog, not an opaque host config. */
    toolNames?: string[];
    /** Handoff socket path, or a promise of one (the broker starts lazily). */
    handoffSocket?: string | Promise<string | undefined>;
  };
  /** Build the MCP catalog from the effective (post-hook) request. */
  prepareMcpConfig?: (context: {
    messages: any[];
    systemPrompt?: string;
    tools?: any[];
  }) => Promise<StreamViaCLiOptions["mcpConfig"]>;
  /** Called with account rate-limit state as the CLI reports it. */
  onRateLimit?: (info: Record<string, unknown>, account?: string) => void;
  /**
   * The declared account whose CLI process (its own CLAUDE_CONFIG_DIR) serves
   * this attempt, called when the attempt starts on it. Always the real
   * account name, also for the single default profile.
   */
  onServingAccount?: (account: string) => void;
  onNotice?: (message: string) => void;
};

/**
 * The mapped CLI session is stale when pi's history moved on without it:
 * an assistant turn from another provider (model switch) after — or with no —
 * pi-claude-tether turn means the CLI never saw that exchange. Resuming would
 * answer from a conversation missing turns, so reimport instead.
 */
function cliSessionIsStale(messages: any[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    return !(
      m?.provider === "pi-claude-tether" || m?.api === "pi-claude-tether"
    );
  }
  return false; // no assistant turns at all: nothing to be behind
}

/** Pi can append this local failure after aborting a tool, without a CLI call. */
function isUnsentPiFailure(message: any): boolean {
  return (
    message?.role === "assistant" &&
    (message.provider === "pi-claude-tether" ||
      message.api === "pi-claude-tether") &&
    (message.stopReason === "error" || message.stopReason === "aborted") &&
    Array.isArray(message.content) &&
    message.content.length === 0 &&
    !!message.usage &&
    ["input", "output", "cacheRead", "cacheWrite", "totalTokens"].every(
      (k) => message.usage[k] === 0,
    )
  );
}

/** Pi owns transient-error classification as well as its retry policy. */
function isTransientApiError(error: string): boolean {
  if (
    /(?:authentication|unauthorized|invalid.*key|context_length|prompt is too long)/i.test(
      error,
    )
  )
    return false;
  return isRetryableAssistantError({
    stopReason: "error",
    errorMessage: retryableDiagnostic(error),
  } as any);
}

/** Pi 1.1.0 recognizes connection error/server error, not ECONNRESET/529 alone. */
function retryableDiagnostic(error: string): string {
  if (/ECONNRESET|connection reset/i.test(error))
    return `connection error: ${error}`;
  if (/\b529\b/.test(error) && !/overloaded/i.test(error))
    return `server error: ${error}`;
  return error;
}

/** Messages after the last assistant turn: what this call adds. */
function deltaMessages(messages: any[]): any[] {
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  return messages.slice(lastAssistantIdx + 1);
}

/** pi toolResult content → MCP tool result the CLI understands. */
export function toHandoffResult(msg: any): HandoffResult {
  const content: HandoffResult["content"] = [];
  const raw = msg?.content;
  if (typeof raw === "string") {
    content.push({ type: "text", text: raw });
  } else if (Array.isArray(raw)) {
    for (const block of raw) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        content.push({ type: "text", text: block.text });
      } else if (
        block.type === "image" &&
        typeof block.data === "string" &&
        typeof block.mimeType === "string"
      ) {
        content.push({
          type: "image",
          data: block.data,
          mimeType: block.mimeType,
        });
      } else {
        try {
          content.push({ type: "text", text: JSON.stringify(block) });
        } catch {
          /* unserializable block — skip */
        }
      }
    }
  } else if (raw != null) {
    try {
      content.push({ type: "text", text: JSON.stringify(raw) });
    } catch {
      /* skip */
    }
  }
  if (content.length === 0) content.push({ type: "text", text: "" });
  return msg?.isError ? { content, isError: true } : { content };
}

/**
 * Stream a response from Claude CLI as an AssistantMessageEventStream.
 *
 * Orchestrates the full subprocess lifecycle: import Pi history into a live CLI,
 * reuse or spawn the process, write the prompt or answer the pending handoff,
 * parse NDJSON, bridge events, handle result, park or clean up.
 *
 * @param model - The model to use (from pi's model catalog)
 * @param context - The conversation context with messages and system prompt
 * @param options - Optional cwd, abort signal, reasoning level, thinking budgets, and MCP plumbing
 * @returns An AssistantMessageEventStream that receives bridged events
 */
export function streamViaCli(
  model: Model<any>,
  context: { messages: any[]; systemPrompt?: string; tools?: any[] },
  options?: StreamViaCLiOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  let replayUsage: UsageCounts | undefined;
  let replaySplit: CacheWriteSplit = NO_CACHE_WRITE_SPLIT;
  let replayContextTokens: number | undefined;
  const versions: (string | undefined)[] = [];
  const terminalEvidence: Record<string, unknown>[] = [];
  let uncertainReconciliation = false;
  const lifecycleRevision = getCliLifecycleRevision();
  let payloadPrepared = false;
  let budgetThinkingDisclosed = false;
  const disclose = (message: string) => {
    try {
      if (options?.onNotice) options.onNotice(message);
      else console.warn(message);
    } catch {
      console.warn(message);
    }
  };
  let effectiveMcpConfig: StreamViaCLiOptions["mcpConfig"];
  const invalidated = () => lifecycleRevision !== getCliLifecycleRevision();
  const cancelled = () => !!options?.signal?.aborted || invalidated();
  // pi 0.86+ sends its prompt and tools as system messages and leaves
  // systemPrompt empty. Both policies read the current ones from there.
  let generationContext = context;
  let declarationMessages = context.messages;
  context = normalizePiContext(context);
  function finalizeUsage(target: ReturnType<typeof createEventBridge>) {
    const counts = addUsage(replayUsage, target.getUsage());
    const contextTokens = target.getContextTokens() ?? replayContextTokens;
    // Keep Pi's existing cost estimate in sync when failover joins spend from
    // disjoint CLI processes. Do not mix the attempts' context occupancies.
    if (replayUsage !== undefined) {
      const targetFields = Object.keys(target.getUsage() ?? {}) as (keyof UsageCounts)[];
      target.applyResult({ type: "result", subtype: "success", usage: counts });
      target.voidUsage(targetFields.filter(key => !(key in counts)));
      target.carryCacheWriteSplit(replaySplit);
    }
    const output = target.getOutput();
    const basis = !Object.keys(counts).length ? "unavailable"
      : terminalEvidence.length ? "claude_result_reconciled" : "claude_stream";
    applyClaudeUsage(output, model, counts, contextTokens, versions, basis, {
      versions: versions.map((version) => version ?? null),
      results: terminalEvidence,
      ...(replayUsage !== undefined ? { replayUsage } : {}),
    }, uncertainReconciliation);
    return output;
  }

  function failPiRequest(error: string, reason: "error" | "aborted" = "error") {
    const bridge = createEventBridge(stream, model);
    endStreamWithError(stream, finalizeUsage(bridge), error, reason);
  }
  if (options?.signal?.aborted) {
    failPiRequest("Request aborted", "aborted");
    return stream;
  }

  // The Claude account this Pi process runs under: the manually selected
  // profile (PI_CLAUDE_TETHER_ACCOUNT), defaulting to the existing one. A
  // configuration error fails the turn loudly instead of guessing a profile.
  let accountSet: string[];
  let attemptAccount: string;
  // Resolved once per turn inside this guard: a settings file edited or
  // corrupted mid-turn cannot throw from the CLI's output callbacks.
  let failover: boolean;
  try {
    accountSet = parseAccountSet();
    failover = failoverEnabled();
    attemptAccount = pickInitialAccount(accountSet, failover);
  } catch (err: unknown) {
    failPiRequest(err instanceof Error ? err.message : String(err));
    return stream;
  }
  const multiAccount = accountSet.length > 1;
  // Only the untouched legacy shape omits the account. Any declared set —
  // even a single named entry — spawns, probes, ledgers and statuses under
  // the selected account's own directory, so a manual selection can never
  // silently run on another profile. Single-profile calls pass
  // undefined so both keep their exact prior shape.
  const singleDefault = isSingleDefaultAccountSet(accountSet);
  const accountLabel = (name: string): string | undefined =>
    singleDefault ? undefined : name;
  const primaryAccount = attemptAccount;
  const expiredLogins = new Map<string, string>();
  let lastFailoverError: string | undefined;
  // The quota rejection that chose to move, recorded once the replacement
  // actually answers or fails to.
  let eligibleRejection:
    | (QuotaRejectionDetails & { ledger: CliProcess["ledger"]; episode?: LedgerEpisode })
    | undefined;
  // Which kind of move the latest failover was: only a login move asks the
  // next account's login status.
  let moveKind: "login" | "quota" | undefined;

  /** Record the moving rejection once: moved, or why the move did not happen. */
  function settleMove(destination: string | null, reason: string | null): void {
    if (!eligibleRejection) return;
    const { ledger, episode, ...details } = eligibleRejection;
    eligibleRejection = undefined;
    ledger?.accountQuotaRejected(
      {
        ...details,
        failover: destination === null ? "not_applied" : "moved",
        destination,
        notAppliedReason: destination === null ? reason : null,
      },
      episode,
    );
  }
  let switchDisclosed = false;

  function discloseExpiredSwitch(): void {
    if (!expiredLogins.size || switchDisclosed) return;
    switchDisclosed = true;
    const expired = [...expiredLogins.keys()];
    const repair = expired.map((account) => `/claude-accounts login ${account}`).join("; ");
    disclose(`Claude login expired for account${expired.length === 1 ? "" : "s"} ${expired.join(", ")}; this turn switched to ${attemptAccount}. Sign in again with ${repair}.`);
  }

  function withExpiredLogins(error: string): string {
    if (switchDisclosed) return error;
    return [...new Set([...expiredLogins.values(), error])].join(" ");
  }

  /**
 * Plain, non-retryable terminal error when a tool has already executed in Pi
 * and Claude Code did not confirm its receipt. Never leaks tool result bodies.
 */
function unconfirmedReceiptError(mismatch?: HandoffReceiptMismatch): string {
  // Fixed text only: Pi's retry classifier reads the whole error message, so
  // a path (or anything else variable) could make it schedule a retry after a
  // tool already ran. The path goes to the notice surface instead.
  if (removedRuntimeDir())
    return (
      "The Claude tether's runtime directory is missing or no longer accessible while Claude Code was using it " +
      "(for example by a cleanup of the session's temporary directory), so tool results can no longer reach Claude Code. " +
      "The executed tool may already have taken effect; this turn was stopped without automatic reimport. " +
      "Restart Pi to continue, and do not delete pi-claude-* runtime directories."
    );
  const detail = mismatch
    ? `Claude Code returned an unverified tool-result receipt (${mismatch.kinds.join(", ")}).`
    : "Claude Code ended before confirming the tool-result receipt.";
  return (
    `${detail} The executed tool may already have taken effect; ` +
    "this turn was stopped without automatic reimport so the tool is not run again. " +
    "Review the tool result in Pi history and send your next message to continue."
  );
}

/** Usage published since a steer: a counter the steer had not seen started at zero. */
function sinceSteer(now: UsageCounts, atSteer: UsageCounts): UsageCounts {
  const out: UsageCounts = {};
  for (const [key, n] of Object.entries(now) as [keyof UsageCounts, number][])
    out[key] = Math.max(0, n - (atSteer[key] ?? 0));
  return out;
}

/** Each declared account's current mark, for errors that name them. */
function markedResets(set: string[]): string {
  const now = Math.floor(Date.now() / 1000);
  return accountResetTimes(set)
    .map(({ account, resetsAt }) =>
      resetsAt === null || resetsAt <= now
        ? `${account}: not marked`
        : `${account}: marked until ${resetText(resetsAt)}`,
    )
    .join("; ");
}

/**
 * Where the next turn starts, through the same selection a new turn uses.
 * When every account is marked it still asks one: the vendor's answer is
 * authoritative and a recovered account shows up at once.
 */
function nextTurnAccount(): string {
  // Current declarations and failover setting, not the turn's: the forecast
  // is the selection the next call makes.
  let set: string[];
  let next: string;
  let failover: boolean;
  try {
    set = parseAccountSet();
    failover = failoverEnabled();
    next = pickInitialAccount(set, failover);
  } catch {
    return "The next turn's account could not be determined.";
  }
  // Failover off: selection ignores marks.
  if (!failover || !isAccountExhausted(next)) return `The next turn starts on account ${next}.`;
  return set.every((account) => isAccountExhausted(account))
    ? `Every declared account is marked exhausted (${markedResets(set)}); the next turn still asks account ${next}, and Claude's answer decides.`
    : `The next turn asks account ${next} (${markedResets(set)}).`;
}

/** A failure while the tether handled a CLI frame; not retryable. */
const EPISODE_FAILURE =
  "Claude tether stopped this turn after an internal failure; the cause is shown as a notice. " +
  "Pi history is intact: send your next message to continue.";

/** Process loss after every handed-off result was confirmed; not retryable. */
const HANDOFF_PROCESS_LOSS =
  "Claude Code exited after confirming every handed-off tool result, before finishing the turn. " +
  "The tools ran once and their results are in Pi history; send your next message to continue.";

/** One transport attempt; zero-output account failover reimports Pi history. */
  async function runOnce(
    forceFullReplay: boolean,
  ): Promise<"ok" | "account-failover"> {
    let cli: CliProcess | undefined;
    let abortHandler: (() => void) | undefined;
    let receiptMismatchFailed = false;
    let accountFailover = false;
    let sawTurnActivity = false;
    // This CLI turn's subscription-limit rejection, bound by the process at
    // ingress and settled there once. Only a zero-output failure at the
    // start of a turn may fail over; anything else fails and marks.
    const rejection = () => cli?.turnRejection;
    // Whether the CLI reported overage billing this attempt (usage-credit
    // guard). Independent of the rejection above: even a successful turn
    // billed to overage fails unless opted in.
    let overageBilled = false;
    // Latest rate-limit state observed this attempt, forwarded to Pi's
    // after_provider_response as anthropic-ratelimit-unified-* headers.
    let latestRateLimitInfo: Record<string, unknown> | undefined;
    function noteRateLimit(info: unknown): void {
      const rate = info as any;
      if (rate && typeof rate === "object") {
        // Overage billing is the usage-credit guard signal, evaluated at
        // result time for error and success results alike.
        if (isOverageBilled(rate)) overageBilled = true;
        // The full state rides the after_provider_response headers below.
        latestRateLimitInfo = info as Record<string, unknown>;
      }
    }
    // Track HANDOFF tool_use blocks (custom pi tools) for the decision at
    // message_stop. Built-ins run natively and never end the episode.
    let sawHandoffTool = false;
    // A queued steer was written: a new Claude Code turn, with no tool
    // exchange of its own yet.
    let steerWritten = false;
    // Usage this episode had published when the steer was written.
    let usageAtSteer: UsageCounts | undefined;
    // The current Claude Code turn started a handoff tool call, as the frame
    // arrived and before Pi's observer could fail on it: for finality and
    // explanation only, never handoff readiness.
    let turnToolStarted = false;
    let malformedHandoff = false;
    // Set once we have asked the CLI to end the turn (handoff fallback or
    // abort): stream content is frozen and only the result envelope is awaited.
    let selfInterrupted = false;
    // The interrupt that hands non-proxied tool calls to Pi.
    let interruptedForTools = false;
    // Set on pi-initiated abort so the turn ends quietly, not as an error.
    let aborted = false;
    // CLI session this attempt staged its system prompt under, so the finally
    // below can remove the right file. Only set when this attempt spawned.
    let promptFileKey: string | undefined;
    // The pi session, for parking.
    const piSessionId = options?.sessionId;

    try {
      if (invalidated() || (forceFullReplay && options?.signal?.aborted)) {
        failPiRequest(
          "Request aborted or invalidated by CLI lifecycle",
          "aborted",
        );
        return "ok";
      }
      const cwd = options?.cwd ?? process.cwd();
      if (!payloadPrepared) {
        // Pi's provider hook is a mutating boundary, not a notification. Apply
        // its complete logical replacement before history, prompt and tools are
        // serialized or the CLI/MCP bridge is started.
        const replacement = await options?.onPayload?.(
          {
            // Wire-shaped system field: Core's provider observer and other Pi
            // extensions inspect this boundary, not a private systemPrompt key.
            system: context.systemPrompt,
            messages: context.messages,
            tools: context.tools,
          },
          model,
        );
        if (replacement !== undefined) {
          if (
            !replacement ||
            typeof replacement !== "object" ||
            Array.isArray(replacement)
          )
            throw new Error(
              "before_provider_request returned an invalid payload",
            );
          const payload = replacement as {
            system?: unknown;
            systemPrompt?: unknown;
            messages?: unknown;
            tools?: unknown;
          };
          if (
            !Array.isArray(payload.messages) ||
            (payload.system !== undefined &&
              typeof payload.system !== "string") ||
            (payload.systemPrompt !== undefined &&
              typeof payload.systemPrompt !== "string") ||
            (payload.tools !== undefined && !Array.isArray(payload.tools))
          )
            throw new Error(
              "before_provider_request returned an invalid prompt, messages or tools",
            );
          if (payload.messages.some((message) => message?.role === "system"))
            declarationMessages = payload.messages;
          generationContext = {
            systemPrompt: (payload.systemPrompt ?? payload.system) as
              string | undefined,
            messages: payload.messages,
            tools: payload.tools as any[] | undefined,
          };
          context = normalizePiContext(generationContext);
        }
        const samplingTools = [...new Set<string>(context.tools?.filter((tool: any) => {
          const sampling = tool?.constrainedSampling;
          return sampling?.type === "grammar" ||
            (sampling?.type === "json_schema" &&
              (sampling.strict === "require" || sampling.strict === "prefer"));
        }).map((tool: any) => tool.name))].sort();
        if (samplingTools.length) {
          const strict = process.env.PI_CLAUDE_TETHER_STRICT === "1";
          RequestLedger.toolSamplingDegradation({
            piSessionId,
            requestedModel: model.id,
            tools: samplingTools,
            outcome: strict ? "refuse" : "proceed",
          });
          if (strict)
            throw new Error(
              `PI_CLAUDE_TETHER_STRICT=1: Claude Code's MCP bridge cannot enforce constrained sampling for tools: ${samplingTools.join(", ")}. Pi still validates tool arguments before execution.`,
            );
        }
        effectiveMcpConfig = options?.prepareMcpConfig
          ? await options.prepareMcpConfig(context)
          : options?.mcpConfig;
        payloadPrepared = true;
      }
      const mcpConfig = effectiveMcpConfig;
      if (piSessionId) assertNoLegacySession(piSessionId);
      const messages = context.messages as any[];
      const stale = cliSessionIsStale(messages);
      let delta = deltaMessages(messages);
      const { thinking, maxOutputTokens, budgetThinkingOmitted } = resolveCliGeneration(
        model,
        generationContext,
        options?.reasoning,
        options?.thinkingBudgets,
        options?.maxTokens,
      );
      if (budgetThinkingOmitted && !budgetThinkingDisclosed) {
        const strict = process.env.PI_CLAUDE_TETHER_STRICT === "1";
        RequestLedger.budgetThinkingDegradation({
          piSessionId,
          requestedModel: model.id,
          requestedEffort: options?.reasoning,
          maxOutputTokens,
          outcome: strict ? "refuse" : "proceed",
        });
        const message =
          `Claude Code cannot fit the requested budget thinking and answer in the available output room. Keeping the output ceiling (${maxOutputTokens}) without the requested thinking budget.`;
        if (strict) throw new Error(`PI_CLAUDE_TETHER_STRICT=1: ${message}`);
        disclose(message);
        budgetThinkingDisclosed = true;
      }

      const cacheRetention = options?.cacheRetention;
      const cacheIsolated = cacheRetention === "none";
      const handoffSocketPath = mcpConfig?.handoffSocket
        ? await mcpConfig.handoffSocket
        : undefined;
      // The proxy needs a pi session to route the continuation back to.
      const allowHandoff =
        !cacheIsolated &&
        handoffProxyAllowed() &&
        !!piSessionId &&
        !!handoffSocketPath;
      // Thinking is deliberately absent: a live process takes a new level
      // through control requests (step 1), so changing it mid-session no
      // longer costs a respawn and a full-history replay.
      // The account is part of the launch signature: a warm process is never
      // reused across profiles (failover retires and spawns instead).
      const signatureFor = (account: string) => requestSignature([
        model.id,
        context.systemPrompt ?? null,
        cwd,
        options?.mcpConfigPath ?? null,
        mcpConfig?.schemaPath ?? null,
        mcpConfig?.digest ?? null,
        maxOutputTokens ?? null,
        cacheRetention ?? "default",
        handoffSocketPath ?? null,
        allowHandoff,
        process.env.PI_CLAUDE_TETHER_SETTINGS ?? null,
        account,
      ]);
      const signature = signatureFor(attemptAccount);

      if (invalidated()) {
        failPiRequest(
          "Request aborted or invalidated by CLI lifecycle",
          "aborted",
        );
        return "ok";
      }

      // ---- 1. Reuse the session's parked process when this call continues it
      let mode: "spawn" | "turn" | "handoff" = "spawn";
      let spawnCause = forceFullReplay
        ? ["forceFullReplay"]
        : stale
          ? ["staleHistory"]
          : lastRetirementCause(cacheIsolated ? undefined : piSessionId);
      let thinkingChangeFailed = false;
      const parkedCli =
        piSessionId && !cacheIsolated
          ? takeParkedCliProcess(piSessionId)
          : undefined;
      if (parkedCli) {
        const checkpoint = parkedCli.piHistory;
        const historyMatches =
          !!checkpoint && matchesPrefix(messages, checkpoint, historyHash);
        const affinity = parkedCli.loginFailover;
        // Reuse a still-matching live transport, not a stored selection.
        // An in-flight tool belongs to this CLI even if failover was turned
        // off since the turn began; a new turn must respect the current gate.
        const reuseAccount =
          affinity?.primary === attemptAccount &&
          (parkedCli.turnActive || failover) &&
          accountSet.includes(affinity.account) &&
          !isAccountPending(affinity.account) &&
          (parkedCli.turnActive || !isAccountExhausted(affinity.account))
            ? affinity.account
            : attemptAccount;
        const reuseSignature = reuseAccount === attemptAccount ? signature : signatureFor(reuseAccount);
        if (
          !forceFullReplay &&
          !stale &&
          historyMatches &&
          parkedCli.signature === reuseSignature
        ) {
          // The checkpoint, not the last assistant, owns what this CLI has seen.
          // Pi appends an empty failure after cancelling a tool; slicing after
          // that entry loses the awaited result. A provider failure is skipped
          // only when this process recorded that exact failed assistant.
          if (checkpoint) {
            delta = messages
              .slice(checkpoint.length)
              .filter(
                (m) =>
                  !isUnsentPiFailure(m) &&
                  !(
                    parkedCli.recoverableFailure &&
                    m?.role === "assistant" &&
                    (m.provider === "pi-claude-tether" ||
                      m.api === "pi-claude-tether") &&
                    (m.stopReason === "error" || m.stopReason === "aborted") &&
                    historyHash([m]) === parkedCli.recoverableFailure.hash
                  ),
              );
          }
          const toolResults = delta.filter((m) => m?.role === "toolResult");
          const userMessages = delta.filter((m) => m?.role === "user");
          if (parkedCli.turnActive) {
            // Pi delivers steers after tool results. Only this ordered shape
            // can answer the handoff and append users to the same live CLI.
            const ids = toolResults.map((m) => String(m.toolCallId ?? ""));
            if (
              delta
                .slice(0, toolResults.length)
                .every((m) => m?.role === "toolResult") &&
              delta
                .slice(toolResults.length)
                .every((m) => m?.role === "user") &&
              parkedCli.canContinueHandoff(ids)
            ) {
              mode = "handoff";
            }
          } else if (
            delta.every((m) => m?.role === "user") &&
            userMessages.length > 0
          ) {
            mode = "turn";
          }
        }
        // A new user turn runs at the level pi asks for now. A handoff keeps
        // the turn it is continuing: the CLI reads thinking once per user
        // turn, so a change made mid-turn applies from the next one.
        if (mode === "turn") {
          // The CLI answers every control request; until it does, only pi's
          // abort ends the wait (no deadline by design). Abort retires
          // the process, which fails the change, and nothing is spawned.
          const stopWaiting = () => void parkedCli.retire(["abort"]);
          options?.signal?.addEventListener("abort", stopWaiting, {
            once: true,
          });
          // An abort that landed before the listener (e.g. inside an awaited
          // payload hook) would otherwise never fire it.
          if (options?.signal?.aborted) stopWaiting();
          const applied = await parkedCli.applyThinking(thinking);
          options?.signal?.removeEventListener("abort", stopWaiting);
          if (invalidated()) {
            failPiRequest("Request invalidated by CLI lifecycle", "aborted");
            return "ok";
          }
          if (options?.signal?.aborted) {
            if (!parkedCli.retired) void parkedCli.retire(["abort"]);
            failPiRequest("Request aborted", "aborted");
            return "ok";
          }
          // Input refused while the change was in flight: no user turn can
          // follow on this process.
          if (!applied || (parkedCli.inputFailed && !parkedCli.turnActive)) {
            thinkingChangeFailed = true;
            mode = "spawn";
          }
        }
        if (mode === "spawn") {
          // Different spawn parameters, stale history, or a delta the live
          // process cannot take: retire it and import Pi history into a replacement.
          spawnCause = retireReasons({
            forceFullReplay,
            stale,
            historyMatches,
            previous: parkedCli.signature,
            next: signature,
            turnActive: parkedCli.turnActive,
          });
          if (thinkingChangeFailed) spawnCause = ["thinkingChangeFailed"];
          const lostFailedOverHandoff = affinity && parkedCli.turnActive && historyMatches &&
            delta.some((message) => message?.role === "toolResult");
          await parkedCli.retire(spawnCause);
          if (lostFailedOverHandoff) {
            failPiRequest(unconfirmedReceiptError());
            return "ok";
          }
        } else {
          attemptAccount = reuseAccount;
          cli = parkedCli;
        }
      }

      // ---- 2. Or spawn
      let newCliId: string | undefined;
      if (!cli) {
        // Every spawn imports Pi's complete history; Claude persists no context.
        newCliId = randomUUID();
        const cliSessionId = newCliId;
        promptFileKey = cliSessionId;
        const prompt = replayPiMessages(messages);
        const systemPrompt = piSystemPrompt(context.systemPrompt ?? "");

        // The MCP config names this CLI session so proxied tool calls route
        // back here. An explicit host mcpConfigPath wins.
        const mcpConfigPath =
          options?.mcpConfigPath ??
          (mcpConfig
            ? writeSessionMcpConfig(
                cliSessionId,
                mcpConfig.schemaPath,
                allowHandoff ? handoffSocketPath : undefined,
                allowHandoff ? handoffSecretFile() : undefined,
              )
            : undefined);

        const spawnConfigDir = singleDefault ? undefined : accountConfigDir(attemptAccount);
        const version = await verifyContextCli(options?.signal, spawnConfigDir);
        if (invalidated() || options?.signal?.aborted) {
          settleMove(null, "the request was cancelled before the move started");
          failPiRequest(
            "Request aborted or invalidated by CLI lifecycle",
            "aborted",
          );
          return "ok";
        }
        // The move's destination may have been removed, marked or started a
        // new sign-in while this attempt prepared: check right before the
        // spawn. The deliberate pinned fallback is not a move.
        // Every move, quota or login, rechecks its destination.
        if (moveKind !== undefined) {
          let declared: boolean;
          try {
            declared = parseAccountSet().includes(attemptAccount);
          } catch {
            declared = false;
          }
          if (!declared || isAccountExhausted(attemptAccount) || isAccountPending(attemptAccount)) {
            // A login error carries no quota text to keep Pi from retrying, so
            // it names no account label.
            const why =
              moveKind === "quota"
                ? `account ${attemptAccount} became unavailable before the move could start`
                : "the next signed-in account became unavailable before the move could start";
            settleMove(null, why);
            if (moveKind === "quota")
              failPiRequest(
                `${lastFailoverError ?? "Claude CLI request failed"} Account failover did not apply: ${why}. ${nextTurnAccount()}`,
              );
            else {
              // The login error names accounts and its repair command; Pi's
              // retry classifier reads labels, so it travels as a notice and
              // the terminal stays fixed.
              disclose(
                `pi-claude-tether: ${[...new Set([...expiredLogins.values(), ...(lastFailoverError ? [lastFailoverError] : [])])].join(" ")}`,
              );
              failPiRequest(`Claude login expired and account failover did not apply: ${why}.`);
            }
            return "ok";
          }
        }
        const proc = spawnClaude(model.id, systemPrompt || undefined, {
          cwd,
          signal: options?.signal,
          thinking,
          maxOutputTokens,
          cacheRetention,
          mcpConfigPath,
          newSessionId: newCliId,
          claudeConfigDir: spawnConfigDir,
        });
        const getStderr = captureStderr(proc);
        // Register in global process registry for teardown cleanup
        registerProcess(proc);

        cli = new CliProcess(proc, {
          cliSessionId,
          signature,
          version,
          loginFailover: expiredLogins.size ? { primary: primaryAccount, account: attemptAccount } : undefined,
          allowHandoff,
          account: attemptAccount,
          quotaFailover: failover && multiAccount,
          getStderr,
          thinking,
          onNotice: options?.onNotice,
          ledger: new RequestLedger({
            piSessionId,
            cliSessionId,
            requestedModel: model.id,
            pid: proc.pid,
            anchorPid: anchorPidOf(proc),
            spawnCause,
            systemPromptBytes: Buffer.byteLength(systemPrompt ?? "", "utf8"),
            toolSchemaBytes: schemaBytes(mcpConfig?.schemaPath),
            requestedCacheRetention: cacheRetention ?? "default",
            reimportDegradation: summarizeReimportDegradation(
              messages,
              declarationMessages,
            ),
            initToolInventoryScope:
              options?.mcpConfigPath || !mcpConfig?.toolNames?.length
                ? undefined
                : "names-and-connection-not-wire-schemas",
            unforwardedPreferredStrictTools:
              context.tools?.filter(
                (tool: any) =>
                  tool?.constrainedSampling?.type === "json_schema" &&
                  tool.constrainedSampling.strict === "prefer",
              ).length ?? 0,
            account: accountLabel(attemptAccount),
          }),
        });
        // Under a process-group anchor the CLI's pid arrives a moment later.
        const spawned = cli;
        proc.once?.("spawn", () => spawned.ledger?.notePid(proc.pid, sentinelPidOf(proc)));
        cli.ledger?.beginEpisode(mode);
        cli.writeUser(prompt);
      }

      if (invalidated()) {
        failPiRequest("Request invalidated by CLI lifecycle", "aborted");
        return "ok";
      }
      const live = cli;
      versions.push(live.version);
      try {
        options?.onServingAccount?.(attemptAccount);
      } catch {
        /* reporting the serving account must never break a turn */
      }
      if (mode !== "spawn") live.ledger?.beginEpisode(mode);
      const proc = live.proc;

      // ---- 3. The episode: one pi call's view of the process
      let publishEvents = true;
      const bridge = createEventBridge(
        {
          push(event) {
            if (publishEvents) stream.push(event);
          },
        },
        model,
      );
      if (usesAdaptiveThinking(model) && live.thinking.kind === "enabled")
        bridge.getOutput().providerThinkingLevel = live.thinking.effort;
      // Unpublished gates belong to this episode. Usage can be accounted
      // without accepting the body or waiting for a gate to open.
      const responseQueue: any[] = [];
      const receiptQueue: any[] = [];
      const steerQueue: any[] = [];
      const observerQueue: EpisodeFrame[] = [];
      const providerObserver = options?.onProviderStreamEvent;
      let observingFrames = false;
      // Usage earlier episodes of this CLI turn already handed to pi. The
      // result's cumulative figures are reduced by this so the turn is billed
      // once across its episodes.
      const turnReportedBefore = live.turnReported;
      let processBaseline = live.lastProcessTotals;
      // Results within one CLI user turn are overlapping observations. A
      // confirmed steer starts a new turn; only then does the prior spend bank.
      let currentMainResult: UsageCounts | undefined;
      let bankedMainResults: UsageCounts | undefined;
      let bestModelDelta: UsageCounts = {};
      const handoffUsers =
        mode === "handoff" ? delta.filter((m) => m?.role === "user") : [];
      let queuedUsers: any[] | undefined = handoffUsers.length
        ? replayPiMessages(handoffUsers)
        : undefined;
      let drainingForUser = !!queuedUsers;
      let submittedTurn = mode !== "turn";
      if (drainingForUser) selfInterrupted = true;

      // Guard against double stream.end() and double error events.
      let streamEnded = false;
      let finished = false;
      let abortDrainTimer: ReturnType<typeof setTimeout> | undefined;
      let malformedRetirementError: string | undefined;
      let resolveFinished!: () => void;
      const finishedPromise = new Promise<void>((r) => (resolveFinished = r));

      /** Detach from the process and let the driver push done. */
      // The ended episode, for a settlement that can only happen after it.
      let finishedEpisode: LedgerEpisode | undefined;
      function finishEpisode() {
        if (finished) return;
        finished = true;
        clearTimeout(abortDrainTimer);
        // A rejection this request did not settle is settled as it releases
        // the process, inside its episode, once the CLI turn ended or the
        // process exited. A live tool handoff keeps it for the request
        // that continues the turn.
        if (!live.alive || !live.turnActive)
          settleRejection(
            rejectedContinuation() ? "result" : "request_ended",
            rejectedContinuation() ? notAppliedWhy() : "the Pi request ended without the quota error",
          );
        finishedEpisode = live.ledger?.currentEpisode();
        live.ledger?.endEpisode();
        live.detach();
        resolveFinished();
      }

      function failReceiptMismatch(): boolean {
        if (!live.handoffReceiptMismatch) return false;
        settleRejection("receipt_mismatch", "a handed-off tool result did not match its echo");
        // The old CLI is already strictly retired after an unverified receipt
        // for an executed tool. Stop this turn without automatic reimport so
        // no replacement CLI can re-run the tool without a deliberate next turn.
        receiptMismatchFailed = true;
        // Recorded inside the episode, before finishEpisode clears its id.
        const removed = removedRuntimeDir();
        if (removed) {
          live.ledger?.runtimeDirRemoved("receipt_mismatch");
          disclose(
            `pi-claude-tether: runtime directory ${removed} is missing or no longer accessible; restart Pi.`,
          );
        }
        finishEpisode();
        return true;
      }

      /**
       * The receipt decision for any exit during a handoff: a mismatch, or a
       * delivered result still unresolved, fails with the fixed receipt error.
       */
      function endIfHandoffUnresolved(trigger: string): boolean {
        if (failReceiptMismatch()) return true;
        if (
          aborted ||
          !(handoffDeliveryPending || live.hasUnconfirmedHandoffResults) ||
          live.unconfirmedHandoffIds.length === 0
        )
          return false;
        endStreamWithError(
          unconfirmedReceiptError(),
          "handoff_unconfirmed",
          false,
          trigger,
        );
        return true;
      }

      /**
       * One decision for any process exit in a handoff episode (Pi supplied
       * tool results), whether or not the delivery gate is still open: a
       * mismatch or an unresolved result fails as a missing receipt; a
       * cancellation ends as aborted, never claiming confirmation; otherwise
       * every result was confirmed and this is fixed-text process loss. No
       * variable text reaches Pi's retry classifier after a tool ran.
       */
      function endHandoffExit(trigger: string): boolean {
        if (endIfHandoffUnresolved(trigger)) return true;
        if (mode !== "handoff") return false;
        if (aborted || cancelled()) {
          endStreamWithError("Request aborted", "abort");
          return true;
        }
        endHandoffProcessLoss();
        return true;
      }

      /**
       * The CLI ended after every handed-off result was confirmed. Fixed text:
       * stderr since spawn can hold unrelated words Pi's retry classifier
       * reads as transient. Stderr goes to the notice surface instead.
       */
      function endHandoffProcessLoss(): void {
        const stderr = live.getStderr().trim();
        if (stderr) disclose(`pi-claude-tether: Claude CLI stderr before it exited: ${stderr}`);
        endStreamWithError(HANDOFF_PROCESS_LOSS);
      }

      /**
       * After a tool exchange, an error from a rejected CLI turn must stop the
       * turn whatever else it reports (the overage guard, an expired login,
       * a CLI diagnostic): Pi's automatic retry or context-overflow recovery
       * would continue it on the next account. "quota exceeded" keeps
       * it out of the retry and "rate limit" out of the overflow recovery.
       */
      function finalAfterExchange(message: string, retireReason: string): string {
        if (!rejection() || !exchangeOnTurn()) return message;
        // The adapter's own quota error already carries all of it.
        if (retireReason === "account_exhausted") return message;
        // The forecast and next step, unless a missing receipt or process
        // loss already gives its own instruction.
        const ownInstruction =
          retireReason === "handoff_unconfirmed" ||
          live.unconfirmedHandoffIds.length > 0 ||
          message.endsWith(HANDOFF_PROCESS_LOSS);
        const next =
          !ownInstruction
            ? resultsSupplied()
              ? ' The tool result is in Pi history; send "continue" to resume.'
              : ' Send "continue" to resume.'
            : "";
        return `${message} Claude subscription quota exceeded (rate limit rejected) during this tool exchange, so the turn was not moved. ${nextTurnAccount()}${next}`;
      }
      /**
       * This CLI turn's quota error. "quota exceeded" makes it final for Pi's
       * retry classifier; "rate limit" excludes it from Pi's context-overflow
       * recovery, whatever account names or CLI text follow.
       */
      function quotaErrorText(reported: string): string | undefined {
        const rejected = rejection();
        if (!rejected) return undefined;
        const resetsAt = rejected.resetsAt;
        return `Claude subscription quota exceeded (rate limit rejected; ${rejected.rateLimitType ?? "unknown window"}; account ${attemptAccount}; ${resetsAt === undefined ? "reset unknown" : `resets ${resetText(resetsAt)}`}${rejected.overageDisabledReason ? `; overage disabled: ${rejected.overageDisabledReason}` : ""}). CLI reported: ${reported}`;
      }
      /** The error text of a result frame. */
      function resultErrorText(r: any): string {
        return String(
          r.error ??
            (typeof r.result === "string" && r.is_error ? r.result : undefined) ??
            (Array.isArray(r.errors) && r.errors.length > 0
              ? r.errors.join("; ")
              : `Claude CLI returned ${r.subtype ?? "non-success result"}`),
        );
      }
      /** Pi supplied a tool result to the current Claude Code turn. */
      function resultsSupplied(): boolean {
        return (mode === "handoff" && !steerWritten) || live.hasUnconfirmedHandoffResults;
      }
      /**
       * A rejected Claude Code turn after a tool exchange that would end in
       * something Pi continues by itself: a tool batch (forced after a
       * malformed call's retirement, say) or a truncated answer Pi recovers,
       * once that turn has ended or the process is gone. It is stopped with
       * the quota error instead.
       */
      /** The current Claude Code turn had a tool exchange: a result or a started call. */
      function exchangeOnTurn(): boolean {
        return resultsSupplied() || sawHandoffTool || turnToolStarted;
      }
      function rejectedContinuation(): boolean {
        if (!rejection() || !exchangeOnTurn()) return false;
        // A live handoff hands the result back to this same process and
        // account; it keeps its rejection for the continuing request.
        if (live.alive && !live.retired && live.turnActive) return false;
        // Pi runs tool calls by content, whatever the stop label says.
        const out = bridge.getOutput();
        return (
          out.stopReason === "length" ||
          (out.content || []).some((c: any) => c.type === "toolCall")
        );
      }
      /**
       * Why a quota rejection did not move this turn, as recorded. After a
       * tool exchange the turn never moves.
       */
      function notAppliedWhy(): string {
        return resultsSupplied()
          ? "the limit was reached during a tool exchange, so this turn was not moved"
          : sawHandoffTool || turnToolStarted
            ? "Claude Code had already started a tool call, so this turn was not moved"
            : rejection()?.resetsAt === undefined
              ? "the CLI reported no reset time"
              : bridge.getOutput().content.length > 0
                ? "the answer had already started"
                : mode === "handoff" && steerWritten
                  ? "the limit was reached on a message sent during a tool exchange, so this turn was not moved"
                  : expiredLogins.size
                    ? "this turn had already switched after an expired login"
                    : "this turn could not move";
      }
      /**
       * The quota error's explanation, failover on or off. Call after
       * marking: it names where the next turn starts.
       */
      function failoverNotApplied(): string {
        const explanation =
          failover && multiAccount
            ? ` Account failover did not apply: ${notAppliedWhy()}. ${nextTurnAccount()}`
            : "";
        // Without the failover explanation, still say why nothing resumed.
        const why = explanation
          ? ""
          : resultsSupplied()
            ? ` The limit was reached during a tool exchange. ${nextTurnAccount()}`
            : sawHandoffTool || turnToolStarted
              ? ` The limit was reached after Claude Code started a tool call. ${nextTurnAccount()}`
              : "";
        const guidance =
          why +
          (resultsSupplied()
            ? ' The tool result is in Pi history; send "continue" to resume.'
            : sawHandoffTool || turnToolStarted
              ? ' Send "continue" to resume.'
              : "");
        return explanation + guidance;
      }

      /** Mark this turn's rejected account and record the rejection once. */
      function settleRejection(trigger: string, reason: string | null): void {
        live.settleRejection(
          {
            trigger,
            outputBlocks: bridge.getOutput().content.length,
            failover: failover && multiAccount ? "not_applied" : "off",
            destination: null,
            notAppliedReason: failover && multiAccount ? reason : null,
          },
          finished ? finishedEpisode : undefined,
        );
      }

      /** Held frames by kind and the tool_use ids they carried; no bodies. */
      function heldFrameSummary() {
        const heldFrames: Record<string, number> = {};
        const heldToolUseIds: string[] = [];
        for (const msg of [
          ...observerQueue,
          ...responseQueue,
          ...receiptQueue,
          ...steerQueue,
        ] as any[]) {
          const kind =
            (msg?.parent_tool_use_id ? "nested:" : "") +
            (msg?.type === "stream_event"
              ? `stream_event:${msg.event?.type ?? "unknown"}`
              : msg?.subtype
                ? `${msg?.type}:${msg.subtype}`
                : String(msg?.type ?? "unknown"));
          heldFrames[kind] = (heldFrames[kind] ?? 0) + 1;
          const block = msg?.event?.content_block;
          if (
            msg?.type === "stream_event" &&
            msg.event?.type === "content_block_start" &&
            block?.type === "tool_use"
          )
            heldToolUseIds.push(String(block.id ?? ""));
        }
        return { heldFrames, heldToolUseIds };
      }

      /**
       * The turn ends with a delivered tool result the CLI never echoed.
       * Record what was held and whether the runtime directory (socket,
       * secret, MCP config) still exists, so the cause is named next time.
       * The turn still fails: an uncertain tool effect is never replayed.
       */
      function recordUnconfirmedReceipt(trigger: string): void {
        const unconfirmed = live.unconfirmedHandoffIds;
        // Every receipt confirmed: the turn ended for another reason.
        if (!unconfirmed.length) return;
        live.ledger?.handoffUnconfirmed({
          unconfirmedToolUseIds: unconfirmed,
          ...heldFrameSummary(),
          trigger,
          processAlive: live.alive && !live.retired,
          stderrBytes: Buffer.byteLength(live.getStderr() ?? "", "utf8"),
          runtimeDirRemoved: !!removedRuntimeDir(),
        });
      }

      function endStreamWithError(
        errMsg: string,
        retireReason = "episode_error",
        preserveProcess = false,
        unconfirmedTrigger?: string,
      ) {
        if (streamEnded || receiptMismatchFailed || accountFailover) return;
        // Any terminal error after a rejection still marks and records it once.
        settleRejection(retireReason, "the turn ended with another error first");
        if (failReceiptMismatch()) return;
        aborted ||= cancelled();
        if (retireReason === "handoff_unconfirmed") {
          recordUnconfirmedReceipt(unconfirmedTrigger ?? "unknown");
          const removed = removedRuntimeDir();
          if (removed)
            disclose(
              `pi-claude-tether: runtime directory ${removed} is missing or no longer accessible; restart Pi.`,
            );
        }
        streamEnded = true;
        accountUnpublished([
          ...observerQueue.splice(0),
          ...responseQueue.splice(0),
          ...receiptQueue.splice(0),
          ...steerQueue.splice(0),
        ]);
        const output = finalizeUsage(bridge);
        const failedAssistant = {
          ...output,
          stopReason: aborted ? ("aborted" as const) : ("error" as const),
          errorMessage: finalAfterExchange(withExpiredLogins(errMsg), retireReason),
        };
        if (preserveProcess) {
          const acknowledged = !submittedTurn
            ? messages.slice(0, live.piHistory?.length ?? 0)
            : queuedUsers
              ? messages.slice(0, messages.length - handoffUsers.length)
              : messages;
          live.piHistory = {
            length: acknowledged.length,
            hash: historyHash(acknowledged),
          };
          live.recoverableFailure = {
            hash: historyHash([failedAssistant]),
          };
        }
        stream.push({
          type: "error",
          reason: aborted ? "aborted" : "error",
          error: {
            ...failedAssistant,
          },
        } as any);
        stream.end();
        // A settled transient/interrupt result ends a turn, not the process.
        // Pi owns retry policy/backoff; the next call sends only a continuation.
        if (preserveProcess) releaseProcess("turn-end");
        else void live.retire([aborted ? "abort" : retireReason]);
        finishEpisode();
      }

      /**
       * Stop a rejected continuation while this request still owns the
       * process: settle, account held frames, end with the quota error and
       * retire it, never handing it back to the pool first.
       */
      function stopRejectedContinuation(): void {
        settleRejection("result", notAppliedWhy());
        accountUnpublished(live.takeDetachedMessages());
        endStreamWithError(
          `${quotaErrorText("a rejected rate limit on this turn")}${failoverNotApplied()}`,
          "account_exhausted",
        );
      }

      /** The process is not coming back: drop it from every registry. */
      async function discardProcess(reason = "result_error") {
        if (piSessionId) {
          // Nothing to do — the pool never held it while attached.
        }
        await live.retire([reason]);
        removeSessionMcpConfig(live.cliSessionId);
      }

      function retireUnconfirmedSteer() {
        // A replacement must not skip a steer whose consumption is unknown.

        void live.retire(["steer_unconfirmed"]);
      }

      /** Keep the process for the session's next call, or end it. */
      function releaseProcess(reason: "turn-end" | "handoff") {
        if (!live.alive || live.retired) return;
        if (cacheIsolated) {
          void live.retire(["cache_retention_none"]);
          return;
        }
        if (!piSessionId) {
          void live.retire(["noPiSession"]);
          return;
        }
        if (reason === "handoff") {
          parkCliProcess(
            piSessionId,
            live,
            HANDOFF_WAIT_MS,
            "handoff_wait_expiry",
          );
          return;
        }
        if (live.hasUnconfirmedHandoffResults) {
          void live.retire(["handoff_unconfirmed"]);
          return;
        }
        if (live.hasPendingSteers) {
          retireUnconfirmedSteer();
          return;
        }
        const idle = keepaliveMs(live);
        if (idle > 0)
          parkCliProcess(
            piSessionId,
            live,
            idle,
            // An explicit lifetime is fixed; only the cache-derived one follows refreshes.
            process.env.PI_CLAUDE_TETHER_KEEPALIVE_MS?.trim()
              ? "keepalive_expiry"
              : "cache_expiry",
          );
        else
          void live.retire([
            process.env.PI_CLAUDE_TETHER_KEEPALIVE_MS?.trim()
              ? "keepalive_disabled"
              : "cache_expired",
          ]);
      }

      // Drain an interrupt result before reusing the process. A Pi-owned
      // process is not disposable just because its caller cancelled a turn.
      if (options?.signal) {
        abortHandler = () => {
          aborted = true;
          selfInterrupted = true;
          if (!live.turnActive) {
            endStreamWithError("Request aborted", "abort", true);
            return;
          }
          sendInterrupt(proc);
          // A CLI ignoring Stop must not strand Pi. Only user cancellation
          // starts this wait, using the process owner's existing interrupt grace.
          abortDrainTimer = setTimeout(
            () => endStreamWithError("Request aborted", "abort"),
            INTERRUPT_GRACE_MS,
          );
          abortDrainTimer.unref?.();
        };

        if (options.signal.aborted) abortHandler();
        else
          options.signal.addEventListener("abort", abortHandler, {
            once: true,
          });
      }

      /** An incomplete subtotal is not evidence that the CLI never ran. */
      function episodeIsEmpty(): boolean {
        return bridge.getOutput().content.length === 0 && !bridge.hasObservedSpend();
      }

      const accountedResults = new WeakSet<object>();
      /** Account one terminal envelope once, without accepting its answer body. */
      function applyResultUsage(r: ClaudeResultMessage) {
        if (accountedResults.has(r)) return;
        accountedResults.add(r);
        const snapshot = modelSnapshot(r.modelUsage);
        const modelDelta = processDelta(snapshot.complete, processBaseline);
        const main = usageCounts(r.usage);
        const streamUsage = bridge.getUsage();
        const observed = streamUsage ?? {};
        // A terminal explicitly reporting zero turns, with no usage on any
        // source, contributes no new spend. Missing usage alone is not zero.
        const noContribution = r.num_turns === 0 && streamUsage === undefined &&
          !Object.keys(main).length && !Object.keys(snapshot.totals).length;
        const unmatched = Object.keys(snapshot.totals).some((key) =>
          !(key in modelDelta) || !(key in snapshot.complete));
        const conflicts = Object.entries(main).some(([key, n]) =>
          key in modelDelta && n > modelDelta[key as keyof UsageCounts]!);
        uncertainReconciliation ||= unmatched || conflicts;
        // A later CLI user turn must subtract a complete process baseline,
        // never a fabricated zero or partial snapshot from this turn.
        if (!noContribution) {
          live.lastProcessTotals = snapshot.complete;
          currentMainResult = maxUsage(currentMainResult ?? {}, main);
        }
        bestModelDelta = maxUsage(bestModelDelta, modelDelta);
        const whole = maxUsage(bestModelDelta, addUsage(bankedMainResults, currentMainResult));
        const { remaining, negative } = subtractReported(whole, turnReportedBefore);
        const negativeKeys = Object.keys(negative) as (keyof UsageCounts)[];
        // A negative remainder is disagreement, not spend: the result's
        // total moved backwards past what this turn already reported.
        uncertainReconciliation ||= negativeKeys.length > 0;
        // An incomplete tally cannot prove what was already reported for a
        // counter the total still carries, so the remainder may rebill it.
        uncertainReconciliation ||= Object.keys(whole).some(
          (key) => !(key in turnReportedBefore),
        );
        uncertainReconciliation ||= Object.entries(observed).some(([key, n]) =>
          key in remaining && n > remaining[key as keyof UsageCounts]!);
        const billed = maxUsage(observed, remaining);
        // Keep the stream values as observations, not billed evidence for a voided counter.
        for (const key of negativeKeys) delete billed[key];
        terminalEvidence.push({
          modelRows: snapshot.rows,
          processTotals: snapshot.totals,
          processBaseline,
          modelDelta,
          mainTurn: main,
          cacheCreation1hTokens: count(r.usage?.cache_creation?.ephemeral_1h_input_tokens) ?? null,
          cacheCreation5mTokens: count(r.usage?.cache_creation?.ephemeral_5m_input_tokens) ?? null,
          episodeBeforeResult: observed,
          alreadyReported: turnReportedBefore,
          wholeTurnTotal: whole,
          remainingForEpisode: remaining,
          negativeRemainders: negative,
          billedForEpisode: billed,
          noContribution,
          costUsd: resultCost(r.total_cost_usd) ?? null,
        });
        if (noContribution) return;
        bridge.applyResult({
          ...r,
          result: undefined,
          modelUsage: undefined,
          usage: billed,
        });
        // Drop the stream observation for counters the remainder forbids:
        // the record must stay unknown, not keep the observed value.
        if (negativeKeys.length > 0) bridge.voidUsage(negativeKeys);
      }

      /** Replay only observed billing snapshots through the same cycle owner. */
      function accountUnpublished(frames: any[]): void {
        publishEvents = false;
        try {
          for (const msg of frames) {
            if (
              msg.type === "stream_event" &&
              !msg.parent_tool_use_id &&
              ["message_start", "message_delta", "message_stop"].includes(
                msg.event?.type,
              )
            )
              bridge.handleEvent(msg.event);
            else if (msg.type === "result") applyResultUsage(msg);
          }
        } finally {
          publishEvents = true;
        }
      }

      // Steers must be independent user turns, never CLI priority=next tool
      // content. Interrupt the old turn and wait for its terminal envelope
      // before writing. No second queue or guessed acknowledgement deadline.
      // The response observer and all parallel receipts must settle before
      // bodies/completion can escape. Receipt confirmation still runs at ingress.
      let handoffDeliveryPending = mode === "handoff";
      let awaitingTurnWrite = mode === "turn";
      function forwardRateLimit(info: any): void {
        if (!info || typeof info !== "object") return;
        noteRateLimit(info);
        try {
          const label = accountLabel(attemptAccount);
          if (label === undefined) options?.onRateLimit?.(info);
          else options?.onRateLimit?.(info, label);
        } catch {
          /* a status push must never break a turn */
        }
      }
      const expectedTools = options?.mcpConfigPath
        ? []
        : (mcpConfig?.toolNames ?? []).map(
            (name) => `mcp__custom-tools__${name}`,
          );
      let initSeen = mode !== "spawn";
      let inventoryVerified = initSeen || !expectedTools.length;
      let responseReady = !options?.onResponse;
      let responsePending = false;
      let replayingSteer = false;
      let pendingClose: number | null | undefined;
      const sink: EpisodeSink = {
        onError(err) {
          if (finished || accountFailover) return;
          if (malformedHandoff) {
            malformedRetirementError = err.message;
            return;
          }
          // A child error ends the episode before close, so it must make the
          // same receipt decision close would.
          if (endHandoffExit("child_error")) return;
          const stderr = live.getStderr();
          endStreamWithError(stderr || err.message);
        },
        onClose(code) {
          // Malformed MCP input is returned intact for Pi validation once
          // retirement observes close. It is not a provider/receipt failure.
          if (finished || malformedHandoff || accountFailover) {
            return;
          }
          if (failReceiptMismatch()) return;
          if ((responsePending && !responseReady) || observingFrames) {
            pendingClose = code;
            return;
          }
          // A held receipt also holds the frames that would open the response
          // gate, so diagnose it before the generic observation failure. Only
          // for ids actually unresolved: a confirmed receipt is not missing.
          if (endHandoffExit("close_while_pending")) return;
          if (!responseReady) {
            const stderr = live.getStderr();
            endStreamWithError(
              stderr ||
                "Claude CLI exited before validated initialization/response observation",
            );
            return;
          }
          {
            const stderr = live.getStderr();
            const message = stderr
              ? `Claude CLI exited with code ${code}: ${stderr.trim()}`
              : `Claude CLI exited unexpectedly with code ${code}`;
            endStreamWithError(message);
            return;
          }
          // stdout closed without a result: end on whatever was streamed.
          // The process is gone or going; it cannot serve another call.
          void live.retire(["stdout_closed"]);
          finishEpisode();
        },
        onMessage(msg) {
          // The replacement answered: the move that chose it happened. A
          // cancellation first means it did not.
          if (
            newCliId !== undefined &&
            (msg.type === "stream_event" || msg.type === "assistant" ||
              msg.type === "rate_limit_event" || msg.type === "result")
          ) {
            if (cancelled())
              settleMove(null, "the request was cancelled before the replacement answered");
            else settleMove(attemptAccount, null);
          }
          if (finished || accountFailover) return;
          // A top-level handoff tool start counts for this Claude Code turn as
          // it arrives, before the steer, init or observer gates can hold or
          // drop it: finality and the no-move decision only. Frames that
          // arrive before this request's user write belong to the parked
          // process's old turn, not to this one.
          if (
            !awaitingTurnWrite &&
            msg.type === "stream_event" &&
            !(msg as any).parent_tool_use_id &&
            msg.event.type === "content_block_start" &&
            msg.event.content_block?.type === "tool_use" &&
            msg.event.content_block.name &&
            isHandoffClaudeTool(msg.event.content_block.name)
          )
            turnToolStarted = true;
          if (malformedHandoff) {
            accountUnpublished([msg]);
            return;
          }
          if (failReceiptMismatch()) return;
          if (
            handoffDeliveryPending &&
            msg.type !== "rate_limit_event" &&
            msg.type !== "control_request"
          ) {
            receiptQueue.push(msg);
            // A terminal envelope cannot establish a missing receipt. Preserve
            // the existing missing-receipt failure rather than waiting forever.
            if (msg.type === "result" && live.hasUnconfirmedHandoffResults)
              endStreamWithError(
                unconfirmedReceiptError(),
                "handoff_unconfirmed",
                false,
                "result_while_pending",
              );
            return;
          }
          // Frames delivered on attach or before the next user write belong
          // to the parked process, not to this episode. Their usage is in the
          // ledger; only advance the baseline for cumulative result counters.
          if (awaitingTurnWrite) {
            if (msg.type === "rate_limit_event") {
              forwardRateLimit((msg as any).rate_limit_info);
            } else if (msg.type === "result") {
              processBaseline = modelSnapshot((msg as ClaudeResultMessage).modelUsage).complete;
              live.lastProcessTotals = processBaseline;
            }
            return;
          }
          // Count even unpublished activity: Pi's bridge filters native tools
          // and subagents, and observer gates can keep real frames unpublished.
          if (!isPreAuthBookkeeping(msg)) sawTurnActivity = true;
          if (!inventoryVerified) {
            const frame = msg as any;
            if (frame.type === "system" && frame.subtype === "init") {
              const advertised = new Set(
                Array.isArray(frame.tools) ? frame.tools : [],
              );
              const missing = expectedTools.filter(
                (name) => !advertised.has(name),
              );
              const server = Array.isArray(frame.mcp_servers)
                ? frame.mcp_servers.find(
                    (entry: any) => entry?.name === "custom-tools",
                  )
                : undefined;
              const serverUnavailable =
                Array.isArray(frame.mcp_servers) &&
                (!server ||
                  (server.status !== undefined &&
                    server.status !== "connected"));
              if (missing.length || serverUnavailable) {
                const details = [
                  missing.length ? `missing tools: ${missing.join(", ")}` : "",
                  serverUnavailable
                    ? `custom-tools server not connected (${server?.status ?? "not advertised"})`
                    : "",
                ]
                  .filter(Boolean)
                  .join("; ");
                endStreamWithError(
                  `Claude CLI tool inventory mismatch: ${details}`,
                  "init_tool_inventory_mismatch",
                );
                return;
              }
              inventoryVerified = true;
            } else if (
              frame.type === "stream_event" ||
              (frame.type === "result" &&
                !frame.is_error &&
                frame.subtype === "success")
            ) {
              accountUnpublished([msg]);
              endStreamWithError(
                "Claude CLI responded before verifying the MCP tool inventory",
                "init_tool_inventory_mismatch",
              );
              return;
            }
          }
          if ((msg as any).type === "system" && (msg as any).subtype === "init")
            initSeen = true;
          if (msg.type === "rate_limit_event") {
            forwardRateLimit((msg as any).rate_limit_info);
            return;
          }
          // The stdin write does not prove the steer was consumed. An echo
          // clears the pending UUIDs at ingress; the result can also confirm.
          if (live.hasPendingSteers) {
            if (msg.type === "result") {
              const status = live.confirmSteers(msg);
              if (status !== "confirmed") {
                accountUnpublished(steerQueue.splice(0));
                applyResultUsage(msg);
                if (aborted) endStreamWithError("Request aborted", "abort");
                else if (status === "pending") live.resumeTurn();
                else
                  endStreamWithError(
                    "Claude CLI ended before confirming the queued steer",
                    "steer_unconfirmed",
                  );
                return;
              }
            } else if (msg.type !== "control_request") {
              steerQueue.push(msg);
              return;
            }
          }
          if (!live.hasPendingSteers && steerQueue.length && !replayingSteer) {
            // The current frame follows the queued ones: replay it in order,
            // so a stop partway through still accounts it with the rest.
            steerQueue.push(msg);
            replayingSteer = true;
            try {
              while (steerQueue.length && !finished) sink.onMessage(steerQueue.shift()!);
            } finally {
              replayingSteer = false;
            }
            if (steerQueue.length) accountUnpublished(steerQueue.splice(0));
            return;
          }
          // MCP calls can arrive while the response observer is pending. Keep
          // transport bookkeeping current, but publish no body before it settles.
          if (
            msg.type === "stream_event" &&
            !(msg as any).parent_tool_use_id &&
            msg.event.type === "content_block_start" &&
            msg.event.content_block?.type === "tool_use"
          ) {
            const { id, name } = msg.event.content_block;
            if (name && isHandoffClaudeTool(name)) {
              if (id && !observedHandoffFrames.has(msg)) {
                observedHandoffFrames.add(msg);
                live.noteHandoffToolUse(id, mapClaudeToolNameToPi(name));
              }
            }
          }
          if (!responseReady) {
            // A terminal failure before any upstream response carries no HTTP
            // success boundary. Keep its diagnostic without calling the hook.
            if (msg.type === "result" && !responsePending) {
              if (isErrorResult(msg)) {
                responseReady = true;
                // Frames held before it precede it: account them first, so its
                // cumulative usage is not added on top of theirs.
                accountUnpublished(responseQueue.splice(0));
                sink.onMessage(msg);
                return;
              }
              if (!initSeen) {
                // Held frames precede it: account them first.
                accountUnpublished([...responseQueue.splice(0), msg]);
                endStreamWithError(
                  "Claude CLI returned success without a validated initialization",
                );
                return;
              }
            }
            responseQueue.push(msg);
            if (!responsePending && isResponseBoundaryFrame(msg, initSeen)) {
              responsePending = true;
              Promise.resolve()
                .then(() => {
                  if (finished) return;
                  // Pi requires a numeric status. An observed response is
                  // represented as success; the CLI exposes no raw HTTP code.
                  return options!.onResponse!(
                    {
                      status: 200,
                      headers: latestRateLimitInfo
                        ? rateLimitHeaders(latestRateLimitInfo)
                        : {},
                    },
                    model,
                  );
                })
                .then(
                  () => {
                    if (finished) return;
                    responseReady = true;
                    while (responseQueue.length && !finished)
                      sink.onMessage(responseQueue.shift());
                    // message_stop can hand the episode back to Pi. Any
                    // remaining frames still belong to the warm process.
                    if (responseQueue.length && !live.retired)
                      live.prependDetachedMessages(responseQueue.splice(0));
                    if (pendingClose !== undefined && !finished)
                      sink.onClose(pendingClose);
                  },
                  (error: unknown) => {
                    endStreamWithError(
                      `Pi after_provider_response handler failed: ${error instanceof Error ? error.message : String(error)}`,
                    );
                  },
                )
                .catch(failEpisode);
            }
            return;
          }

          if (
            providerObserver &&
            (msg.type === "stream_event" || msg.type === "result") &&
            !(msg as any).parent_tool_use_id
          ) {
            observerQueue.push(msg);
            if (!observingFrames) void drainProviderFrames();
            return;
          }
          handleAcceptedFrame(msg);
        },
      };
      // The sink runs inside the CLI's stdout listener and detached
      // continuations: a throw there would escape to the host (or go
      // unhandled) and leave Pi without a terminal. It ends this episode.
      const failEpisode = (error: unknown) => {
        if (finished) return;
        disclose(`pi-claude-tether: ${error instanceof Error ? error.message : String(error)}`);
        endStreamWithError(EPISODE_FAILURE, "episode_exception");
      };
      for (const key of ["onMessage", "onClose", "onError"] as const) {
        const handle = sink[key] as (value: never) => void;
        (sink as unknown as Record<string, unknown>)[key] = (value: never) => {
          try {
            handle.call(sink, value);
          } catch (error) {
            failEpisode(error);
          }
        };
      }

      async function drainProviderFrames(): Promise<void> {
        observingFrames = true;
        try {
          while (observerQueue.length && !finished) {
            if (invalidated()) {
              endStreamWithError(
                "Request invalidated by CLI lifecycle",
                "abort",
              );
              break;
            }
            // Keep the head until its observer settles so aborts, handler
            // failures and receipt replay can still account its usage.
            const frame = observerQueue[0];
            if (
              !observedProviderFrames.has(frame) &&
              (frame.type === "result" || !selfInterrupted)
            ) {
              observedProviderFrames.add(frame);
              await providerObserver!(
                Object.freeze({
                  source: "claude-cli-stream-json",
                  wireFidelity: "cli-stream-json",
                  missingWireEvents: MISSING_CLI_WIRE_EVENTS,
                  frameType: frame.type,
                  ...(frame.type === "stream_event"
                    ? { event: frame.event }
                    : { result: frame }),
                }),
                model,
              );
            }
            if (finished) break;
            observerQueue.shift();
            // Handling the accepted frame is the tether's own work, not the
            // observer's: its failure ends the episode as such.
            try {
              handleAcceptedFrame(frame);
            } catch (error: unknown) {
              failEpisode(error);
              break;
            }
          }
        } catch (error: unknown) {
          endStreamWithError(
            `Pi provider_stream_event handler failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        } finally {
          observingFrames = false;
          if (observerQueue.length && finished && !live.retired)
            live.prependDetachedMessages(observerQueue.splice(0));
          if (pendingClose !== undefined && !finished)
            sink.onClose(pendingClose);
        }
      }

      function handleAcceptedFrame(msg: EpisodeFrame): void {
        if (invalidated()) {
          accountUnpublished([msg]);
          endStreamWithError("Request invalidated by CLI lifecycle", "abort");
          return;
        }
        // A transport may close after its result has already crossed the
        // gates. Drain that accepted tail; do not treat it as cancellation.
        if (live.retired && pendingClose === undefined) selfInterrupted = true;
        if (msg.type === "stream_event") {
          // Only forward top-level events to pi's event bridge.
          // Sub-agent events (parent_tool_use_id !== null) are internal to the CLI.
          const isTopLevel = !(msg as any).parent_tool_use_id;
          if (isTopLevel) {
            const block = msg.event.content_block;
            if (
              !selfInterrupted &&
              msg.event.type === "content_block_start" &&
              block?.type === "tool_use" &&
              block.name &&
              isHandoffClaudeTool(block.name)
            )
              sawHandoffTool = true;
            // Interruption suppresses bodies, never already observed billing.
            if (selfInterrupted) accountUnpublished([msg]);
            else {
              if (msg.event.type === "content_block_start") discloseExpiredSwitch();
              bridge.handleEvent(msg.event);
            }
          }

          if (
            isTopLevel &&
            msg.event.type === "message_stop" &&
            sawHandoffTool &&
            !selfInterrupted
          ) {
            // Syntactically invalid JSON cannot become tools/call. Keep
            // its raw arguments for Pi validation and reimport that result
            // after observed close. Valid JSON scalars/arrays also fail Pi
            // validation, but the schema server/broker can accept a call
            // for them: keep the ordinary proxy path (including late calls)
            // so Pi's real validation error answers that live call.
            if (
              bridge.getOutput().content.some((b) => {
                if (b.type !== "toolCall" || typeof b.arguments !== "string")
                  return false;
                try {
                  JSON.parse(b.arguments);
                  return false;
                } catch {
                  return true;
                }
              })
            ) {
              malformedHandoff = true;

              void live.retire(["malformed_handoff_input"]).then(() => {
                if (finished) return;
                const diagnostic =
                  malformedRetirementError ||
                  (live.exitCode !== null && live.exitCode !== 0
                    ? `CLI exited with code ${live.exitCode}`
                    : undefined);
                const stderr = live.getStderr();
                if (diagnostic || stderr) {
                  bridge.appendMarker(
                    `[Claude CLI · malformed-input retirement diagnostic] ${[diagnostic, stderr].filter(Boolean).join("\n")}`,
                  );
                }
                if (cancelled()) {
                  endStreamWithError(
                    options?.signal?.aborted
                      ? "Request aborted"
                      : "Request invalidated by CLI lifecycle",
                    "abort",
                  );
                  return;
                }
                // Retirement may observe another CLI cycle for billing. Its
                // stop reason cannot hide the failed call Pi must validate.
                bridge.getOutput().stopReason = "toolUse";
                finishEpisode();
              }).catch(failEpisode);
              return;
            }
            if (live.allowHandoff) {
              // Proxied handoff: pi executes the tool while the CLI blocks
              // on `tools/call`. Hand the turn to pi now; the next call
              // answers the CLI on this same process. Nothing is written
              // to the CLI, so its transcript and cached prefix stay intact.
              // Carry only the current CLI turn's reported usage: after a
              // steer, the earlier turn's is not this turn's baseline.
              live.turnReported =
                usageAtSteer !== undefined
                  ? sinceSteer(bridge.getUsage() ?? {}, usageAtSteer)
                  : addUsage(turnReportedBefore, bridge.getUsage() ?? {});
              if (rejectedContinuation()) {
                stopRejectedContinuation();
                return;
              }
              releaseProcess("handoff");
              finishEpisode();
              return;
            }
            // Without the proxy, interrupt the CLI cleanly. Pi executes the
            // returned calls, then a fresh process imports Pi's full history.
            selfInterrupted = true;
            interruptedForTools = true;
            sendInterrupt(proc);
            return;
          }
        } else if (msg.type === "control_request") {
          // Answered by CliProcess (it must be, attached or not).
        } else if (msg.type === "result") {
          const r: any = msg as any;
          applyResultUsage(r);
          // Usage-credit guard: the CLI billed this attempt to overage.
          // Fail the call now — before failover (no replay onto another
          // account), and before any success handling. Results are terminal,
          // so this never fires mid-stream; the message states what
          // already happened (executed tools stand, the rest is abandoned).
          // The wording is deliberately non-retryable ("billing", never
          // "rate limit"/"retry"): pi must fail fast, not back off.
          if (overageBilled && !allowUsageCredits()) {
            const toolCalls = bridge
              .getOutput()
              .content.filter((c: any) => c.type === "toolCall").length;
            const guarded = [
              "Claude billed this turn to overage usage credits (overage billing).",
              "The usage-credit guard fails the turn; set PI_CLAUDE_TETHER_ALLOW_USAGE_CREDITS=1 to allow overage billing.",
            ];
            if (toolCalls > 0) {
              // Proxied tools executed through the broker during the turn;
              // an interrupted handoff never reaches a result with pi-side
              // calls still pending, so those were not executed.
              guarded.push(
                live.allowHandoff && sawHandoffTool
                  ? `${toolCalls} tool call(s) in the failed turn already executed through the tool broker \u2014 their effects stand; the turn is failed so pi will not treat the answer as successful.`
                  : `${toolCalls} tool call(s) in the failed turn were not executed \u2014 the failed turn abandons them.`,
              );
            } else if (bridge.getOutput().content.length > 0) {
              guarded.push(
                "Assistant content already streamed stays in the transcript; the turn is failed so pi will not treat it as successful.",
              );
            }
            const original =
              r.error ??
              (typeof r.result === "string" && r.is_error
                ? r.result
                : undefined) ??
              (Array.isArray(r.errors) && r.errors.length > 0
                ? r.errors.join("; ")
                : undefined);
            if (original) guarded.push(`The CLI also reported: ${original}`);
            endStreamWithError(guarded.join(" "));
            return;
          }
          const isError = isErrorResult(r);
          // A rejection on the turn that asked for these tools ends it: the
          // calls are not handed to Pi as if it had succeeded.
          if (interruptedForTools && rejection() && !aborted) {
            settleRejection("result", notAppliedWhy());
            endStreamWithError(
              `${quotaErrorText(resultErrorText(r))}${failoverNotApplied()}`,
              "account_exhausted",
            );
            return;
          }
          if (isError && !selfInterrupted && !aborted) {
            const errMsg =
              r.error ??
              (typeof r.result === "string" && r.is_error
                ? r.result
                : undefined) ??
              (Array.isArray(r.errors) && r.errors.length > 0
                ? r.errors.join("; ")
                : `Claude CLI returned ${r.subtype ?? "non-success result"}`);
            const rejected = rejection();
            const resetsAt = rejected?.resetsAt;
            const quotaError = quotaErrorText(String(errMsg));
            const expiredLoginError =
              isExpiredLogin(errMsg) &&
              (!Array.isArray(r.errors) || r.errors.every(isExpiredLogin))
                ? `Claude account ${attemptAccount}: ${EXPIRED_LOGIN}. Sign in again with /claude-accounts login ${attemptAccount}.`
                : undefined;
            const safeExpiredLogin =
              expiredLoginError &&
              !quotaError &&
              !overageBilled &&
              !sawTurnActivity &&
              !cancelled() &&
              delta.length > 0 &&
              delta.every((message) => message?.role === "user") &&
              !bridge.hasObservedSpend();
            const safeQuotaRejection =
              quotaError && resetsAt !== undefined && !expiredLoginError &&
              (!expiredLogins.size || !sawTurnActivity);
            // Never after a tool exchange on this Claude Code turn: Pi handed it
            // a result (handoff mode, unconfirmed results) or it started a tool
            // call. A fresh process that imports Pi history, tool result
            // included, is a turn start and moves here like any other: no
            // Claude Code process saw that exchange live, the tool runs once
            // and spend counts once. Likewise Pi's own retry of a retryable error
            // published before a late rejection arrived: a fresh import, so
            // a turn start.
            if (
              failover &&
              multiAccount &&
              (safeQuotaRejection || safeExpiredLogin) &&
              mode !== "handoff" &&
              !sawHandoffTool &&
              !turnToolStarted &&
              !live.hasUnconfirmedHandoffResults &&
              bridge.getOutput().content.length === 0
            ) {
              // Both terminal rejections share the same retirement and replay
              // path. A quota rejection marks this account now and is recorded
              // once the replacement answers or fails to.
              if (quotaError && live.claimRejection())
                eligibleRejection = {
                  trigger: "result",
                  window: rejected?.rateLimitType ?? null,
                  resetsAt: resetsAt ?? null,
                  outputBlocks: 0,
                  ledger: live.ledger,
                  episode: live.ledger?.currentEpisode(),
                };
              moveKind = quotaError ? "quota" : "login";
              if (expiredLoginError) expiredLogins.set(attemptAccount, expiredLoginError);
              lastFailoverError = expiredLoginError ?? quotaError;
              // Drain every unpublished gate through the same cycle owner
              // with publication muted, and carry the spend forward so the
              // replayed attempt bills the turn once, not zero times.
              accountUnpublished([
                ...observerQueue.splice(0),
                ...responseQueue.splice(0),
                ...receiptQueue.splice(0),
                ...steerQueue.splice(0),
                ...live.takeDetachedMessages(),
              ]);
              const replayObserved = bridge.getUsage();
              if (replayObserved !== undefined) replayUsage = addUsage(replayUsage, replayObserved);
              replaySplit = addCacheWriteSplit(replaySplit, bridge.cacheWriteSplit());
              replayContextTokens = bridge.getContextTokens() ?? replayContextTokens;

              accountFailover = true;
              void discardProcess(expiredLoginError ? "account_login_expired" : "account_exhausted");
              finishEpisode();
              return;
            }
            if (expiredLoginError) {
              endStreamWithError(expiredLoginError, "account_login_expired");
              return;
            }
            if (quotaError) {
              // Mark and record even when this turn cannot move, so the next
              // turn starts on a ready account. Nothing replays.
              // Mark first: the explanation names where the next turn starts.
              settleRejection("result", notAppliedWhy());
              endStreamWithError(
                `${quotaError}${failoverNotApplied()}`,
                "account_exhausted",
              );
              return;
            }
            if (
              !sawHandoffTool &&
              !live.hasUnconfirmedHandoffResults &&
              episodeIsEmpty() &&
              /^Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh\./i.test(
                String(errMsg),
              )
            ) {
              // The CLI could not obtain credentials for this request. Retire
              // its session; Pi alone decides whether to retry the user turn.

              void discardProcess();
              endStreamWithError(`server error: ${errMsg}`);
              return;
            }
            if (isTransientApiError(String(errMsg))) {
              live.turnReported = ZERO_USAGE;
              endStreamWithError(
                retryableDiagnostic(String(errMsg)),
                "result_error",
                !submittedTurn,
              );
              return;
            }
            const hitOutputCeiling =
              maxOutputTokens !== undefined &&
              !live.hasUnconfirmedHandoffResults &&
              errMsg ===
                `API Error: Claude's response exceeded the ${maxOutputTokens} output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.`;
            // The CLI did not complete its transcript; the next turn imports Pi history.
            void discardProcess();
            if (hitOutputCeiling) {
              // Keep streamed partial content and the already-accounted spend,
              // never the error envelope's diagnostic as answer text.
              bridge.getOutput().stopReason = "length";
              finishEpisode();
              return;
            }
            endStreamWithError(errMsg);
            return;
          }
          if (aborted) {
            live.turnReported = ZERO_USAGE;
            endStreamWithError("Request aborted", "abort", true);
            return;
          }
          if (live.hasUnconfirmedHandoffResults) {
            endStreamWithError(
              unconfirmedReceiptError(),
              "handoff_unconfirmed",
              false,
              "result_unconfirmed",
            );
            return;
          }
          if (
            (!live.alive || live.retired) &&
            (pendingClose === undefined || drainingForUser)
          ) {
            // Every receipt was confirmed: this is process loss, not a
            // missing receipt. The queued steer is never written.
            if (live.unconfirmedHandoffIds.length > 0)
              endStreamWithError(
                unconfirmedReceiptError(),
                "handoff_unconfirmed",
                false,
                "process_ended",
              );
            else endHandoffProcessLoss();
            return;
          }
          if (drainingForUser) {
            drainingForUser = false;
            selfInterrupted = false;
            // The drained turn's rejection is settled here, by this request,
            // before the steer starts a new Claude Code turn.
            settleRejection("steer_drain", "a steer was waiting on the tool exchange");
            // Written first: if the CLI refuses it, the drained turn is still
            // this episode's open turn and is accounted once by the failure.
            live.writeSteer(queuedUsers!);
            queuedUsers = undefined;
            sawHandoffTool = false;
            turnToolStarted = false;
            steerWritten = true;
            // The steer's CLI turn reports from zero: only what this episode
            // publishes from here on is already reported for it.
            usageAtSteer = bridge.getUsage() ?? {};
            if (currentMainResult !== undefined)
              bankedMainResults = addUsage(bankedMainResults, currentMainResult);
            currentMainResult = undefined;
            return;
          }

          // An empty boundary cannot acknowledge our pending user turn.
          // Keep reading until the CLI produces content or reports spend.
          if (!isError && !selfInterrupted) {
            const finalText =
              typeof r.result === "string" ? r.result : undefined;
            if (!finalText?.trim() && episodeIsEmpty()) {
              live.resumeTurn();
              return;
            }
            discloseExpiredSwitch();
            bridge.applyResultText(finalText);
          }

          // Park ordinary turns; an interrupted handoff requires a full Pi reimport.
          live.turnReported = ZERO_USAGE;
          if (rejectedContinuation() && !aborted) {
            stopRejectedContinuation();
            return;
          }
          if (selfInterrupted && !aborted) {
            void live.retire(["handoff_interrupt"]);
          } else {
            releaseProcess("turn-end");
          }
          finishEpisode();
        }
      }

      // Attach: buffered lines (a handoff gap) replay first, then live ones.
      if (!finished) live.attach(sink);

      // Continue the parked process
      if (mode === "handoff") {
        const deliveries = delta
          .filter((m) => m?.role === "toolResult")
          .map((m) =>
            live.deliverHandoffResult(
              String(m.toolCallId ?? ""),
              toHandoffResult(m),
            ),
          );
        // Socket writes do not prove the MCP child/CLI consumed the body. Failed
        // receipts end even non-steered handoffs; only confirmed ones may steer.
        void Promise.all(deliveries).then((delivered) => {
          if (!delivered.every(Boolean)) {
            if (!finished)
              endStreamWithError(
                unconfirmedReceiptError(live.handoffReceiptMismatch),
                "handoff_unconfirmed",
                false,
                "receipt_not_delivered",
              );
            return;
          }
          handoffDeliveryPending = false;
          while (receiptQueue.length && !finished)
            sink.onMessage(receiptQueue.shift());
          if (receiptQueue.length && !live.retired)
            live.prependDetachedMessages(receiptQueue.splice(0));
          // A natural result can win: never interrupt its already-written user.
          if (!finished && drainingForUser && !aborted) sendInterrupt(proc);
        }).catch(failEpisode);
      } else if (mode === "turn" && !finished && !aborted) {
        awaitingTurnWrite = false;
        live.writeUser(replayPiMessages(delta));
        submittedTurn = true;
        live.recoverableFailure = undefined;
      }

      await finishedPromise;

      if (accountFailover) return "account-failover";
      if (receiptMismatchFailed) {
        // Reuse retire's original completion promise, including its existing
        // force-kill path, so the retired process is gone before this turn ends.
        await live.retire();
        // Drain every unpublished gate and the retirement tail through the
        // existing cycle/result owner, with publication muted and bodies skipped.
        accountUnpublished([
          ...observerQueue.splice(0),
          ...responseQueue.splice(0),
          ...receiptQueue.splice(0),
          ...steerQueue.splice(0),
          ...live.takeDetachedMessages(),
        ]);
        aborted ||= cancelled();
        const output = finalizeUsage(bridge);
        streamEnded = true;
        stream.push({
          type: "error",
          reason: aborted ? "aborted" : "error",
          error: {
            ...output,
            stopReason: aborted ? ("aborted" as const) : ("error" as const),
            errorMessage: aborted
              ? "Request aborted"
              : unconfirmedReceiptError(live.handoffReceiptMismatch),
          },
        } as any);
        stream.end();
        return "ok";
      }

      // Push done after the episode ends (async). Pushing synchronously
      // inside handleMessageStop prevents pi from executing tools.
      // Guard with streamEnded to avoid pushing done after an error was already pushed.
      if (!streamEnded && rejectedContinuation()) {
        // The rejection arrived after this request released the process.
        // Nothing is handed on. If the process is still ours (parked for this
        // session, or gone), its held result is accounted and it retires;
        // if another request already took it, it is left alone.
        const owned =
          !live.alive ||
          live.retired ||
          (piSessionId !== undefined && reclaimParkedCliProcess(piSessionId, live));
        if (owned) {
          stopRejectedContinuation();
          return "ok";
        }
        settleRejection("result", notAppliedWhy());
        // Another request took the process. Until it attaches it has written
        // no new user turn (thinking control requests may already be written,
        // but their replies bypass the buffer), so every buffered frame is the
        // old turn's: account them all
        // in order (an empty notification can precede the cumulative result),
        // and the next turn on that process starts from zero.
        if (!live.attached) {
          accountUnpublished(live.takeDetachedMessages());
          live.turnReported = ZERO_USAGE;
        }
        const output = finalizeUsage(bridge);
        streamEnded = true;
        stream.push({
          type: "error",
          reason: "error",
          error: {
            ...output,
            stopReason: "error" as const,
            errorMessage: `${quotaErrorText("a rejected rate limit on this turn")}${failoverNotApplied()}`,
          },
        } as any);
        stream.end();
        return "ok";
      }
      if (!streamEnded) {
        const output = finalizeUsage(bridge);

        // If stopReason is toolUse but there are no pi-known tool calls in content,
        // it means only user MCP tools were called (filtered by event bridge).
        // Override to "stop" so pi doesn't try to execute non-existent tools.
        const piToolCalls = (output.content || []).filter(
          (c: any) => c.type === "toolCall",
        );
        const effectiveReason =
          output.stopReason === "toolUse" && piToolCalls.length === 0
            ? "stop"
            : output.stopReason;

        {
          live.recoverableFailure = undefined;
          const acknowledged = [...messages, output];
          live.piHistory = {
            length: acknowledged.length,
            hash: historyHash(acknowledged),
          };
        }
        streamEnded = true;
        stream.push({
          type: "done",
          reason:
            effectiveReason === "toolUse"
              ? "toolUse"
              : effectiveReason === "length"
                ? "length"
                : "stop",
          message: { ...output, stopReason: effectiveReason },
        });
        stream.end();
      }
      return "ok";
    } finally {
      // Clean up this attempt's abort listener
      if (options?.signal && abortHandler) {
        options.signal.removeEventListener("abort", abortHandler);
      }
      // Staged prompt file is per CLI session, so it is removed here where
      // the ids are in scope — a replay stages a fresh one. The
      // CLI read it at spawn; a parked process no longer needs it.
      if (promptFileKey) cleanupSystemPromptFile(promptFileKey);
    }
  }

  (async () => {
    try {
      let forceFullReplay = false;
      // Accounts already tried in THIS provider call. The persisted
      // exhaustion files stay the cross-call signal; this set is the
      // per-call termination bound: when every account was tried once the
      // next selection is empty and the turn fails with the all-exhausted
      // error — even when a resetsAt is stale or a write silently failed.
      const attemptedAccounts = new Set<string>([attemptAccount]);
      for (;;) {
        const outcome = await runOnce(forceFullReplay);
        if (outcome === "ok") break;
        // account-failover: same request, next untried account, full history
        // import — inside this same provider call, so pi sees a single turn.
        // The in-memory tried set (not the persisted files) bounds the loop:
        // each iteration tries a new account, so it ends after at most one
        // attempt per declared account with the all-exhausted error.
        attemptedAccounts.add(attemptAccount);
        const pickNext = () => selectFailoverAccount(
          accountSet,
          attemptAccount,
          Math.floor(Date.now() / 1000),
          attemptedAccounts,
        );
        let next = pickNext();
        if (moveKind === "login") {
          // Expiry is neither quota exhaustion nor a reason to guess another
          // login is usable. Ask only eligible alternates via the official CLI.
          while (!cancelled() && next !== undefined) {
            const status = await cliAuthStatus(accountConfigDir(next), options?.signal);
            if (isCliLoginReady(status)) break;
            attemptedAccounts.add(next);
            next = pickNext();
          }
          if (cancelled()) {
            failPiRequest("Request aborted or invalidated by CLI lifecycle", "aborted");
            break;
          }
          if (next === undefined) {
            failPiRequest(withExpiredLogins(lastFailoverError ?? "Claude CLI request failed"));
            break;
          }
        }
        if (next === undefined) {
          settleMove(null, "no other account was ready");
          const resets = accountResetTimes(accountSet)
            .map(({ account, resetsAt }) =>
              resetsAt === null
                ? `${account}: resets unknown`
                : `${account}: resets ${resetText(resetsAt)}`,
            )
            .join("; ");
          failPiRequest(
            `${lastFailoverError ?? "Claude CLI request failed"} ` +
              `(all ${accountSet.length} Claude accounts exhausted; ${resets})`,
          );
          break;
        }
        attemptAccount = next;
        forceFullReplay = true;
      }
    } catch (err: any) {
      {
        settleMove(null, "the replacement Claude Code could not start");
        failPiRequest(
          options?.signal?.aborted
            ? "Request aborted"
            : withExpiredLogins(err.message ?? "Unexpected error in streamViaCli"),
          options?.signal?.aborted ? "aborted" : "error",
        );
        return;
      }
    } finally {
      // A replacement that ended without a frame, or a request that ended
      // before its replacement started, never moved.
      settleMove(null, "the replacement Claude Code ended before answering");
    }
  })();

  return stream;
}
