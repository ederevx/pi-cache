/**
 * pi-cache — options loader and tunables.
 *
 * One responsibility: turn the declared piCache settings into the option
 * object the controllers consume, and supply the deployment inputs that are
 * not settings (paths and the protocol TTL table). Defaults, environment
 * precedence and units live in settings-declaration.json; nothing here
 * repeats a default.
 */

import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { CacheSettings } from "./settings.ts";
import type { TtlProfile } from "./model-ttl.ts";

/** Runtime data directory for pi-cache's ledger, backups, and parameter cache. */
const LEDGER_DIR_NAME = ".pi-cache";
const LEDGER_DEFAULT = join(getAgentDir(), LEDGER_DIR_NAME, "ledger.jsonl");
const BACKUP_DEFAULT = join(getAgentDir(), LEDGER_DIR_NAME, "backups");
/** Default model-list endpoint (OpenRouter publishes its pricing there). */
const DEFAULT_MODEL_PARAMS_URL = "https://openrouter.ai/api/v1/models";

export interface PiCacheOptions {
  /** Whether telemetry is recorded at all. */
  telemetry: boolean;
  /** Exact-schema tool dedup. */
  dedupTools: boolean;
  /** Pin a fourth Anthropic breakpoint on stable mid-history. */
  anchor: boolean;
  /** Rewrite cache markers to the long retention tier per request. */
  retentionOverride: boolean;
  /** Canonicalize skill/project listings in the system prompt. */
  canonicalize: boolean;
  /** Derive the chat-completions prompt_cache_key from the prefix head. */
  sharedKey: boolean;
  /** Force pi's cache-warming decision to "warm". */
  forceWarm: boolean;
  /** Render the miss taxonomy in /cache-stats. */
  missDiagnosis: boolean;
  /** Log compaction advisories (observational only). */
  advisory: boolean;
  /** Tell the model its actual context usage after each response. */
  contextNotice: boolean;
  /** Absolute path of the usage ledger (baseline header plus row window). */
  ledgerPath: string;
  /** Retained ledger rows before the oldest are folded into the lifetime
   *  baseline (0 = unbounded). */
  ledgerMaxRows: number;
  /** Directory for pre-retention ledger backups. */
  backupDir: string;
  /** Newest ledger backups retained (ring). */
  backupKeep: number;
  /** Ledger backup TTL in seconds (0 = no TTL). */
  backupTtlSeconds: number;
  /** Total ledger backup size cap in MiB (0 = no cap). */
  backupMaxMb: number;
  /** Cache-aware automatic compaction. */
  autoCompact: boolean;
  /** Fire the TTL-expiry compaction while pi is idle. */
  idleTrigger: boolean;
  /** Defer a cold prompt to compact before the turn starts. */
  beforeTurn: boolean;
  /** Allow a mid-run compaction when pressure is saturated and the window
   *  is at least the configured percent full. */
  midterm: boolean;
  /** Minimum seconds between automatic compactions. */
  cooldownSeconds: number;
  /** Coldness at/below which a non-churned cache is warm (0..1). */
  pressureColdFloor: number;
  /** Fallback provider cache lifetime (s) when the model declares none. */
  cacheTtlSeconds: number;
  /** Absolute path of the last-good model-parameter snapshot. */
  modelParamsPath: string;
  /** Model-list endpoint the parameters are pulled from (an empty value
   *  disables fetched parameters, leaving pi's own rates authoritative). */
  modelParamsUrl: string;
  /** In-memory freshness bound before a background re-pull (seconds). */
  modelParamsMaxAgeSeconds: number;
  /** Minimum gap between failed re-pull attempts (seconds). */
  modelParamsRetrySeconds: number;
  /** Model-list fetch abort timeout (seconds; fetch converts to ms). */
  modelParamsTimeoutSeconds: number;
  /** Maximum valid model entries loaded from the persisted snapshot. */
  modelParamsMaxModels: number;
  /** Provider cache-lifetime profiles, first matching substring wins. */
  cacheTtlProfiles: readonly TtlProfile[];
  /** True when `PI_CACHE_RETENTION=long` selects the long cache tier. */
  cacheRetentionLong: boolean;
  /** Fast cache-aware compaction override. */
  fastCompaction: boolean;
  /** Separate fast branch-summary override. */
  fastBranchSummary: boolean;
  /** Append a deterministic dropped-span digest after the fast stub. */
  fastDigest: boolean;
  /** Fast-compaction kept-window cap as a multiple of pi's keep-recent
   *  budget; a lone oversized recent entry otherwise survives every
   *  compaction and overflows the provider context. */
  fastKeepRatio: number;
  /** Probabilistic compaction-pressure model tunables. */
  pressureContinuation: number;
  pressureMaxRequests: number;
  pressureKeepFraction: number;
  pressureSummaryCost: number;
  /** Minimum live context tokens before economics pressure may fire. */
  pressureMinTokens: number;
  pressureDegradeStart: number;
  pressureDegradeFull: number;
  pressureDegradeGamma: number;
  /** Live-token onset of the research band's absolute end (<=0 off). */
  pressureDegradeFloorStartTokens: number;
  /** Live-token plateau of the research band's absolute end. */
  pressureDegradeFloorFullTokens: number;
  /** Window fraction the band starts at when that is later. */
  pressureDegradeFloorStartFraction: number;
  /** Window fraction the band plateaus at when that is later. */
  pressureDegradeFloorFullFraction: number;
  /** The band's plateau height in [0,1]. */
  pressureDegradeFloor: number;
  /** Active-age half-life (seconds) for windows too large to trust (<=0 off). */
  pressureDegradeHalfLifeSeconds: number;
  /** Most active time (seconds) a single entry gap may claim. */
  pressureDegradeAgeGapSeconds: number;
  /** Window occupancy percent the midterm gate also requires. */
  midtermMinPercent: number;
  /** Warn the agent before automatic compaction and hold it until acknowledged. */
  compactionWarning: boolean;
  /** Draw-free probability at which the warning is raised (0..1). */
  compactionWarnProbability: number;
  /** Full turns after the acknowledging turn before an in-run compaction. */
  compactionWarnLeadTurns: number;
  /** Most whole turns one answer may hold the warned compaction off (0 off). */
  compactionWarnMaxHoldTurns: number;
}

export class OptionsLoader {
  /**
   * Default cache-lifetime profiles, first matching substring of
   * `${provider} ${modelId}` wins. Values are the documented provider
   * lifetimes (see docs/research/internet-prompt-caching-2026-09-18.md):
   * Anthropic/OpenAI/Kimi/Gemini are published; DeepSeek and GLM publish
   * none, so their values are empirical.
   */
  private static readonly DEFAULT_TTL_PROFILES: readonly TtlProfile[] = [
    { matches: ["anthropic"], short: 300, long: 3600 },
    { matches: ["openai", "azure"], short: 1800, long: 1800 },
    { matches: ["moonshot", "kimi", "qwen", "alibaba"], short: 300, long: 3600 },
    { matches: ["deepseek"], short: 1800, long: 1800 },
    { matches: ["z-ai", "glm"], short: 120, long: 120 },
    { matches: ["google", "gemini"], short: 300, long: 3600 },
  ];

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly settings: CacheSettings = new CacheSettings(),
  ) {}

  /** Resolve tunables: every declared row reads env, then stored, then its
   *  default; paths and the protocol TTL table are deployment inputs. */
  load(): PiCacheOptions {
    const flag = (id: string): boolean => this.settings.flag(id);
    const number = (id: string): number => this.settings.number(id);
    return {
      telemetry: flag("telemetry"),
      dedupTools: flag("dedupTools"),
      anchor: flag("anchor"),
      retentionOverride: flag("retentionOverride"),
      canonicalize: flag("canonicalize"),
      sharedKey: flag("sharedKey"),
      forceWarm: flag("forceWarm"),
      missDiagnosis: flag("missDiagnosis"),
      advisory: flag("advisory"),
      contextNotice: flag("contextNotice"),
      ledgerPath: this.env["PI_CACHE_LEDGER"] || LEDGER_DEFAULT,
      ledgerMaxRows: number("ledgerMaxRows"),
      backupDir: this.env["PI_CACHE_BACKUP_DIR"] || BACKUP_DEFAULT,
      backupKeep: number("backupKeep"),
      backupTtlSeconds: number("backupTtlSeconds"),
      backupMaxMb: number("backupMaxMb"),
      autoCompact: flag("autoCompact"),
      idleTrigger: flag("idleTrigger"),
      beforeTurn: flag("beforeTurn"),
      midterm: flag("midterm"),
      cooldownSeconds: number("cooldownSeconds"),
      pressureColdFloor: number("pressureColdFloor"),
      cacheTtlSeconds: number("cacheTtlSeconds"),
      modelParamsPath: this.modelParamsPath(),
      modelParamsUrl: (this.env["PI_CACHE_MODEL_PARAMS_URL"] ?? DEFAULT_MODEL_PARAMS_URL).trim(),
      modelParamsMaxAgeSeconds: number("modelParamsMaxAgeSeconds"),
      modelParamsRetrySeconds: number("modelParamsRetrySeconds"),
      modelParamsTimeoutSeconds: number("modelParamsTimeoutSeconds"),
      modelParamsMaxModels: number("modelParamsMaxModels"),
      cacheTtlProfiles: this.ttlProfiles(),
      // pi-ai owns this variable and reads exactly "long"; pi-cache only
      // mirrors that tier for its own budget, so it is not a settings row.
      cacheRetentionLong: this.env["PI_CACHE_RETENTION"] === "long",
      fastCompaction: flag("fastCompaction"),
      fastBranchSummary: flag("fastBranchSummary"),
      fastDigest: flag("fastDigest"),
      fastKeepRatio: number("fastKeepRatio"),
      pressureContinuation: number("pressureContinuation"),
      pressureMaxRequests: number("pressureMaxRequests"),
      pressureKeepFraction: number("pressureKeepFraction"),
      pressureSummaryCost: number("pressureSummaryCost"),
      pressureMinTokens: number("pressureMinTokens"),
      pressureDegradeStart: number("pressureDegradeStart"),
      pressureDegradeFull: number("pressureDegradeFull"),
      pressureDegradeGamma: number("pressureDegradeGamma"),
      pressureDegradeFloorStartTokens: number("pressureDegradeFloorStartTokens"),
      pressureDegradeFloorFullTokens: number("pressureDegradeFloorFullTokens"),
      pressureDegradeFloorStartFraction: number("pressureDegradeFloorStartFraction"),
      pressureDegradeFloorFullFraction: number("pressureDegradeFloorFullFraction"),
      pressureDegradeFloor: number("pressureDegradeFloor"),
      pressureDegradeHalfLifeSeconds: number("pressureDegradeHalfLifeSeconds"),
      pressureDegradeAgeGapSeconds: number("pressureDegradeAgeGapSeconds"),
      midtermMinPercent: number("midtermMinPercent"),
      compactionWarning: flag("compactionWarning"),
      compactionWarnProbability: number("compactionWarnProbability"),
      compactionWarnLeadTurns: number("compactionWarnLeadTurns"),
      compactionWarnMaxHoldTurns: number("compactionWarnMaxHoldTurns"),
    };
  }

  /**
   * Provider cache-lifetime profiles: PI_CACHE_TTL_PROFILES replaces the
   * default table whole (unset keeps it, an empty value disables the table so
   * only pi's `promptCache` tier and PI_CACHE_TTL_SECONDS remain, a malformed
   * entry keeps the default table). Grammar: `match[,match...]=short[,long]`
   * entries separated by `;`; an omitted long lifetime reuses the short one.
   * This is a protocol table, not a settings row.
   */
  private ttlProfiles(): readonly TtlProfile[] {
    const raw = this.env["PI_CACHE_TTL_PROFILES"];
    if (raw === undefined) return OptionsLoader.DEFAULT_TTL_PROFILES;
    if (raw.trim() === "") return [];
    return OptionsLoader.parseTtlProfiles(raw) ?? OptionsLoader.DEFAULT_TTL_PROFILES;
  }

  /** One profile table from its serialized form; undefined when malformed. */
  private static parseTtlProfiles(raw: string): TtlProfile[] | undefined {
    const profiles: TtlProfile[] = [];
    for (const entry of raw.split(";")) {
      const parts = entry.split("=");
      if (parts.length !== 2) return undefined;
      const matches = parts[0].split(",").map((token) => token.trim().toLowerCase());
      if (matches.some((token) => token === "")) return undefined;
      const lifetimes = parts[1].split(",").map((value) => Number(value.trim()));
      if (lifetimes.length < 1 || lifetimes.length > 2) return undefined;
      if (lifetimes.some((seconds) => !Number.isFinite(seconds) || seconds <= 0)) return undefined;
      profiles.push({ matches, short: lifetimes[0], long: lifetimes[1] ?? lifetimes[0] });
    }
    return profiles;
  }

  /** The last-good model-parameter snapshot path (env override for tests);
   *  defaults beside the ledger so all pi-cache state stays together. */
  private modelParamsPath(): string {
    const override = this.env["PI_CACHE_MODEL_PARAMS"];
    if (override) return override;
    const ledger = this.env["PI_CACHE_LEDGER"] || LEDGER_DEFAULT;
    return join(dirname(ledger), "model-params.json");
  }
}
