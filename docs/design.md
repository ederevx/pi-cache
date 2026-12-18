# pi-cache design

Design document for the pi extension that maximizes LLM prompt-cache
hit rate and cuts token cost. Grounded in `docs/research/` findings.

## Goal and success metric

Reduce billed input cost on long agent sessions by raising the share of
input tokens served from prefix caches. Primary metric, per session:

    cache_ratio = cacheRead / (input + cacheRead)

with cost impact measured as `$` avoided = `cost.input - cost.cacheRead`
and a write-churn guard (an optimization that spikes `cacheWrite` without
raising the ratio is a regression).

## Architecture

Single-purpose passes over the per-request payload and per-response usage,
plus a compaction advisory. No semantic rewrites by default; everything is
opt-in and A/B-validated.

### 1. Telemetry (always on, the foundation)

- `message_end` -> accumulate `message.usage{cacheRead, cacheWrite, input,
  output, cost}` per turn and per session; write append-only JSONL to the
  extension's data dir; expose `/cache-stats` (global + session scopes with
  live compaction pressure) via `registerCommand`.
- Uses raw usage fields only (Claude Code #94224 showed derived sums
  over-count ~2.5x).
- Settles open questions with data: DeepSeek read pricing on this machine
  (native 0.1x vs OpenRouter table 1.0x vs catalog 0.2x), real hit-rate on
  the default model, compaction write spikes, TTL expiry patterns.
- The append-only ledger is bounded to `PI_CACHE_LEDGER_MAX_ROWS`
  (default 20000) retained rows: it is trimmed and rewritten on load and
  at `session_shutdown` after flushing pending appends, stale atomic-write
  temp files are swept at load, and the current session's rows are rebuilt
  from the retained window on `session_start` so session stats survive
  reloads.
- Before any shrinking rewrite, a backup of the ledger is copied into
  `PI_CACHE_BACKUP_DIR` (default `.pi-cache/backups`); the store is bounded
  by its own GC: newest `PI_CACHE_LEDGER_BACKUPS` (default 3), a
  `PI_CACHE_LEDGER_BACKUP_TTL_DAYS` TTL (default 7), and a
  `PI_CACHE_LEDGER_BACKUP_MAX_MB` total-size cap (default 32).

### 2. Stable-prefix normalization (opt-in, highest ceiling)

Order of operations on the wire (Anthropic hashes tools, then system, then
messages; OpenRouter's default sticky identity hashes the first
system/developer + first non-system message):

- Fetch-open for byte-stable serialization: deterministic tool order
  (sort by name), normalized system text, no reordering.
- **System split** (opencode #14743 pattern, measured 0% -> 97.6% cross-repo
  hit): separate stable region (provider prompt + global rules + static
  skills) from dynamic region (cwd, date, env, session metadata) so dynamic
  content stops invalidating the stable block.
- Pinned tool set: keep the active-tools array stable within and across
  sessions where the agent permits.
- Guardrails: never reorder `tool_use`/`tool_result` pairs; never mutate
  `context` messages (role/association risk); normalize at the payload
  layer only, gated on `ctx.model.provider`.

### 3. Tool-schema hygiene (opt-in, low risk)

- Deterministic sort + exact-schema dedup of `payload.tools`.
- Strip volatile fields (cwd, absolute paths, timestamps) from tool
  definitions into the env/dynamic block (opencode removed
  `Instance.directory` from the bash tool and moved cwd to the env block).
- A/B only: tool order can change model behavior.

### 4. Cache-aware compaction (fast override, default on)

- `session_before_compact` may return `{ compaction }`; pi 0.86 then skips
  `_runDefaultCompaction` for *every* reason (`manual`/`threshold`/
  `overflow`). pi-cache uses this to answer with a byte-stable, O(1)
  proposal at pi's own `firstKeptEntryId` (`src/fastcompact.ts`), so no
  summarizer model call runs and the `[stable head][constant]` prefix
  never moves between compactions.
- `session_before_tree` similarly accepts a `summary`; pi-cache answers a
  wanted `/tree` branch summary with the byte-stable `FAST_BRANCH_STUB`, so
  that summarizer call is skipped too. It has its own switch
  (`PI_CACHE_FAST_BRANCH_SUMMARY`, `/cache-settings` row): this is the more
  lossy path because a branch summary is persisted and prefix-relevant, and
  pi does not accumulate file tracking from extension-provided summaries
  (`prepareBranchEntries` skips `fromHook`).
- Physics note: trimming the head still invalidates the prefix at the cut
  point; the win is the constant, cached stub plus the untouched kept
  window, not surgical preservation of the dropped span.
- The switch is `/cache-settings` -> Fast compaction (persisted to
  `~/.pi/agent/.pi-cache/settings.json`) or `PI_CACHE_FAST_COMPACT`. With
  it off, the advisory stays observational and pi's summarizer runs
  unchanged.

### 5. Cache-aware auto-compaction + compaction pressure (default on)

Question under evaluation/implementation: use the telemetry itself to drive
compaction timing, and trigger it automatically.

**Policy (pressure + fast override).** Compaction changes the prefix at
its cut point, so the trigger and the summarizer both matter. pi-cache
drives the timing from a *compaction pressure* probability and, when fast
compaction is on, makes the compaction itself prefix-stable:

1. `CompactionPressure` (`src/pressure.ts`) blends two independent
   reasons into a `[0,1]` pressure:
   - *Context degradation* (`src/context-degradation.ts`): two reasons
     that an either-suffices blend combines, with the active age of the live
     context raising the first, so the pressure is bounded in `[0,1]` and
     monotone in both arguments:
     - *A research band on token count.* Degradation is monotone in
       length and starts well below the advertised window, so a token count
       is evidence even when the window says nothing: `L` rises from the
       band's start to its plateau and then holds at the height `floor`
       (below). The band starts at `max(floorStartTokens,
       floorStartFraction * W)` and plateaus at `max(floorFullTokens,
       floorFullFraction * W)`; defaults 32 768 and 131 072 for the absolute
       ends, 1/8 and 1/2 for the window fractions, and 0.5 for `floor`. This is a **minimum** on
       the pressure, never a ceiling: a token count alone plateaus at
       `floor`, because the true onset is model- and task-dependent.
       The absolute ends are the 2024-25 evidence, measured on models
       evaluated up to 128K. 32 768 is where RULER (arXiv 2404.06654, COLM
       2024) leaves only half of seventeen long-context models satisfactory
       and where NoLiMa (arXiv 2502.05167, ICML 2025) puts eleven of
       thirteen below half their short-context baseline; 131 072 is the
       largest length those evaluations reach (Databricks, arXiv 2411.03538,
       finds only a handful of models consistent above 64K, and NoLiMa's
       appendix reaches 64K-128K for two of them). They stay minimums, so a
       wider window never starts degradation earlier than they do.
       Above 256K the band scales with the window: the 1M-window evaluations
       have points at 128K and at 1M, where RULER-1M scores the top instruct
       models at 87.7-94.8 on its synthetic tasks and their base counterparts
       at 51.2-76.8, Gemini 2.5 (arXiv 2507.06261) reports 1M scores well
       below its 128K ones, and ATLAS (arXiv 2605.28079) finds a 128K score
       cannot separate a model stable through 1M from one that cliffs just
       after 128K. The 1/8 onset is the 128K point of those reports
       (131 072 / 1 048 576), and it is also 32 768 / 262 144, which keeps
       every window up to 256Ki on the absolute onset; it does not claim
       degradation starts at 128K. The 1/2
       plateau is an **unvalidated policy default**, chosen as the latest
       plateau that leaves every window below 262 144 on the absolute band,
       and the evidence only bounds it: no cited model stays flat to its
       advertised limit (Chroma's "Context Rot" finds the decline non-uniform
       and strongly model- and task-dependent, HELMET finds NIAH-style tests
       overstate long-context ability, "Context Is What You Need" arXiv
       2509.21361 sizes the maximum effective window far below the advertised
       one, and "Context Length Alone Hurts" arXiv 2510.05381 reports
       13.9-85% loss from length alone even with perfect retrieval).
       Scaling beyond 1M tokens is extrapolation: no cited evaluation goes
       further.
       `floorStartTokens`, `floorFullTokens`, `floor`, and the two fractions
       are `PI_CACHE_PRESSURE_DEGRADE_FLOOR_START_TOKENS`, `..._FLOOR_FULL_TOKENS`,
       `..._FLOOR`, `..._FLOOR_START_FRACTION` and `..._FLOOR_FULL_FRACTION`;
       `floorStartTokens <= 0` disables the length evidence, and setting both
       fractions to 0 restores the absolute band on every window. The rise
       itself is independent of `floor`: a zero floor removes only the band's
       own height, never the age term that raises the same evidence.
     - *The fractional ramp toward the window limit.*
       `clamp((x - start*W) / max(1e-9, (full - start)*W))^gamma` with
       `start`/`full`/`gamma` (default 0.5/0.85/2; `PI_CACHE_PRESSURE_
       DEGRADE_START`, `..._FULL`, `..._GAMMA`) is what carries the pressure
       from the floor all the way to the window limit. It is uncapped, so a
       window small enough to trust keeps exactly the curve it had, and an
       unknown window (`contextWindow` 0, NaN or infinite, which pi uses for
       virtual models with unset limits) contributes nothing rather than
       saturating.
     - *Active context age, for windows too large to trust.* A window counts
       as unlimited when its size is unknown, or when the fractional ramp
       could not start until past `floorFullTokens` (`start*W >=
       floorFullTokens`, i.e. W >= 262 144 by default). Then the active age
       `a` raises the band's plateau height toward 1: `floor + (1 - floor) *
       (1 - 2^(-a/T))` with `T` the half-life
       (`PI_CACHE_PRESSURE_DEGRADE_HALF_LIFE_MINUTES`, default 60; `<= 0`
       disables). It is a modifier on the same length evidence, not a third
       reason: blended in separately, it counted the length twice, and a 1M
       window reached certainty at 131K tokens after one active hour. It
       applies only to unlimited windows, so a trusted window ignores the
       clock entirely. With the defaults and no economics, per evaluated
       boundary:

       | window | active age | first nonzero | probability 1/2 | probability 1 |
       |---|---|---|---|---|
       | 1 000 000 | none | ~200K | ~466K | ~657K |
       | 1 000 000 | 1 h | ~176K | ~352K | ~425K |
       | 1 000 000 | 3 h | ~166K | ~307K | ~365K |
       | 2 000 000 | none | ~401K | ~931K | ~1.31M |
       | 2 000 000 | 1 h | ~351K | ~704K | ~850K |
     `a` is the sum of gaps between the timestamps of the branch entries
     from the last compaction's `firstKeptEntryId` to the leaf, each gap
     capped at a short interval (`PI_CACHE_PRESSURE_DEGRADE_AGE_GAP_SECONDS`,
     default 300; `src/context-age.ts`). Session age, wall-clock time since
     the last compaction, and idle time are deliberately excluded: a
     compaction resets what is live, the kept tail is older than the
     compaction that kept it, and idle time adds no tokens. The gap cap is
     not the provider cache TTL: the TTL says how long a prefix stays warm,
     which is a cache property, while a gap says only that no entry was
     appended for that long — a slow session and a resumed one look the
     same. So a long gap is charged as one bounded stretch of work rather
     than as hours of accumulated context. The gap from the leaf to "now" is
     never counted, so a future or skewed timestamp cannot inflate it; a
     missing branch or an unparseable timestamp fails closed to an age of 0.
     `floor`, `halfLifeMs`, and the fractional `start`/`full`/`gamma` are
     **unvalidated policy defaults**: the research supports a decline, not
     these particular numbers; the band's height and the shape of the curve
     are ours, and it measures length, not wall-clock age. `bench/calibration/` is where a measured
     answer comes from: it runs paired full-versus-compacted continuations
     for one configuration at a time and reports `inconclusive` rather than
     a number when the evidence does not resolve it.
   - *Expected cost* (`src/economics.ts`): continuing reads the prefix for
     an expected horizon `1/(1-continuation)` capped at `maxRequests`,
     while compacting pays one rewrite of the retained `keepFraction` plus
     a summarizer cost. The pressure is the fraction of the continuing
     cost compaction avoids. Occupancy cancels out of the ratio, so this
     part is flat in token count: a warm prefix with few expected requests
     stays at zero even when large, while a cold prefix rises.
     The horizon itself is discounted by the time since the last cache
     touch: the current request always counts, and each further expected
     request counts only while the cache is still warm (`1 - age/ttl`),
     so a prefix seconds from expiry is amortized over a shorter horizon
     than a freshly touched one. Costs come from `ctx.model.cost`
     per-million rates, or — for models the configured model-list endpoint
     prices — from a freshly pulled snapshot (`src/model-params.ts`) with
     per-request override tiers selected by live token count; absent
     rates - or all-zero rates, which the no-cost `*-token-plan` and
     coding-plan models declare - leave economic pressure at zero, so
     pressure comes entirely from context degradation. Midterm compaction
     still requires saturated probability and the existing eligibility and
     cooldown checks. The minimum-token floor applies in `decide()`, not in
     `midtermEligible()`.
   The two combine by inclusion-exclusion (`1-(1-d)(1-e)`), then a
   `start=0.1`/`full=0.6`/`gamma=2` ramp yields the Bernoulli probability;
   the draw uses an injected RNG. Because economics is flat in token
   count, the pressure path is additionally floored on a minimum live
   context (`PI_CACHE_PRESSURE_MIN_TOKENS`, default 50 000) so a trivially
   small, still-cold prefix cannot request a compaction pi then refuses.
2. The draw is evaluated at three idle points through one
   `CompactionTrigger`: `agent_settled` (a run fully settled), a
   session-scoped TTL timer that fires when the provider cache expires
   while pi sits idle, and the `input` hook when eligible input arrives
   before a new turn. A fourth, mid-run point fires at the `turn_end`
   boundary, but only when the pressure is saturated (probability 1) and
   the window is at least `PI_CACHE_MIDTERM_MIN_PERCENT` (default 50)
   percent full or past the degradation onset (the research band on
   token count or the fractional ramp, whichever starts first), so a
   long agentic run can compact
   without waiting to settle (`PI_CACHE_MIDTERM`). It returns a boundary
   `compaction` draft (built by `src/midterm.ts` + `src/midterm-cut.ts`)
   appended after any entries earlier `turn_end` handlers accumulated (pi
   replaces the boundary list with each handler's result, and the draft must
   be newest on the path), with `continue: true` on a turn that has tool
   results (a turn that ends the run commits the draft and leaves `continue`
   unset), so pi applies the compaction and continues the run instead of
   aborting it; the draft reuses the fast summary, and
   without fast compaction the point falls back to the aborting
   `ctx.compact()` request. A warm-cache coldness floor applies first (a
   model summarizer must not run mid-warm-cache); fast compaction relaxes
   that floor because the override is prefix-stable.
3. The before-turn path defers the prompt by awaiting compaction inside
   the `input` handler (pi awaits those handlers before building the
   turn, so the prompt then continues against the compacted context; no
   re-send, so a print-mode prompt cannot be lost). The idle path fires
   only when `ctx.isIdle()`, is unref'd, and is disarmed on `input`,
   `agent_start`, and `session_shutdown`. Strict guardrails: cooldown
   (min turns + min seconds after any compaction); never fire while
   streaming or when core reports overflow recovery (`willRetry`); never
   fire when a compaction is already in progress (`CompactionGate` allows
   one per idle window, keyed by session + last ledger row); all
   decisions in one `AutocompactController` class.
4. When fast compaction is on, the `session_before_compact` proposal
   replaces pi's summarizer for *every* reason with the byte-stable
   `FAST_SUMMARY_STUB` at pi's own cut point (no model call), and
   `session_before_tree` answers a wanted branch summary with
   `FAST_BRANCH_STUB`. Any error returns nothing, leaving pi's summarizer
   as the fail-open fallback.
5. With the dropped-span digest on (`PI_CACHE_FAST_DIGEST`, default on;
   `src/digest.ts`), the fast summary becomes `stub + digest`: a
   deterministic, bounded extractive record of the summarized span
   (modified/read files from pi's `fileOps`, one capped line per turn —
   first user text, bash commands, tool names — fixed truncation,
   stable ordering) appended AFTER the stub so the shared prefix head is
   byte-identical whether or not a digest follows (cache-neutral).
   Blocks self-anchor between `<pi-cache-digest>` markers inside the
   summary text; the next compaction folds the previous summary's
   blocks (from `previousSummary`) in ahead of the new one, so the
   record accumulates across repeated compactions instead of the prior
   summary vanishing inside the newly dropped span. Caps are 40 turns and
   12,000 characters per block, 20 files per list, and 8 blocks or 24,000
   characters per region, the oldest blocks dropped with an omission
   counter. Fast compaction uses the bounded digest for dropped spans of
   any size; if digest construction fails, the summary keeps the fast stub
   and any available transcript pointer (never wedges compaction).
6. The kept window is bounded (`src/kept-window.ts`). pi's own cut walks
   back to `keepRecentTokens`, but one context-visible entry that
   exceeds that budget by itself (a many-hundred-KB tool result) forces
   the cut to the turn boundary before it, so the oversized entry stays
   in the verbatim window and the post-compaction request can still
   exceed the provider's context limit; the overflow retry then keeps
   it again. When the window pi would keep exceeds `PI_CACHE_FAST_KEEP_RATIO`
   (default 4) times `keepRecentTokens`, pi-cache advances the cut to
   the next safe boundary (never opening on an orphaned tool result)
   whose retained window fits, adding the additionally dropped messages
   to the digest span. When even the tail is one oversized entry, the
   summary is kept alone (the dropped bytes remain in the session file
   the transcript pointer names), so a compaction always sheds the
   content the provider rejected.

**Expected effect.** Compaction fires when it is the cheaper choice over
the expected horizon or when the context has passed the degradation onset,
not merely when the window fills; compaction cost stays near zero (fast
compaction) and the cached prefix head stops moving. The risky
overflow-recovery tradeoff is that the stub carries no summary
text, so the switch exists to return to pi's normal summarizer. Feasibility
confirmed by the 0.86.0 audit: `session_before_compact` returning
`{compaction}` skips `_runDefaultCompaction` for all reasons.

Feasibility confirmed against the pi 0.86 extension API:
`ctx.compact({customInstructions, onComplete, onError})` is fire-and-forget
(`void`) but its `onComplete`/`onError` callbacks let an `input` handler
await it; it aborts a live run, so it is only ever called from an idle
point. The strictly gated `turn_end` midterm point (saturated pressure
and a half-full window) instead returns a boundary `compaction` draft,
appended after earlier handlers' boundary entries, with `continue: true`
on tool-result turns, which pi applies and then resumes the run; only
the no-fast-compaction fallback still calls `ctx.compact()` there.
Compaction summaries are cache-transparent
(`cacheRetention:"none"`, fresh routing session), so the trigger only
times the *next* turn's re-write. Guards in code: `ctx.isIdle()` +
cooldown (turns/seconds) + `CompactionGate`; opt-in
`PI_CACHE_AUTO_COMPACT`, with `PI_CACHE_IDLE_TRIGGER`,
`PI_CACHE_BEFORE_TURN`, and `PI_CACHE_MIDTERM` selecting the timing points.

**Coldness model (implemented 2026-09-20).** `AutocompactController`
computes `coldness` and feeds it to `CompactionPressure`, where it sets
the read rate the economics compares (cold pays the input rate, warm the
cache-read rate):

1. Churn/rotation sets coldness 1 (the prefix is definitively invalid).
2. Otherwise the last request's cached share maps linearly from <=5%
   (`COLD_RATIO`) = 1 to >=50% = 0.
3. A time ramp raises it toward 1 as the time since the cache was last
   touched (the last turn, or a pi warm refresh recorded from the
   `cache_warming_decision` intent and confirmed by the persisted
   `cache_warm` usage entry, whichever is newer) approaches the provider
   cache lifetime from `ctx.model.promptCache` when the model declares a
   tier, else the profile table for the model in use (`src/model-ttl.ts`;
   defaults Anthropic 5m/1h, OpenAI 30m, DeepSeek 30m, Gemini 5m, Kimi
   5m/1h, GLM ~2m, replaced whole by `PI_CACHE_TTL_PROFILES`), else
   `PI_CACHE_TTL_SECONDS`, combined by their maximum. The warm observer
   keeps the idle trigger from compacting a cache pi just rewarmed, and
   the idle fire defers past an unelapsed warm refresh margin so a
   just-decided warm lands first (the warm-vs-compact race).
4. A warm-cache floor (`PI_CACHE_PRESSURE_COLD_FLOOR`, default 0.2) still
   blocks a non-churned, non-cache-neutral warm cache; the old min-gap
   gate is gone because it measured about zero at `agent_settled`.

Caveats: usage alone cannot separate TTL expiry from prefix churn; TTL is
sliding and published as a range (DeepSeek has none), so the idle ramp is
a lower bound; pi-cache compaction cancels pi's warming, so when pi would
decide "warm" the cache is valuable and compaction pressure should be
suppressed. Evidence:
`docs/research/internet-prompt-caching-2026-09-18.md#cache-coldness-2026-09-20`.

TTL views: pi-cache keeps two deliberately different reads of the
provider cache lifetime. `SessionSignals.piTtlMs` is pi's own
view — the model's promptCache tier for the effective retention, or
undefined exactly when pi's warmer schedules nothing — and it is the
authority for anything that must match pi's warming behavior
(`WarmingSchedule.refreshMarginMs`). `SessionSignals.cacheTtlMs` is
pi-cache's coldness-ramp input: when the model declares no tier it
falls back to the configured profile table (`src/model-ttl.ts`) and then
`PI_CACHE_TTL_SECONDS`, so the idle ramp still fires for providers pi
has no tier for and measures the model's real lifetime where one is
documented. The miss
taxonomy (`src/miss-classifier.ts`) binds the unified `cacheTtlMs`
view and feeds the /cache-stats miss line
(`PI_CACHE_MISS_DIAGNOSIS`, default on).

Ledger rows carry that same state per request as optional fields —
`cacheTtlMs`, `piTtlMs`, `retentionLong`, `warm` (a touch within the
effective TTL), `msSinceCacheTouch` — assembled by
`RowExtrasBuilder` at `message_end`, field-by-field fail-open, and
schema-compatible with rows written without them. This makes tier and
warm-vs-miss questions answerable from the ledger itself; warm
refreshes themselves still bypass `message_end` (pi's warmer records
only `cache_warm` session entries), so they are observed through the
reconciling `WarmingObserver`, not as rows.

Warming: pi decides warm/stop from expected savings
(`continuationProbability * missCost - warmCost`) with a $0.05 floor,
computed from a request-scoped retention tier pi-cache's per-request
rewrite can change after the fact. When `PI_CACHE_FORCE_WARM` is on,
the policy keeps the refresh only where pi's own numbers clear its
floor — and only when a real turn exists to keep warm (an empty
prefix defers) — deferring otherwise. `WarmingSchedule` mirrors pi's
refresh margin (90% of the effective tier's lifetime less a 10s
margin) from the tier the rewrite actually put on the wire, so the
guard and the idle race window follow the wire, not pi's env tier.
The idle fire defers until margin plus a 30s round-trip grace: the
`cache_warm` confirmation only lands after the refresh response, so
a fire inside the grace window could compact a cache being refreshed.
A kept warm also re-arms the idle fire from the newest touch (idle
only), so compaction lands near the refreshed expiry instead of the
pre-refresh clock. Each confirmed refresh is recorded as a ledger row
of `kind` `"warm"` (the ledger, and only the ledger, writes `kind`)
— totals and /cache-stats count it, while the turn-scoped accessors
(`lastUsage`, `msSinceLastTurn`, `lastRowId`) skip it so a background
refresh can never masquerade as turn activity. The telemetry `warm`
flag says only that the cache was warm at record time and never
decides row kind.

**Compaction warning (advance notice + acknowledgement).**
`CompactionWarning` (`src/compaction-warning.ts`) owns a per-session
warn → acknowledge cycle before an automatic compaction that follows agent
work. At `turn_end`, after `AutocompactController.imminent` — the same
automatic gates `decide` applies (enable, turn evidence, warm floor,
cooldown, minimum tokens) plus a draw-free probability at or above
`PI_CACHE_COMPACTION_WARN_PROBABILITY` (default 0.5) — the warning is
raised once as a hidden `custom_message` at the transcript tail. Until the
agent calls the ungated `cache_compaction_ack` tool, every other tool call
except `pre_cache` and `cache_compact` is blocked with a reason naming the
tool. Acknowledging lifts the gate; the midterm compaction then runs once
`PI_CACHE_COMPACTION_WARN_LEAD_TURNS` (default 2) full turns have elapsed,
and the settled compaction runs once the warning was seen (or
acknowledged) while imminence still holds, without a fresh draw.

`cache_compaction_ack` also accepts an optional `holdTurns` (whole turns,
at least 1). A hold lifts the gate and suppresses the agent-work
compactions (midterm and settle) for that many full turns after the holding
turn (`turnSequence - holdTurn - 1 >= N`; idle time never counts). Each hold
is capped by `PI_CACHE_COMPACTION_WARN_MAX_HOLD_TURNS` (default 10; 0
disables hold-off): a request above the cap is cut down to it and the
receipt says so, while an invalid value or a disabled hold-off leaves the
gate armed. A hold replaces an acknowledgement, and lead turns apply again
from scratch after the re-warning is acknowledged; a hold can also be
requested after acknowledging. Only one hold is allowed before each
compaction: the allowance survives the hold's own expiry and the
re-warning, is restored only by a completed compaction, session start, tree
navigation, or switching the warning or auto-compaction off, and a second
request is refused with `holdUsed` while the gate stays armed (or an earlier
acknowledgement stays in place). At the first `turn_end`
where the hold has run out, the cycle ends; if compaction is still due at
that boundary a new warning is raised and the gate re-arms, otherwise it
returns to idle. Only what the warning already holds (midterm and settle)
is suppressed: idle-TTL, before-turn, explicit `cache_compact` and pi's own
threshold/overflow compactions are never delayed, so an agent cannot wedge
compaction by holding forever. Any completed compaction, session start,
tree navigation, or switching the warning or auto-compaction off resets the
cycle. The state machine:

```
IDLE   ──turn_end: imminent && stop∉{aborted,error}──────────▶ WARNED (entry, gate armed)
WARNED ──tool_call cache_compaction_ack──▶ gate lifted provisionally (answered)
WARNED ──execute, no holdTurns──────────────────────────────▶ ACKED (ackTurn)
WARNED/ACKED ──execute holdTurns=n, n∈ℤ≥1, cap>0───────────▶ HELD (holdTurn, granted=min(n,cap), hold used)
WARNED ──execute invalid / cap=0─────────────────────────────▶ WARNED (gate re-armed, isError)
WARNED/ACKED ──execute holdTurns, hold used──▶ unchanged (gate re-armed unless ACKED, isError holdUsed)
HELD   ──execute (any)───────────────────────────────────────▶ HELD (no change)
HELD   ──turn_end, granted full turns elapsed──▶ IDLE (hold used) ──(same turn_end, imminent)──▶ WARNED
any    ──compaction / session_start / tree / warning off / auto off──▶ IDLE (hold restored)
```

`readyInRun` requires ACKED plus the lead turns. `readyAtSettle` is false
while HELD; otherwise it keeps the previous rule (acknowledged, or the
warning was seen). There is no deadlock: the acknowledgement, `pre_cache`
and `cache_compact` are exempt from the warning gate, and the acknowledgement
is not in `pre_cache`'s gated list. A text-only run still lets the settle
path compact after the warning was seen. The warning and its gate change
only tail entries and tool results (plus one static tool definition), so the
cached prefix head is untouched.

### 6. Removed: affinity observation

Header-affinity observation and the provider-TTL learner were removed
(2026-09-22): pi 0.87 providers key affinity on content
(prompt_cache_key, or the sticky-routing headers pi-ai already emits),
so the observed headers were inert, and the learned TTL knee never beat
the documented provider profile. The documented profiles returned
(2026-09-28) as the static `ModelTtl` fallback (`src/model-ttl.ts`),
without the learner, because the single static default mis-timed every
non-Anthropic provider.

## Config surface

House-consistent, not a config JSON: tunables live in
`src/constants.ts` and are overridable with `PI_CACHE_*` environment
variables (the env-var idiom common to pi extensions):

- `PI_CACHE_TELEMETRY` (default true), `PI_CACHE_DEDUP_TOOLS`
  (default true), `PI_CACHE_ANCHOR`
  (default true), `PI_CACHE_RETENTION_OVERRIDE` (default off),
  `PI_CACHE_CANONICALIZE` (default true), `PI_CACHE_SHARED_KEY`
  (default off), `PI_CACHE_FORCE_WARM` (default off),
  `PI_CACHE_MISS_DIAGNOSIS` (default true), `PI_CACHE_ADVISORY`
  (default true), `PI_CACHE_CONTEXT_NOTICE` (default true),
  `PI_CACHE_COMPACTION_WARNING` (default true)
- `PI_CACHE_COMPACTION_WARN_PROBABILITY` (default 0.5),
  `PI_CACHE_COMPACTION_WARN_LEAD_TURNS` (default 2),
  `PI_CACHE_COMPACTION_WARN_MAX_HOLD_TURNS` (default 10; 0 disables
  agent-requested hold-off, one hold-off before each compaction)
- Removed: `PI_CACHE_PIN_SESSION` — pi 0.87 providers key affinity on
  content (prompt_cache_key / sticky-routing headers pi-ai already
  sends), so header injection was inert; OpenAI bucket sharing is the
  shared-cache-key transform's job now
- Removed: `PI_CACHE_SORT_TOOLS` — pi builds the tools array in a
  fixed per-session order, so sorting only re-canonicalized away from
  pi's own order; tool dedup stays
- `PI_CACHE_LEDGER` (default `~/.pi/agent/.pi-cache/ledger.jsonl` —
  hidden dot-dir, house-consistent convention), `PI_CACHE_LEDGER_MAX_ROWS`
  (default 20000; <= 0 keeps every row)

Durable per-session state also goes through `pi.appendEntry`
(`pi-cache-advisory`), the house-standard mechanism.

No first-run template file is written; the ledger directory is created
on demand as runtime data.

## Validation plan

Same-day paired A/B (controls provider-TTL drift): baseline passive
extension vs active, N >= 10 sessions x M >= 20 prompts, fixed workload
and models. Compare `cache_ratio`, `$` saved, `cacheWrite` churn, plus
non-regression signals (tool-call success, answer diff). pi-ai's `faux`
provider (simulated cache) gives offline harness tests.

## Fast compaction (cache-first) — SPEC

> **Reintroduced 2026-09-20** under new names after the 2026-09-18 removal,
> now as an *overall* override: `src/fastcompact.ts`
> (`FastCompactionController`, `FAST_SUMMARY_STUB`), plus the
> economics-and-degradation probabilistic `src/pressure.ts`. The retired compact store/legacy option
> names stay banned by `tests/oop_lint.py`.
>
> **2026-09-23 — digest extension**: the stub alone discards the
> dropped span's content entirely (and a second compaction drops the
> first stub with it, since the projected prior summary lies inside the
> new span). `src/digest.ts` (`SpanDigest`) appends a bounded
> deterministic extractive record after the stub and accumulates it
> across compactions via `previousSummary`; see the mechanism step 5
> above. Cache contract unchanged: the stub text and its position are
> untouched, the digest lives after it, and the shared head still never
> moves.

**Definition.** Fast "soft" compaction whose ONLY purposes are better cache
hits and fewer input tokens, re-armed whenever the live context grows back
to the threshold. Invariant, by the user's requirement: **soft compaction
must never touch already-soft-compacted segments — they are already cached;
touching them would invalidate their prefix.** The repeated cadence keeps
that invariant: every pass replaces ONLY the newest uncached delta (the span
pi's own cut marks for summarization) with the SAME byte-stable stub, so the
[stable head][stub] prefix never moves.

Consequences of the invariant:
- Stable prefix (system + tools) and every previously soft-compacted
  span stay byte-identical in every request, forever, and keep being
  billed at cached-read price.
- Only the **uncached delta tail** (turns written after the last soft
  compaction) is ever replaced.

**Cadence: `auto` (default) — repeated.** Providers cache on the exact
serialized prefix: Anthropic hashes the prefix up to the cache breakpoint
("the system computes the prefix hash at your breakpoint and checks for a
matching cache entry... walking backward one block at a time"); DeepSeek
matches *independent prefix units* only on an exact full match. So
rewriting an already-cached span resets the cache from there. The original
`once` cadence compacted exactly once and then latched, but that only
bounded the context once: as the session grew back, pi's own built-in
threshold/overflow compaction eventually fired — an LLM summarizer call and
a full-prefix re-write (cache nuked), repeating on every later crossing.
The repeated cadence re-arms at every crossing instead: trigger
(`agent_settled`, i.e. immediately after that turn's output) at each settle
where `getContextUsage().tokens` has reached `PI_CACHE_SOFT_MIN_TOKENS`
(default 20000 ≈ pi's `keepRecentTokens`) since the last compaction — the
first moment older turns would be swept into summarized history, so every
sweep lands *right before becoming history*. Each pass replaces the newest
uncached delta with the SAME stub at pi's own cut point; the
`[stable head][stub][recent window]` head is byte-identical across all
compactions and stays cache-warm, while input stays bounded near
2x `keepRecentTokens` forever. Natural hysteresis prevents churn: a
compaction drops live context far below the threshold, and the
min-delta-turns gate must elapse — so the trigger cannot loop within a turn and only re-fires after
real growth. (DeepSeek additionally persists *common prefixes* across
requests as their own cache prefix units, so the repeated-stub head is
exactly the shape that stays cached there.) `PI_CACHE_SOFT_COMPACT=off`
disables this feature.

**Mechanism (uses pi's extension-visible compaction machinery):**
1. On cadence (`agent_settled`, re-armed in mode `auto`), call
   `ctx.compact()`. agent_settled is the guaranteed-idle point right after
   a turn's output; no hidden continuation is injected — the next user
   message simply re-runs the agent on the compacted context.
2. Our `session_before_compact` handler returns a custom proposal ONLY
   when WE triggered it (built-in threshold/overflow compactions pass
   through untouched). The proposal is
   `{ summary: FAST_COMPACTION_STUB, firstKeptEntryId: <pi's own cut>,
   tokensBefore }` — a fixed, byte-stable stub in place of the uncached
   delta, with pi's recent window kept verbatim. No model call, no
   `messagesToSummarize` read-back; O(1). The stub is a byte constant
   (`FAST_COMPACTION_STUB`): changing it would shift every following byte
   and invalidate the cached prefix, so it is part of the cache contract.
   (The model-backed smart path behind `PI_CACHE_SOFT_FAST=0` was
   removed — it was never wired and had no surviving configuration.)

**Economics.** Without it, every long-context turn re-sends (and re-reads)
all history at read price (or full price where reads are unbilled); with a
single compaction, history is compressed once but then grows back toward
pi's own cold threshold compaction — an LLM summarizer call plus a
full-prefix re-write at full input price, repeating at every later
crossing. The repeated cadence compresses every crossing instead: the
dropped span was uncached anyway, the bounded `[stable head][stub][recent
window]` request is almost entirely cache reads (Anthropic 0.1x; DeepSeek
0.1x native), and the summarizer never runs. The one re-write cost per
pass: after a compaction the kept window's bytes sit at a new position, so
the next request re-writes them once (Anthropic's walk-back finds prior
writes up to the stub; DeepSeek's common-prefix persistence re-arms the
head unit); after that the window is warm again until the next crossing.
Web evidence (fetched 2026-09-18): Anthropic — "Because the hash is
cumulative, covering everything up to and including the breakpoint,
changing any block at or before the breakpoint produces a different hash
on the next request"; DeepSeek — "Each cached prefix is an independent,
complete unit. A subsequent request can only hit the cache if it fully
matches a cache prefix unit", plus "Common prefix detection persistence".
Full verbatim quotes and URLs:
`docs/research/internet-prompt-caching-2026-09-18.md`.

**Guardrails.** Same as auto-compact: fire at `agent_settled`, never
during streaming/overflow, opt-in env `PI_CACHE_SOFT_COMPACT` (`off` |
`auto` = repeated, default; legacy `once` accepted as an alias), min turns
since the last compaction `PI_CACHE_SOFT_MIN_DELTA_TURNS` (default 1),
re-arm token gate `PI_CACHE_SOFT_MIN_TOKENS` (default 20000 ≈ pi's
`keepRecentTokens`; legacy `PI_CACHE_ONCE_MIN_TOKENS` accepted), the
already-compacted-span invariant enforced via pi's cut. One platform constraint: pi's TUI renders its own compaction
indicator and summary row unconditionally (pi 0.85.1: `interactive-mode.js`
`compaction_start`/`compaction_end` handlers, no silent option in
`CompactionPreparation`/`SessionBeforeCompactResult`/`CompactionSettings`);
only the cost line is gated, by the `showCacheMissNotices` user setting
(default off). The extension therefore cannot hide those core rows.

**Telemetry visibility.** `session_compact` records entry id, tokens and
`fromExtension`; ledger rows already capture every request incl. the
summarizer; `/cache-stats` gains a `compactions: N` counter. Context-window
telemetry stays honest: `getContextUsage()` reflects the compacted context
per pi's
own gates.

## Non-goals

- No response/semantic caching (GPTCache et al. cache answers, not
  prefixes; complementary but out of scope).
- No core pi changes for the MVP; no provider-side KV control.
- No semantic rewriting without opt-in; byte-stability beats cleverness.

## Risks

- Semantic drift from system splitting -> A/B, defaults off.
- Provider variance (Bedrock vs OpenAI vs Anthropic payload semantics) ->
  gate every transform on model/queue compat flags.
- Min-size misses: prefixes below the provider minimum never cache; do not
  pad (providers say padding is wasted write spend).
- Sticky-routing breakage from opening-message edits -> treat the first
  system + first user message as frozen content.

## Calibrating the degradation onset

The band's 32 768/131 072 absolute ends come from the literature cited above
(RULER, NoLiMa, Databricks): the length at which most models lose their
short-context quality, and the largest length those evaluations reach. The
1/8 fraction is 131 072 / 1 048 576, the 128K point of the 1M-window reports,
and 32 768 / 262 144, which keeps every window up to 256Ki on the absolute
onset. The 1/2 plateau is a policy default, not a measurement. The band's
height (0.5), the active-age half-life (60 min) and the fractional
`start`/`full`/`gamma` are policy defaults with no measurement behind them,
and none of the cited work measures wall-clock age at all. `bench/calibration/` is the measurement: for one pinned
configuration it runs every task twice from the same repository state, once
with the whole history and once with the span pi-cache would drop replaced by
the digest `SpanDigest` produces for it, both legs sharing the continuation
prompt, the output limit and the grading. Two contrasts come out of it:

    delta(L) = digest success(L) - full success(L)
    B(L)     = full success(32k) - full success(L)

A quality-driven trigger needs both halves - material loss in the full leg
and a digest leg that is not worse - and the classifier answers `safe`,
`harmful`, `trigger` or `inconclusive` per length, with a five-point
non-inferiority margin, exact binomial intervals and a familywise split over
the nine contrasts, with no interim look. It never extrapolates past the
largest tested length and never fits a curve through the points.

Pilot, 2026-10-31: `deepseek-v4.1-flash` through an OpenAI-compatible router
with all cost rates zero and a 1 048 576 advertised window; four fixtures x
two repeats x five lengths x two legs = 80 continuations, no transport
failures, five cells unusable because the completion came back empty (a
budget spent on reasoning, nothing to grade) and 8.8% of cells stopped at the
output limit. The stored profile carries the model, endpoint, seed, repeats,
the token estimator, the request limits and both margins; the router's price
list and window were set for the run and are not part of the artifact.

| length  | pairs | full  | digest | delta  | class        |
|---------|-------|-------|--------|--------|--------------|
| 32 000  | 7     | 1.000 | 0.500  | -0.571 | inconclusive |
| 64 000  | 6     | 0.875 | 0.667  | -0.333 | inconclusive |
| 100 000 | 8     | 1.000 | 0.375  | -0.625 | inconclusive |
| 128 000 | 8     | 1.000 | 0.500  | -0.500 | inconclusive |
| 200 000 | 6     | 1.000 | 0.429  | -0.667 | inconclusive |

What the pilot establishes and what it does not. No material full-history loss
was established between 32k and 200k in this underpowered pilot, so no
quality-driven trigger was found at any tested length. That does not
contradict the floor: eight pairs per length cannot resolve a five-point
margin, as the power note below says, and the floor's anchors come from the
literature rather than from this pilot. The floor's height and the half-life
remain unvalidated defaults. The digest leg - the closed-book ablation, without the
transcript pointer the fast path writes - trails by 33 to 67 points, and the
trail is not spread evenly: on the two fixtures whose target source exists
only in the dropped span it passed 2 of 20 usable continuations against 20 of
20 for the full leg, while on the two fixtures whose source survives in the
kept tail it passed 16 of 17 against 17 of 18, indistinguishable at this size.
That points at what extraction keeps rather than at context length; a pilot
this size cannot establish the absence of a length effect.

The classification is conditional on these four fixtures and on independent
continuation draws from them. A repeat is a second draw from the same task,
not a second task, so the intervals say nothing about the spread of coding
tasks at large and a repetition count cannot stand in for one. Dropping
unusable cells leaves complete-case rates: they describe the cells that had an
answer to grade, and nothing here rules out the output budget selecting which
cells those are, which is why the unusable share is printed beside the rates.

The power is the honest limit of the pilot. Eight pairs per length cannot
resolve a five-point margin in either direction: with two exact intervals
combined, not even 0 of 8 against 8 of 8 reaches an answer, an answer first
appears at nine pairs and a trigger at eleven. "Inconclusive" at every length
is therefore a property of this design, not a finding about the model, and the
confirmation run needs on the order of a hundred independent tasks - which
this change deliberately does not attempt.

Prefix reuse is visible in the same records - the router reported between 0
and 199 168 cached input tokens on the full-leg requests - but it is provider
cache accounting, not a measure of pi-cache, so it is recorded and not
interpreted.
