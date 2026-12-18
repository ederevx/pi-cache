/**
 * pi-cache — options resolution tests.
 * Every tunable resolves from its declared row: environment (pinned), then
 * the piCache section of pi's settings.json, then the declared default.
 * Units are the declared units; legacy ms/minutes/days variables convert.
 */

import { test, assert, assertEq, scratchDir } from "./harness.ts";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { OptionsLoader } from "../src/constants.ts";

const loadOptions = () => new OptionsLoader().load();

function withEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(overrides)) saved.set(key, process.env[key]);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** One isolated agent home: the store reads and writes only this tree. */
function withAgentDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-cache-options-"));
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

function storedSettings(dir: string, section: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ piCache: section }));
}

test("constants: default options", () => withAgentDir(() => {
  const opts = loadOptions();
  assertEq(opts.telemetry, true);
  assertEq(opts.dedupTools, true);
  assertEq(opts.anchor, true);
  assertEq(opts.retentionOverride, false);
  assertEq(opts.canonicalize, true);
  assertEq(opts.sharedKey, false);
  assertEq(opts.forceWarm, false);
  assertEq(opts.advisory, true);
  assertEq(opts.autoCompact, true);
  assertEq(opts.midterm, true);
  assertEq(opts.fastCompaction, true);
  assertEq(opts.fastBranchSummary, true);
  assertEq(opts.cooldownSeconds, 600, "seconds");
  assertEq(opts.cacheTtlSeconds, 300, "seconds");
  assertEq(opts.ledgerMaxRows, 20000);
  assertEq(opts.backupKeep, 3);
  assertEq(opts.backupTtlSeconds, 604800, "a week in seconds");
  assertEq(opts.backupMaxMb, 32);
  assertEq(opts.modelParamsMaxAgeSeconds, 300);
  assertEq(opts.modelParamsRetrySeconds, 60);
  assertEq(opts.modelParamsTimeoutSeconds, 5);
  assertEq(opts.modelParamsMaxModels, 5000);
  assertEq(opts.cacheTtlProfiles.length, 6);
  assertEq(opts.pressureDegradeFull, 0.85);
  assertEq(opts.pressureDegradeHalfLifeSeconds, 3600, "an hour in seconds");
  assertEq(opts.midtermMinPercent, 50);
  assertEq(opts.compactionWarning, true);
  assertEq(opts.compactionWarnProbability, 0.5);
  assertEq(opts.compactionWarnLeadTurns, 2);
  assertEq(opts.compactionWarnMaxHoldTurns, 10, "turns");
  assert(opts.ledgerPath.endsWith(join(".pi-cache", "ledger.jsonl")));
  assert(opts.backupDir.endsWith(join(".pi-cache", "backups")));
}));

test("constants: boolean env parsing accepts pi's spellings", () => withAgentDir(() => {
  const spellings: Array<[string, boolean]> = [
    ["1", true], ["on", true], ["yes", true], ["true", true],
    ["0", false], ["off", false], ["no", false], ["false", false],
  ];
  for (const [raw, expected] of spellings) {
    withEnv({ PI_CACHE_TELEMETRY: raw }, () => {
      assertEq(loadOptions().telemetry, expected, `PI_CACHE_TELEMETRY=${raw}`);
    });
  }
  withEnv({ PI_CACHE_ANCHOR: "0", PI_CACHE_FORCE_WARM: "1" }, () => {
    const opts = loadOptions();
    assertEq(opts.anchor, false);
    assertEq(opts.forceWarm, true);
  });
}));

test("constants: the piCache section drives every switch and env wins", () => withAgentDir((dir) => {
  storedSettings(dir, {
    telemetry: false, dedupTools: false, anchor: false,
    retentionOverride: true, canonicalize: false, sharedKey: true,
    forceWarm: true, advisory: false, autoCompact: false, midterm: false,
    fastCompaction: false, fastBranchSummary: false, compactionWarning: false,
  });
  const opts = loadOptions();
  assertEq(opts.telemetry, false);
  assertEq(opts.dedupTools, false);
  assertEq(opts.anchor, false);
  assertEq(opts.retentionOverride, true);
  assertEq(opts.canonicalize, false);
  assertEq(opts.sharedKey, true);
  assertEq(opts.forceWarm, true);
  assertEq(opts.advisory, false);
  assertEq(opts.autoCompact, false);
  assertEq(opts.midterm, false);
  assertEq(opts.fastCompaction, false);
  assertEq(opts.fastBranchSummary, false);
  assertEq(opts.compactionWarning, false);
  withEnv({ PI_CACHE_TELEMETRY: "1", PI_CACHE_FAST_COMPACT: "1" }, () => {
    const overridden = loadOptions();
    assertEq(overridden.telemetry, true, "env wins");
    assertEq(overridden.fastCompaction, true, "env wins");
  });
}));

test("constants: stored numbers keep their declared units", () => withAgentDir((dir) => {
  storedSettings(dir, {
    cooldownSeconds: 90, backupTtlSeconds: 120, midtermMinPercent: 40,
    pressureDegradeHalfLifeSeconds: 600, compactionWarnLeadTurns: 3,
    compactionWarnMaxHoldTurns: 4,
    compactionWarnProbability: 0.25,
  });
  const opts = loadOptions();
  assertEq(opts.cooldownSeconds, 90);
  assertEq(opts.backupTtlSeconds, 120);
  assertEq(opts.midtermMinPercent, 40);
  assertEq(opts.pressureDegradeHalfLifeSeconds, 600);
  assertEq(opts.compactionWarnLeadTurns, 3);
  assertEq(opts.compactionWarnMaxHoldTurns, 4);
  assertEq(opts.compactionWarnProbability, 0.25);
}));

test("constants: legacy ms, minutes and days variables convert", () => withAgentDir(() => {
  withEnv({
    PI_CACHE_MODEL_PARAMS_MAX_AGE_MS: "1000",
    PI_CACHE_MODEL_PARAMS_RETRY_MS: "2000",
    PI_CACHE_PRESSURE_DEGRADE_HALF_LIFE_MINUTES: "30",
    PI_CACHE_LEDGER_BACKUP_TTL_DAYS: "2",
    PI_CACHE_MODEL_PARAMS_TIMEOUT_MS: "2500",
  }, () => {
    const opts = loadOptions();
    assertEq(opts.modelParamsMaxAgeSeconds, 1);
    assertEq(opts.modelParamsRetrySeconds, 2);
    assertEq(opts.pressureDegradeHalfLifeSeconds, 1800);
    assertEq(opts.backupTtlSeconds, 172800);
    assertEq(opts.modelParamsTimeoutSeconds, 3, "legacy ms rounds up");
  });
  withEnv({
    PI_CACHE_MODEL_PARAMS_MAX_AGE_SECONDS: "42",
    PI_CACHE_MODEL_PARAMS_MAX_AGE_MS: "1000",
  }, () => assertEq(loadOptions().modelParamsMaxAgeSeconds, 42, "seconds win"));
}));

test("constants: an empty or invalid variable is ignored", () => withAgentDir(() => {
  withEnv({ PI_CACHE_COOLDOWN_SECONDS: "", PI_CACHE_TTL_SECONDS: "abc" }, () => {
    const opts = loadOptions();
    assertEq(opts.cooldownSeconds, 600);
    assertEq(opts.cacheTtlSeconds, 300);
  });
  withEnv({ PI_CACHE_COOLDOWN_SECONDS: "12.5" }, () => {
    assertEq(loadOptions().cooldownSeconds, 12.5);
  });
}));

test("constants: an out-of-range number falls back to the declared default", () => withAgentDir(() => {
  withEnv({ PI_CACHE_MODEL_PARAMS_TIMEOUT_SECONDS: "2147484" }, () => {
    assertEq(loadOptions().modelParamsTimeoutSeconds, 5);
  });
  withEnv({ PI_CACHE_PRESSURE_COLD_FLOOR: "2" }, () => {
    assertEq(loadOptions().pressureColdFloor, 0.2);
  });
  withEnv({ PI_CACHE_COMPACTION_WARN_PROBABILITY: "2" }, () => {
    assertEq(loadOptions().compactionWarnProbability, 0.5);
  });
  withEnv({ PI_CACHE_COMPACTION_WARN_LEAD_TURNS: "-1" }, () => {
    assertEq(loadOptions().compactionWarnLeadTurns, 2);
  });
  withEnv({ PI_CACHE_COMPACTION_WARN_MAX_HOLD_TURNS: "-1" }, () => {
    assertEq(loadOptions().compactionWarnMaxHoldTurns, 10);
  });
  withEnv({ PI_CACHE_COMPACTION_WARN_MAX_HOLD_TURNS: "2.5" }, () => {
    assertEq(loadOptions().compactionWarnMaxHoldTurns, 10);
  });
}));

test("constants: the model-parameter endpoint and TTL table are deployment inputs", () => withAgentDir(() => {
  withEnv({
    PI_CACHE_MODEL_PARAMS_URL: " https://pricing.example.com/models ",
    PI_CACHE_MODEL_PARAMS_TIMEOUT_SECONDS: "3",
    PI_CACHE_MODEL_PARAMS_MAX_MODELS: "10",
  }, () => {
    const opts = loadOptions();
    assertEq(opts.modelParamsUrl, "https://pricing.example.com/models");
    assertEq(opts.modelParamsTimeoutSeconds, 3);
    assertEq(opts.modelParamsMaxModels, 10);
  });
  withEnv({ PI_CACHE_TTL_PROFILES: "" }, () => {
    assertEq(loadOptions().cacheTtlProfiles.length, 0);
  });
  withEnv({ PI_CACHE_LEDGER: "/home/x/ledger.jsonl" }, () => {
    assertEq(loadOptions().ledgerPath, "/home/x/ledger.jsonl");
  });
}));

test("constants: PI_CACHE_RETENTION=long selects the long tier", () => withAgentDir(() => {
  withEnv({ PI_CACHE_RETENTION: "long" }, () => {
    assertEq(loadOptions().cacheRetentionLong, true);
  });
  withEnv({ PI_CACHE_RETENTION: "short" }, () => {
    assertEq(loadOptions().cacheRetentionLong, false, "only long selects it");
  });
}));

test("constants: pressure env overrides resolve", () => withAgentDir(() => {
  withEnv({
    PI_CACHE_PRESSURE_CONTINUATION: "0.4",
    PI_CACHE_PRESSURE_MAX_REQUESTS: "3",
    PI_CACHE_PRESSURE_DEGRADE_START: "0.3",
    PI_CACHE_PRESSURE_DEGRADE_FULL: "0.7",
  }, () => {
    const opts = loadOptions();
    assertEq(opts.pressureContinuation, 0.4);
    assertEq(opts.pressureMaxRequests, 3);
    assertEq(opts.pressureDegradeStart, 0.3);
    assertEq(opts.pressureDegradeFull, 0.7);
  });
}));
