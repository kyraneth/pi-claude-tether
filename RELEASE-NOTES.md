# pi-claude-tether 0.14.0

**What changes:** you can see how much of each Claude account's subscription allowance is left, from inside Pi. The `provider_allowance` tool runs Claude Code's own `/usage` report in a separate process, with no model request, and shows it beside the limit windows Claude Code reported during turns; `/tether-usage` shows the readings taken. Each reading says which login it came from; one that can't be tied to a login is flagged, and an older reading is shown as last observed with its age, never as current.

- Claude Code now runs in its own process group on Linux and macOS. When Claude Code exits or is stopped, or Pi goes away, the whole group ends, so a process Claude Code started can no longer keep a turn waiting. Output already written is still read and billed. The cost is one small extra process (about 45 MB) and a shell per running Claude Code.
- Tool handoffs no longer break when an agent cleans its temporary directory: the tether's private runtime directory now lives outside the session's `TMPDIR`. Hosts that let Pi write only inside `TMPDIR` set `PI_TETHER_RUNTIME_DIR`.
- A failure while handling a Claude Code message, such as a steer it won't accept after a tool handoff, now ends the turn with a clear error and its full usage instead of leaving Pi without a result.
- With failover on, a limit hit before any tool call on a new turn now moves the turn to the next account even when a reused Claude Code process still carried a tool start from its previous turn.

**Known limits:** usage that arrives after an error has been shown, or after Pi's own shutdown has begun, can be missing from Pi's figures, though the request log keeps it. If Claude Code ends its turn while Pi is still running a tool, the result can be imported into a fresh Claude Code session. Both are tracked for a later release. In a fresh session the first reading comes from the model's `provider_allowance` tool naming the account, for example `{"targets":[{"provider":"pi-claude-tether","selector":"default"}],"refresh":true}` (or another account's name); `/tether-usage` cannot name an account yet, so until a later pi-tether-core release it shows only accounts already read in that session.

No sign-in or settings changes are needed. The connector now uses pi-tether-core 0.1.7, installed with it.
