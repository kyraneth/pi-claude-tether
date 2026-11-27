import { join } from "node:path";
import { MIN_CONTEXT_CLI_VERSION, TESTED_CLI_MAX } from "./context-policy.js";
import { packageLedgerDir } from "./data-dir.js";

export function routeFactsReport(): string {
  return [
    "Route facts (not shown on ordinary turns):",
    "  Claude's MCP bridge cannot enforce constrained sampling (grammar or strict JSON Schema). Pi still validates tool arguments before execution. See tool_sampling_degradation; PI_CLAUDE_TETHER_STRICT=1 refuses affected requests.",
    "  A new staged tool catalog is recorded as tool_catalog_staged. The tether checks the CLI's advertised tool names and connection, not upstream sampling constraints.",
    `  CLI versions newer than the tested range (${MIN_CONTEXT_CLI_VERSION}–${TESTED_CLI_MAX}) continue and log cli_version_unqualified. PI_CLAUDE_TETHER_STRICT_VERSION=1 refuses newer CLIs; /claude-cli shows version status.`,
    "  Successful migration of the legacy account store is recorded as account_store_migrated. Use /claude-accounts doctor for account diagnostics.",
    "  Cold imports flatten some transcript structure. process_spawn records what could not be preserved; warm turns avoid that import.",
    `Request ledger: ${join(packageLedgerDir(), "retire.log")}`,
  ].join("\n");
}
