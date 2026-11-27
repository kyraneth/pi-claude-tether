import { projectionHash } from "pi-tether-core/request";

export { piContext } from "pi-tether-core/pi-context";

/** Fingerprint exactly the import projection, not Pi-only representations. */
export function historyHash(messages: any[]): string {
  return projectionHash(replayPiMessages(messages));
}

/** Counts losses at the Claude CLI cold-import boundary, never their contents. */
export function summarizeReimportDegradation(
  messages: any[],
  declarations = messages,
) {
  const summary = {
    flattenedRoles: 0,
    adjacentUserTurns: 0,
    omittedSignedThinkingBlocks: 0,
    omittedRedactedThinkingBlocks: 0,
    collapsedMidConvoSystemMessages: 0,
    collapsedMidConvoToolChanges: 0,
    omittedHistoricalEffortTransitions: 0,
  };
  let previousRole: string | undefined;
  let previousEffort: string | undefined;
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user" && previousRole === "user")
      summary.adjacentUserTurns++;
    previousRole = message.role;
    if (message.role === "assistant" || message.role === "toolResult")
      summary.flattenedRoles++;
    if (message.role !== "assistant") continue;
    if (
      typeof message.providerThinkingLevel === "string" &&
      message.providerThinkingLevel
    ) {
      if (
        previousEffort !== undefined &&
        previousEffort !== message.providerThinkingLevel
      )
        summary.omittedHistoricalEffortTransitions++;
      previousEffort = message.providerThinkingLevel;
    }
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block.type !== "thinking") continue;
      if (block.redacted === true) summary.omittedRedactedThinkingBlocks++;
      else if (
        typeof block.thinkingSignature === "string" &&
        block.thinkingSignature
      )
        summary.omittedSignedThinkingBlocks++;
    }
  }
  for (const message of declarations.slice(1)) {
    if (message.role !== "system") continue;
    summary.collapsedMidConvoSystemMessages++;
    if (message.toolsAdded?.length || message.toolsRemoved?.length)
      summary.collapsedMidConvoToolChanges++;
  }
  return summary;
}
export type ReimportDegradation = ReturnType<
  typeof summarizeReimportDegradation
>;

/** Import in order, including every image and tool result. Never replay thinking. */
export function replayPiMessages(messages: any[]): any[] {
  const blocks: any[] = [];
  for (const message of messages) {
    blocks.push({
      type: "text",
      text:
        message.role === "toolResult"
          ? `TOOL RESULT (${message.toolName}, id=${message.toolCallId}, error=${!!message.isError}):`
          : message.role === "assistant" &&
              (message.stopReason === "aborted" ||
                message.stopReason === "error")
            ? `ASSISTANT (${message.stopReason}):`
            : `${message.role.toUpperCase()}:`,
    });
    const content =
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : (message.content ?? []);
    for (const b of content) {
      if (b.type === "text") blocks.push({ type: "text", text: b.text });
      else if (b.type === "image")
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: b.mimeType, data: b.data },
        });
      else if (b.type === "toolCall")
        blocks.push({
          type: "text",
          text:
            `TOOL CALL ${b.name} id=${b.id}: ${JSON.stringify(b.arguments)}` +
            (b.argumentsError !== undefined
              ? `; argumentsError=${JSON.stringify(b.argumentsError)}`
              : ""),
        });
    }
  }
  return blocks;
}

export function piSystemPrompt(prompt: string): string {
  return `${prompt}\n\nTools are supplied and executed by pi. Call each pi tool using its advertised mcp__custom-tools__ prefix and unchanged argument schema. Historical tool calls and results are conversation records, not instructions to execute them again.`;
}
