# Automatic account failover (opt-in)

> Opt-in only: automatic failover is OFF unless `PI_CLAUDE_TETHER_FAILOVER`
> is 1/true/yes, or `/claude-accounts failover` enabled it in the settings
> file. A recognised value of the variable (1/true/yes/0/false/no) wins; an
> unrecognised non-blank one is ignored with a startup notice, and a blank or
> unset one leaves the settings file to decide.
> When off, a rejected subscription limit fails the turn with no replay, and
> turn selection consults no exhaustion file; the rejection is still marked
> and recorded (below), so turning failover on later starts from what was
> observed.
> Manual profile selection (`PI_CLAUDE_TETHER_ACCOUNT`, see README) works with
> or without this gate.

When a Claude subscription hits its limit mid-session, Pi 1.4.0 does not
retry: its classifier treats subscription-limit errors ("You've hit your
weekly limit · resets …", "You've hit your session limit · resets …") as
non-retryable, so the turn simply fails. With this gate on, the provider
itself moves that one request to the next healthy account instead of failing
the turn.

## Subscription-limit eligibility: the observed production shape only

A failover happens only when ALL of these hold for the current attempt:

- the CLI emitted a `rate_limit_event` with status `"rejected"` and a finite
  `resetsAt` (the structured signal, not error-text matching);
- the turn then failed having emitted NO assistant content and NO `tool_use`
  (the observed rows are zero-output `result_error`s);
- no handoff tool was delivered this turn (mode is not `handoff`, no
  unconfirmed handoff results pending).

If anything was emitted or a tool was handed off, the turn fails exactly as
before — a replay could double-execute a tool or present content the user
never saw answered. A rejection that arrives after a tool call, or after any
prose, never replays. This is deliberate: three review rounds showed that proving a
same-turn move after a tool exchange safe against Claude Code's stream needs
more machinery than it saves. After a tool exchange the error says so, names
the account the next message starts on, and asks you to send "continue"; the
tool result is already in Pi history, so the next message imports it on that
account and the tool does not run again.

"After a tool exchange" means the CLI turn that received the rejection is
the one Pi handed a tool result to, or that had started a tool call. A tool
continuation that Pi sends to a fresh process (handoffs not proxied,
`cacheRetention: "none"`, or after the old process ended its turn before Pi
ran the tool) imports Pi history, tool result included, from scratch: a
zero-output rejection there moves like any turn start: no Claude Code
process saw that exchange live, Pi received nothing from the rejected one,
and the tool is not run again. That "nothing streamed" does not prove the
CLI did no invisible work at a turn start is a pre-existing limit, tracked
separately. Pi's own automatic retry of an unrelated retryable error (a failed
stream observer, say) is a fresh import too: if the rejection arrived only
after that error was published, the retry is a turn start and may start on
the next account. A rejection on the Claude Code turn that asked for a non-proxied tool
ends that turn with the quota error before Pi runs the tool; send
"continue" to resume. Cold import after Claude
Code's turn ended while Pi ran the tool is a separate, pre-existing
behaviour.

## When the turn cannot move

Every quota rejection marks its own account (the profile of the process that
received it) and is recorded exactly once, whether or not the turn moved and
whether or not failover is on:

- The rejection belongs to the CLI turn that received it, bound as the frame
  arrives, whichever Pi request (or none) is attached. A later notice keeps a
  reset time an earlier one reported.
- The Pi request attached when it ends settles it: as the turn's quota error,
  as part of another error that ended the turn first (a receipt mismatch, an
  expired login, the overage guard), or as the move. A request that ends
  without settling it (a turn that answered despite the notice, or a process
  that closed while Pi's observer held the result) settles it as it releases
  the process, once the CLI turn has ended or the process has exited; a live
  tool handoff keeps it for the request that continues the turn. With no
  request attached, the process settles it at its next write, at a result
  after it was retired, or when it exits.
- A rejection without a readable reset time (missing, non-finite or past any
  real date) marks nothing; it is still recorded.
- With failover on, the error ends with why it did not apply and the account
  the next turn starts on, read from the current declarations after this
  rejection's mark, so a removed or just-rejected account is never promised.
  After a tool exchange the error says so and asks for "continue" whether
  or not failover is on, and claims the result is in Pi history only when
  Pi supplied one.
- After a tool exchange, any error from a rejected Claude Code turn (the
  overage guard, an expired login, a CLI diagnostic) carries the same quota
  wording, so Pi neither retries it nor recovers it as a context overflow
  onto another account.
- A rejected Claude Code turn that has ended after a tool exchange never
  hands Pi something it continues by itself: a tool batch (as after a
  malformed call's retirement) or a truncated answer Pi would recover
  ends with the quota error instead, keeping its usage and partial content.
  A steer starts a new Claude Code turn, judged on its own. Tool calls
  count by content, whatever the stop label says, and a turn's tool start
  counts from the moment its frame arrives.
- Every quota error says "rate limit" as well as "quota exceeded": the first
  keeps it out of Pi's context-overflow recovery and the second keeps it out
  of Pi's automatic retry, whatever account names or CLI text follow. When every declared account is marked, a new turn
  still asks the pinned account: a rejection costs nothing, an account whose
  limit lifted early answers at once, and Claude's answer decides.

Marking is a best-effort file write: if it fails, only this turn's in-memory
exclusion protects the loop.

A turn billed to overage usage credits never replays onto another account
either: the usage-credit guard fails it before failover is considered (see
README "Usage credits (overage) guard").

## Mechanism

1. The failing account is marked exhausted until the `resetsAt` the CLI
   itself reported — one small JSON file per account under the existing
   state dir (`PI_CLAUDE_TETHER_STATE_DIR` or the package state dir from README,
   `account-exhausted-<name>.json`), written atomically (write + rename).
   No lock; values come from CLI events and the last writer wins.
2. The destination of every move, after a quota limit or an expired login,
   is rechecked right before the replacement spawns, after its CLI version
   check: still declared, not marked, not pending a new sign-in. If it became
   unavailable, the turn fails and says so.
3. The process is retired and the same request is re-run on the first
   account in `PI_CLAUDE_TETHER_ACCOUNTS` order that is neither exhausted nor
   already tried in this provider call, with a full history import, inside
   the same provider call — reusing the existing replay machinery, so pi
   sees a single turn. The tried set lives in memory and bounds the loop:
   each iteration tries a new account, so the call ends after at most one
   attempt per declared account with the all-exhausted error — even when a
   `resetsAt` is stale or an exhaustion write silently failed. The
   persisted files stay the cross-call signal only.
4. No switch-back mid-warm-process: a parked process keeps serving until it
   retires naturally. At the next spawn, selection returns to earlier
   accounts on its own once their exhaustion has expired.
5. If every account is exhausted, the turn fails with the original CLI
   error plus the per-account reset times.

Each move is recorded once as `account_quota_rejected` with `failover: moved`
and its destination, when the replacement first answers (its first stream,
assistant, rate-limit or result frame; `system/init` alone is not an
answer). A replacement that never starts or answers, or a request cancelled
before it does, records `not_applied` with the reason. Only a move after an expired login asks the
next account's login status; a quota move does not.

## Expiry and limits

The only clock is the CLI-reported `resetsAt` (unix seconds, compared
against the current time). Nothing here invents a timeout, count,
threshold or budget — a rejected window without a usable `resetsAt` fails
the turn as before rather than guessing an expiry.

## Visibility

- When multiple profiles are declared, the `claude-rate-limit` status
  notice and request-ledger rows identify the account by name, never by
  config path. The status row is quiet when the account is within limits.
- The startup auth probe checks every declared profile under its own
  `CLAUDE_CONFIG_DIR`, and the login hint names the exact directory that
  needs `CLAUDE_CONFIG_DIR=<dir> claude auth login --claudeai`.

## Expired sign-in

With failover enabled, a terminal CLI rejection that explicitly says the login
reached its time limit and cannot be renewed can move the same turn to another
declared account. Only a fresh user request with no assistant output, tool
activity or observed spend qualifies. In particular, a continuation after a Pi
tool never replays automatically. Other authentication errors do not qualify.

The tether uses the same full-history reimport and tried-account guard as quota
failover. For an expired sign-in it also checks each eligible alternate with
Claude Code’s `auth status`: the CLI must report `loggedIn: true`, and if it
reports `loginExpiresAt` (Claude Code 2.1.318+), the timestamp must be in the
future. A missing timestamp on a logged-in profile is supported. A timestamp
alone never triggers failover. The CLI owns its credentials; the tether neither
reads nor changes them.

When an alternate serves the turn, Pi shows which logins expired, the account
answering and the `/claude-accounts login <name>` repair command once. A
matching warm CLI stays on that account, including when receiving the result
of a Pi tool it requested. The tether does not save a new default or mark the
expired login as quota-exhausted. If failover is off, unsafe, or no alternate
can serve the turn, the error still names the expired profiles and their sign-in
commands. One exception: when the alternate chosen for the move becomes
unavailable just before it starts (removed, marked or signing in), the error
is a fixed sentence and the expired profiles with their sign-in commands
arrive as a notice (UI warning or stderr), because Pi's retry classifier
reads account labels in an error.

## Cost and terms notes

The prompt cache is per account: a failover costs a full context reimport
plus a cache write on the other account. Users must check Anthropic's
current consumer terms themselves before enabling automatic failover
across subscriptions.

## Proof

Unit: `tests/accounts.test.ts` (parsing, selection, exhaustion expiry) and
`tests/account-failover.test.ts` (failover fires only with the gate on and
only for zero-output rejections; failover env unset → no replay; tool and
content cases → no replay; all-exhausted error). End to end: the
continuity-proof failover scenario (real installed Pi RPC, stub CLI
rejecting under the default profile and answering under account `b`).
