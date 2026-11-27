/*
 * Adapted from @earendil-works/pi-ai 1.5.0, packages/ai/src/utils/estimate.ts
 * and packages/ai/src/api/simple-options.ts (https://github.com/earendil-works/pi).
 * Keep the 0.13.0 context-room policy; installed Pi does not expose these helpers
 * to extensions. The upstream license is reproduced in LICENSE.
 */
import {
  getSystemMessageText,
  type Message,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";

const CHARS_PER_TOKEN = 3.5;
const ESTIMATED_IMAGE_CHARS = 4800;
const CONTEXT_SAFETY_TOKENS = 4096;

function jsonLength(value: unknown): number {
  try {
    return (JSON.stringify(value) ?? "undefined").length;
  } catch {
    return "[unserializable]".length;
  }
}

function tokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

function toolDeclarationTokens(tools?: readonly unknown[]): number {
  return tools?.length ? tokens(jsonLength(tools)) : 0;
}

function messageTokens(message: Message): number {
  if (message.role === "system") {
    return (
      tokens(getSystemMessageText(message).length) +
      toolDeclarationTokens(message.toolsAdded) +
      toolDeclarationTokens(message.toolsRemoved)
    );
  }
  if (typeof message.content === "string") return tokens(message.content.length);
  let chars = 0;
  if (message.role === "assistant") {
    for (const block of message.content) {
      if (block.type === "text") chars += block.text.length;
      else if (block.type === "thinking") chars += block.thinking.length;
      else chars += block.name.length + jsonLength(block.arguments);
    }
  } else {
    for (const block of message.content) {
      chars += block.type === "text" ? block.text.length : ESTIMATED_IMAGE_CHARS;
    }
  }
  return tokens(chars);
}

function usageTokens(usage: Usage): number {
  return (
    usage.totalTokens ||
    usage.input + usage.output + usage.cacheRead + usage.cacheWrite
  );
}

function estimateInputTokens(messages: readonly Message[]): number {
  let prefixTimestamp = Number.NEGATIVE_INFINITY;
  let lastUsageIndex = -1;
  let reportedTokens = 0;
  for (const [index, message] of messages.entries()) {
    if (
      message.role === "assistant" &&
      message.timestamp >= prefixTimestamp &&
      message.stopReason !== "aborted" &&
      message.stopReason !== "error"
    ) {
      const reported = usageTokens(message.usage);
      if (reported > 0) {
        lastUsageIndex = index;
        reportedTokens = reported;
      }
    }
    prefixTimestamp = Math.max(prefixTimestamp, message.timestamp);
  }
  let trailingTokens = 0;
  for (let index = lastUsageIndex + 1; index < messages.length; index++) {
    trailingTokens += messageTokens(messages[index]);
  }
  return reportedTokens + trailingTokens;
}

export function clampMaxTokensToContext(
  model: { contextWindow: number },
  context: TranscriptContext,
  maxTokens: number,
): number {
  if (model.contextWindow <= 0) return Math.max(1, maxTokens);
  const available =
    model.contextWindow - estimateInputTokens(context.messages) - CONTEXT_SAFETY_TOKENS;
  return Math.min(maxTokens, Math.max(1, available));
}
