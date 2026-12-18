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
 * it. Fail-open: the gate never throws. Once before each compaction the
 * acknowledgement may instead ask to hold compaction off for whole turns:
 * the gate lifts, the in-run and settled compactions stay held for those
 * turns, and the warning is raised again afterwards when compaction is
 * still due, then needing an acknowledgement. Only an external reset
 * (compaction, session start, tree navigation, disable) restores the hold.
 */

import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ContextNoticeEntry } from "./context-notice.ts";
import { FeatureSwitch } from "./feature-switch.ts";

export interface CompactionWarningOptions {
  enabled: boolean;
  /** Full turns after the acknowledging turn before an in-run compaction. */
  leadTurns: number;
  /** Most whole turns one answer may hold compaction off; 0 disables. */
  maxHoldTurns: number;
  /** Tools the gate never blocks (pre_cache, cache_compact). */
  exemptTools: readonly string[];
  /** Monotonic completed-turn count (AutocompactController.turnSequence). */
  turn: () => number;
}

/** What one answer to the warning did. */
export type WarningResponse =
  | { outcome: "none" }
  | { outcome: "acknowledged" }
  | { outcome: "held"; granted: number; requested: number }
  | { outcome: "holding"; remaining: number }
  | { outcome: "holdDisabled" }
  | { outcome: "holdUsed" }
  | { outcome: "invalid" };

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
  /** The gate was answered (lifted at tool_call, confirmed at execute). */
  private answered = false;
  /** Turn count when a hold was granted; undefined = no hold. */
  private holdTurn: number | undefined;
  /** Whole turns the active hold lasts after the holding turn. */
  private holdTurns = 0;
  /** The one hold-off before the next external reset was granted. */
  private holdUsed = false;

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

  /** Forget the cycle and restore the one hold-off (session start,
   *  compaction, tree navigation, disable). */
  reset(): void {
    this.endCycle();
    this.holdUsed = false;
  }

  /** End the current warn cycle; a used hold-off stays used. */
  private endCycle(): void {
    this.warnedTurn = undefined;
    this.ackTurn = undefined;
    this.answered = false;
    this.holdTurn = undefined;
    this.holdTurns = 0;
  }

  /** Hold-off is enabled and not yet used before the next reset. */
  private get holdAvailable(): boolean {
    return this.opts.maxHoldTurns > 0 && !this.holdUsed;
  }

  /** Raised, unanswered and not held: the tool gate is armed. */
  get pending(): boolean {
    return this.warnedTurn !== undefined && !this.answered && !this.holding;
  }

  /** The warning entry for this boundary, once per cycle, or undefined. A
   *  hold whose turns have elapsed ends the cycle first (the hold stays
   *  used), so a still-imminent compaction is warned again at the same
   *  boundary. */
  raise(imminent: boolean, stopReason?: string): ContextNoticeEntry | undefined {
    if (this.holding && this.holdElapsed() >= this.holdTurns) this.endCycle();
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

  /** Lift the gate when the acknowledgement tool is called, so later calls
   *  in the same parallel batch pass; `respond` confirms or re-arms it. */
  liftGate(): void {
    if (this.warnedTurn !== undefined && !this.holding) this.answered = true;
  }

  /** Answer the warning: acknowledge (no holdTurns) or hold compaction off
   *  for whole turns, once before each reset, capped at the configured limit. */
  respond(holdTurns?: unknown): WarningResponse {
    if (this.warnedTurn === undefined) return { outcome: "none" };
    if (this.holding) {
      return { outcome: "holding", remaining: this.holdTurns - this.holdElapsed() };
    }
    if (holdTurns === undefined || holdTurns === null) {
      this.answered = true;
      this.ackTurn ??= this.opts.turn();
      return { outcome: "acknowledged" };
    }
    if (typeof holdTurns !== "number" || !Number.isInteger(holdTurns) || holdTurns < 1) {
      this.answered = this.ackTurn !== undefined;
      return { outcome: "invalid" };
    }
    if (this.opts.maxHoldTurns <= 0) {
      this.answered = this.ackTurn !== undefined;
      return { outcome: "holdDisabled" };
    }
    if (this.holdUsed) {
      this.answered = this.ackTurn !== undefined;
      return { outcome: "holdUsed" };
    }
    const granted = Math.min(holdTurns, this.opts.maxHoldTurns);
    this.answered = true;
    this.ackTurn = undefined;
    this.holdTurn = this.opts.turn();
    this.holdTurns = granted;
    this.holdUsed = true;
    return { outcome: "held", granted, requested: holdTurns };
  }

  /** In-run compaction may run: acknowledged and the lead turns elapsed. */
  readyInRun(): boolean {
    if (!this.enabled || this.ackTurn === undefined) return false;
    return this.opts.turn() - this.ackTurn - 1 >= this.opts.leadTurns;
  }

  /** Settled compaction may run: not held, and acknowledged or seen. */
  readyAtSettle(): boolean {
    if (!this.enabled || this.warnedTurn === undefined || this.holding) return false;
    return this.ackTurn !== undefined || this.opts.turn() > this.warnedTurn;
  }

  /** A hold is active (granted and not yet ended by `raise`). */
  private get holding(): boolean {
    return this.holdTurn !== undefined;
  }

  /** Full turns completed after the holding turn. */
  private holdElapsed(): number {
    if (this.holdTurn === undefined) return 0;
    return Math.max(0, this.opts.turn() - this.holdTurn - 1);
  }

  /** The block for one tool call while the gate is armed, else undefined. */
  blockFor(toolName: string): { block: true; reason: string } | undefined {
    if (!this.pending || this.exempt.has(toolName)) return undefined;
    return {
      block: true,
      reason:
        "pi-cache: automatic compaction is due within the next few turns. " +
        `Call ${CompactionWarning.TOOL} to acknowledge` +
        (this.holdAvailable ? " (or with holdTurns to hold it off once)" : "") +
        ", then retry this call and save anything you still need before " +
        "compaction runs.",
    };
  }

  /** Register the acknowledgement tool and the tool_call gate. */
  register(pi: ExtensionAPI): void {
    pi.registerTool({
      name: CompactionWarning.TOOL,
      label: CompactionWarning.TOOL,
      description:
        "Answer a pi-cache compaction warning. Call it only after a " +
        "[pi-cache] Compaction warning; other tool calls are blocked until " +
        "you do. Omit holdTurns to acknowledge, or pass holdTurns once before " +
        "each compaction to hold automatic compaction off for that many whole " +
        "turns; the warning then returns and must be acknowledged. No " +
        "pre_cache call is needed.",
      parameters: Type.Object({
        holdTurns: Type.Optional(
          Type.Integer({
            minimum: 1,
            description:
              "Whole turns to hold automatic compaction off, allowed once before " +
              "each compaction (capped by the configured limit); omit to acknowledge.",
          }),
        ),
      }),
      annotations: { readOnlyHint: true },
      execute: async (_toolCallId: string, params: { holdTurns?: number }) => {
        const response = this.respond(params?.holdTurns);
        const failed =
          response.outcome === "invalid" ||
          response.outcome === "holdDisabled" ||
          response.outcome === "holdUsed";
        return {
          content: [{ type: "text", text: this.receipt(response) }],
          details: {
            outcome: response.outcome,
            acknowledged: response.outcome === "acknowledged",
            holdTurns: response.outcome === "held" ? response.granted : undefined,
          },
          ...(failed ? { isError: true } : {}),
        };
      },
    });

    pi.on("tool_call", async (event) => {
      try {
        const name = String(event?.toolName ?? "");
        // Lift the gate at call time (as pre_cache does) so later calls in
        // the same parallel batch are not blocked.
        if (name === CompactionWarning.TOOL) {
          this.liftGate();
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
      "replaced by a summary; the most recent turns stay verbatim." +
      this.holdSentence()
    );
  }

  /** The one-time hold-off offer, the used notice, or nothing when disabled. */
  private holdSentence(): string {
    const max = this.opts.maxHoldTurns;
    if (max <= 0) return "";
    if (this.holdUsed) {
      return (
        " The one hold-off allowed before this compaction is already used, so " +
        "acknowledge this warning."
      );
    }
    return (
      ` If you need longer, call ${CompactionWarning.TOOL} with holdTurns ` +
      `(1 to ${max} whole turns) instead, once: automatic compaction then holds ` +
      "off for those turns and this warning returns afterwards, when it must be " +
      "acknowledged."
    );
  }

  /** The acknowledgement tool's receipt for one response. */
  private receipt(response: WarningResponse): string {
    const tool = CompactionWarning.TOOL;
    switch (response.outcome) {
      case "none":
        return `${tool}: no compaction warning is pending; nothing to acknowledge.`;
      case "acknowledged":
        return (
          `${tool}: acknowledged; tool calls are unblocked. Automatic compaction ` +
          `may run after ${this.leadPhrase()} in this run, or when the run ends. ` +
          "Save anything you still need now."
        );
      case "held":
        return (
          `${tool}: holding automatic compaction off for ` +
          `${CompactionWarning.turns(response.granted)}` +
          (response.granted < response.requested
            ? ` (requested ${response.requested}, capped at ${this.opts.maxHoldTurns})`
            : "") +
          "; tool calls are unblocked. The warning returns after that and must " +
          "then be acknowledged; no further hold-off is allowed before this compaction."
        );
      case "holding":
        return (
          `${tool}: a hold is already active for ` +
          `${CompactionWarning.turns(response.remaining)} more; nothing changed.`
        );
      case "holdDisabled":
        return (
          `${tool}: holding compaction off is disabled (the hold-off limit is 0 ` +
          "turns); call it without holdTurns to acknowledge."
        );
      case "holdUsed":
        return (
          `${tool}: the one hold-off allowed before this compaction is already ` +
          "used; call it without holdTurns to acknowledge."
        );
      case "invalid":
        return `${tool}: holdTurns must be a whole number of turns of at least 1.`;
    }
  }

  /** "N turn(s)". */
  private static turns(n: number): string {
    return `${n} turn${n === 1 ? "" : "s"}`;
  }

  /** "N more turn(s)", or the acknowledging turn itself for zero. */
  private leadPhrase(): string {
    const n = this.opts.leadTurns;
    if (n <= 0) return "the rest of the acknowledging turn";
    return `${n} more turn${n === 1 ? "" : "s"}`;
  }
}
