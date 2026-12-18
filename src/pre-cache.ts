/**
 * pi-cache — `pre_cache` onboarding tool.
 *
 * One responsibility: register the single `pre_cache` catalog tool and
 * hold the per-session first-call gate over pi-cache's own model-callable
 * tools. Tool rows use pi's native collapsed rendering, so the extension
 * blends in; Ctrl+O expands. The catalog is the only
 * model-facing summary of pi-cache; feature and tool lists live here
 * rather than in prompt snippets or long tool descriptions. The gate lists
 * the tools the extension owns (today `cache_compact`) and the tools the
 * catalog lists without gating (`cache_compaction_ack`); when both lists are
 * empty the gate stays open and the catalog says so plainly.
 */

import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export class PreCacheTool {
  private acknowledged = false;
  private readonly ownTools: ReadonlySet<string>;
  private readonly ungatedTools: readonly string[];
  private readonly features: readonly string[];
  private readonly conventions: readonly string[];

  constructor(ownTools: readonly string[] = [], ungatedTools: readonly string[] = []) {
    this.ownTools = new Set(ownTools);
    this.ungatedTools = ungatedTools;
    this.features = [
      "Cache telemetry: per-turn usage rows with TTL, warm state, and tiers.",
      "Prefix normalization: exact-schema tool dedup and volatile-field removal.",
      "Prefix stability: head-churn tracking and a shared OpenAI cache key.",
      "Fast compaction: a byte-stable stub for every reason, an optional " +
        "dropped-span digest, and a branch summary.",
      "Warming: retention-aware refresh scheduling and a gated force-warm policy.",
      "Explicit compaction: the cache_compact tool queues one agent-requested " +
        "compaction at the next settled boundary.",
      "Compaction warning: before an automatic compaction the agent is warned and " +
        "must call cache_compaction_ack before other tools run.",
      "Settings: PI_CACHE_* env vars plus the owned settings JSON.",
    ];
    this.conventions = [
      "pi-cache's only model-callable operations are its listed tools; every " +
        "other feature acts through lifecycle hooks.",
      "cache_compact queues a compaction at the next settled boundary; it never " +
        "aborts the live run, and one call per run is enough.",
      "After a [pi-cache] Compaction warning call cache_compaction_ack first (no " +
        "pre_cache needed): without holdTurns it acknowledges and you use the next " +
        "turns to save what you still need; with holdTurns, allowed once before " +
        "each compaction, it holds automatic compaction off for that many whole " +
        "turns and the returning warning must then be acknowledged. Other tool " +
        "calls are blocked until you answer.",
      "Read live state with /cache-stats and change options with " +
        "/cache-settings; do not edit the owned settings JSON mid-session.",
      "Fast compaction replaces pi's summarizer for every compaction " +
        "reason unless disabled in /cache-settings.",
    ];
  }

  /** Register the tool and the first-call gate. */
  register(pi: ExtensionAPI): void {
    pi.registerTool({
      name: "pre_cache",
      label: "pre_cache",
      description:
        "Call this once before using any pi-cache tool in a session. " +
        "Returns the pi-cache tool catalog, conventions, and feature summary.",
      parameters: Type.Object({}),
      annotations: { readOnlyHint: true },
      execute: async () => {
        this.acknowledged = true;
        return {
          content: [{ type: "text", text: this.catalog() }],
          details: {
            tools: [...this.ownTools, ...this.ungatedTools],
            conventions: this.conventions,
            features: this.features,
          },
        };
      },
    });

    pi.on("session_start", async () => {
      this.acknowledged = false;
    });

    pi.on("tool_call", async (event) => {
      const name = String(event.toolName ?? "");
      if (name === "pre_cache") {
        this.acknowledged = true;
        return;
      }
      if (this.acknowledged || !this.owns(name)) return;
      return {
        block: true,
        reason:
          "Call pre_cache first: it returns the pi-cache tool catalog and " +
          "conventions. Then retry this call.",
      };
    });
  }

  /** The model-facing catalog: tools, then conventions, then features. */
  catalog(): string {
    return [
      "pi-cache catalog",
      "",
      ...this.toolSection(),
      "",
      "Conventions:",
      ...this.conventions.map((line) => `- ${line}`),
      "",
      "Features:",
      ...this.features.map((line) => `- ${line}`),
    ].join("\n");
  }

  /** The tool block: owned tools plus the two user commands. */
  private toolSection(): string[] {
    const commands = [
      "  /cache-stats     global + session cache stats with live pressure",
      "  /cache-settings  edit every pi-cache option (restore/reset)",
    ];
    if (this.ownTools.size === 0 && this.ungatedTools.length === 0) {
      return [
        "Model-callable tools: none — pi-cache is hook-driven and registers",
        "no tools. Two user commands are available:",
        ...commands,
      ];
    }
    return [
      "Model-callable tools (call pre_cache once before any gated one):",
      ...[...this.ownTools].map((name) => `  ${name}`),
      ...this.ungatedTools.map((name) => `  ${name}  (no pre_cache needed)`),
      "",
      "User commands:",
      ...commands,
    ];
  }

  /** True only for pi-cache's own model-callable tools. */
  private owns(name: string): boolean {
    return this.ownTools.has(name);
  }
}
