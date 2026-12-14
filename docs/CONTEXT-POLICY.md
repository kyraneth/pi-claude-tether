# Pi-owned context and execution

Pi-owned context has been the default since 0.9.0 and is the only execution mode in 0.12.0. The context-mode switch and Claude-native tool execution have been removed.

## Request contract

The provider accepts both legacy pi `Context` and pi 0.87 `TranscriptContext`. For the latter it resolves the current prompt and tools through pi-ai's `getCurrentSystemPrompt` / `getCurrentTools`, including section replacements and tool removals. System messages are not mistaken for user conversation.

The current prompt is passed through `--system-prompt-file`, without editing user instructions or loading AGENTS/CLAUDE files independently. One short suffix binds pi tool names to `mcp__custom-tools__<name>` with unchanged argument schemas.

Only tools in the model request are exposed through MCP. No registry-wide activation, native-tool substitutions, schema translation, or default Claude agent tools. All actual execution happens in pi, so tool-call guards, tool-result transformations and complete results have the same owner on every provider.

## CLI launch

The default launches with:

- `--system-prompt-file`, even for an empty pi prompt
- `--tools "" --no-session-persistence`
- `--strict-mcp-config --setting-sources "" --disable-slash-commands --no-chrome`
- the explicit pi MCP bridge and optional host `--settings`

Child-only environment disables independent CLAUDE.md/auto-memory discovery, claude.ai MCP connectors, tool search and CLI auto-compaction. Subscription OAuth/keychain access is retained. `--bare`, inherited simple mode and safe mode are not substitutes. Explicit host guards and managed policy still apply. Standalone Claude Code settings are never modified.

## Conversation synchronization

A CLI process is a disposable cache, not another source of truth. After each successful provider episode, the provider records a hash and length of the pi history it acknowledged, including the emitted assistant message. It hashes model-visible content, excluding timestamps, usage and thinking signatures.

Reuse requires an unchanged history prefix and launch signature. A tool handoff must also contain exactly the awaited tool results. Changed history, prompt or tools retire the process and import pi's current context in order. This covers native-provider turns, branch edits, compaction, extension context rewrites and process restarts. No stale saved prompt or CLI transcript is resumed. The thinking level is not part of the launch signature: a new level is applied to the live process through Claude Code's control requests before the next user turn, and only a refused change retires it ([Architecture](ARCHITECTURE.md)).

Continuation deltas start at the process's acknowledged checkpoint, not the last assistant entry. Pi's own empty error/aborted assistant with all-zero usage after a cancelled tool was never sent to Claude; it does not hide the preceding awaited tool result. Every awaited ID must still be answered exactly once. Other assistant entries and rewritten prefixes remain non-continuable.

Trailing steers are independent user turns: deliver the actual tool result through the broker, wait for the CLI's top-level `tool_result` user echo (matching tool ID, canonical text/image content and error status), interrupt the old turn, drain its terminal result, then write only the user content on stdin. A broker socket write is not consumption by the intervening MCP child. Echoes are acknowledged at process stdout ingress before asynchronous episode hooks. A mismatched body/error status or a turn ending with an unconfirmed handed-off result retires the CLI and fails the current turn without automatic tool-enabled reimport (preserving Pi's authoritative history and telling the user the executed tool may already have taken effect and needs a deliberate next action); it cannot write a queued user or report a successful handoff continuation. A turn that ends with a handed-off result the CLI never echoed fails the same way. The request log records the held frames, the tool calls the CLI made meanwhile that the tether refused and why, and whether the tether's runtime directory still exists. All observed cases followed an agent deleting that directory (its handoff socket, secret and MCP config). When it is missing or no longer accessible, the turn error says so and asks for a Pi restart, because a new process cannot reach Pi through it; the path is shown in a separate notice, never in the error text, which Pi's retry classifier reads. Otherwise the next deliberate user turn continues normally on a fresh CLI process importing Pi history. The stdin writer refuses an active-turn steer. `--replay-user-messages` supplies the real user acknowledgement; result UUID lists remain a fallback, not the only proof. This avoids injecting a steer as tool-result content. Unknown consumption or failed writes still retire safely.

Model selection, session start/shutdown, tree navigation and compaction retire parked processes. Rate-limit status is cleared on lifecycle resets. Old CLI-owned sessions are not migrated. Start a fresh Pi session; archived Claude transcripts are not deleted or read.

### What cold import preserves

Claude Code print mode accepts user messages on stdin, not a structured transcript with historical roles and controls. A cold import sends one user envelope containing ordered, role-labelled blocks. This preserves separate adjacent user turns, assistant text, aborted/error assistant markers, tool call IDs/arguments/argument errors, tool result error status, and supplied text and images. It does not manufacture a Claude session file or re-execute a historical tool call.

The request ledger counts the different losses on `process_spawn`: flattened assistant and tool-result roles; adjacent users represented by separate labels rather than separate upstream turns; omitted signed and redacted thinking blocks; collapsed later system messages and tool-catalog changes; and changes between observed historical effort levels that the new CLI cannot replay. The current prompt and tool catalog still reach the new CLI. Counts are metadata only. Warm tool handoffs and ordinary warm turns avoid this cold-import boundary. Continuity is functional, not equivalent structured requests or guaranteed identical model behavior.

## Compaction and failure

pi owns compaction and retry. Hosts must stop forcing `set_auto_compaction: false` for this provider. A compacted pi history invalidates the disposable Claude process before the next request. Errors and aborts return structured assistant errors, not raw strings or success messages; the existing overflow normalizer enables pi's recovery path.

A dead process, protocol failure, auth/quota/context error or unknown steer consumption is not reused. Structured subscription rejection is not a transient throttle, even if the CLI includes 429 in its diagnostic. For a written turn with a genuine transient failure, the tether returns a structured error and retires that process: Pi's own retry policy may start a new CLI with Pi's original transcript and completed tool results, not a fabricated retry prompt. Connection-reset and overload diagnostics preserve their original detail. No adapter retry budget or delay is added.

A Pi-owned provider abort sends an interrupt and drains its result, freezes cancelled output (including the result envelope's fallback prose), returns an aborted assistant and parks the process. Buffered completed idle work is accounted without letting its old result answer or acknowledge a not-yet-written user, including through asynchronous response hooks. Aborting while Pi executes a handoff tool leaves the awaited result for the next call, including its synthetic error result. Default runs write no Claude conversation file or resume sidecar. Temporary MCP configuration is removed on retirement/exit; prompt staging files are removed after an episode and the private runtime directory on pi exit. SIGKILL cannot run cleanup and may leave its private directory.

## Verification

Unit coverage includes changed prompts, branch/compaction rewrites, foreign-provider turns, unchanged-prefix reuse, complete replay, inactive/removed tools, current pi transcript format, lifecycle retirement and structured errors.

```sh
npm run typecheck
npm run lint
npm run test:coverage
npm run test:e2e
PI_OWNED_LIVE=1 npx vitest run tests/live-context-policy.test.ts tests/live-pi-roundtrip.test.ts
```

Live checks use isolated fixtures, not user integrations. The CLI check verifies the tool inventory, handoff execution, host hooks, warm follow-ups and absence of new transcript/sidecar files. The real-pi RPC check executes read/edit, enforces a pi guard, switches through a deterministic native provider, then performs pi compaction and verifies recall. They spend subscription tokens and do not assert a universal token saving.
