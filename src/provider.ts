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
  markAccountExhausted,
  selectFailoverAccount,
  accountResetTimes,
} from "./accounts.js";

import {
  spawnClaude,
  DEFAULT_MCP_TOOL_TIMEOUT_MS,
  verifyContextCli,
  captureStderr,
  registerProcess,
  cleanupSystemPromptFile,
  sendInterrupt,
} from "./process-manager.js";
import { createEventBridge } from "./event-bridge.js";
import type { ClaudeModelUsage, ClaudeUsage } from "./types.js";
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
  addUsage,
  subUsage,
  maxUsage,
  INTERRUPT_GRACE_MS,
  ZERO_USAGE,
  type Usage4,
  type EpisodeSink,
} from "./cli-process.js";
import type { HandoffResult } from "./handoff-broker.js";
import { handoffSecretFile } from "./handoff-broker.js";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { RequestLedger, lastRetirementCause } from "./request-ledger.js";
import {
  allowUsageCredits,
  isOverageBilled,
  rateLimitHeaders,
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

function isErrorResult(r: any): boolean {
  return (
    r.subtype !== "success" ||
    r.is_error === true ||
    typeof r.error === "string" ||
    (Array.isArray(r.errors) && r.errors.length > 0)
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

function usage4(u: ClaudeUsage | undefined): Usage4 {
  return {
    input_tokens: u?.input_tokens ?? 0,
    output_tokens: u?.output_tokens ?? 0,
    cache_read_input_tokens: u?.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: u?.cache_creation_input_tokens ?? 0,
  };
}

function sumModelUsage(
  modelUsage: Record<string, ClaudeModelUsage> | undefined,
): Usage4 | undefined {
  if (!modelUsage) return undefined;
  const entries = Object.values(modelUsage);
  if (entries.length === 0) return undefined;
  let total = ZERO_USAGE;
  for (const e of entries) {
    total = addUsage(total, {
      input_tokens: e.inputTokens ?? 0,
      output_tokens: e.outputTokens ?? 0,
      cache_read_input_tokens: e.cacheReadInputTokens ?? 0,
      cache_creation_input_tokens: e.cacheCreationInputTokens ?? 0,
    });
  }
  return total;
}

function bridgeUsage4(output: any): Usage4 {
  const u = output?.usage ?? {};
  return {
    input_tokens: u.input ?? 0,
    output_tokens: u.output ?? 0,
    cache_read_input_tokens: u.cacheRead ?? 0,
    cache_creation_input_tokens: u.cacheWrite ?? 0,
  };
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
  let replayUsage = ZERO_USAGE;
  let replayContextTokens = 0;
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
  function applyReplayUsage(
    target: ReturnType<typeof createEventBridge>,
  ): void {
    if (!Object.values(replayUsage).some((value) => value !== 0)) return;
    const latestContext =
      target.getOutput().usage.totalTokens || replayContextTokens;
    target.applyResult({
      usage: addUsage(bridgeUsage4(target.getOutput()), replayUsage),
    } as any);
    // Spend adds across attempts; context occupancy belongs to the latest one.
    if (latestContext) target.getOutput().usage.totalTokens = latestContext;
  }
  function failPiRequest(error: string, reason: "error" | "aborted" = "error") {
    const bridge = createEventBridge(stream, model);
    applyReplayUsage(bridge);
    const message = bridge.getOutput();
    endStreamWithError(stream, message, error, reason);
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
  // The last zero-output rejection, for the all-exhausted error.
  let lastFailover: { error: string; from: string } | undefined;

  /** One transport attempt; receipt recovery and account failover reimport Pi history. */
  async function runOnce(
    forceFullReplay: boolean,
  ): Promise<"ok" | "receipt-replay" | "account-failover"> {
    let cli: CliProcess | undefined;
    let abortHandler: (() => void) | undefined;
    let receiptReplay = false;
    let accountFailover = false;
    // Subscription-limit rejection reported by the CLI this attempt. Only a
    // zero-output failure may fail over; anything emitted keeps today's failure.
    let rejectedRateLimit:
      | {
          resetsAt?: number;
          rateLimitType?: string;
          overageDisabledReason?: string;
        }
      | undefined;
    // Whether the CLI reported overage billing this attempt (usage-credit
    // guard). Independent of the rejection above: even a successful turn
    // billed to overage fails unless opted in.
    let overageBilled = false;
    // Latest rate-limit state observed this attempt, forwarded to Pi's
    // after_provider_response as anthropic-ratelimit-unified-* headers.
    let latestRateLimitInfo: Record<string, unknown> | undefined;
    /** Rejection is authoritative even when the CLI omits the reset time. */
    function noteRateLimit(info: unknown): void {
      const rate = info as any;
      if (rate && typeof rate === "object") {
        if (rate.status === "rejected") {
          rejectedRateLimit = {
            resetsAt:
              typeof rate.resetsAt === "number" &&
              Number.isFinite(new Date(rate.resetsAt * 1000).getTime())
                ? rate.resetsAt
                : undefined,
            rateLimitType:
              typeof rate.rateLimitType === "string"
                ? rate.rateLimitType
                : undefined,
            overageDisabledReason:
              typeof rate.overageDisabledReason === "string"
                ? rate.overageDisabledReason
                : undefined,
          };
        }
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
    let malformedHandoff = false;
    // Set once we have asked the CLI to end the turn (handoff fallback or
    // abort): stream content is frozen and only the result envelope is awaited.
    let selfInterrupted = false;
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
      // Only the untouched legacy shape inherits the environment: any
      // declared set spawns under the selected account's own directory.
      const spawnConfigDir = singleDefault
        ? undefined
        : accountConfigDir(attemptAccount);
      const signature = requestSignature([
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
        attemptAccount,
      ]);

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
        if (
          !forceFullReplay &&
          !stale &&
          historyMatches &&
          parkedCli.signature === signature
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
          if (!applied) {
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
          await parkedCli.retire(spawnCause);
        } else {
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

        await verifyContextCli(options?.signal, spawnConfigDir);
        if (invalidated() || options?.signal?.aborted) {
          failPiRequest(
            "Request aborted or invalidated by CLI lifecycle",
            "aborted",
          );
          return "ok";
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
          allowHandoff,
          getStderr,
          thinking,
          onNotice: options?.onNotice,
          ledger: new RequestLedger({
            piSessionId,
            cliSessionId,
            requestedModel: model.id,
            pid: proc.pid,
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
        cli.ledger?.beginEpisode(mode);
        cli.writeUser(prompt);
      }

      if (invalidated()) {
        failPiRequest("Request invalidated by CLI lifecycle", "aborted");
        return "ok";
      }
      const live = cli;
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
      // Result deltas seen by THIS episode (a sub-agent wait yields several).
      let episodeResultTotals = ZERO_USAGE;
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
      function finishEpisode() {
        if (finished) return;
        finished = true;
        clearTimeout(abortDrainTimer);
        live.ledger?.endEpisode();
        live.detach();
        resolveFinished();
      }

      function recoverReceiptMismatch(): boolean {
        if (!live.handoffReceiptMismatch) return false;
        // The old CLI is already strictly retired. Its transcript, queued users
        // and any unverified body are not authoritative; only Pi's input is.
        receiptReplay = true;

        finishEpisode();
        return true;
      }

      /**
       * End the stream with an error, using a "done" event instead of "error".
       *
       * Why "done" not "error": AssistantMessageEventStream.extractResult()
       * returns event.error (a string) for error events, but agent-loop.js
       * then calls message.content.filter() on the result, crashing because
       * a string has no .content property. By pushing "done" with a valid
       * AssistantMessage (content:[]), pi gets a well-formed object.
       */
      function endStreamWithError(
        errMsg: string,
        retireReason = "episode_error",
        preserveProcess = false,
      ) {
        if (streamEnded || receiptReplay || accountFailover) return;
        if (recoverReceiptMismatch()) return;
        aborted ||= cancelled();
        streamEnded = true;
        accountUnpublished([
          ...observerQueue.splice(0),
          ...responseQueue.splice(0),
          ...receiptQueue.splice(0),
          ...steerQueue.splice(0),
        ]);
        applyReplayUsage(bridge);
        const output = bridge.getOutput();
        const failedAssistant = {
          ...output,
          stopReason: aborted ? ("aborted" as const) : ("error" as const),
          errorMessage: errMsg,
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

      /**
       * Nothing to hand pi: no content blocks and no tokens spent. Both halves
       * matter — a model that legitimately answers with silence still bills
       * for the call, so usage alone separates "said nothing" from "never
       * ran".
       */
      function episodeIsEmpty(): boolean {
        const output = bridge.getOutput();
        if (output.content.length > 0) return false;
        const u = output.usage;
        if (!u) return true;
        return (
          (u.input ?? 0) === 0 &&
          (u.output ?? 0) === 0 &&
          (u.cacheRead ?? 0) === 0 &&
          (u.cacheWrite ?? 0) === 0
        );
      }

      const accountedResults = new WeakSet<object>();
      /** Account one terminal envelope once, without accepting its answer body. */
      function applyResultUsage(r: any) {
        if (accountedResults.has(r)) return;
        accountedResults.add(r);
        const processTotals = sumModelUsage(r.modelUsage);
        let turnDelta: Usage4;
        if (processTotals) {
          turnDelta = subUsage(processTotals, live.lastProcessTotals);
          live.lastProcessTotals = processTotals;
        } else {
          // `usage` is per turn already (main agent only).
          turnDelta = usage4(r.usage);
        }
        episodeResultTotals = addUsage(episodeResultTotals, turnDelta);
        const own = bridgeUsage4(bridge.getOutput());
        const billed = maxUsage(
          subUsage(episodeResultTotals, turnReportedBefore),
          own,
        );
        bridge.applyResult({
          ...r,
          result: undefined,
          modelUsage: undefined,
          usage: { ...billed, cache_creation: r.usage?.cache_creation },
        });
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
      let pendingClose: number | null | undefined;
      const sink: EpisodeSink = {
        onError(err) {
          if (finished || accountFailover) return;
          if (malformedHandoff) {
            malformedRetirementError = err.message;
            return;
          }
          const stderr = live.getStderr();
          endStreamWithError(stderr || err.message);
        },
        onClose(code) {
          // Malformed MCP input is returned intact for Pi validation once
          // retirement observes close. It is not a provider/receipt failure.
          if (finished || malformedHandoff || accountFailover) {
            return;
          }
          if (recoverReceiptMismatch()) return;
          if ((responsePending && !responseReady) || observingFrames) {
            pendingClose = code;
            return;
          }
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
          if (finished || accountFailover) return;
          if (malformedHandoff) {
            accountUnpublished([msg]);
            return;
          }
          if (recoverReceiptMismatch()) return;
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
                "CLI ended before confirming the handed-off tool result",
                "handoff_unconfirmed",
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
              const totals = sumModelUsage((msg as any).modelUsage);
              if (totals) live.lastProcessTotals = totals;
            }
            return;
          }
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
          if (!live.hasPendingSteers && steerQueue.length) {
            for (const frame of steerQueue.splice(0)) {
              if (finished) break;
              sink.onMessage(frame);
            }
            if (finished) return;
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
                sink.onMessage(msg);
                return;
              }
              if (!initSeen) {
                accountUnpublished([msg]);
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
                );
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
            handleAcceptedFrame(frame);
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
            else bridge.handleEvent(msg.event);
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
              });
              return;
            }
            if (live.allowHandoff) {
              // Proxied handoff: pi executes the tool while the CLI blocks
              // on `tools/call`. Hand the turn to pi now; the next call
              // answers the CLI on this same process. Nothing is written
              // to the CLI, so its transcript and cached prefix stay intact.
              live.turnReported = addUsage(
                turnReportedBefore,
                bridgeUsage4(bridge.getOutput()),
              );
              releaseProcess("handoff");
              finishEpisode();
              return;
            }
            // Without the proxy, interrupt the CLI cleanly. Pi executes the
            // returned calls, then a fresh process imports Pi's full history.
            selfInterrupted = true;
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
          if (isError && !selfInterrupted && !aborted) {
            const errMsg =
              r.error ??
              (typeof r.result === "string" && r.is_error
                ? r.result
                : undefined) ??
              (Array.isArray(r.errors) && r.errors.length > 0
                ? r.errors.join("; ")
                : `Claude CLI returned ${r.subtype ?? "non-success result"}`);
            const resetsAt = rejectedRateLimit?.resetsAt;
            const quotaError = rejectedRateLimit
              ? `Claude subscription quota exceeded (${rejectedRateLimit.rateLimitType ?? "unknown window"}; account ${attemptAccount}; ${resetsAt === undefined ? "reset unknown" : `resets ${new Date(resetsAt * 1000).toISOString()}`}${rejectedRateLimit.overageDisabledReason ? `; overage disabled: ${rejectedRateLimit.overageDisabledReason}` : ""}). CLI reported: ${errMsg}`
              : undefined;
            if (
              quotaError &&
              failover &&
              multiAccount &&
              resetsAt !== undefined &&
              mode !== "handoff" &&
              !sawHandoffTool &&
              !live.hasUnconfirmedHandoffResults &&
              bridge.getOutput().content.length === 0
            ) {
              // Zero-output subscription-limit rejection (the observed
              // production shape): this account is exhausted until the
              // CLI-reported resetsAt. Retire the process; the driver
              // re-runs the same request on the next non-exhausted
              // account with a full history import, inside this same
              // provider call. Anything emitted or handed off fails
              // exactly as before (see below).
              markAccountExhausted(attemptAccount, resetsAt);
              lastFailover = { error: quotaError, from: attemptAccount };
              // Drain every unpublished gate through the same cycle owner
              // with publication muted, and carry the spend forward so the
              // replayed attempt bills the turn once, not zero times.
              accountUnpublished([
                ...responseQueue.splice(0),
                ...receiptQueue.splice(0),
                ...steerQueue.splice(0),
                ...live.takeDetachedMessages(),
              ]);
              replayUsage = addUsage(
                replayUsage,
                bridgeUsage4(bridge.getOutput()),
              );
              replayContextTokens =
                bridge.getOutput().usage.totalTokens || replayContextTokens;

              accountFailover = true;
              void discardProcess("account_exhausted");
              finishEpisode();
              return;
            }
            if (quotaError) {
              endStreamWithError(quotaError, "account_exhausted");
              return;
            }
            if (
              !sawHandoffTool &&
              !live.hasUnconfirmedHandoffResults &&
              bridge.getOutput().content.length === 0 &&
              Object.values(bridgeUsage4(bridge.getOutput())).every(
                (value) => value === 0,
              ) &&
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
          if (
            ((!live.alive || live.retired) &&
              (pendingClose === undefined || drainingForUser)) ||
            live.hasUnconfirmedHandoffResults
          ) {
            endStreamWithError(
              "CLI ended before confirming the handed-off tool result",
              "handoff_unconfirmed",
            );
            return;
          }
          if (drainingForUser) {
            drainingForUser = false;
            selfInterrupted = false;
            sawHandoffTool = false;
            live.writeSteer(queuedUsers!);
            queuedUsers = undefined;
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
            bridge.applyResultText(finalText);
          }

          // Park ordinary turns; an interrupted handoff requires a full Pi reimport.
          live.turnReported = ZERO_USAGE;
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
                "CLI turn ended before handoff result delivery",
                "handoff_unconfirmed",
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
        });
      } else if (mode === "turn" && !finished && !aborted) {
        awaitingTurnWrite = false;
        live.writeUser(replayPiMessages(delta));
        submittedTurn = true;
        live.recoverableFailure = undefined;
      }

      await finishedPromise;

      if (accountFailover) return "account-failover";
      if (receiptReplay) {
        // Reuse retire's original completion promise, including its existing
        // force-kill path: never overlap the invalid process and its replacement.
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
        replayUsage = addUsage(replayUsage, bridgeUsage4(bridge.getOutput()));
        replayContextTokens =
          bridge.getOutput().usage.totalTokens || replayContextTokens;
        return "receipt-replay";
      }

      // Push done after the episode ends (async). Pushing synchronously
      // inside handleMessageStop prevents pi from executing tools.
      // Guard with streamEnded to avoid pushing done after an error was already pushed.
      if (!streamEnded) {
        applyReplayUsage(bridge);
        const output = bridge.getOutput();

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
        if (outcome === "account-failover") {
          // Same request, next untried account, full history import —
          // inside this same provider call, so pi sees a single turn. The
          // in-memory tried set (not the persisted files) bounds the loop:
          // each iteration tries a new account, so it ends after at most
          // one attempt per declared account with the all-exhausted error.
          attemptedAccounts.add(attemptAccount);
          const next = selectFailoverAccount(
            accountSet,
            attemptAccount,
            Math.floor(Date.now() / 1000),
            attemptedAccounts,
          );
          if (next === undefined) {
            const resets = accountResetTimes(accountSet)
              .map(({ account, resetsAt }) =>
                resetsAt === null
                  ? `${account}: resets unknown`
                  : `${account}: resets ${new Date(resetsAt * 1000).toISOString()}`,
              )
              .join("; ");
            failPiRequest(
              `${lastFailover?.error ?? "Claude CLI request failed"} ` +
                `(all ${accountSet.length} Claude accounts exhausted; ${resets})`,
            );
            break;
          }
          attemptAccount = next;
        }
        // No retry budget: every strict receipt mismatch retires and reimports
        // from the same authoritative Pi history; Pi's abort still ends work.
        forceFullReplay = true;
      }
    } catch (err: any) {
      {
        failPiRequest(
          options?.signal?.aborted
            ? "Request aborted"
            : (err.message ?? "Unexpected error in streamViaCli"),
          options?.signal?.aborted ? "aborted" : "error",
        );
        return;
      }
    }
  })();

  return stream;
}
