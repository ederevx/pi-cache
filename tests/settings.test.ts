/**
 * pi-cache — settings tests.
 * The declaration owns every id, default, unit and environment variable; the
 * store writes only the piCache section of pi's settings.json; the retired
 * private file migrates once and is renamed.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, assert, assertEq } from "./harness.ts";
import { CacheSettings } from "../src/settings.ts";

async function withAgentDirAsync(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pi-cache-settings-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    await fn(dir);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

function withAgentDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-cache-settings-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    fn(dir);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("settings: the declaration owns every row, default and unit", () => withAgentDir(() => {
  const settings = new CacheSettings();
  const rows = settings.rows();
  assertEq(rows.length, 29, "25 root rows, 3 group parents and the restore row");
  assertEq(settings.ids().length, 49, "49 declared settings");
  assertEq(rows[0].id, "telemetry");
  assertEq(rows[0].value, "true", "a flag shows true");
  const grouped = rows.filter((row) => row.children !== undefined);
  assertEq(grouped.length, 3, "ledger, catalog and pressure groups");
  assertEq(rows[rows.length - 1].id, "restoreDefaults");
  const defaults = settings.ids().map((id) => settings.defaultValue(id));
  assert(defaults.every((value) => value !== undefined), "every row declares a default");
}));

test("settings: declared units are the units the loader receives", () => withAgentDir(() => {
  const settings = new CacheSettings();
  assertEq(settings.number("cooldownSeconds"), 600, "seconds");
  assertEq(settings.number("backupTtlSeconds"), 604800, "a week in seconds");
  assertEq(settings.number("pressureDegradeHalfLifeSeconds"), 3600, "an hour in seconds");
  assertEq(settings.number("modelParamsMaxAgeSeconds"), 300, "five minutes in seconds");
  assertEq(settings.number("modelParamsTimeoutSeconds"), 5, "the fetch timeout is seconds");
  assertEq(settings.number("midtermMinPercent"), 50, "percent");
  assertEq(settings.number("compactionWarnLeadTurns"), 2, "turns");
  assertEq(settings.number("compactionWarnMaxHoldTurns"), 10, "turns");
  assertEq(settings.number("compactionWarnProbability"), 0.5, "fraction");
  assertEq(settings.flag("compactionWarning"), true, "default on");
}));

test("settings: an empty or invalid variable does not pin and loses no default", () => withAgentDir(() => {
  const saved = process.env.PI_CACHE_COOLDOWN_SECONDS;
  try {
    process.env.PI_CACHE_COOLDOWN_SECONDS = "";
    assertEq(new CacheSettings().number("cooldownSeconds"), 600, "empty falls back");
    process.env.PI_CACHE_COOLDOWN_SECONDS = "abc";
    assertEq(new CacheSettings().number("cooldownSeconds"), 600, "invalid falls back");
    process.env.PI_CACHE_COOLDOWN_SECONDS = "120";
    const settings = new CacheSettings();
    assertEq(settings.number("cooldownSeconds"), 120, "valid wins");
    const row = settings.rows().find((candidate) => candidate.id === "cooldownSeconds");
    assertEq(row?.description.includes("Read-only"), true, "the pinned row says so");
  } finally {
    if (saved === undefined) delete process.env.PI_CACHE_COOLDOWN_SECONDS;
    else process.env.PI_CACHE_COOLDOWN_SECONDS = saved;
  }
}));

test("settings: an edit writes only piCache and keeps every other namespace", () => withAgentDir((dir) => {
  const file = join(dir, "settings.json");
  writeFileSync(file, JSON.stringify({ piConsult: { keep: true }, other: 1 }));
  const settings = new CacheSettings();
  const result = settings.apply("cooldownSeconds", "90");
  assertEq("error" in result, false, JSON.stringify(result));
  assertEq(settings.number("cooldownSeconds"), 90);
  const written = JSON.parse(readFileSync(file, "utf8"));
  assertEq(written.piConsult.keep, true, "other namespaces survive");
  assertEq(written.other, 1, "an unknown key survives");
  assertEq(written.piCache.cooldownSeconds, 90, "the edit lands in piCache");
}));

test("settings: the retired private file migrates once and is renamed", () => withAgentDir((dir) => {
  const legacyDir = join(dir, ".pi-cache");
  mkdirSync(legacyDir, { recursive: true });
  const legacy = join(legacyDir, "settings.json");
  writeFileSync(legacy, JSON.stringify({ telemetry: false, fastCompaction: false }));
  const settings = new CacheSettings();
  assertEq(settings.flag("telemetry"), false, "the legacy flag migrated");
  assertEq(settings.flag("fastCompaction"), false, "the renamed id migrated");
  assertEq(existsSync(legacy), false, "the old file is gone");
  assertEq(existsSync(`${legacy}.migrated`), true, "and kept as .migrated");
  assertEq(settings.number("cooldownSeconds"), 600, "unmigrated rows keep defaults");
}));

test("settings: restore clears piCache only and leaves the rest", () => withAgentDir((dir) => {
  const file = join(dir, "settings.json");
  writeFileSync(file, JSON.stringify({
    piConsult: { keep: true },
    piCache: { telemetry: false, cooldownSeconds: 30 },
  }));
  const settings = new CacheSettings();
  settings.restore();
  const written = JSON.parse(readFileSync(file, "utf8"));
  assertEq(written.piCache, undefined, "the piCache section is gone");
  assertEq(written.piConsult.keep, true, "the other namespace stays");
  assertEq(new CacheSettings().flag("telemetry"), true, "defaults return");
}));

test("settings: non-tui presentation lists every row and its value", async () => {
  let printed = "";
  const original = console.error;
  console.error = (line?: unknown) => { printed += String(line); };
  try {
    await withAgentDirAsync(async () => {
      await new CacheSettings().present(undefined, "print", () => {});
    });
  } finally {
    console.error = original;
  }
  assert(printed.includes("Cooldown (s)"), "a root row is listed");
  assert(printed.includes("Restore default configuration"), "the action row is listed");
});
