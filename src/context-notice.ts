/**
 * pi-cache — post-response context notice.
 *
 * One responsibility: after each assistant response, build one model-visible
 * line carrying pi's actual context usage and the reminder that pi-cache
 * handles context, skipping a line that would repeat the previous one. It
 * owns only the last-sent key; the caller resets it whenever the context is
 * rewritten (session start, compaction, tree navigation).
 */

import type { ContextUsageLike } from "./autocompact.ts";
import { CacheStateReader } from "./cache-state.ts";
import { FeatureSwitch } from "./feature-switch.ts";

export interface ContextNoticeEntry {
  type: "custom_message";
  customType: string;
  content: string;
  display: boolean;
}

export class ContextNotice {
  static readonly CUSTOM_TYPE = "pi-cache-context";
  private static readonly REMINDER =
    "Context is handled automatically by pi-cache (prompt caching and compaction); " +
    "do not estimate usage or cut work short over it.";
  private static readonly SKIPPED_STOPS = new Set(["aborted", "error"]);

  private readonly toggle: FeatureSwitch;
  private lastKey: string | undefined;

  constructor(enabled: boolean) {
    this.toggle = new FeatureSwitch(enabled);
  }

  get enabled(): boolean {
    return this.toggle.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.toggle.set(enabled);
    this.reset();
  }

  /** Forget the last line so the next response always reports. */
  reset(): void {
    this.lastKey = undefined;
  }

  /** The entry for this response, or undefined when disabled, aborted,
   *  unmeasurable, or identical to the last line sent. */
  entryFor(
    usage: ContextUsageLike | undefined,
    stopReason?: string,
  ): ContextNoticeEntry | undefined {
    if (!this.enabled) return undefined;
    if (stopReason !== undefined && ContextNotice.SKIPPED_STOPS.has(stopReason)) {
      return undefined;
    }
    const window = usage?.contextWindow;
    if (typeof window !== "number" || window <= 0) return undefined;
    const context = CacheStateReader.contextOf(usage);
    const percent = context ? Math.round(context.percent) : undefined;
    const key = `${window}:${percent ?? "unknown"}`;
    if (key === this.lastKey) return undefined;
    this.lastKey = key;
    return {
      type: "custom_message",
      customType: ContextNotice.CUSTOM_TYPE,
      content: ContextNotice.lineOf(context, percent),
      display: false,
    };
  }

  /** One line: the measured usage, or the post-compaction unknown, then the
   *  reminder. */
  private static lineOf(
    context: { tokens: number; contextWindow: number } | undefined,
    percent: number | undefined,
  ): string {
    const usage =
      context && percent !== undefined
        ? `${context.tokens.toLocaleString("en-US")} of ` +
          `${context.contextWindow.toLocaleString("en-US")} tokens in use (${percent}%), ` +
          "as reported by pi after the last response."
        : "usage is not measured yet after the last compaction; pi reports it after the next response.";
    return `[pi-cache] Context: ${usage} ${ContextNotice.REMINDER}`;
  }
}
