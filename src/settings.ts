/**
 * pi-cache — the declared settings surface.
 *
 * One responsibility: own the piCache declaration, the store over pi's
 * settings.json, and the command presentation. Defaults and environment
 * precedence live in settings-declaration.json; this class only migrates the
 * retired private file, resolves values for the options loader, and routes
 * edits through the shared settings kit.
 */

import { existsSync, readFileSync, renameSync } from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  DeclarationFile,
  KIT_REGISTRY,
} from "../lib/settings-kit/declaration-file.ts";
import { SettingsPresenter } from "../lib/settings-kit/presenter.ts";
import type { ApplyResult, Notify } from "../lib/settings-kit/types.ts";
import { SettingResolver } from "../lib/settings-kit/resolver.ts";
import { SettingsStore } from "../lib/settings-kit/store.ts";
import type { SettingRow } from "../lib/settings-kit/types.ts";
import { FeatureSwitch } from "./feature-switch.ts";

export type { SettingsChange } from "../lib/settings-kit/types.ts";

/** The kit presenter, with one hook that runs after a restore clears the
 *  store so the running session follows the rows the view now shows. */
class CachePresenter extends SettingsPresenter {
  constructor(
    file: ConstructorParameters<typeof SettingsPresenter>[0],
    store: SettingsStore,
    private readonly afterRestore: () => void,
  ) {
    super(file, store);
  }

  override restoreDefaults(notify?: Notify): void {
    super.restoreDefaults(notify);
    this.afterRestore();
  }
}

export class CacheSettings {
  static readonly NAMESPACE = "piCache";
  private static readonly DECLARATIONS = DeclarationFile.load(
    new URL("../settings-declaration.json", import.meta.url),
    {
      converters: {
        ...KIT_REGISTRY.converters,
        daysToSeconds: (raw: unknown) => CacheSettings.scaled(raw, 86_400),
        minutesToSeconds: (raw: unknown) => CacheSettings.scaled(raw, 60),
      },
      formats: {},
    },
  );

  readonly store: SettingsStore;
  readonly presenter: CachePresenter;
  private readonly missDiagnosis: FeatureSwitch;
  private restoreHook: () => void = () => {};

  constructor() {
    this.store = new SettingsStore(CacheSettings.NAMESPACE,
      CacheSettings.DECLARATIONS.settings);
    CacheSettings.migrate(this.store);
    this.presenter = new CachePresenter(CacheSettings.DECLARATIONS, this.store,
      () => this.restoreHook());
    this.missDiagnosis = new FeatureSwitch(
      this.flag("missDiagnosis"));
  }

  /** The live miss-taxonomy switch read by /cache-stats and set here. */
  get missDiagnosisEnabled(): boolean {
    return this.missDiagnosis.enabled;
  }

  setMissDiagnosisEnabled(enabled: boolean): void {
    this.missDiagnosis.set(enabled);
  }

  /** Every declared id, for a restore that also resets the controllers. */
  ids(): string[] {
    return CacheSettings.DECLARATIONS.settings.map((spec) => spec.id);
  }

  /** One declared default. */
  defaultValue(id: string): unknown {
    return CacheSettings.DECLARATIONS.settings.find((spec) => spec.id === id)
      ?.defaultValue;
  }

  /** Every declared row, rebuilt from the store and environment. */
  rows(notify?: Notify): SettingRow[] {
    return this.presenter.rows(notify);
  }

  /** The effective value of one declared setting. */
  resolve(id: string): unknown {
    return new SettingResolver(CacheSettings.DECLARATIONS.settings)
      .resolve(id, () => this.store.section()).value;
  }

  flag(id: string): boolean {
    return this.resolve(id) === true;
  }

  number(id: string): number {
    const value = this.resolve(id);
    return typeof value === "number" ? value : 0;
  }

  apply(id: string, value: string): ApplyResult {
    return this.presenter.apply(id, value);
  }

  /** Run after a restore clears the store, from either restore path. */
  onRestore(hook: () => void): void {
    this.restoreHook = hook;
  }

  /** Delete the piCache section, keeping every other namespace. */
  restore(notify?: Notify): void {
    this.presenter.restoreDefaults(notify);
  }

  async present(
    ui: ExtensionUIContext | undefined,
    mode: string | undefined,
    onChange: (id: string, value: string) => void,
  ): Promise<void> {
    await this.presenter.present(ui, mode, onChange);
  }

  /** One non-negative number from an environment unit, rounded up. */
  private static scaled(raw: unknown, factor: number): number | null {
    const value = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(value) || value < 0) return null;
    const result = Math.ceil(value * factor);
    return Number.isSafeInteger(result) ? result : null;
  }

  /** Move the retired flat file into piCache and rename it, once. */
  private static migrate(store: SettingsStore): void {
    const legacyPath = join(getAgentDir(), ".pi-cache", "settings.json");
    if (!existsSync(legacyPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(legacyPath, "utf8")) as unknown;
      const legacy = parsed !== null && typeof parsed === "object"
        ? parsed as Record<string, unknown> : {};
      for (const spec of CacheSettings.DECLARATIONS.settings) {
        const value = legacy[spec.id];
        if (typeof value === "boolean" && spec.kind === "flag") {
          store.set(spec.id, value);
        }
      }
      renameSync(legacyPath, `${legacyPath}.migrated`);
    } catch {
      // A corrupt or unwritable legacy file must not stop the bridge: leave
      // it in place for a later attempt and keep the declared defaults.
    }
  }
}
