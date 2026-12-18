/**
 * pi-cache — advance compaction warning.
 *
 * One responsibility: own the per-session warn → acknowledge cycle that
 * precedes an automatic compaction following agent work. When the caller
 * reports the compaction imminent at a turn boundary, it builds one
 * model-visible tail entry (cache-neutral, like the context notice), arms a
 * tool_call gate that blocks every tool except the acknowledgement and the
 * exempt pi-cache tools, and registers the `cache_compaction_ack` tool that
 * lifts it. The caller asks `readyInRun` / `readyAtSettle` before an
 * automatic compaction and resets the cycle whenever the context is
 * rewritten or the feature is switched off. Paths with no active agent
 * (idle TTL, before-turn input, pi's own threshold/overflow) never consult
 * it. Fail-open: the gate never throws.
 */

import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ContextNoticeEntry } from "./context-notice.ts";
import { FeatureSwitch } from "./feature-switch.ts";

export interface CompactionWarningOptions {
  enabled: boolean;
  /** Full turns after the acknowledging turn before an in-run compaction. */
  leadTurns: number;
  /** Tools the gate never blocks (pre_cache, cache_compact). */
  exemptTools: readonly string[];
  /** Monotonic completed-turn count (AutocompactController.turnSequence). */
  turn: () => number;
}

export class CompactionWarning {
  static readonly CUSTOM_TYPE = "pi-cache-compaction-warning";
  static readonly TOOL = "cache_compaction_ack";
  private static readonly SKIPPED_STOPS = new Set(["aborted", "error"]);

  private readonly toggle: FeatureSwitch;
  private readonly exempt: ReadonlySet<string>;
  /** Turn count when the warning was raised; undefined = no warning. */
  private warnedTurn: number | undefined;
  /** Turn count when it was acknowledged; undefined = not acknowledged. */
  private ackTurn: number | undefined;

  constructor(private readonly opts: CompactionWarningOptions) {
    this.toggle = new FeatureSwitch(opts.enabled);
    this.exempt = new Set([...opts.exemptTools, CompactionWarning.TOOL]);
  }

  get enabled(): boolean {
    return this.toggle.enabled;
  }

  /** Live switch; switching off also lifts any armed gate. */
  setEnabled(enabled: boolean): void {
    this.toggle.set(enabled);
    this.reset();
  }

  /** Forget the cycle (session start, compaction, tree navigation, disable). */
  reset(): void {
    this.warnedTurn = undefined;
    this.ackTurn = undefined;
  }

  /** Raised and not yet acknowledged: the tool gate is armed. */
  get pending(): boolean {
    return this.warnedTurn !== undefined && this.ackTurn === undefined;
  }

  /** The warning entry for this boundary, once per cycle, or undefined. */
  raise(imminent: boolean, stopReason?: string): ContextNoticeEntry | undefined {
    if (!this.enabled || !imminent || this.warnedTurn !== undefined) return undefined;
    if (stopReason !== undefined && CompactionWarning.SKIPPED_STOPS.has(stopReason)) {
      return undefined;
    }
    this.warnedTurn = this.opts.turn();
    return {
      type: "custom_message",
      customType: CompactionWarning.CUSTOM_TYPE,
      content: this.warningText(),
      display: false,
    };
  }

  /** Acknowledge a raised warning; false when none is raised. Idempotent. */
  acknowledge(): boolean {
    if (this.warnedTurn === undefined) return false;
    this.ackTurn ??= this.opts.turn();
    return true;
  }

  /** In-run compaction may run: acknowledged and the lead turns elapsed. */
  readyInRun(): boolean {
    if (!this.enabled || this.ackTurn === undefined) return false;
    return this.opts.turn() - this.ackTurn - 1 >= this.opts.leadTurns;
  }

  /** Settled compaction may run: acknowledged, or the model has had at
   *  least one request with the warning in context (a turn completed after
   *  it was raised), so a text-only run cannot starve the settle path. */
  readyAtSettle(): boolean {
    if (!this.enabled || this.warnedTurn === undefined) return false;
    return this.ackTurn !== undefined || this.opts.turn() > this.warnedTurn;
  }

  /** The block for one tool call while the gate is armed, else undefined. */
  blockFor(toolName: string): { block: true; reason: string } | undefined {
    if (!this.pending || this.exempt.has(toolName)) return undefined;
    return {
      block: true,
      reason:
        "pi-cache: automatic compaction is due within the next few turns. " +
        `Call ${CompactionWarning.TOOL} to acknowledge, then retry this call ` +
        "and save anything you still need before compaction runs.",
    };
  }

  /** Register the acknowledgement tool and the tool_call gate. */
  register(pi: ExtensionAPI): void {
    pi.registerTool({
      name: CompactionWarning.TOOL,
      label: CompactionWarning.TOOL,
      description:
        "Acknowledge a pi-cache compaction warning. Call it only after a " +
        "[pi-cache] Compaction warning; other tool calls are blocked until " +
        "you do. No pre_cache call is needed.",
      parameters: Type.Object({}),
      annotations: { readOnlyHint: true },
      execute: async () => {
        const acknowledged = this.acknowledge();
        return {
          content: [{ type: "text", text: this.receipt(acknowledged) }],
          details: { acknowledged },
        };
      },
    });

    pi.on("tool_call", async (event) => {
      try {
        const name = String(event?.toolName ?? "");
        // Acknowledge at call time (as pre_cache does) so later calls in
        // the same parallel batch are not blocked.
        if (name === CompactionWarning.TOOL) {
          this.acknowledge();
          return;
        }
        return this.blockFor(name);
      } catch {
        return; /* fail-open: never block on an internal error */
      }
    });
  }

  /** The model-facing warning line. */
  private warningText(): string {
    return (
      "[pi-cache] Compaction warning: automatic compaction is due and will run " +
      `within the next few turns. Call ${CompactionWarning.TOOL} first; every ` +
      "other tool call is blocked until you do. After acknowledging you have " +
      `${this.leadPhrase()} before it may run in this run (it may also run when ` +
      "this run ends): save anything you still need (decisions, open tasks, " +
      "file paths, findings) to a file or your reply. Older context will be " +
      "replaced by a summary; the most recent turns stay verbatim."
    );
  }

  /** The acknowledgement tool's receipt. */
  private receipt(acknowledged: boolean): string {
    if (!acknowledged) {
      return `${CompactionWarning.TOOL}: no compaction warning is pending; nothing to acknowledge.`;
    }
    return (
      `${CompactionWarning.TOOL}: acknowledged; tool calls are unblocked. ` +
      `Automatic compaction may run after ${this.leadPhrase()} in this run, or ` +
      "when the run ends. Save anything you still need now."
    );
  }

  /** "N more turn(s)", or the acknowledging turn itself for zero. */
  private leadPhrase(): string {
    const n = this.opts.leadTurns;
    if (n <= 0) return "the rest of the acknowledging turn";
    return `${n} more turn${n === 1 ? "" : "s"}`;
  }
}
