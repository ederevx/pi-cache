/**
 * pi-cache — pi extension entry point.
 *
 * Wire-only module, matching the house-pattern entry-point shape:
 * construct collaborators, register hooks and the command, and nothing
 * else. All logic lives in single-responsibility classes owned here; no
 * module-global mutable state.
 *
 * Hooks:
 *   session_start            — adopt the session id for session stats
 *   message_end              — record assistant usage in the ledger
 *   before_provider_request — request-prefix pipeline: tools sort/dedup,
 *                             mid-history Anthropic breakpoint anchor,
 *                             per-request long-retention rewrite,
 *                             system-listing canonicalization, and
 *                             shared OpenAI prompt_cache_key derivation
 *   turn_end                 — reconcile landed warm refreshes + turn
 *                              bookkeeping for auto-compaction, propose a
 *                              gated midterm compaction draft that lets pi
 *                              compact in-run and continue (fast compaction),
 *                              raise the compaction warning, and add the
 *                              context notice
 *   tool_call                — compaction-warning gate (blocks tools until
 *                              the agent acknowledges the warning)
 *   cache_warming_decision   — observe pi's warm intent, reconcile the
 *                              persisted cache_warm entries, and apply the
 *                              forced-warm policy when enabled
 *   agent_settled            — cache-aware auto-compaction: a compaction
 *                              pressure draw blending context degradation
 *                              with expected-cost cache economics (with the
 *                              warning on, compact a seen or acknowledged
 *                              imminent window instead of drawing)
 *   session_before_compact   — warm-cache advisory (observational) then,
 *                              when fast compaction is on, the cache-aware
 *                              override that replaces pi's summarizer for
 *                              EVERY compaction reason ("overall"), with
 *                              a deterministic digest of the dropped span
 *                              appended after the stub (PI_CACHE_FAST_DIGEST;
 *                              huge spans fall back to pi's summarizer)
 *   session_compact          — autocompaction accounting (all sources) +
 *                              telemetry
 *   session_compact_failed   — failure advisory
 *   session_before_tree      — fast cache-aware branch-summary override
 *   session_tree             — branch-summary telemetry
 *   session_shutdown         — flush appends, then bound the ledger
 *
 * Tools:
 *   pre_cache                — onboarding catalog; the first-call gate over
 *                              pi-cache's own tools and the
 *                              collapsed-by-default tool display
 *   cache_compact            — agent-requested compaction: read the
 *                              draw-free cache state and queue one explicit
 *                              compaction at the next settled boundary
 *   cache_compaction_ack     — acknowledge a compaction warning or hold it
 *                              off for whole turns (no pre_cache call needed)
 *
 * Commands:
 *   /cache-stats             — global + session cache stats, live pressure,
 *                              churn, compactions
 *   /cache-settings          — two-column switch/option editor
 *
 * Config: PI_CACHE_* environment variables and the piCache section of pi's
 * settings.json (toggled by /cache-settings); durable telemetry goes to the
 * `.pi-cache/` dot-dir (see constants.ts).
 */

import { OptionsLoader } from "./constants.ts";
import { PreCacheTool } from "./pre-cache.ts";
import { CacheCompactTool } from "./cache-compact.ts";
import { CacheStateReader } from "./cache-state.ts";
import { CompactionWarning } from "./compaction-warning.ts";
import { ContextNotice, type ContextNoticeEntry } from "./context-notice.ts";
import { CacheLedger } from "./ledger.ts";
import { RowExtrasBuilder } from "./row-extras.ts";
import { FileRecordSink } from "./sink.ts";
import { BackupStore } from "./backup-store.ts";
import { TempSweeper } from "./temp-sweep.ts";
import { PrefixNormalizer } from "./normalizer.ts";
import { CompactionAdvisor } from "./compaction.ts";
import { BreakpointAnchor } from "./breakpoint-anchor.ts";
import { RetentionRewriter } from "./retention.ts";
import { SystemCanonicalizer } from "./canonicalizer.ts";
import { CacheKeySharer } from "./cache-key.ts";
import { WarmingPolicy } from "./warming-policy.ts";
import { WarmingSchedule } from "./warming-schedule.ts";
import { MissClassifier } from "./miss-classifier.ts";
import { AutocompactController } from "./autocompact.ts";
import { CompactionPressure } from "./pressure.ts";
import { CacheEconomics } from "./economics.ts";
import { ContextDegradation } from "./context-degradation.ts";
import { FastCompactionController } from "./fastcompact.ts";
import { MidtermCompactor } from "./midterm.ts";
import { SessionSignals, type SessionContextView } from "./signals.ts";
import { OpenRouterModelParams } from "./model-params.ts";
import { ParamsStore } from "./params-store.ts";
import { ModelTtl } from "./model-ttl.ts";
import { CompactionGate } from "./compaction-gate.ts";
import { CompactionRequest } from "./compaction-request.ts";
import { CompactionTrigger } from "./compaction-trigger.ts";
import { IdleTrigger } from "./idle-trigger.ts";
import { BeforeTurnTrigger } from "./before-turn-trigger.ts";
import { WarmingObserver } from "./warming-observer.ts";
import { CacheSettings } from "./settings.ts";
import { CacheStatsPresenter } from "./stats.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dirname } from "node:path";

export default function piCacheExtension(pi: ExtensionAPI): void {
  const loader = new OptionsLoader();
  const opts = loader.load();
  // Onboarding: one `pre_cache` catalog call gates pi-cache's own
  // model-callable tools and makes every tool row collapse by default
  // (Ctrl+O expands). The gate lists cache_compact; cache_compaction_ack is
  // listed but ungated so an imminent-compaction warning can be acknowledged
  // before pre_cache was called.
  const preCache = new PreCacheTool(["cache_compact"], [CompactionWarning.TOOL]);
  // Sweep stale atomic-write temp files before the ledger/settings/params
  // are read. Any of the three files may live outside the default dir
  // (PI_CACHE_SETTINGS / PI_CACHE_MODEL_PARAMS / PI_CACHE_LEDGER), so each
  // directory is swept; sweeping one dir twice is a harmless no-op.
  const sweeper = new TempSweeper();
  sweeper.sweep(dirname(opts.ledgerPath));
  sweeper.sweep(dirname(opts.modelParamsPath));
  // Pre-retention backups, bounded by their own ring/TTL/size GC.
  const backups = new BackupStore(opts.backupDir, {
    keep: opts.backupKeep,
    ttlMs: opts.backupTtlSeconds * 1000,
    maxBytes: opts.backupMaxMb * 1024 * 1024,
  });
  backups.prune();
  const ledger = new CacheLedger(
    new FileRecordSink(opts.ledgerPath, backups),
    opts.telemetry,
    opts.ledgerMaxRows,
  );
  const normalizer = new PrefixNormalizer({
    dedupTools: opts.dedupTools,
  });
  const advisor = new CompactionAdvisor({ enabled: opts.advisory });
  const contextNotice = new ContextNotice(opts.contextNotice);
  const anchor = new BreakpointAnchor();
  const retention = new RetentionRewriter(opts.retentionOverride);
  const canonicalizer = new SystemCanonicalizer(opts.canonicalize);
  const cacheKey = new CacheKeySharer(opts.sharedKey);
  const warmingPolicy = new WarmingPolicy(opts.forceWarm, {
    hasPromptEvidence: () => ledger.lastUsage() !== undefined,
  });
  const economics = new CacheEconomics({
    continuationProbability: opts.pressureContinuation,
    maxRequests: opts.pressureMaxRequests,
    keepFraction: opts.pressureKeepFraction,
  });
  const pressure = new CompactionPressure({
    economics,
    degradation: new ContextDegradation({
      start: opts.pressureDegradeStart,
      full: opts.pressureDegradeFull,
      gamma: opts.pressureDegradeGamma,
      floorStartTokens: opts.pressureDegradeFloorStartTokens,
      floorFullTokens: opts.pressureDegradeFloorFullTokens,
      floorStartFraction: opts.pressureDegradeFloorStartFraction,
      floorFullFraction: opts.pressureDegradeFloorFullFraction,
      floor: opts.pressureDegradeFloor,
      halfLifeMs: opts.pressureDegradeHalfLifeSeconds * 1000,
    }),
  });
  const fastcompact = new FastCompactionController({
    enabled: opts.fastCompaction,
    branchEnabled: opts.fastBranchSummary,
    digestEnabled: opts.fastDigest,
    keepRatio: opts.fastKeepRatio,
  });
  const midterm = new MidtermCompactor(fastcompact);
  const autocompact = new AutocompactController({
    enabled: opts.autoCompact,
    cooldownSeconds: opts.cooldownSeconds,
    coldFloor: opts.pressureColdFloor,
    cacheNeutral: opts.fastCompaction,
    summaryCost: opts.pressureSummaryCost,
    minTokens: opts.pressureMinTokens,
    midterm: opts.midterm,
    midtermMinPercent: opts.midtermMinPercent,
    pressure,
  });
  // Advance warning: an automatic compaction that follows agent work is
  // announced at a turn boundary and held until the agent acknowledges or
  // asks to hold it off for whole turns.
  const warning = new CompactionWarning({
    enabled: opts.compactionWarning,
    leadTurns: opts.compactionWarnLeadTurns,
    maxHoldTurns: opts.compactionWarnMaxHoldTurns,
    exemptTools: ["pre_cache", "cache_compact"],
    turn: () => autocompact.turnSequence,
  });
  const cacheSettings = new CacheSettings();
  const statsPresenter = new CacheStatsPresenter();
  // A flag edit reaches the controller that owns it as well as the store,
  // so the running session behaves as the next one will. Numeric options
  // without a live setter are saved for the next load.
  const applyLive = (id: string, on: boolean): boolean => {
    switch (id) {
      case "telemetry": ledger.setEnabled(on); return true;
      case "dedupTools": normalizer.setDedupTools(on); return true;
      case "anchor": anchor.setEnabled(on); return true;
      case "retentionOverride": retention.setEnabled(on); return true;
      case "canonicalize": canonicalizer.setEnabled(on); return true;
      case "sharedKey": cacheKey.setEnabled(on); return true;
      case "forceWarm": warmingPolicy.setEnabled(on); return true;
      case "missDiagnosis": cacheSettings.setMissDiagnosisEnabled(on); return true;
      case "advisory": advisor.setEnabled(on); return true;
      case "contextNotice": contextNotice.setEnabled(on); return true;
      case "compactionWarning": warning.setEnabled(on); return true;
      case "autoCompact":
        autocompact.setEnabled(on);
        if (!on) warning.reset();
        return true;
      case "midterm": autocompact.setMidtermEnabled(on); return true;
      case "fastCompaction":
        fastcompact.setEnabled(on);
        autocompact.setCacheNeutral(on);
        return true;
      case "fastDigest": fastcompact.setDigestEnabled(on); return true;
      case "fastBranchSummary": fastcompact.setBranchEnabled(on); return true;
    }
    return false;
  };
  // A restore from inside the dock clears the store, then re-reads every row
  // (pins included) into the controllers of the running session.
  const reapply = (): void => {
    for (const id of cacheSettings.ids()) {
      const value = cacheSettings.resolve(id);
      if (typeof value === "boolean") applyLive(id, value);
    }
  };
  cacheSettings.onRestore(reapply);

  const warming = new WarmingObserver({
    // Each newly confirmed warm refresh becomes a ledger row flagged
    // `warm` (turn-scoped accessors skip it; totals count it), making
    // idle-mode warming spend visible to /cache-stats.
    onConfirm: (entry) => {
      ledger.recordWarm(entry.usage, entry.model ?? "cache-warm");
    },
  });

  // Fresh model parameters: a live pull plus last-good disk fallback, so the
  // economics read rates follow the model in use rather than pi's possibly
  // stale catalog entry. Models served from another origin defer to pi's own
  // rates. The provider TTL resolver is the fallback the signals consult when
  // pi declares no `promptCache` tier.
  const modelParams = new OpenRouterModelParams({
    store: new ParamsStore(opts.modelParamsPath, opts.modelParamsMaxModels),
    url: opts.modelParamsUrl,
    maxAgeMs: opts.modelParamsMaxAgeSeconds * 1000,
    retryMs: opts.modelParamsRetrySeconds * 1000,
    timeoutMs: opts.modelParamsTimeoutSeconds * 1000, // AbortSignal.timeout takes ms.
  });
  const modelTtl = new ModelTtl(opts.cacheTtlProfiles);

  const signals = new SessionSignals(
    {
      cacheRetentionLong: opts.cacheRetentionLong,
      fallbackTtlSeconds: opts.cacheTtlSeconds,
      // The per-request retention rewrite wins over the static env mirror
      // so TTL-tier decisions follow the wire.
      retentionLongOf: () => retention.effectiveLong(),
      costRatesOf: (ctx, tokens) =>
        modelParams.appliesTo(ctx?.model?.baseUrl)
          ? modelParams.ratesFor(ctx?.model?.id ?? "", tokens)
          : undefined,
      fallbackTtlSecondsOf: (ctx) =>
        modelTtl.secondsFor(ctx?.model?.provider, ctx?.model?.id, retention.effectiveLong()),
      ageGapCapMs: opts.pressureDegradeAgeGapSeconds * 1000,
    },
    {
      lastUsage: () => ledger.lastUsage(),
      lastRequestUsage: () => ledger.lastRequestUsage(),
      msSinceLastTurn: () => ledger.msSinceLastTurn(),
      msSinceLastWarm: () => warming.msSinceLastWarm(),
      headChurn: () => normalizer.churn(),
    },
  );

  // Agent-requested compaction: the cache_compact tool reads the draw-free
  // cache state and queues one explicit compaction at the next settled
  // boundary. Both pi-cache tools register together so the pre_cache gate
  // covers them from the start.
  const cacheState = new CacheStateReader(ledger, autocompact, fastcompact, signals);
  const cacheCompact = new CacheCompactTool(cacheState);
  preCache.register(pi);
  cacheCompact.register(pi);
  warning.register(pi);

  // Warming schedule: mirrors pi's refresh margin from the effective tier
  // the last request actually ran on (per-request override aware).
  const warmingSchedule = new WarmingSchedule(signals, retention);

  // Per-row cache state for the ledger: the TTL views, the effective
  // tier, and the warm state at record time.
  const rowExtras = new RowExtrasBuilder(signals);

  // Miss taxonomy: /cache-stats diagnosis fed from the ledger's rows. Each
  // row carries the TTL recorded with its full model context, so the
  // classifier shares the idle ramp's lifetime; the model-id lookup is the
  // legacy-row fallback only.
  const missClassifier = new MissClassifier({
    ttlMsOf: (model: string) =>
      signals.cacheTtlMs({ model: { id: model } } as SessionContextView),
  });

  // Compaction is triggered from three points through one coordinator: the
  // settled run end, the TTL idle timer, and a cold before-turn prompt. The
  // gate sizes them to one per idle window; the request makes ctx.compact()
  // awaitable so the before-turn path can defer the prompt.
  const gate = new CompactionGate();
  const compactionRequest = new CompactionRequest(() => {
    try {
      pi.appendEntry("pi-cache-advisory", { message: "auto-compact failed" });
    } catch {
      /* an async compact callback must never break the process */
    }
  });
  const compactionTrigger = new CompactionTrigger<ExtensionContext>({
    shouldCompact: (ctx) =>
      autocompact.decide(
        ctx.getContextUsage?.(),
        signals.for(ctx as unknown as SessionContextView),
      ).shouldCompact,
    keyOf: (ctx) => `${signals.sessionIdOf(ctx)}:${autocompact.turnSequence}`,
    gate,
    request: compactionRequest,
  });
  const idleTrigger = new IdleTrigger<ExtensionContext>({
    isEnabled: () => autocompact.enabled && opts.idleTrigger,
    isIdle: (ctx) => ctx.isIdle?.() === true,
    idleMs: () => signals.msSinceCacheTouch(),
    ttlMs: (ctx) => signals.cacheTtlMs(ctx as unknown as SessionContextView),
    // Warm-vs-compact race: defer a fire while a warm decision is younger
    // than its refresh margin, so the refresh lands and resets the clock.
    msSinceWarmDecision: () => warming.msSinceDecision(),
    warmMarginMs: (ctx) =>
      warmingSchedule.refreshMarginMs(ctx as unknown as SessionContextView),
    compact: (ctx) => compactionTrigger.tryCompact(ctx),
  });
  const beforeTurn = new BeforeTurnTrigger<
    ExtensionContext,
    { streamingBehavior?: string; source?: string }
  >({
    isEnabled: () => autocompact.enabled && opts.beforeTurn,
    eligible: (event) => event?.streamingBehavior === undefined && event?.source !== "extension",
    // The trigger owns the single decision; this path only awaits it.
    compact: (ctx) => compactionTrigger.tryCompact(ctx),
    disarmIdle: () => idleTrigger.disarm(),
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      gate.reset();
      idleTrigger.disarm();
      warming.reconcile(ctx);
      ledger.useSession(signals.sessionIdOf(ctx));
      missClassifier.useSession(signals.sessionIdOf(ctx));
      cacheCompact.reset();
      contextNotice.reset();
      warning.reset();
      // Always attempt a fresh pull of the live model parameters; the
      // background refresh leaves last-good in place when the endpoint is
      // unreachable. Only models the configured list prices have fetched
      // rates.
      const model = (ctx as SessionContextView | undefined)?.model;
      if (modelParams.appliesTo(model?.baseUrl)) void modelParams.refresh();
      idleTrigger.arm(ctx);
    } catch {
      /* telemetry only */
    }
  });

  pi.on("message_end", async (event, ctx) => {
    try {
      const message = event.message;
      if (message?.role === "assistant") {
        const model = (ctx as SessionContextView | undefined)?.model?.id ?? "session";
        const row = ledger.record(
          message.usage,
          model,
          signals.sessionIdOf(ctx),
          rowExtras.build(ctx as SessionContextView | undefined),
        );
        if (row) missClassifier.feed(row);
      }
    } catch {
      /* never break the turn */
    }
  });

  pi.on("before_provider_request", async (event) => {
    // One coordinated prefix pipeline, each stage fail-open and in order:
    // tool transforms (may re-pin pi's trailing tool marker), then the
    // message-level anchor (spends the fourth breakpoint), then the
    // retention rewrite (upgrades every marker consistently), then
    // system-text canonicalization, then shared-key derivation. Any stage
    // that throws leaves the payload as earlier stages produced it.
    try {
      const payload = normalizer.normalize(event.payload);
      try {
        anchor.apply(payload);
      } catch {
        /* anchor is advisory to the prefix */
      }
      try {
        retention.apply(payload);
      } catch {
        /* retention is advisory to the prefix */
      }
      try {
        canonicalizer.apply(payload);
      } catch {
        /* canonicalization is advisory to the prefix */
      }
      try {
        cacheKey.apply(payload);
      } catch {
        /* cache-key sharing is advisory to the prefix */
      }
      return payload;
    } catch {
      return event.payload;
    }
  });


  pi.on("turn_end", async (event, ctx) => {
    let imminent = false;
    try {
      warming.reconcile(ctx);
      autocompact.noteTurn();
      const usage = ctx.getContextUsage?.();
      const live = signals.for(ctx as unknown as SessionContextView);
      // Warning first: the draw-free imminence decides whether the agent is
      // warned this boundary; with the warning on, the midterm compaction is
      // held until the agent acknowledged and the lead turns elapsed.
      imminent = warning.enabled &&
        autocompact.imminent(usage, live, opts.compactionWarnProbability);
      // Midterm trigger: a run still in progress may compact at a turn
      // boundary when the pressure is saturated and the window is at least
      // half full. With fast compaction it proposes a boundary draft, so pi
      // applies the compaction and continues the run instead of aborting it;
      // without fast compaction it keeps the old aborting request.
      if (
        autocompact.midtermEligible(usage, live) &&
        (!warning.enabled || warning.readyInRun())
      ) {
        contextNotice.reset();
        const draft = midterm.draft(ctx, usage?.tokens ?? undefined);
        if (!draft) {
          void compactionTrigger.tryCompact(ctx);
          return;
        }
        const key = `${signals.sessionIdOf(ctx)}:${autocompact.turnSequence}`;
        if (!gate.tryBegin(key)) return;
        gate.settle(key);
        autocompact.markCompacted();
        fastcompact.recordCompaction();
        warning.reset();
        // pi does not emit `session_compact` for boundary drafts, so record
        // the compaction telemetry here (the counters are updated above).
        try {
          pi.appendEntry("pi-cache-compaction", {
            keptEntryId: draft.firstKeptEntryId,
            tokensBefore: usage?.tokens ?? 0,
            fromExtension: true,
          });
        } catch {
          /* telemetry only */
        }
        // Boundary handlers replace pi's accumulated entries, so keep what
        // earlier handlers contributed and append the draft last: the
        // compaction becomes the newest on the leaf path and its kept range
        // (from firstKeptEntryId) still covers those entries. A turn with
        // tool results is mid-run: the compacted tail ends on a tool result,
        // so pi can run the next assistant request. A turn that ends the run
        // still commits the draft and leaves `continue` unset, so an earlier
        // handler's request stands.
        const entries = [...(event.entries ?? []), draft];
        return (event.toolResults?.length ?? 0) > 0
          ? { entries, continue: true }
          : { entries };
      }
    } catch {
      /* bookkeeping only */
    }
    // Tail entries: the context notice, then the compaction warning last so
    // it is the newest model-visible line. Each is fail-open on its own.
    const extra: ContextNoticeEntry[] = [];
    const stopReason = (event.message as { stopReason?: string } | undefined)?.stopReason;
    try {
      const entry = contextNotice.entryFor(ctx.getContextUsage?.(), stopReason);
      if (entry) extra.push(entry);
    } catch {
      /* the notice is advisory; never break the turn */
    }
    try {
      const entry = warning.raise(imminent, stopReason);
      if (entry) extra.push(entry);
    } catch {
      /* the warning is advisory; never break the turn */
    }
    if (extra.length > 0) return { entries: [...(event.entries ?? []), ...extra] };
  });

  pi.on("input", async (event, ctx) => {
    // Before-turn trigger: a cold, idle prompt is deferred by awaiting
    // compaction here; pi awaits input handlers before it builds the turn, so
    // the prompt then continues with the compacted context. Reconcile the
    // warm tail first so the decision sees a refresh that landed while idle.
    try {
      warming.reconcile(ctx);
      await beforeTurn.handle(event, ctx);
    } catch {
      /* fail-open: never block the prompt */
    }
  });

  pi.on("agent_start", async () => {
    // A run started: the idle timer is no longer relevant.
    idleTrigger.disarm();
  });

  pi.on("cache_warming_decision", async (event, ctx) => {
    // A warm refresh resets the provider cache TTL, so the idle trigger
    // must not compact a cache pi just kept alive. The decision is only
    // the intent; reconcile the persisted entries first so a refresh that
    // already landed wins, record pi's intent, then apply the forced-warm
    // policy when enabled (pi honors the last returned action).
    try {
      warming.reconcile(ctx);
      warming.noteDecision(event?.action);
      const action = warmingPolicy.decide(event);
      if ((action ?? event?.action) === "warm") {
        // A kept warm resets the provider TTL: re-arm the idle fire from
        // the newest touch so it lands near the refreshed expiry instead
        // of the pre-refresh clock, and the fire's margin+grace guard
        // defers past pi's due refresh. Idle only: a run disarms at
        // agent_start and its fire would decline anyway.
        if (ctx?.isIdle?.()) idleTrigger.arm(ctx);
      }
      if (action) return { action };
    } catch {
      /* observational only */
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    // Cache-aware auto-compaction (default on). agent_settled is the
    // guaranteed-idle point (no retry or output pending), so compact()
    // cannot abort live work here. The context gate blends the model
    // context degradation with expected-cost economics (a cold cache or an
    // amortized prefix rewrite), not a raw token-count ramp. Arm the TTL
    // timer so a session that then sits idle still compacts when the cache
    // expires.
    try {
      warming.reconcile(ctx);
      // A deliberate agent request runs before the automatic policy and
      // bypasses it, while still honoring the in-flight/window gate. One
      // request is taken per settlement; a duplicate call coalesced.
      const requested = cacheCompact.takeForSettlement();
      if (requested) {
        const completed = await compactionTrigger.tryCompact(ctx, { explicit: true });
        cacheCompact.finish(completed);
        idleTrigger.arm(ctx);
        return;
      }
      if (!autocompact.enabled) return;
      if (warning.enabled) {
        // A warned compaction is committed: once the warning was seen (or
        // acknowledged) the settled path compacts while imminence holds,
        // without a fresh draw; an unwarned or unseen window is held.
        if (
          warning.readyAtSettle() &&
          autocompact.imminent(
            ctx.getContextUsage?.(),
            signals.for(ctx as unknown as SessionContextView),
            opts.compactionWarnProbability,
          )
        ) {
          void compactionTrigger.tryCompact(ctx, { explicit: true });
        }
        idleTrigger.arm(ctx);
        return;
      }
      void compactionTrigger.tryCompact(ctx);
      idleTrigger.arm(ctx);
    } catch {
      /* automatic control must never break a turn */
    }
  });

  pi.on("session_before_compact", async (event, ctx) => {
    // One handler, explicit order: the observational warm-cache advisory runs
    // first and never returns, then the fast cache-aware override ("overall")
    // may replace pi's default LLM summarizer for EVERY reason
    // (manual/threshold/overflow) with the byte-stable stub at pi's own cut
    // point. Returning no compaction (disabled, malformed, or any error)
    // leaves pi's summarizer intact.
    try {
      const preparation = event?.preparation;
      if (preparation) {
        // The advisory measures the current session's cache, not the
        // lifetime ledger, so a past session's warm ratio cannot color it.
        const tip = advisor.suggest(
          ledger.sessionTotals(),
          preparation.messagesToSummarize.length,
          preparation.tokensBefore,
        );
        if (tip) pi.appendEntry("pi-cache-advisory", { message: tip });
      }
      const proposal = fastcompact.propose(
        preparation,
        ctx?.sessionManager?.getSessionFile?.(),
        ctx?.sessionManager?.buildSessionProjection?.()?.entries,
      );
      if (!proposal) return;
      return { compaction: proposal };
    } catch {
      /* fail-open: never wedge a compaction */
    }
  });

  pi.on("session_compact", async (event) => {
    try {
      // Autocompaction owns the completed-compaction accounting for EVERY
      // source (our ctx.compact, pi's threshold/overflow, the fast override),
      // so its cooldown and counter track reality.
      autocompact.markCompacted();
      contextNotice.reset();
      warning.reset();
      const fromExtension =
        event?.fromExtension === true || event?.compactionEntry?.fromHook === true;
      if (fromExtension) fastcompact.recordCompaction();
      if (event?.compactionEntry) {
        pi.appendEntry("pi-cache-compaction", {
          keptEntryId: event.compactionEntry.firstKeptEntryId,
          tokensBefore: event.compactionEntry.tokensBefore,
          fromExtension,
        });
      }
    } catch {
      /* telemetry only */
    }
  });

  pi.on("session_compact_failed", async (event) => {
    try {
      if (!event?.aborted && event?.errorMessage) {
        pi.appendEntry("pi-cache-advisory", {
          message: `compaction failed: ${event.errorMessage}`,
        });
      }
    } catch {
      /* telemetry only */
    }
  });

  pi.on("session_before_tree", async (event) => {
    // Fast branch-summary override: pi only uses an extension summary when
    // the user asked for one and there are entries to summarize, so the
    // controller mirrors those guards. Returning nothing leaves pi's
    // default branch summarizer intact (fail-open).
    try {
      const preparation = event?.preparation;
      const proposal = fastcompact.proposeBranch(
        preparation?.entriesToSummarize?.length ?? 0,
        preparation?.userWantsSummary === true,
      );
      if (!proposal) return;
      return { summary: { summary: proposal.summary } };
    } catch {
      /* never wedge a navigation */
    }
  });

  pi.on("session_tree", async (event) => {
    try {
      contextNotice.reset();
      warning.reset();
      if (event?.summaryEntry) {
        pi.appendEntry("pi-cache-tree", { fromExtension: event.fromExtension === true });
      }
    } catch {
      /* telemetry only */
    }
  });

  pi.on("session_shutdown", async () => {
    // Stop the idle timer first so it cannot fire into a torn-down session,
    // then flush queued appends and bound the ledger file.
    idleTrigger.disarm();
    try {
      await ledger.close();
    } catch {
      /* telemetry must never break shutdown */
    }
  });

  pi.registerCommand("cache-settings", {
    description: "Edit every pi-cache option in place",
    handler: async (args, ctx) => {
      try {
        // `/cache-settings restore` (alias `reset`) is the non-interactive
        // path; anything else opens (or prints) the switch view.
        const argument = typeof args === "string" ? args.trim().toLowerCase() : "";
        if (argument === "restore" || argument === "reset") {
          cacheSettings.restore((message, kind) => ctx.ui?.notify?.(message, kind));
          return;
        }
        await cacheSettings.present(ctx.ui, ctx.mode, (id, value) => {
          const result = cacheSettings.apply(id, value);
          if ("error" in result) {
            ctx.ui?.notify?.(`pi-cache: ${result.error}`, "error");
            return;
          }
          const on = value === "true";
          const live = (value === "true" || value === "false")
            && applyLive(id, on);
          ctx.ui?.notify?.(
            `pi-cache: ${result.label} ${value} ` +
            `(saved${live ? "" : "; applies on next load"})`, "info");
        });
      } catch (err) {
        console.error("pi-cache: could not render settings: " +
          (err instanceof Error ? err.message : String(err)));
      }
    },
  });

  pi.registerCommand("cache-stats", {
    description: "Show global and session cache stats with live pressure",
    handler: async (_args, ctx) => {
      const usage = ctx.getContextUsage?.();
      const liveSignals = signals.for(ctx as SessionContextView | undefined);
      // The preview reads the freshest request of any kind, exactly as the
      // trigger's own decision does (the trigger still gates on the last
      // real turn first), so the displayed pressure matches what would
      // fire rather than pinning to a stale turn's coldness after a warm
      // refresh.
      const livePressure = autocompact.currentPressure(usage, ledger.lastRequestUsage(), liveSignals);
      const text = statsPresenter.render({
        global: ledger.totals(),
        session: ledger.sessionTotals(),
        churn: normalizer.churn(),
        compactions: autocompact.stats().compactions,
        fastCompactions: fastcompact.stats().compactions,
        fastEnabled: fastcompact.enabled,
        branchEnabled: fastcompact.branchEnabled,
        pressure: livePressure
          ? { pressure: livePressure.pressure, probability: livePressure.probability }
          : undefined,
        misses: cacheSettings.missDiagnosisEnabled ? missClassifier.stats() : undefined,
      });
      // Command output is emitted through ctx (handler return values are
      // discarded by pi); toast in UI mode, fall back to stderr otherwise.
      try {
        ctx.ui?.notify?.(text, "info");
      } catch {
        console.error(text);
      }
    },
  });
}
