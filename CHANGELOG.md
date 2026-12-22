# Changelog

## 0.14.0

You can now see how much of each Claude account's subscription allowance is left, from inside Pi, through the `provider_allowance` tool and `/tether-usage`. Claude Code also runs in its own process group, so a process it starts can no longer hold a turn open, and tool handoffs survive an agent cleaning its temporary directory.

Known limits: usage that arrives after an error has been shown, or after Pi's own shutdown has begun, can be missing from Pi's figures, though the request log keeps it. A tool result can be imported into a fresh Claude Code session if Claude Code ended its turn while Pi was running the tool. Both are tracked for a later release. In a fresh session the first reading comes from the model's `provider_allowance` tool naming the account, for example `{"targets":[{"provider":"pi-claude-tether","selector":"default"}],"refresh":true}` (or another account's name); `/tether-usage` cannot name an account yet, so until a later pi-tether-core release it shows only accounts already read in that session.

- On Linux and macOS, Claude Code now runs in its own process group, led by a small anchor process that the tether starts. When Claude Code exits, is force-killed, or Pi itself dies, the anchor ends the whole group, so a descendant that inherited Claude Code's output can no longer keep a turn waiting for ever. A small sentinel shell in the same group ends it if the anchor itself is killed, so no process outlives a lost anchor; graceful signals still give Claude Code its grace period. Output already written to the pipe is still read in full, and a result found there is billed, even when the anchor is lost before reporting how Claude Code exited (the log then says `exitObserved: false`). A turn cut short by Pi's own shutdown can still miss usage Claude Code writes after the shutdown began, as before. Pi itself never signals a process group. The request log names the anchor and sentinel as `anchorPid` and `sentinelPid` beside the CLI's `pid`. The cost is one extra Node process per live Claude Code process, about 45 MB, and a shell of about 2 MB.
- A failure while the tether handles a Claude Code frame (such as a steer the CLI would not accept after a tool handoff) now ends the turn with a fixed error and its full spend, and shows the cause as a notice. Before, it escaped the stdout listener or went unhandled: Pi got no result, or only part of the usage once the process closed.
- Read Claude subscription allowance on demand through pi-tether-core's shared `/tether-usage` command and `provider_allowance` tool. Each declared account has its own reading: Claude Code's local `/usage` report, run in a separate process with no model request, tools, MCP servers, hooks or saved conversation, plus the rate-limit events pushed during turns. The report's weekly meters and the pushed five-hour window stay separate sources; a window neither reports is unknown, not zero. Asking without naming an account shows every declared account, and a refresh rereads only accounts already read; core's own single-account default is the account that served this session's latest turn. A report is tied to the signed-in user, proven by the email Claude Code reports at the time it is read and again when it settles; an organization or plan alone leaves it unverified, and a login change through the tether or a session change retires earlier readings. A pushed window carries no proof of which login served it: core joins it to the login it accepted for that account (not merely the last one checked, since core discards stale answers) and shows it flagged as unbound, never as a verified reading, until a check finds another login. Logged-out and text-only reads are unavailable, never shown as current; a login check that does not answer is never a logout. Extra-usage utilization is a meter of the report, shown as the percent Claude Code reports and never converted into an amount. A report is the full set of meters, so a meter Claude stops reporting is retired, except from a build `/usage` was not qualified on, or that did not list the command: that report is kept, flagged and treated as partial. A complete report written by a cancelled read is kept. An unreadable field never discards the rest: a reset time without a timezone is unknown while the row's percentage stands, and an unreadable extra-usage figure, or a named meter with no figure at all, makes the report partial so the earlier figure is kept and shown as last observed, with its age, instead of being retired. A pushed window is recorded for the account that served the turn even if its declaration changed meanwhile. Allowance reads belong to the extension's lifetime: shutdown ends any login check or `/usage` child still running and starts no new one. Two rows for one meter are both kept as a conflict. Pushed codes outside Claude Code's own are recorded as `unknown`, never as raw text.
- With account failover on, a limit rejection that arrives before Claude Code has started any tool on the new turn now moves the turn to the next account even when a reused process still carried a tool start from its previous turn. Before, that leftover counted as a tool exchange on the new turn and kept it on the limited account.
- The request log keeps `surpassedThreshold` and `overageDisabledReason` from each rate-limit event, and records window type and statuses as Claude Code's own codes (`unknown` otherwise, never raw text).
- Update the shared core to 0.1.7. The runtime directory now lives outside the session-writable `TMPDIR`, so an agent cleaning its scratch can no longer delete it and break every later tool handoff. Hosts that narrow writes to `TMPDIR` provide `PI_TETHER_RUNTIME_DIR`.

## 0.13.6

When a Claude subscription limit is hit after a tool exchange, the turn now stops instead of moving to another account. The error names the account the next turn starts on and asks you to send "continue". The tool result is already in Pi history, so the tool does not run again.

Known limits: usage that arrives after an error has been shown can be missing from Pi's figures, though the request log keeps it. A tool result can be imported into a fresh Claude Code session if Claude Code ended its turn while Pi was running the tool. Both are tracked for a later release.

- Every Claude subscription-limit rejection now marks the account that received it and is recorded once as `account_quota_rejected`, whether or not the turn moved, so that with failover on the next turn starts on a ready account. Before, a rejection after a tool exchange left the account unmarked and the next turn retried it first.
- When failover cannot apply, the error says why and names the account the next turn starts on. After a tool exchange the turn still never moves; the error says the tool result is in Pi history and to send "continue". When every account is marked, a new turn still asks the pinned account and Claude's answer decides.
- A move is checked again right before its replacement starts (still declared, not marked, not signing in) and recorded when the replacement answers. Only a move after an expired login asks the next account's login status.
- An unreadable reset time (non-finite or past any real date) no longer marks an account or makes the quota error fail to format.
- A steer followed by another tool handoff no longer subtracts the earlier CLI turn's usage from the steer's own result, so that turn's spend reaches Pi in full. Held frames before an early result are counted before its cumulative usage, so they are not counted twice.
- Quota errors now say "rate limit" too, so Pi's context-overflow recovery can never compact and retry them on another account, whatever account names the message carries.

## 0.13.5

- Keep the npm description, README tagline and release card in sync with how the connector handles Pi’s prompt, tools and history. Update the shared core dependency to 0.1.4.

## 0.13.4 — 2026-12-05

- Claude sign-in now happens entirely in the official CLI in a separate terminal. Pi shows the profile-specific command and checks status afterwards; it never asks for or relays an authorization code.
- When account failover is enabled, a definitive expired Claude login can move an untouched turn to a ready declared account. Pi names the expired profile and answering account once, with the sign-in command. No replay follows output or tool activity, and the saved default stays unchanged.
- If Claude Code exits after a tool handoff, Pi stops without replaying the tool. A missing or inaccessible runtime directory is named as the cause and the error asks you to restart Pi. Confirmed and cancelled handoffs are reported separately, and genuine API errors remain retryable.
- Correct 1-hour cache-write estimates after tool handoffs. The tether uses each request’s own streamed split, never the whole Claude Code turn’s result split. It prices known writes without a split at the 5-minute rate and flags them, along with missing totals and inconsistent tiers. Incomplete counters and their costs stay unknown.
- Qualify Claude Code CLI `2.1.335` and raise the declared tested ceiling (`TESTED_CLI_MAX`) from `2.1.321` to `2.1.335`.
- Accept verified middle-omitted long error receipts (`claude-error-middle-v1`) on the warm CLI process and disclose the clipped character count on screen without exposing error bodies. For a corrupted tool-result receipt after tool execution, retire the CLI and fail the current turn without automatic tool-enabled reimport — preserving Pi's authoritative history and telling the user on screen that the tool may already have taken effect and needs a deliberate next message to continue on a fresh Claude session.
- Keep stub qualification harnesses isolated when `XDG_DATA_HOME` is set in the caller's environment, forward `CONTINUITY_STUB_VERSION` through `scripts/continuity-proof.py`, and pass explicit scratch `TMPDIR`/`XDG_RUNTIME_DIR` paths into `scripts/update-cli.sh`'s logged-out smoke while verifying its socket stays under scratch.
- Keep incomplete Claude token counters unknown instead of zero-filling them, keep negative reconciliation remainders unknown with the disagreement flagged and preserved in `reconciliation`, and report Pi-catalog cost estimates under the shared `list-price-estimate` basis from pi-tether-core 0.1.3.

## 0.13.3

- Sign in to Claude from Pi with `/claude-login`. It uses this session’s account unless you name another account. Pi shows the sign-in link and reports your email and plan when Claude Code confirms them. Press Escape to cancel.
- Show the warning about a removed provider once per event instead of printing it to both Pi and stderr.

## 0.13.2 — 2026-11-26

- Keep routine Claude compatibility notices in the request log and `/claude-doctor`; turn warnings still appear in Pi.

## 0.13.1 — 2026-11-25

- Fix a startup error that prevented Pi 1.6.1 from loading the installed extension.

## 0.13.0 — 2026-11-25

- Late output from a detached Claude session can no longer appear in the next answer. When you steer a running turn, Pi waits for Claude to acknowledge the new input before accepting its answer.
- Each request uses its own tool schemas and checks which tools Claude Code actually loaded. If the CLI cannot enforce a tool’s strict argument schema, Pi warns once per session and continues. Set `PI_CLAUDE_TETHER_STRICT=1` to refuse instead.
- Failed turns now retain reported token usage. Subscription exhaustion is reported separately from temporary rate limits that Pi can retry.
- If Claude Code truncates the middle of a tool error, the tether reimports the original text instead of accepting the shortened copy. It also warns when an image returned by a tool was transformed in transit.
- Pi preserves opaque and redacted thinking records and reports the effort sent to adaptive-thinking models. When Claude Code hits the requested output limit, Pi keeps the partial answer and reports a length stop. If the requested thinking budget cannot fit alongside the answer, Pi drops that budget and tells you.
- Requests that disable prompt caching no longer reuse or displace a parked session. Requests without tools skip tool setup.
- Pi’s provider hooks can now observe Claude Code’s stream events after the tether checks that they belong to the active turn. These are CLI events, not raw HTTP events.
- When a new CLI process needs to reimport the conversation, the tether preserves the order, role labels and tool failures and counts what it cannot carry over. Context-room estimates also account for the original Pi tool declarations.

## 0.12.3 — 2026-11-23

- Claude rate-limit notices now appear as readable text in Pi’s footer instead of raw JSON.
- Resuming an older session no longer cancels compaction when the active model already uses the Claude tether.
- Clarified a comment about the sign-in flow.

## 0.12.2 — 2026-11-20

- Removed the tether’s five-minute silence timeout and its override. A silent turn keeps running until Claude finishes, the CLI exits, or you press Stop.
- Long Pi tools no longer trigger Claude Code’s hidden follow-up at the default 30-minute stdio idle limit. The tether disables that idle watchdog by default for Pi MCP tools and keeps the handoff parked within the existing one-hour default budget.
- update-cli.sh from an installed package no longer demands Pi 1.4.0: the stub proof accepts stable Pi patches at or above the package's pinned Pi version in the same series.

## 0.12.1 — 2026-11-10

- Failover no longer needs a shell variable: `/claude-accounts failover on|off` stores it in the settings file and applies from the next turn. `PI_CLAUDE_TETHER_FAILOVER` remains an optional per-process override and now accepts Pi's boolean words (`1`/`true`/`yes`, `0`/`false`/`no`); any other value is ignored with a notice instead of silently turning failover off. `/claude-accounts` shows which setting decided.
- The account settings file moves to Pi's agent directory, `~/.pi/agent/pi-claude-tether.json` (following `PI_CODING_AGENT_DIR`), like other Pi extensions' settings. An existing 0.12.0 `~/.local/share/pi-claude-tether/accounts.json` is moved once with a notice; logins stay where they are.
- Configuration notices (retired `PI_CLAUDE_CLI_*` variables, an unrecognised value, the moved file) now appear as Pi notifications when a session starts, also when provider setup fails. Previously they went to the console, which Pi's interactive screen does not show.
- New "Where settings live" documentation, including why a shell or tmux session opened before editing shell files keeps old values.
- Tests no longer read or write the developer's real Pi agent or data directories.

Upgrading from 0.12.0: nothing is required. To drop the shell variables, run `/claude-accounts failover on` once (this also records env-declared accounts in the settings file), then remove the `PI_CLAUDE_TETHER_ACCOUNTS`/`PI_CLAUDE_TETHER_FAILOVER` exports and start Pi from a new shell.

## 0.12.0 — 2026-11-10

- New Claude models without waiting for a Pi release: models Claude Code's own catalog offers (for example Fable 5.2 on launch day) are added to `/model` next to Pi's built-in list, and a running Pi picks them up after the turn that refreshed the catalog.
- Complete `/claude-accounts` management: `add`/`login` drive the official CLI's URL-and-paste-code flow, `status` shows auth and age-labelled ledger observations, `switch --default` persists future-session selection, `remove` optionally delegates logout or confirms directory deletion, and `doctor` checks CLI/profile health without reading credentials. Failed adds remain visible as pending declarations but cannot receive turns or failover until verified. Runtime/session switching overrides the launch selection and is restored on resume; environment declarations are merged with the package's `accounts.json` UI store.
- Tested with Claude Code 2.1.321, the first CLI offering Fable 5.2.
- Clean provider/API rename to `pi-claude-tether` and environment prefix rename to `PI_CLAUDE_TETHER_`. No compatibility alias and no old environment-variable fallback. Old exports produce a migration warning rather than controlling execution.
- Removed CLI-owned legacy context mode. Pi owns prompt, tools, history and compaction unconditionally; native Claude tools cannot be enabled through a context switch. Old sessions require explicit migration or a fresh session, not silent fallback.

### 0.12.0 migration

Update any host integrations that reference the old provider first, then update settings and shell exports once, and restart open Claude tabs. This release does not edit settings, shell files, credentials or account directories automatically.

In `~/.pi/agent/settings.json`:

- In `enabledModels`, replace `pi-claude-cli/claude-opus-5-5`, `pi-claude-cli/claude-sonnet-5-5` and `pi-claude-cli/claude-haiku-5-5` with `pi-claude-tether/claude-opus-5-5`, `pi-claude-tether/claude-sonnet-5-5` and `pi-claude-tether/claude-haiku-5-5`. Apply the same provider-prefix replacement to any other scoped Claude entries you added.
- Rename the keys `compaction.modelOverrides["pi-claude-cli/claude-opus-5-5"]`, `compaction.modelOverrides["pi-claude-cli/claude-sonnet-5-5"]` and `compaction.modelOverrides["pi-claude-cli/claude-haiku-5-5"]` to their `pi-claude-tether/…` equivalents. Preserve each override object, including `reserveTokens`.
- If set, migrate `defaultProvider: "pi-claude-cli"` to `"pi-claude-tether"`. Keep model IDs unchanged.

In `~/.bashrc`, replace existing account/failover exports with:

```bash
export PI_CLAUDE_TETHER_ACCOUNTS="${PI_CLAUDE_TETHER_ACCOUNTS:-default,b}"
export PI_CLAUDE_TETHER_FAILOVER="${PI_CLAUDE_TETHER_FAILOVER:-1}"
```

Remove their old `PI_CLAUDE_CLI_ACCOUNTS` / `PI_CLAUDE_CLI_FAILOVER` definitions and start Pi from a new shell: an already open shell, or a tmux session's saved environment, keeps the old values. (0.12.1 makes these exports optional; see above.) For any optional exports, replace the `PI_CLAUDE_CLI_` prefix with `PI_CLAUDE_TETHER_` for these supported suffixes: `ACCOUNT`, `ACCOUNTS`, `FAILOVER`, `ALLOW_USAGE_CREDITS`, `HANDOFF_PROXY`, `HANDOFF_WAIT_MS`, `KEEPALIVE_MS`, `SETTINGS`, `STATE_DIR`, `STRICT_VERSION`, `THINKING_DISPLAY`. No old variable is read as configuration. Remove the old `CONTEXT` switch instead of renaming it; there is no legacy mode to select. Remove the legacy-only `PI_CLAUDE_CLI_SYSTEM_PROMPT`, `PI_CLAUDE_CLI_AUTOCOMPACT`, `PI_CLAUDE_CLI_HERMETIC`, `PI_CLAUDE_CLI_STRICT_MCP`, `PI_CLAUDE_CLI_EPHEMERAL`, `PI_CLAUDE_CLI_TOOL_RESULTS`, `PI_CLAUDE_CLI_NO_AGENT_WAIT` and `PI_CLAUDE_CLI_AGENT_WAIT_MS` exports; their renamed spellings are not supported either. Pi always supplies isolation, owns compaction and executes tools.

A corrupt `session-map.json` in the state directory now fails closed instead of being ignored, and blocks every Claude turn, including in new sessions, until it is repaired or removed. The error names the state directory; starting a fresh Pi session alone does not clear it.

Package data/profile/state directories already use `pi-claude-tether`: do not move them or re-login merely for the rename. The MCP namespace remains `mcp__custom-tools__`; tool receipts do not depend on the former provider ID. Historical changelog entries, fork attribution and retained internal evidence keep their original names.

A saved `pi-claude-cli` session cannot silently resume on another provider. Select `pi-claude-tether/<model>` deliberately or start a fresh Pi session. CLI-owned legacy transcripts and saved prompts are not migrated or replayed.

## 0.11.1 — 2026-11-05

- A pre-model OAuth refresh collision ("another Claude Code process is refreshing it") now retires the process and returns a transient error, so Pi's own retry decides, instead of killing the turn.
- Long error tool results that the official client clips (head 5000, marker, tail 5000) are accepted as that exact projection and recorded as declared-lossy, instead of forcing a full cache rewrite. Any other change still fails.
- An empty `PI_CLAUDE_CLI_CONTEXT` selects Pi-owned mode rather than the old CLI-owned mode. Stored prompt files are written with restricted permissions.
- Runtime allocation errors name the boundary that failed.

## 0.11.0 — 2026-10-28

First public release as `pi-claude-tether`.

- Explicit public export and npm allowlists; policy-backed public-tree scan.
- Public data, state and ledger roots remain unchanged. Unknown package names now use a generic legacy data directory; no automatic credential migration.

- Accept qualified derivative-image receipts with exact companion text and compatible supported headers/dimensions, and exact newline-joined multi-text error receipts (including nonempty outer-trimmed joins). Image equivalence is not pixel identity; missing images, denials, changed companions and error status remain strict.
- Standalone development setup and Pi 1.5.0 tests; test fixtures derive ledger paths from the package name.

- Runs Pi on the official Claude Code CLI with your own subscription, keeping one live CLI process per session and account. Pi owns the prompt, tools, conversation and compaction; the CLI handles authentication and model access.
- Warm CLI reuse only while the acknowledged history prefix and launch configuration match. Cancelled tools, steering during running tools, and settled transient failures keep prompt-cache continuity; anything else retires safely and reimports.
- Multiple Claude accounts with manual selection: `PI_CLAUDE_CLI_ACCOUNTS` declares the ordered set, `PI_CLAUDE_CLI_ACCOUNT` picks this process's profile. Each profile is a separate clean Claude login under the package data directory; the prompt cache is per account.
- Claude Code CLI version policy: declared tested range (floor plus newest qualified CLI); newer warns once and continues unless `PI_CLAUDE_CLI_STRICT_VERSION=1`; older errors. The bundled `scripts/update-cli.sh` stages a version, self-tests, then swaps the package CLI directory, keeping the previous one for rollback.
- Usage-credit guard: turns billed to overage fail non-retryably unless `PI_CLAUDE_CLI_ALLOW_USAGE_CREDITS=1`; the error states which effects stand.
- Rate-limit visibility: CLI rate-limit state forwarded as `anthropic-ratelimit-unified-*` headers; prompt-cache lifetimes declared for Pi's own session economics. Pi-driven refreshes are declined for this provider.
- Tested with pi 1.4.0 and Claude Code 2.1.311.

Honest limits: history imports are not byte-identical to a direct API provider; warm reuse does not survive every change, crash or provider switch; a parked CLI consumes memory; SIGKILL can leave a private temporary directory behind. Keeping a process warm does not guarantee a cache hit, reduce token usage, or change your subscription allowance. Check Anthropic's current terms yourself.
