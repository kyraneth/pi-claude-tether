# pi-claude-tether 0.13.6

**What changes:** when a Claude subscription limit is hit after a tool call, the turn stops instead of moving to another account. The error names the account the next turn will start on and asks you to send "continue". The tool's result is already in Pi's history, so the tool does not run again.

- Every limit hit now marks the account that received it and is recorded once in the request log, so with failover on the next turn starts on an account that is still available.
- When failover cannot apply, the error says why. A limit hit before any tool call still moves the turn, as before.
- After a steered message leads to another tool call, that turn's usage now reaches Pi in full instead of being undercounted.

**Known limits:** usage that arrives after an error has been shown can be missing from Pi's figures, though the request log keeps it. If Claude Code ends its turn while Pi is still running a tool, the result can be imported into a fresh Claude Code session. Both are tracked for a later release.

No sign-in or settings changes are needed. The connector still uses pi-tether-core 0.1.4.
