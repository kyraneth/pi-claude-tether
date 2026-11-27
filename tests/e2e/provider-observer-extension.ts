import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const path = process.env.CLAUDE_STUB_FRAME_TRACE;
  if (!path) throw new Error("CLAUDE_STUB_FRAME_TRACE is required");
  const write = (row: unknown) =>
    appendFileSync(path, JSON.stringify(row) + "\n");
  pi.on("after_provider_response", () =>
    write({ type: "after_provider_response" }),
  );
  pi.on("provider_stream_event", async (event) => {
    await Promise.resolve();
    write(event);
  });
  pi.on("message_update", ({ assistantMessageEvent }) => {
    if (assistantMessageEvent.type === "text_delta")
      write({ type: "message_update", delta: assistantMessageEvent.delta });
  });
}
