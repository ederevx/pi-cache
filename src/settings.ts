/**
 * pi-cache — settings presenter.
 *
 * One responsibility: turn the live option values into ordered rows, then
 * present them in pi's two-column settings layout (padded label | current
 * value, with the selected row's description and hint below) through the
 * extension custom UI. Non-UI modes print the same rows to stderr. Never
 * mutates options and never persists; in-place changes are reported to the
 * caller's callback.
 */

import { CacheSettingsView } from "./settings-view.ts";
import { FeatureSwitch } from "./feature-switch.ts";
import {
  ExtensionSelectorComponent,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

/** A row's optional submenu factory, matching pi's SettingItem.submenu. */
export type SettingSubmenu = (
  currentValue: string,
  done: (selectedValue?: string, options?: { navigateTo?: string }) => void,
) => Component;

export interface SettingRow {
  id: string;
  title: string;
  description: string;
  value: string;
  /** Present only on action rows: opens a submenu instead of cycling. */
  submenu?: SettingSubmenu;
}

/**
 * Every toggleable option's current value, owned by the controllers and
 * read through `SettingsSwitchBoard.snapshot()`. Every row is editable, so
 * each value is "on" or "off".
 */
export interface LiveSettings {
  telemetry: boolean;
  dedupTools: boolean;
  anchor: boolean;
  retentionOverride: boolean;
  canonicalize: boolean;
  sharedKey: boolean;
  forceWarm: boolean;
  advisory: boolean;
  autoCompact: boolean;
  midterm: boolean;
  fastCompaction: boolean;
  fastBranchSummary: boolean;
  fastDigest: boolean;
  missDiagnosis: boolean;
}

/** Reports an in-place value change ("on"/"off") for an editable row. */
export type SettingsChange = (id: string, value: string) => void;

/** The subset of pi's Theme the view styles with. */
export interface ViewTheme {
  fg(color: "accent" | "muted" | "dim" | "border", text: string): string;
}

export class SettingsPresenter {
  /** The /cache-stats miss-taxonomy switch (live via /cache-settings). */
  private readonly missDiagnosis: FeatureSwitch;

  constructor(missDiagnosis: boolean) {
    this.missDiagnosis = new FeatureSwitch(missDiagnosis);
  }

  /** The live miss-diagnosis switch (toggled from /cache-settings). */
  get missDiagnosisEnabled(): boolean {
    return this.missDiagnosis.enabled;
  }

  /** Turn the miss-taxonomy line on or off in place. */
  setMissDiagnosisEnabled(enabled: boolean): void {
    this.missDiagnosis.set(enabled);
  }

  /** The option rows, in settings-pane order, from the live snapshot.
   *  Rows whose PI_CACHE_* env var is pinned carry a marker so the user
   *  sees why a toggle would not stick across restarts. */
  rows(
    live: LiveSettings,
    pinned: ReadonlySet<string> = new Set(),
    onRestore?: () => string,
  ): SettingRow[] {
    const on = (b: boolean): string => (b ? "on" : "off");
    const row = (id: string, title: string, description: string, value: string): SettingRow => ({
      id,
      title: pinned.has(id) ? `${title} (env-pinned)` : title,
      description,
      value,
    });
    const rows = [
      row("telemetry", "Telemetry", "Record per-request cache usage to the ledger", on(live.telemetry)),
      row("dedupTools", "Dedup tools", "Drop exact-duplicate tool schemas from the payload", on(live.dedupTools)),
      row("anchor", "Breakpoint anchor", "Pin a fourth Anthropic breakpoint on stable mid-history", on(live.anchor)),
      row("retentionOverride", "Long retention override", "Rewrite cache markers to the 1h/24h tier per request", on(live.retentionOverride)),
      row("canonicalize", "Canonicalize listings", "Sort skill and AGENTS.md listings in the system prompt", on(live.canonicalize)),
      row("sharedKey", "Shared cache key", "Derive the chat-completions prompt_cache_key from the prefix head so siblings share a bucket (may reduce hits above ~15 RPM per key)", on(live.sharedKey)),
      row("forceWarm", "Force warming", "Answer every cache-warming decision with warm when pi's own economics still justify it", on(live.forceWarm)),
      row("missDiagnosis", "Miss diagnosis", "Show the miss taxonomy (cold-start, idle-expiry, replica-flap, partial) in /cache-stats", on(live.missDiagnosis)),
      row("advisory", "Compaction advisory", "Note warm-cache compactions that re-write the prefix", on(live.advisory)),
      row("autoCompact", "Auto-compaction", "Compact in cold-window turns (cache already lost) at idle", on(live.autoCompact)),
      row("midterm", "Midterm compaction", "Allow a mid-run compaction when pressure is saturated and the context is at least the configured percent full or past the degradation onset", on(live.midterm)),
      row("fastCompaction", "Fast compaction", "Override pi's summarizer with a byte-stable fast cache-aware compaction", on(live.fastCompaction)),
      row("fastDigest", "Fast digest", "Append a bounded, deterministic digest of the dropped span after the fast stub", on(live.fastDigest)),
      row("fastBranchSummary", "Fast branch summary", "Override /tree branch summarization with a byte-stable stub (lossier than compaction)", on(live.fastBranchSummary)),
    ];
    if (onRestore) rows.push(this.restoreRow(onRestore));
    return rows;
  }

  /** The action row that confirms, then clears the stored overrides and
   *  returns every controller to its built-in default. `onRestore` is
   *  expected to notify with the message it returns. */
  private restoreRow(onRestore: () => string): SettingRow {
    return {
      id: "restoreDefaults",
      title: "Restore default configuration",
      description:
        "Delete the stored pi-cache overrides and return every option to its " +
        "built-in default. Options pinned by a PI_CACHE_* environment variable " +
        "still win.",
      value: "",
      submenu: (_current, done) =>
        new ExtensionSelectorComponent(
          "Restore default configuration?",
          ["Restore defaults", "Cancel"],
          (option) => {
            if (option === "Restore defaults") onRestore();
            done();
          },
          () => done(),
        ),
    };
  }

  /**
   * Present the rows in pi's two-column settings view when a TUI custom UI
   * is available, reporting in-place changes through `onChange`; otherwise
   * print the rows and report nothing. A failed presentation reports why
   * above the listing, because a silent fallback reads as the command doing
   * nothing.
   */
  async present(
    live: LiveSettings,
    ui: ExtensionUIContext | undefined,
    mode: string | undefined,
    onChange: SettingsChange,
    pinned: ReadonlySet<string> = new Set(),
    onRestore?: () => string,
  ): Promise<void> {
    // The confirmation row reports its outcome through the same notify
    // path as an in-place toggle, so compose the reset with that toast.
    const restore =
      onRestore === undefined
        ? undefined
        : (): string => {
            const message = onRestore();
            ui?.notify?.(message, "info");
            return message;
          };
    const rows = this.rows(live, pinned, restore);
    if (mode === "tui" && typeof ui?.custom === "function") {
      try {
        await ui.custom((_tui, theme, _keybindings, done) =>
          new CacheSettingsView(
            rows,
            theme,
            onChange,
            () => done(undefined),
            (message) => ui.notify?.(message, "error"),
          ),
        );
        return;
      } catch (err) {
        ui.notify?.(`pi-cache: settings presentation failed: ${this.message(err)}\n\n${this.listing(rows)}`, "error");
        return;
      }
    }
    this.printRows(rows);
  }

  /** Print the same rows to stderr for non-UI modes. */
  private printRows(rows: SettingRow[]): void {
    console.error(this.listing(rows));
  }

  /** The rows as a plain listing, shared by stderr and the failure notice. */
  private listing(rows: SettingRow[]): string {
    return "pi-cache-settings:\n  " + rows.map((r) => this.formatRow(r)).join("\n  ");
  }

  /** One thrown value as a message. */
  private message(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  /** One row in the fallback listing's single-line layout. */
  private formatRow(row: SettingRow): string {
    return `${row.title}: ${row.description} — current: ${row.value}`;
  }
}