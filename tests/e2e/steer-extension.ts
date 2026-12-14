import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Exercise Pi's real after-tool steering delivery, not a provider-only context. */
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "fixture_steer_tool",
    label: "Steer stub tool",
    description: "Deterministic local handoff proof",
    parameters: Type.Object({}),
    async execute() {
      if (process.env.CLAUDE_STUB_EXPIRED_AUTH === "ready-tool") {
        pi.sendUserMessage("FIXTURE-FOLLOWUP", { deliverAs: "followUp" });
      } else if (process.env.CLAUDE_STUB_EXPIRED_AUTH !== "after-tool") {
        pi.sendUserMessage("FIXTURE-STEER", { deliverAs: "steer" });
        if (!process.env.CLAUDE_STUB_UNCONFIRMED_STEER)
          pi.sendUserMessage("FIXTURE-FOLLOWUP", { deliverAs: "followUp" });
      }
      return { content: [{ type: "text", text: "FIXTURE-TOOL-RESULT" }], details: undefined };
    },
  });
}
