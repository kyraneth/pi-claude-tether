# pi-claude-tether

Use your Claude subscription in [Pi](https://pi.dev) through the official Claude Code CLI; Pi runs your tools and keeps your history, with Pi's system prompt preserved, plus the client's own guidance and tether instructions.

## How it works

- **Client:** Uses the official Claude Code CLI.
- **Access:** Uses your Claude subscription.
- **System prompt:** Preserves Pi's system prompt text byte for byte.
- **Client guidance:** The client adds its own instructions or context.
- **Tether note:** The tether adds its own instructions to the system prompt.
- **Tools:** Pi runs your tools.
- **History:** Pi keeps your conversation history.

The tether gives Claude Code Pi’s original system prompt and a separate tool-routing note. Claude Code still adds its own SDK preamble and environment context. The tether disables Claude Code’s built-in tools; Claude can request only the tools active in Pi. Pi checks the arguments, saves each result and sends it back.

```mermaid
flowchart LR
  Pi["Pi"] -->|prompt| Tether["pi-claude-tether"]
  Tether --> Client["Claude Code"]
  Client <--> Service["Anthropic Claude"]
  Client -->|tool request| Tether
  Tether -->|run in Pi| Pi
```

Follow-ups can reuse Claude Code while the account, settings and history match. After a restart or when Pi summarizes a long conversation, the tether imports Pi’s history into a new session. Some message structure is lost and the prompt cache may not carry over. [History and tool details](https://github.com/kyraneth/pi-claude-tether/blob/main/docs/DETAILS.md)

## Requirements

- **Node.js:** 22.12 or later in the 22.x series, or 24+
- **Pi:** Tested with 1.5.0
- **Official client:** Claude Code on your `PATH` or in the tether’s private installation. Tested with 2.1.263–2.1.335. Older versions are refused; newer ones run by default.
- **Account:** A Claude plan with Claude Code access

## Install and sign in

```sh
pi install npm:pi-claude-tether
```

The tether uses a separate Claude Code profile. Your regular Claude Code login won’t sign it in.

1. In Pi, run `/claude-login`.
2. Run the displayed command in a second terminal on the **same machine**. Finish sign-in there. Never paste an authorization code into Pi.
3. When Claude Code reports success, select **Yes** in Pi. Check the email and plan, then open `/model` and choose a model under **pi-claude-tether**.

## Commands, tools and settings

Use `/claude-login` for one account. Add profiles if you need to switch accounts. The tether adds no model tools.

| In Pi | When to use it |
| --- | --- |
| `/claude-login [name]` | Sign in to this session’s profile or a named one. |
| `/claude-accounts` | Check the selected profile, login status, last reported usage and automatic switching. |
| `/claude-accounts add <name>` | Create a profile and sign in. |
| `/claude-accounts status [name]` | Inspect one profile or all profiles. |
| `/claude-accounts login <name>` or `/claude-accounts login --all` | Sign in to one profile or go through those that still need sign-in. |
| `/claude-accounts switch <name>` | Switch this session. Add `--default` to change the default for future sessions too. |
| `/claude-accounts remove <name>` | Unregister a profile. Its login directory is kept by default. |
| `/claude-accounts failover on` or `off` | Allow or stop automatic switching on eligible quota or expired-login errors. Off by default. |
| `/claude-accounts doctor` | Check the executable and profile directories. |
| `/claude-cli` | Compare the installed version, tested range and latest version on npm. |
| `/claude-doctor` | See client limitations and the path to the request log. |
| `/tether-usage [pi-claude-tether] [refresh]` | Show each account's subscription allowance already read in this session: Claude Code's `/usage` report, run without a model request, and the limit windows reported during turns. The model's `provider_allowance` tool can read an account by name; see Usage and limits. |

Set these optional environment variables before starting Pi.

| Variable | Effect |
| --- | --- |
| `PI_CLAUDE_TETHER_ACCOUNT` | Select a profile at startup. |
| `PI_CLAUDE_TETHER_ACCOUNTS` | List profiles separated by commas. |
| `PI_CLAUDE_TETHER_FAILOVER` | Override automatic switching for this process (`1`/`true`/`yes` on, `0`/`false`/`no` off). |
| `PI_CLAUDE_TETHER_SETTINGS` | Pass a Claude Code settings file, for example to apply hooks. |
| `PI_CLAUDE_TETHER_THINKING_DISPLAY=omitted` | Hide thinking summaries. |
| `PI_CLAUDE_TETHER_ALLOW_USAGE_CREDITS=1` | Accept turns Claude Code reports as billed to overage credits. |

### Details

| Advanced setting | Effect |
| --- | --- |
| `PI_CLAUDE_TETHER_STRICT_VERSION=1` | Reject Claude Code versions newer than the tested range. |
| `PI_CLAUDE_TETHER_STRICT=1` | Stop if Claude Code can’t enforce a tool’s grammar or strict JSON format, or fit the requested thinking budget. |
| `PI_CLAUDE_TETHER_KEEPALIVE_MS` | Set idle time in milliseconds. By default it follows prompt-cache expiry. Use `0`, `off`, `false` or `none` to close Claude Code between turns. |
| `PI_CLAUDE_TETHER_HANDOFF_WAIT_MS` | Set the wait for a Pi tool in milliseconds (default one hour). A timeout stops Claude Code, not the tool. |
| `PI_CLAUDE_TETHER_HANDOFF_PROXY=0` | Reload history after tools instead of returning results to the running client. |
| `PI_TETHER_RUNTIME_DIR` | Place the private runtime directory for tool handoffs. By default it is outside `TMPDIR`; set this only where Pi may write nowhere else. |
| `PI_CLAUDE_TETHER_STATE_DIR` | Move quota reset records from `~/.pi/agent/pi-claude-tether/`, not login profiles or history. |

## Models

The picker combines Pi’s Anthropic list with Claude Code’s saved list. If both list a model, Pi’s entry takes precedence. The tether checks for new models after a run. A listing doesn’t guarantee access on your plan.

Opus 5.5 needs Claude Code 2.1.280 or newer. Fable 5.2 needs 2.1.321 or newer.

## Usage and limits

**The credit check is not a spending cap.** By default, the tether fails a turn if Claude Code reports overage billing. You may already have been charged, and tools may already have run.

The footer shows rate-limit notices. The model's `provider_allowance` tool reads an account's allowance when asked, and `/tether-usage` shows readings already taken. In a fresh session the first reading comes from the model's `provider_allowance` tool naming the account, for example `{"targets":[{"provider":"pi-claude-tether","selector":"default"}],"refresh":true}` (or another account's name); `/tether-usage` cannot name an account yet, so until a later pi-tether-core release it shows only accounts already read in that session. Every reading names the login it came from, a reading the tether cannot tie to a login is flagged, and an older reading kept beside a newer partial one is shown as last observed with its age, never as current. A window Claude Code doesn't report is unknown, not zero. `/claude-accounts` shows past usage from the request log. Pi records input, output and cache tokens when available. Missing or inconsistent counts can leave totals unknown. Dollar amounts use Pi’s list prices, not your bill.

## Privacy and terms

**Switching profiles can send your conversation history through another account**, including when switching is automatic.

Claude Code manages logins under `~/.local/share/pi-claude-tether/` by default. The tether checks status through Claude Code without reading credential files. It uses private temporary prompt files and asks Claude Code not to save sessions.

Pi saves account settings, including reported email and plan, in `~/.pi/agent/pi-claude-tether.json`. The default request metadata log is `~/.local/state/pi-claude-tether/retire.log`.

This independent extension isn’t an Anthropic product. Check your plan’s terms, especially before using multiple accounts.

## Troubleshooting

- **No provider in Pi:** Make sure Pi can find `claude` on `PATH` or in the tether’s private installation, then restart Pi.
- **Pending or expired login:** Run `/claude-login` or `/claude-login <name>` and finish in the second terminal.
- **Claude Code didn’t confirm a tool result:** The tether stops without repeating the action. Check Pi’s history and whether the tool took effect before sending another message. If the error says the runtime directory is missing or inaccessible, restart Pi to recreate it. Don’t clean up active tether runtime directories while Pi is running.

## Versions

**0.14.0** reads each account's subscription allowance on demand through the `provider_allowance` tool and `/tether-usage`, runs Claude Code in its own process group so a leftover process can't hold a turn open, and keeps tool handoffs working when an agent cleans its temporary directory. [Changelog](https://github.com/kyraneth/pi-claude-tether/blob/main/CHANGELOG.md) · [Releases](https://github.com/kyraneth/pi-claude-tether/releases)

Part of the Pi tether family:

- [pi-tether-core](https://github.com/kyraneth/pi-tether-core) — shared library for building Pi tethers.
- [pi-agy-tether](https://github.com/kyraneth/pi-agy-tether) — Google Antigravity through `agy`.
- [pi-muse-tether](https://github.com/kyraneth/pi-muse-tether) — Meta Muse through Muse Code.
- [pi-mistral-vibe-tether](https://github.com/kyraneth/pi-mistral-vibe-tether) — Mistral through Vibe.
- [pi-refuseless](https://github.com/kyraneth/pi-refuseless) (`pi-refuseless-tether` on npm) — Refuseless models and credits with an API key.

## License

[MIT](https://github.com/kyraneth/pi-claude-tether/blob/main/LICENSE) · [Source and attribution](https://github.com/kyraneth/pi-claude-tether/blob/main/SOURCE.md)
