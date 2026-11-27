import type {
  ClaudeApiEvent,
  ClaudeModelUsage,
  ClaudeResultMessage,
  ClaudeUsage,
  TrackedContentBlock,
} from "./types";
import { calculateCost } from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  AssistantMessageEventStream,
  Model,
  TextContent,
  ThinkingContent,
  ToolCall,
} from "@earendil-works/pi-ai";
import {
  mapClaudeToolNameToPi,
  translateClaudeArgsToPi,
  isHandoffClaudeTool,
} from "./tool-mapping.js";

/**
 * Extended tracking for tool_use content blocks during streaming.
 * Stores the Claude tool name for argument translation at block_stop.
 */
interface TrackedToolBlock {
  type: "tool_use";
  index: number;
  cycle: number;
  /** Position in output.content, or -1 when not materialized. */
  contentIndex: number;
  id: string;
  name: string; // Already mapped to pi name
  claudeName: string; // Original Claude name for arg translation
  arguments: Record<string, unknown>;
  partialJson: string;
}

/** Union of tracked block types for the blocks array. */
type TrackedBlock = TrackedContentBlock | TrackedToolBlock;

/**
 * The event bridge interface returned by createEventBridge.
 * handleEvent processes each Claude API streaming event and pushes
 * the appropriate pi events to the stream.
 * getOutput returns the accumulated AssistantMessage.
 */
export interface EventBridge {
  handleEvent(event: ClaudeApiEvent): void;
  /**
   * Append a provider diagnostic. The bridge remains the sole output writer.
   */
  appendMarker(text: string): void;
  /**
   * The final `result` envelope: authoritative cumulative usage for the
   * whole episode, plus a safety net that appends the final answer text if
   * any stream pathology kept it out of the bridged content.
   */
  applyResult(result: ClaudeResultMessage): void;
  /** Publish only the answer safety net, after the provider accepts the result. */
  applyResultText(answer: string | undefined): void;
  getOutput(): AssistantMessage;
}

/**
 * Tool arguments are a JSON object or they are nothing.
 *
 * `JSON.parse` happily returns null, arrays, numbers and strings for input
 * that is valid JSON but cannot be a tool's arguments. Passing any of those
 * to pi fails its schema check, and `null` in particular breaks
 * `translateClaudeArgsToPi`, which calls `Object.entries` on it.
 */
function isArgumentObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Map Claude API stop reasons to pi's stop reason format.
 */

function mapStopReason(
  reason: string | undefined,
): "stop" | "length" | "toolUse" {
  switch (reason) {
    case "tool_use":
      return "toolUse";
    case "max_tokens":
      return "length";
    case "end_turn":
    default:
      return "stop";
  }
}

/**
 * Create an event bridge that translates Claude API streaming events
 * into pi's AssistantMessageEventStream events.
 *
 * The bridge maintains internal state to track content blocks and
 * accumulate the final AssistantMessage. It handles:
 * - text content blocks (start/delta/stop -> text_start/text_delta/text_end)
 * - message lifecycle (message_start for usage, message_delta for stop reason, message_stop for done)
 * - unsupported block types (tool_use, thinking) with warnings
 */
export function createEventBridge(
  stream: Pick<AssistantMessageEventStream, "push">,
  model: Model<any>,
): EventBridge {
  // Tracked content blocks indexed by Claude's content_block index
  const blocks: TrackedBlock[] = [];

  // The accumulated output message
  const output: AssistantMessage = {
    role: "assistant" as const,
    content: [] as (TextContent | ThinkingContent | ToolCall)[],
    api: "pi-claude-tether",
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: Date.now(),
  };

  let started = false;

  // One subprocess run is a full agentic EPISODE: N API calls ("cycles")
  // with CLI-side tool executions between them. SSE content_block indexes
  // reset every cycle, so blocks are matched per-cycle; usage is summed
  // across cycles (each message_delta carries that cycle's final numbers).
  let cycle = -1;
  const cumulativeUsage: Required<Omit<ClaudeUsage, "cache_creation">> = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  let cycleUsage: ClaudeUsage = {};
  let cumulativeCacheWrite1h: number | undefined;
  /**
   * Context size of the most recent cycle — what the model actually saw on
   * its last call, which is NOT the episode's summed usage.
   *
   * pi reads `usage.totalTokens` as the conversation's context size
   * (`calculateContextTokens` in pi's compaction module short-circuits on it)
   * and uses it for both the context gauge and the auto-compaction trigger.
   * Every cycle re-sends the same cached prefix, so summing cycles counts
   * that prefix once per cycle, overcounting the context actually held.
   * This can inflate the context gauge and trigger compaction prematurely.
   *
   * So the four component figures stay cumulative — they are what gets
   * billed — and `totalTokens` carries the last cycle's context instead.
   */
  let lastCycleContext = 0;
  /**
   * Fold per-model spend into one `ClaudeUsage`.
   *
   * Every entry counts, including models the session did not pick: a
   * sub-agent may run a different model, and the auto-titler always does.
   * Returns undefined when the CLI sent no `modelUsage` (older versions), so
   * the caller can fall back to the main-agent-only `usage`.
   *
   * The folded tokens are priced at the SESSION's model rates by
   * `calculateCost`. That is exact for sub-agents, which inherit the session
   * model, and slightly off for a cheaper helper model — a known skew worth
   * far less than the tokens it stops hiding.
   */
  function sumModelUsage(
    modelUsage: Record<string, ClaudeModelUsage> | undefined,
  ): ClaudeUsage | undefined {
    if (!modelUsage) return undefined;
    const entries = Object.values(modelUsage);
    if (entries.length === 0) return undefined;
    const total = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    for (const entry of entries) {
      total.input_tokens += entry.inputTokens ?? 0;
      total.output_tokens += entry.outputTokens ?? 0;
      total.cache_read_input_tokens += entry.cacheReadInputTokens ?? 0;
      total.cache_creation_input_tokens += entry.cacheCreationInputTokens ?? 0;
    }
    return total;
  }

  /** Prompt size of one cycle: everything the model read, excluding output. */
  function contextOf(usage: ClaudeUsage): number {
    return (
      (usage.input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0)
    );
  }

  function recomputeUsage(): void {
    output.usage.input =
      cumulativeUsage.input_tokens + (cycleUsage.input_tokens ?? 0);
    output.usage.output =
      cumulativeUsage.output_tokens + (cycleUsage.output_tokens ?? 0);
    output.usage.cacheRead =
      cumulativeUsage.cache_read_input_tokens +
      (cycleUsage.cache_read_input_tokens ?? 0);
    output.usage.cacheWrite =
      cumulativeUsage.cache_creation_input_tokens +
      (cycleUsage.cache_creation_input_tokens ?? 0);
    const cycleCacheWrite1h =
      cycleUsage.cache_creation?.ephemeral_1h_input_tokens;
    if (cumulativeCacheWrite1h !== undefined || cycleCacheWrite1h !== undefined)
      output.usage.cacheWrite1h =
        (cumulativeCacheWrite1h ?? 0) + (cycleCacheWrite1h ?? 0);
    // Latch the newest cycle we have numbers for. `applyResult` clears
    // cycleUsage, so a zero here means "no fresher figure", never "empty
    // context" — the last latched value must survive.
    const cycleContext = contextOf(cycleUsage);
    if (cycleContext > 0) lastCycleContext = cycleContext;
    output.usage.totalTokens =
      lastCycleContext > 0
        ? lastCycleContext
        : output.usage.input +
          output.usage.output +
          output.usage.cacheRead +
          output.usage.cacheWrite;
    calculateCost(model, output.usage);
  }

  /**
   * Append a complete text block through proper pi stream events. Tracked
   * blocks carry their own contentIndex, so appended blocks (markers, the
   * final-answer safety net) need no relationship to any SSE index.
   */
  function appendTextBlock(text: string): void {
    if (!started) {
      stream.push({ type: "start", partial: output });
      started = true;
    }
    const contentIndex = output.content.length;
    blocks.push({ type: "text", text, index: -1, cycle: -1, contentIndex });
    output.content.push({ type: "text" as const, text: "" });
    stream.push({ type: "text_start", contentIndex, partial: output });
    (output.content[contentIndex] as TextContent).text = text;
    stream.push({
      type: "text_delta",
      contentIndex,
      delta: text,
      partial: output,
    });
    stream.push({
      type: "text_end",
      contentIndex,
      content: text,
      partial: output,
    });
  }

  function handleEvent(event: ClaudeApiEvent): void {
    // Emit start event on first message — tells pi to begin incremental rendering
    if (!started) {
      stream.push({ type: "start", partial: output });
      started = true;
    }

    switch (event.type) {
      case "message_start":
        // New cycle: bank the finished cycle's usage before resetting.
        cumulativeUsage.input_tokens += cycleUsage.input_tokens ?? 0;
        cumulativeUsage.output_tokens += cycleUsage.output_tokens ?? 0;
        cumulativeUsage.cache_read_input_tokens +=
          cycleUsage.cache_read_input_tokens ?? 0;
        cumulativeUsage.cache_creation_input_tokens +=
          cycleUsage.cache_creation_input_tokens ?? 0;
        cumulativeCacheWrite1h = output.usage.cacheWrite1h;
        cycleUsage = {};
        cycle++;
        handleMessageStart(event);
        break;
      case "content_block_start":
        handleContentBlockStart(event);
        break;
      case "content_block_delta":
        handleContentBlockDelta(event);
        break;
      case "content_block_stop":
        handleContentBlockStop(event);
        break;
      case "message_delta":
        handleMessageDelta(event);
        break;
      case "message_stop":
        handleMessageStop();
        break;
      // Unknown event types are silently ignored
    }
  }

  function handleMessageStart(event: ClaudeApiEvent): void {
    const usage = event.message?.usage;
    if (usage) {
      cycleUsage = { ...usage };
      recomputeUsage();
    }
  }

  function handleContentBlockStart(event: ClaudeApiEvent): void {
    const blockType = event.content_block?.type;

    if (blockType === "text") {
      const block: TrackedContentBlock = {
        type: "text",
        text: "",
        index: event.index ?? 0,
        cycle,
        contentIndex: output.content.length,
      };
      blocks.push(block);
      output.content.push({ type: "text" as const, text: "" });

      stream.push({
        type: "text_start",
        contentIndex: block.contentIndex,
        partial: output,
      });
    } else if (blockType === "thinking" || blockType === "redacted_thinking") {
      const redacted = blockType === "redacted_thinking";
      const block: TrackedContentBlock = {
        type: "thinking",
        text: redacted
          ? "[Reasoning redacted]"
          : (event.content_block?.thinking ?? ""),
        index: event.index ?? 0,
        cycle,
        contentIndex: -1,
      };
      blocks.push(block);
      const signature = redacted
        ? event.content_block?.data
        : event.content_block?.signature;
      if (redacted || block.text || signature)
        materializeThinking(block, signature, redacted);
    } else if (blockType === "tool_use") {
      const claudeName = event.content_block!.name!;

      // Observer mode: the CLI executes its own tools (built-ins, WebSearch,
      // user MCP, Task). Pi-owned mode never exposes those tools,
      // never as pi toolCall blocks. Only HANDOFF tools — custom pi tools
      // behind the schema-only MCP server — become toolCalls for pi's loop.
      if (!isHandoffClaudeTool(claudeName)) {
        return;
      }

      const piName = mapClaudeToolNameToPi(claudeName);
      const id = event.content_block!.id!;

      const block: TrackedToolBlock = {
        type: "tool_use",
        index: event.index ?? 0,
        cycle,
        contentIndex: output.content.length,
        id,
        name: piName,
        claudeName,
        arguments: {},
        partialJson: "",
      };
      blocks.push(block);
      output.content.push({
        type: "toolCall" as const,
        id,
        name: piName,
        arguments: {},
      } as ToolCall);

      stream.push({
        type: "toolcall_start",
        contentIndex: block.contentIndex,
        partial: output,
      });
    }
    // Unknown block types silently ignored
  }

  /** Locate the tracked block for this cycle's SSE index. */
  function trackedFor(event: ClaudeApiEvent): TrackedBlock | undefined {
    const idx = blocks.findIndex(
      (b) => b.cycle === cycle && b.index === event.index,
    );
    return idx === -1 ? undefined : blocks[idx];
  }

  /** Materialize only plaintext or opaque reasoning that Pi can preserve. */
  function materializeThinking(
    block: TrackedContentBlock,
    signature = "",
    redacted = false,
  ): void {
    block.contentIndex = output.content.length;
    output.content.push({
      type: "thinking" as const,
      thinking: block.text,
      thinkingSignature: signature,
      ...(redacted ? { redacted: true as const } : {}),
    });
    stream.push({
      type: "thinking_start",
      contentIndex: block.contentIndex,
      partial: output,
    });
  }

  function handleContentBlockDelta(event: ClaudeApiEvent): void {
    const deltaType = event.delta?.type;
    const block = trackedFor(event);
    if (!block) return;

    if (deltaType === "text_delta" && event.delta!.text != null) {
      if (block.type !== "text") return;
      block.text += event.delta!.text;
      (output.content[block.contentIndex] as TextContent).text = block.text;
      stream.push({
        type: "text_delta",
        contentIndex: block.contentIndex,
        delta: event.delta!.text,
        partial: output,
      });
    } else if (
      deltaType === "thinking_delta" &&
      event.delta!.thinking != null
    ) {
      if (block.type !== "thinking" || !event.delta!.thinking) return;
      if (block.contentIndex === -1) materializeThinking(block);
      block.text += event.delta!.thinking;
      (output.content[block.contentIndex] as ThinkingContent).thinking =
        block.text;
      stream.push({
        type: "thinking_delta",
        contentIndex: block.contentIndex,
        delta: event.delta!.thinking,
        partial: output,
      });
    } else if (
      deltaType === "input_json_delta" &&
      event.delta!.partial_json != null
    ) {
      if (block.type !== "tool_use") return;
      block.partialJson += event.delta!.partial_json;
      try {
        const parsed = JSON.parse(block.partialJson);
        // Only an object may overwrite the arguments. A payload that parses
        // to null/array/scalar would otherwise land on the streaming partial
        // and be shown to the user as the tool's arguments.
        if (isArgumentObject(parsed)) {
          block.arguments = parsed;
          (output.content[block.contentIndex] as any).arguments =
            block.arguments;
        }
      } catch {
        // Partial JSON not yet parseable -- keep previous arguments
      }
      stream.push({
        type: "toolcall_delta",
        contentIndex: block.contentIndex,
        delta: event.delta!.partial_json,
        partial: output,
      });
    } else if (
      deltaType === "signature_delta" &&
      event.delta!.signature != null
    ) {
      if (block.type !== "thinking" || !event.delta!.signature) return;
      if (block.contentIndex === -1) {
        materializeThinking(block, event.delta!.signature);
        return;
      }
      const contentBlock = output.content[
        block.contentIndex
      ] as ThinkingContent;
      contentBlock.thinkingSignature =
        (contentBlock.thinkingSignature || "") + event.delta!.signature;
    }
  }

  function handleContentBlockStop(event: ClaudeApiEvent): void {
    const idx = blocks.findIndex(
      (b) => b.cycle === cycle && b.index === event.index,
    );
    if (idx === -1) return;
    const block = blocks[idx];

    // Neither plaintext nor an opaque payload arrived.
    if (block.type === "thinking" && block.contentIndex === -1) {
      blocks.splice(idx, 1);
      return;
    }

    // Clean up the tracking index from the block (no longer needed)
    delete (block as any).index;

    if (block.type === "text") {
      stream.push({
        type: "text_end",
        contentIndex: block.contentIndex,
        content: block.text,
        partial: output,
      });
    } else if (block.type === "thinking") {
      stream.push({
        type: "thinking_end",
        contentIndex: block.contentIndex,
        content: block.text,
        partial: output,
      });
    } else if (block.type === "tool_use") {
      // Arguments stream in as input_json_delta events. A call with NO
      // arguments -- mcp({}), artifact_list() -- sends no deltas at all, so
      // the accumulator is still "" here. JSON.parse("") throws, and handing
      // pi the raw "" made it reject the call against the tool's schema with
      // `root: must be object`. Empty means {}, not malformed: that is the
      // difference between "the model sent no arguments" and "the arguments
      // did not arrive intact".
      //
      // Anything that is non-empty but unusable still passes through as its
      // raw string, on purpose. That text is the only evidence of what
      // actually arrived, and coercing it to {} would turn a visible failure
      // into a tool that silently ran with no arguments.
      let finalArgs: Record<string, unknown> | string;
      if (block.partialJson.trim() === "") {
        finalArgs = translateClaudeArgsToPi(block.claudeName, {});
      } else {
        try {
          const parsed = JSON.parse(block.partialJson);
          finalArgs = isArgumentObject(parsed)
            ? translateClaudeArgsToPi(block.claudeName, parsed)
            : block.partialJson;
        } catch {
          finalArgs = block.partialJson;
        }
      }

      (output.content[block.contentIndex] as any).arguments = finalArgs;

      // ToolCall.arguments is typed as Record<string, any> in pi-ai, but we
      // intentionally emit a raw string when JSON parse fails completely.
      // Pi handles string arguments gracefully at runtime.
      const toolCall = {
        type: "toolCall" as const,
        id: block.id,
        name: block.name,
        arguments: finalArgs,
      } as ToolCall;

      stream.push({
        type: "toolcall_end",
        contentIndex: block.contentIndex,
        toolCall,
        partial: output,
      });
    }
  }

  function handleMessageDelta(event: ClaudeApiEvent): void {
    if (event.delta?.stop_reason) {
      // The LAST cycle's stop reason is the episode's stop reason.
      output.stopReason = mapStopReason(event.delta.stop_reason);
    }

    const usage = event.usage;
    if (usage) {
      // message_delta carries the cycle's final numbers — overwrite within
      // the cycle, never across cycles (those are banked at message_start).
      if (usage.input_tokens != null)
        cycleUsage.input_tokens = usage.input_tokens;
      if (usage.output_tokens != null)
        cycleUsage.output_tokens = usage.output_tokens;
      if (usage.cache_read_input_tokens != null)
        cycleUsage.cache_read_input_tokens = usage.cache_read_input_tokens;
      if (usage.cache_creation_input_tokens != null)
        cycleUsage.cache_creation_input_tokens =
          usage.cache_creation_input_tokens;
      if (usage.cache_creation?.ephemeral_1h_input_tokens != null)
        cycleUsage.cache_creation = {
          ...cycleUsage.cache_creation,
          ...usage.cache_creation,
        };
      recomputeUsage();
    }
  }

  function handleMessageStop(): void {
    // No-op: done event is pushed by the provider after readline closes.
    // Pushing done here (synchronously) prevents pi from executing tools.
  }

  function applyResult(result: ClaudeResultMessage): void {
    // Authoritative spend for the whole episode. `modelUsage` is preferred
    // over `usage` because `usage` is the MAIN AGENT ONLY: sub-agents run
    // inside the CLI and never appear in the parent stream, so their tokens
    // — often the majority — were simply missing from what the host billed.
    // Same for helper models like the haiku auto-titler.
    //
    const totals = sumModelUsage(result.modelUsage) ?? result.usage;
    if (totals) {
      cumulativeUsage.input_tokens =
        totals.input_tokens ?? cumulativeUsage.input_tokens;
      cumulativeUsage.output_tokens =
        totals.output_tokens ?? cumulativeUsage.output_tokens;
      cumulativeUsage.cache_read_input_tokens =
        totals.cache_read_input_tokens ??
        cumulativeUsage.cache_read_input_tokens;
      cumulativeUsage.cache_creation_input_tokens =
        totals.cache_creation_input_tokens ??
        cumulativeUsage.cache_creation_input_tokens;
      const reported1h =
        result.usage?.cache_creation?.ephemeral_1h_input_tokens;
      cumulativeCacheWrite1h =
        reported1h == null
          ? output.usage.cacheWrite1h
          : Math.max(output.usage.cacheWrite1h ?? 0, reported1h);
      cycleUsage = {};
      recomputeUsage();
    }

    applyResultText(result.result);
  }

  // A confirmed success envelope can contain text the stream did not finish.
  function applyResultText(answer: string | undefined): void {
    const finalText = (answer ?? "").trim();
    if (finalText) {
      const streamedText = output.content
        .filter((c): c is TextContent => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      const tail = finalText.slice(-Math.min(finalText.length, 60));
      if (!streamedText.includes(tail)) {
        appendTextBlock(finalText);
      }
    }
  }

  return {
    handleEvent,
    appendMarker: appendTextBlock,
    applyResult,
    applyResultText,
    getOutput: () => output,
  };
}
