/**
 * pi-cache — end-to-end extension wiring tests.
 * Loads the real index.ts factory against a mock pi and drives the event
 * surface: ledger telemetry, prefix normalization + churn, session
 * pinning, the default cold-window auto-compaction, the warm-cache
 * advisory, and the commands. Everything is fail-open; odd events must
 * never throw.
 */

import {
  test,
  assert,
  assertEq,
  assertMatches,
  assertJsonLine,
  scratchDir,
  waitFor,
} from "./harness.ts";
import { dirname, join } from "node:path";
import { existsSync, readFileSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { FAST_BRANCH_STUB, FAST_SUMMARY_STUB } from "../src/fastcompact.ts";
import { buildSessionProjection } from "@earendil-works/pi-coding-agent";

/** A mid-run turn: a tiny user prompt, a recent assistant tool call huge
 *  enough to cross pi's keep-recent budget, and its tool result. */
function toolTurnEntries() {
  const stamp = (i: number) => new Date(1700000000000 + i * 1000).toISOString();
  const entries = [
    {
      type: "message",
      id: "e1",
      parentId: null,
      timestamp: stamp(1),
      message: { role: "user", content: [{ type: "text", text: "start" }], timestamp: 1700000000000 },
    },
    {
      type: "message",
      id: "e2",
      parentId: "e1",
      timestamp: stamp(2),
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "x".repeat(90_000) },
          { type: "toolCall", id: "t1", name: "read", arguments: {} },
        ],
        timestamp: 1700000001000,
      },
    },
    {
      type: "message",
      id: "e3",
      parentId: "e2",
      timestamp: stamp(3),
      message: {
        role: "toolResult",
        toolCallId: "t1",
        content: [{ type: "text", text: "ok" }],
        timestamp: 1700000002000,
      },
    },
  ];
  return entries;
}

function toolTurnProjection() {
  return buildSessionProjection(toolTurnEntries() as never);
}

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

class MockPi {
  readonly handlers = new Map<string, Handler[]>();
  readonly entries: Array<{ kind: string; data: unknown }> = [];
  readonly commands = new Map<string, { description: string; handler: Handler }>();
  readonly tools = new Map<string, Record<string, unknown>>();

  on(name: string, handler: Handler): void {
    const list = this.handlers.get(name) ?? [];
    list.push(handler);
    this.handlers.set(name, list);
  }

  appendEntry(kind: string, data: unknown): void {
    this.entries.push({ kind, data });
  }

  registerCommand(
    name: string,
    def: { description: string; handler: Handler },
  ): void {
    this.commands.set(name, def);
  }

  registerTool(def: { name: string } & Record<string, unknown>): void {
    this.tools.set(def.name, def);
  }

  /** Run every handler for `name` in order; returns their results. */
  async emit(name: string, event: unknown, ctx: unknown): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const handler of this.handlers.get(name) ?? []) {
      results.push(await handler(event, ctx));
    }
    return results;
  }
}

function makeCtx(overrides: Record<string, unknown> = {}) {
  const compactCalls: Array<Record<string, unknown>> = [];
  const ctx = {
    getContextUsage: () => ({ percent: 85, tokens: 60_000 }),
    sessionManager: {
      getSessionId: () => "sess1",
      getSessionFile: () => "/x/s1.jsonl",
    },
    compact: (args: Record<string, unknown>) => {
      compactCalls.push(args);
    },
    ...overrides,
  };
  return { ctx, compactCalls };
}

function setEnv(overrides: Record<string, string>): void {
  for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
}

function unsetEnv(keys: string[]): void {
  for (const key of keys) delete process.env[key];
}

const PI_CACHE_KEYS = [
  "PI_CACHE_TELEMETRY",
  "PI_CACHE_DEDUP_TOOLS",
  "PI_CACHE_ANCHOR",
  "PI_CACHE_RETENTION_OVERRIDE",
  "PI_CACHE_CANONICALIZE",
  "PI_CACHE_SHARED_KEY",
  "PI_CACHE_FORCE_WARM",
  "PI_CACHE_ADVISORY",
  "PI_CACHE_CONTEXT_NOTICE",
  "PI_CACHE_COMPACTION_WARNING",
  "PI_CACHE_COMPACTION_WARN_PROBABILITY",
  "PI_CACHE_COMPACTION_WARN_LEAD_TURNS",
  "PI_CACHE_COMPACTION_WARN_MAX_HOLD_TURNS",
  "PI_CACHE_AUTO_COMPACT",
  "PI_CACHE_MIDTERM",
  "PI_CACHE_IDLE_TRIGGER",
  "PI_CACHE_BEFORE_TURN",
  "PI_CACHE_FAST_COMPACT",
  "PI_CACHE_FAST_BRANCH_SUMMARY",
  "PI_CACHE_LEDGER",
];

function assertToolNames(tools: Array<{ name: string }>, expected: string[]): void {
  assertEq(tools.length, expected.length, "tool count");
  for (let i = 0; i < expected.length; i++) {
    assertEq(tools[i].name, expected[i], `tool[${i}]`);
  }
}

test("extension: midterm fires at a turn boundary only at saturated half-full context", async () => {
  const root = join(scratchDir(), "midterm");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "1",
    // Unwarned path: the pre-warning behavior stays reachable with the warning off.
    PI_CACHE_COMPACTION_WARNING: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);

    // A cold turn gives the pressure model its cost basis.
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1001 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(root, "ledger.jsonl")), "ledger persisted");

    const costs = { cost: { input: 0.8, cacheRead: 0.2, cacheWrite: 0 } };
    // Below half full: never eligible, even at saturated pressure.
    const below = makeCtx({
      model: costs,
      getContextUsage: () => ({ percent: 40, tokens: 40_000, contextWindow: 100_000 }),
    });
    await pi.emit("turn_end", { turnIndex: 0 }, below.ctx);
    assertEq(below.compactCalls.length, 0, "below half full does not fire");

    // Half full, cold, economically saturated: a mid-run tool turn proposes
    // a boundary compaction draft and asks pi to continue the run.
    const saturated = makeCtx({
      model: costs,
      getContextUsage: () => ({ percent: 50, tokens: 50_000, contextWindow: 100_000 }),
      sessionManager: {
        getSessionId: () => "sess1",
        getSessionFile: () => "/x/s1.jsonl",
        buildSessionProjection: () => toolTurnProjection(),
      },
    });
    const prior = { type: "custom", customType: "other-ext", data: { n: 1 } };
    const results = await pi.emit(
      "turn_end",
      { turnIndex: 1, toolResults: [{}], entries: [prior], continue: false },
      saturated.ctx,
    );
    assertEq(saturated.compactCalls.length, 0, "draft path never calls ctx.compact");
    const boundary = results[0] as
      | {
          entries?: Array<{ type: string; summary?: string; firstKeptEntryId?: string }>;
          continue?: boolean;
        }
      | undefined;
    assertEq(boundary?.continue, true, "requests continuation");
    assertEq(boundary?.entries?.length, 2, "keeps the prior entry and adds the draft");
    assertEq(boundary?.entries?.[0], prior as never, "prior entry survives first, unchanged");
    const draft = boundary?.entries?.[1];
    assertEq(draft?.type, "compaction", "the compaction draft is last");
    assertEq(draft?.firstKeptEntryId, "e2", "keeps pi's cut point");
    assert(
      (draft?.summary ?? "").startsWith(FAST_SUMMARY_STUB),
      "uses the fast summary",
    );
    const afterMidterm = await pi.emit("turn_end", { turnIndex: 2 }, below.ctx);
    const notice = (afterMidterm[0] as { entries?: Array<{ customType?: string }> } | undefined)
      ?.entries?.[0];
    assertEq(notice?.customType, "pi-cache-context", "the notice re-arms after the midterm draft");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: run-ending midterm keeps prior entries and leaves continue unset", async () => {
  const root = join(scratchDir(), "midterm-run-end");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "1",
    // Unwarned path: the pre-warning behavior stays reachable with the warning off.
    PI_CACHE_COMPACTION_WARNING: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1001 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(root, "ledger.jsonl")), "ledger persisted");
    const saturated = makeCtx({
      model: { cost: { input: 0.8, cacheRead: 0.2, cacheWrite: 0 } },
      getContextUsage: () => ({ percent: 50, tokens: 50_000, contextWindow: 100_000 }),
      sessionManager: {
        getSessionId: () => "sess1",
        getSessionFile: () => "/x/s1.jsonl",
        buildSessionProjection: () => toolTurnProjection(),
      },
    });
    const a = { type: "custom", customType: "other-ext", data: { n: 1 } };
    const b = { type: "custom_message", customType: "other-ext", content: "x", display: false };
    const results = await pi.emit(
      "turn_end",
      { turnIndex: 1, toolResults: [], entries: [a, b], continue: true },
      saturated.ctx,
    );
    const boundary = results[0] as
      | { entries?: Array<{ type: string }>; continue?: boolean }
      | undefined;
    assertEq(boundary?.entries?.length, 3, "both prior entries kept plus the draft");
    assertEq(boundary?.entries?.[0], a as never, "first prior entry in order");
    assertEq(boundary?.entries?.[1], b as never, "second prior entry in order");
    assertEq(boundary?.entries?.[2]?.type, "compaction", "the compaction draft is last");
    assert(
      boundary !== undefined && !("continue" in boundary),
      "continue is absent so an earlier handler's request stands",
    );
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: a compaction draft appended last keeps earlier boundary entries in context", () => {
  const base = toolTurnEntries();
  const stamp = new Date(1700000010000).toISOString();
  const x = {
    type: "custom",
    id: "x1",
    parentId: "e3",
    timestamp: stamp,
    customType: "other-ext",
    data: {},
  };
  const c = {
    type: "compaction",
    id: "c1",
    parentId: "x1",
    timestamp: stamp,
    summary: FAST_SUMMARY_STUB,
    firstKeptEntryId: "e2",
    tokensBefore: 50_000,
  };
  const projection = buildSessionProjection([...base, x, c] as never, "c1");
  const ids = (projection.entries as Array<{ sourceEntry: { id: string } }>).map(
    (entry) => entry.sourceEntry.id,
  );
  assertEq(
    ids.join(","),
    "c1,e2,e3,x1",
    "compaction first, kept range from firstKeptEntryId, earlier draft retained",
  );
});

test("extension: midterm falls back to the aborting request without fast compaction", async () => {
  const root = join(scratchDir(), "midterm-fallback");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "0",
    // Unwarned path: the pre-warning behavior stays reachable with the warning off.
    PI_CACHE_COMPACTION_WARNING: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1001 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(root, "ledger.jsonl")), "ledger persisted");
    const saturated = makeCtx({
      model: { cost: { input: 0.8, cacheRead: 0.2, cacheWrite: 0 } },
      getContextUsage: () => ({ percent: 50, tokens: 50_000, contextWindow: 100_000 }),
      sessionManager: {
        getSessionId: () => "sess1",
        getSessionFile: () => "/x/s1.jsonl",
        buildSessionProjection: () => toolTurnProjection(),
      },
    });
    await pi.emit("turn_end", { turnIndex: 1, toolResults: [{}] }, saturated.ctx);
    assertEq(saturated.compactCalls.length, 1, "no fast summary -> aborting compaction request");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: default cold-window auto-compaction lifecycle", async () => {
  const root = join(scratchDir(), "e2e");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "1",
    // Unwarned path: the pre-warning behavior stays reachable with the warning off.
    PI_CACHE_COMPACTION_WARNING: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);

    assert(pi.commands.has("cache-stats"), "/cache-stats registered");
    assert(pi.commands.has("cache-settings"), "/cache-settings registered");

    // 1. Cold turn: ~0 cacheRead -> ledger row.
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 50, cacheRead: 5, cacheWrite: 950, totalTokens: 2005 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(root, "ledger.jsonl")), "ledger persisted");
    const ledgerLines = readFileSync(join(root, "ledger.jsonl"), "utf8").trimEnd().split("\n");
    assertEq(ledgerLines.length, 1);
    const row = assertJsonLine(ledgerLines[0]);
    assertEq(row.model, "m1");
    assertEq(row.cacheRead, 5);

    // 2. Prefix-head churn: two different models -> churn signal.
    const payloadA = {
      model: "model-a",
      messages: [{ role: "system", content: "sys" }],
      // Duplicates exercise the dedup transform; order is preserved.
      tools: [{ name: "z", description: "z" }, { name: "a", description: "a" }, { name: "z", description: "z" }],
    };
    const [normalizedA] = await pi.emit("before_provider_request", { payload: payloadA }, {});
    assertEq(normalizedA, payloadA, "same object reference returned");
    assertToolNames((normalizedA as { tools: Array<{ name: string }> }).tools, ["z", "a"]);

    await pi.emit("before_provider_request", { payload: { ...payloadA, model: "model-b" } }, {});

    // 3. turn_end + agent_settled: cold + churned + context 85% -> compact.
    const { ctx, compactCalls } = makeCtx();
    await pi.emit("turn_end", { turnIndex: 0 }, {});
    await pi.emit("agent_settled", {}, ctx);
    assertEq(compactCalls.length, 1, "cold+churned window compacts");
    const call = compactCalls[0];
    assert(typeof call.onError === "function", "onError callback bound");

    // 4. Compaction telemetry: pi's normal compaction completes.
    await pi.emit(
      "session_compact",
      { compactionEntry: { firstKeptEntryId: "E1", tokensBefore: 60_000, fromHook: true } },
      ctx,
    );
    const compEntry = pi.entries.find((e) => e.kind === "pi-cache-compaction");
    assert(compEntry !== undefined, "compaction telemetry appended");
    assertEq((compEntry.data as { keptEntryId: string }).keptEntryId, "E1");
    assertEq((compEntry.data as { fromExtension: boolean }).fromExtension, true);

    // 4b. Fast compaction override: with the switch on, any compaction
    // result is replaced by the byte-stable stub at pi's own cut point.
    const compactResults = await pi.emit(
      "session_before_compact",
      {
        preparation: { firstKeptEntryId: "E9", tokensBefore: 50_000, messagesToSummarize: [] },
        reason: "threshold",
      },
      ctx,
    );
    const fast = compactResults[0] as { compaction?: { summary: string; firstKeptEntryId: string } } | undefined;
    assert(fast?.compaction !== undefined, "fast override returned a compaction");
    assert(fast!.compaction!.summary.startsWith(FAST_SUMMARY_STUB), "stub first");
    assert(fast!.compaction!.summary.includes("entries before E9"), "transcript pointer present");
    assertEq(fast!.compaction!.firstKeptEntryId, "E9");

    // 4c. Fast branch-summary override: a /tree navigation that wants a
    // summary is replaced by the byte-stable branch stub, and none is
    // offered when the user did not ask for one.
    const treeResults = await pi.emit(
      "session_before_tree",
      { preparation: { userWantsSummary: true, entriesToSummarize: [{}, {}] } },
      ctx,
    );
    const tree = treeResults[0] as { summary?: { summary: string } } | undefined;
    assert(tree?.summary !== undefined, "fast branch summary returned");
    assertEq(tree!.summary!.summary, FAST_BRANCH_STUB);
    const noSummary = await pi.emit(
      "session_before_tree",
      { preparation: { userWantsSummary: false, entriesToSummarize: [{}, {}] } },
      ctx,
    );
    assertEq(noSummary[0], undefined, "no branch summary when not requested");

    // 5. /cache-stats reflects global + session ledger, live pressure,
    // churn, and compaction counts.
    let notified = "";
    const statsCtx = {
      getContextUsage: () => ({ tokens: 60_000, contextWindow: 100_000, percent: 60 }),
      ui: { notify: (text: string) => { notified = text; } },
    };
    await pi.commands.get("cache-stats")!.handler([], statsCtx as never);
    assert(notified.includes("pi-cache global (all time): 1 req"), "global stats: " + notified);
    assert(notified.includes("pi-cache session: 1 req"), "session stats: " + notified);
    assert(notified.includes("pressure "), "session pressure: " + notified);
    assert(notified.includes("head churn 1"), "stats reports churn: " + notified);
    assert(notified.includes("compactions 1"), "stats reports compact count: " + notified);

    // 6. /cache-settings renders the two-column custom view.
    let customCalled = false;
    let renderedText = "";
    const settingsCtx = {
      ui: {
        custom: async (factory: (tui: unknown, theme: { fg: (c: string, t: string) => string }, kb: unknown, done: () => void) => { render(w: number): string[] }) => {
          customCalled = true;
          const component = factory({}, { fg: (_c, t) => t }, {}, () => {});
          renderedText = component.render(80).join("\n");
        },
      },
      mode: "tui",
    };
    await pi.commands.get("cache-settings")!.handler([], settingsCtx as never);
    assert(customCalled, "the two-column custom view was requested");
    assert(renderedText.includes("Telemetry"), "renders the first option row");
    assert(renderedText.includes("Dedup tools"), "renders the visible option rows");

    // 7. Fail-open: garbage events never throw.
    await pi.emit("message_end", null, null);
    const [nullResult] = await pi.emit("before_provider_request", { payload: null }, {});
    assertEq(nullResult, null);
    await pi.emit("agent_settled", {}, {});
    await pi.emit("session_before_compact", { preparation: undefined }, {});
    await pi.emit("session_compact", null, {});
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: async auto-compact failure is fail-open", async () => {
  const root = join(scratchDir(), "e2e-failopen");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    // Unwarned path: the pre-warning behavior stays reachable with the warning off.
    PI_CACHE_COMPACTION_WARNING: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    const { ctx, compactCalls } = makeCtx();
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 50, cacheRead: 5, cacheWrite: 950, totalTokens: 2000 },
        },
      },
      { model: { id: "m1" } },
    );
    await pi.emit("turn_end", { turnIndex: 0 }, {});
    await pi.emit("agent_settled", {}, ctx);
    assertEq(compactCalls.length, 1, "cold context requests compaction");
    // pi invokes onError asynchronously after the handler returns; appending
    // to a stale extension ctx must not crash the process.
    pi.appendEntry = () => {
      throw new Error("extension ctx is stale");
    };
    const onError = compactCalls[0].onError as () => void;
    onError();
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: cache_compact queues and fires at the settled boundary", async () => {
  const root = join(scratchDir(), "e2e-compact-tool");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "1",
    // The explicit request must still fire with automatic compaction off.
    PI_CACHE_AUTO_COMPACT: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    const def = pi.tools.get("cache_compact") as Record<string, unknown> | undefined;
    assert(def !== undefined, "cache_compact registered");

    // A cold turn so the ledger has evidence for the reported state.
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 5, cacheWrite: 950, totalTokens: 1956 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(root, "ledger.jsonl")), "ledger persisted");

    const compactCalls: Array<Record<string, unknown>> = [];
    const ctx = {
      model: { id: "m1" },
      getContextUsage: () => ({ tokens: 60_000, contextWindow: 200_000, percent: 30 }),
      sessionManager: { getSessionId: () => "sess1" },
      compact: (args: Record<string, unknown>) => {
        compactCalls.push(args);
        (args.onComplete as (result: unknown) => void)?.({});
      },
    };
    const execute = def!.execute as (
      id: string,
      params: { reason?: string },
      signal: unknown,
      onUpdate: unknown,
      context: unknown,
    ) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>;

    const first = await execute("c1", { reason: "switch tasks" }, undefined, undefined, ctx);
    assertEq(first.details.duplicate, false, "first call requests");
    assert(first.content[0].text.includes("request queued"), "receipt states the queue");
    const second = await execute("c2", { reason: "again" }, undefined, undefined, ctx);
    assertEq(second.details.duplicate, true, "a second call coalesces");
    assertEq(compactCalls.length, 0, "the tool never compacts by itself");

    await pi.emit("agent_settled", {}, ctx);
    assertEq(compactCalls.length, 1, "the explicit request fires at settle");
    assertEq(typeof compactCalls[0].onError, "function", "failure callback bound");

    await pi.emit("agent_settled", {}, ctx);
    assertEq(compactCalls.length, 1, "the request is consumed exactly once");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: settings dismissal stays silent", async () => {
  const root = join(scratchDir(), "e2e-settings-dismiss");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    let errored = false;
    const original = console.error;
    console.error = () => {
      errored = true;
    };
    try {
      await pi.commands.get("cache-settings")!.handler([], {
        ui: { custom: () => Promise.resolve(undefined) },
        mode: "tui",
      } as never);
    } finally {
      console.error = original;
    }
    assertEq(errored, false, "a dismissed view prints nothing");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: settings custom-view failure falls back to the listing", async () => {
  const root = join(scratchDir(), "e2e-settings-throw");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    let printed = false;
    const notices: Array<{ message: string; kind?: string }> = [];
    const original = console.error;
    console.error = () => {
      printed = true;
    };
    try {
      await pi.commands.get("cache-settings")!.handler([], {
        ui: {
          custom: () => Promise.reject(new Error("no view")),
          notify: (message: string, kind?: string) => notices.push({ message, kind }),
        },
        mode: "tui",
      } as never);
    } finally {
      console.error = original;
    }
    assertEq(notices.length, 1, "a throwing view reports instead of only printing");
    assertEq(notices[0].kind, "error");
    assert(notices[0].message.includes("no view"), "the reason is carried");
    assert(notices[0].message.includes("Telemetry"), "the listing still answers");
    assertEq(printed, false, "the interactive path does not also write to stderr");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: input defers a cold prompt until compaction completes", async () => {
  const root = join(scratchDir(), "e2e-before-turn");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 50, cacheRead: 5, cacheWrite: 950, totalTokens: 2000 },
        },
      },
      { model: { id: "m1" } },
    );
    await pi.emit("turn_end", { turnIndex: 0 }, {});
    let completed = false;
    const compactCtx = {
      getContextUsage: () => ({ percent: 85, tokens: 60_000 }),
      compact: (args: Record<string, unknown>) => {
        (args.onComplete as (() => void) | undefined)?.();
        completed = true;
      },
    };
    await pi.emit("input", { text: "hello", source: "interactive" }, compactCtx);
    assertEq(completed, true, "the prompt was deferred until compaction completed");
    // The warming observer is observational and must never throw; a landed
    // refresh in the session tail is reconciled alongside the decision.
    await pi.emit(
      "cache_warming_decision",
      { action: "warm" },
      {
        sessionManager: {
          getEntries: () => [
            { type: "message", id: "m1" },
            { type: "usage", id: "w1", kind: "cache_warm", timestamp: new Date().toISOString() },
          ],
        },
      },
    );
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: idle trigger fires at TTL expiry", async () => {
  const root = join(scratchDir(), "e2e-idle-ttl");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "0",
    PI_CACHE_TTL_SECONDS: "1",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    const compactCalls: Array<Record<string, unknown>> = [];
    const ctx = {
      getContextUsage: () => ({ percent: 85, tokens: 60_000 }),
      isIdle: () => true,
      sessionManager: { getSessionId: () => "sess1" },
      compact: (args: Record<string, unknown>) => {
        compactCalls.push(args);
        (args.onComplete as (() => void) | undefined)?.();
      },
    };
    // A warm cache is not compacted at settle without fast compaction.
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 100, output: 50, cacheRead: 900, cacheWrite: 0, totalTokens: 1050 },
        },
      },
      { model: { id: "m1" } },
    );
    await pi.emit("turn_end", { turnIndex: 0 }, {});
    await pi.emit("agent_settled", {}, ctx);
    assertEq(compactCalls.length, 0, "warm settle does not compact");
    await waitFor(() => compactCalls.length >= 1, "idle TTL compaction fired", 2500);
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: startup sweeps a stale model-params atomic temp", async () => {
  const root = join(scratchDir(), "gc-params");
  mkdirSync(root, { recursive: true });
  // The default model-params path sits beside the ledger, so this temp is
  // the one an interrupted pull would leave behind.
  const stale = join(root, "model-params.json.999.tmp");
  writeFileSync(stale, "{}");
  const old = new Date(0);
  utimesSync(stale, old, old);
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    factory(new MockPi() as never);
    assertEq(existsSync(stale), false, "stale params temp swept at startup");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: warm-cache advisory is observational", async () => {
  const root = join(scratchDir(), "e2e-warm");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_ADVISORY: "1",
    PI_CACHE_FAST_COMPACT: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);

    // Warm usage: 90% cacheRead.
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 100, output: 50, cacheRead: 900, cacheWrite: 100, totalTokens: 1150 },
        },
      },
      { model: { id: "m1" } },
    );
    // A warm-cache compaction at a large size gets an advisory, and the
    // built-in proposal object is returned untouched (listener returns
    // nothing, so pi's own compaction proceeds).
    const results = await pi.emit(
      "session_before_compact",
      {
        preparation: { tokensBefore: 60_000, messagesToSummarize: ["a", "b"], firstKeptEntryId: "E1" },
        reason: "threshold",
      },
      {},
    );
    const advisory = pi.entries.find((e) => e.kind === "pi-cache-advisory");
    assert(advisory !== undefined, "advisory emitted for warm compaction");
    assertMatches(String((advisory.data as { message: string }).message), /warm cache/);
    assertEq(results[0], undefined, "listener returns nothing (observational)");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: disabled features short-circuit", async () => {
  const root = join(scratchDir(), "e2e-off");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_AUTO_COMPACT: "0",
    PI_CACHE_PIN_SESSION: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    const { ctx, compactCalls } = makeCtx();
    await pi.emit("message_end", {
      message: {
        role: "assistant",
        usage: { input: 1000, output: 50, cacheRead: 0, cacheWrite: 950, totalTokens: 2000 },
      },
    }, { model: { id: "m1" } });
    await pi.emit("turn_end", { turnIndex: 0 }, {});
    await pi.emit("agent_settled", {}, ctx);
    assertEq(compactCalls.length, 0, "auto-compact disabled never compacts");
    const headers: Record<string, string> = {};
    await pi.emit("before_provider_headers", { headers }, {});
    assertEq(headers["x-session-id"], undefined, "no header injection when disabled");
    let notified = "";
    const statsCtx = { ui: { notify: (text: string) => { notified = text; } } };
    await pi.commands.get("cache-stats")!.handler([], statsCtx as never);
    assert(notified.includes("compactions 0"), "no compactions recorded");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: fast-compaction switch toggles and persists", async () => {
  const root = join(scratchDir(), "e2e-switch");
  mkdirSync(root, { recursive: true });
  const settingsFile = join(root, "settings.json");
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(settingsFile),
    PI_CACHE_AUTO_COMPACT: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    const ctx = {};

    const before = await pi.emit(
      "session_before_compact",
      { preparation: { firstKeptEntryId: "E1", tokensBefore: 10, messagesToSummarize: [] }, reason: "manual" },
      ctx,
    );
    assert(before[0] !== undefined, "fast compaction on by default");

    // Drive the two-column view: select the Fast compaction row and
    // confirm it, which must flip the switch off, persist, and notify.
    let view: { selectItem(id: string): void; handleInput(data: string): void } | undefined;
    let notified = "";
    const settingsCtx = {
      mode: "tui",
      ui: {
        custom: async (
          factory: (
            tui: unknown,
            theme: { fg: (c: string, t: string) => string },
            kb: unknown,
            done: () => void,
          ) => { selectItem(id: string): void; handleInput(data: string): void },
        ): Promise<void> => {
          view = factory({}, { fg: (_c, t) => t }, {}, () => {});
        },
        notify: (text: string) => {
          notified = text;
        },
      },
    };
    await pi.commands.get("cache-settings")!.handler([], settingsCtx as never);
    assert(view !== undefined, "switch row present");
    view.selectItem("fastCompaction");
    view.handleInput("\r");
    assert(notified.includes("Fast compaction false"), "notification: " + notified);
    const saved = JSON.parse(readFileSync(settingsFile, "utf8")) as { piCache?: { fastCompaction?: boolean } };
    assertEq(saved.piCache?.fastCompaction, false, "switch persisted off");

    const after = await pi.emit(
      "session_before_compact",
      { preparation: { firstKeptEntryId: "E2", tokensBefore: 10, messagesToSummarize: [] }, reason: "threshold" },
      ctx,
    );
    assertEq(after[0], undefined, "fast compaction off after toggle");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: fast branch-summary switch toggles independently", async () => {
  const root = join(scratchDir(), "e2e-branch-switch");
  mkdirSync(root, { recursive: true });
  const settingsFile = join(root, "settings.json");
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(settingsFile),
    PI_CACHE_AUTO_COMPACT: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    const ctx = {};

    const treePrep = { preparation: { userWantsSummary: true, entriesToSummarize: [{}, {}] } };
    const before = await pi.emit("session_before_tree", treePrep, ctx);
    assert(before[0] !== undefined, "fast branch summary on by default");

    let view: { selectItem(id: string): void; handleInput(data: string): void } | undefined;
    const settingsCtx = {
      mode: "tui",
      ui: {
        custom: async (
          factory: (
            tui: unknown,
            theme: { fg: (c: string, t: string) => string },
            kb: unknown,
            done: () => void,
          ) => { selectItem(id: string): void; handleInput(data: string): void },
        ): Promise<void> => {
          view = factory({}, { fg: (_c, t) => t }, {}, () => {});
        },
        notify: () => {},
      },
    };
    await pi.commands.get("cache-settings")!.handler([], settingsCtx as never);
    assert(view !== undefined, "branch switch row present");
    view.selectItem("fastBranchSummary");
    view.handleInput("\r");
    const saved = JSON.parse(readFileSync(settingsFile, "utf8")) as {
      piCache?: { fastBranchSummary?: boolean };
    };
    assertEq(saved.piCache?.fastBranchSummary, false, "branch switch persisted off");

    const after = await pi.emit("session_before_tree", treePrep, ctx);
    assertEq(after[0], undefined, "branch summary off after toggle");
    const comp = await pi.emit(
      "session_before_compact",
      { preparation: { firstKeptEntryId: "E1", tokensBefore: 10, messagesToSummarize: [] }, reason: "manual" },
      ctx,
    );
    assert(comp[0] !== undefined, "compaction switch unaffected");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: fast digest appends the span record and toggles independently", async () => {
  const root = join(scratchDir(), "e2e-digest-switch");
  mkdirSync(root, { recursive: true });
  const settingsFile = join(root, "settings.json");
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(settingsFile),
    PI_CACHE_AUTO_COMPACT: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    const ctx = {};

    // Default on: the fast proposal carries the digest after the stub.
    const prep = {
      preparation: {
        firstKeptEntryId: "E7",
        tokensBefore: 40_000,
        messagesToSummarize: [
          { role: "user", content: "repair the ledger" },
          { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }] },
        ],
        fileOps: { read: new Set(["ledger.ts"]), edited: new Set() },
      },
      reason: "threshold",
    };
    const before = await pi.emit("session_before_compact", prep, ctx);
    const fast = before[0] as { compaction?: { summary: string } } | undefined;
    assert(fast?.compaction !== undefined, "fast override present");
    assert(fast!.compaction!.summary.startsWith(FAST_SUMMARY_STUB), "stub first");
    assert(fast!.compaction!.summary.includes("- U: repair the ledger"), "turn record");
    assert(fast!.compaction!.summary.includes("Files read: ledger.ts"), "file record");

    // Toggle it off through the two-column view: the stub stands alone.
    let view: { selectItem(id: string): void; handleInput(data: string): void } | undefined;
    const settingsCtx = {
      mode: "tui",
      ui: {
        custom: async (
          factory: (
            tui: unknown,
            theme: { fg: (c: string, t: string) => string },
            kb: unknown,
            done: () => void,
          ) => { selectItem(id: string): void; handleInput(data: string): void },
        ): Promise<void> => {
          view = factory({}, { fg: (_c, t) => t }, {}, () => {});
        },
        notify: () => {},
      },
    };
    await pi.commands.get("cache-settings")!.handler([], settingsCtx as never);
    assert(view !== undefined, "digest switch row present");
    view.selectItem("fastDigest");
    view.handleInput("\r");
    const saved = JSON.parse(readFileSync(settingsFile, "utf8")) as {
      piCache?: { fastDigest?: boolean };
    };
    assertEq(saved.piCache?.fastDigest, false, "digest switch persisted off");

    const after = await pi.emit("session_before_compact", prep, ctx);
    const fastAfter = after[0] as { compaction?: { summary: string } } | undefined;
    assert(fastAfter?.compaction !== undefined, "fast compaction unaffected");
    // This test's ctx carries no sessionManager, so no transcript pointer:
    // the legacy stub stands alone after the digest toggle.
    assertEq(fastAfter!.compaction!.summary, FAST_SUMMARY_STUB, "stub only after toggle");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: fast compaction bounds an oversized kept window", async () => {
  const root = join(scratchDir(), "e2e-kept-window");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_AUTO_COMPACT: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    const projected = (id: string, role: string, text: string) => ({
      sourceEntry: { type: "message", id },
      messages: [{ role, content: [{ type: "text", text }] }],
    });
    const entries = [
      projected("e1", "user", "old"),
      projected("e2", "assistant", "x".repeat(400_000)),
      projected("e3", "user", "next"),
    ];
    const ctx = {
      sessionManager: {
        getSessionFile: () => "/x/s1.jsonl",
        buildSessionProjection: () => ({ entries, messages: [] }),
      },
    };
    const results = await pi.emit(
      "session_before_compact",
      {
        preparation: {
          firstKeptEntryId: "e2",
          tokensBefore: 200_000,
          messagesToSummarize: [{ role: "user", content: "earlier" }],
          settings: { keepRecentTokens: 20_000 },
        },
        reason: "overflow",
      },
      ctx,
    );
    const compaction = (results[0] as { compaction?: { firstKeptEntryId: string } } | undefined)
      ?.compaction;
    assert(compaction !== undefined, "fast override present");
    assertEq(compaction!.firstKeptEntryId, "e3", "cut advanced past the oversized entry");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: option rows toggle, persist, and take effect", async () => {
  const root = join(scratchDir(), "e2e-option-switch");
  mkdirSync(root, { recursive: true });
  const settingsFile = join(root, "settings.json");
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(settingsFile),
    PI_CACHE_AUTO_COMPACT: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);

    // One recorded turn makes the ledger non-empty.
    const usageEvent = {
      message: {
        role: "assistant",
        usage: { input: 1000, output: 50, cacheRead: 5, cacheWrite: 950, totalTokens: 2000 },
      },
    };
    await pi.emit("message_end", usageEvent, { model: { id: "m1" } });
    let notified = "";
    const statsCtx = {
      getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
      ui: {
        notify: (text: string) => {
          notified = text;
        },
      },
    };
    await pi.commands.get("cache-stats")!.handler([], statsCtx as never);
    assert(notified.includes("global (all time): 1 req"), "telemetry on records the turn: " + notified);

    // Toggle Telemetry off through the two-column view.
    let view: { selectItem(id: string): void; handleInput(data: string): void } | undefined;
    const settingsCtx = {
      mode: "tui",
      ui: {
        custom: async (
          factory: (
            tui: unknown,
            theme: { fg: (c: string, t: string) => string },
            kb: unknown,
            done: () => void,
          ) => { selectItem(id: string): void; handleInput(data: string): void },
        ): Promise<void> => {
          view = factory({}, { fg: (_c, t) => t }, {}, () => {});
        },
        notify: (text: string) => {
          notified = text;
        },
      },
    };
    await pi.commands.get("cache-settings")!.handler([], settingsCtx as never);
    assert(view !== undefined, "telemetry row present");
    view.selectItem("telemetry");
    view.handleInput("\r");
    assert(notified.includes("Telemetry false"), "notification: " + notified);
    const saved = JSON.parse(readFileSync(settingsFile, "utf8")) as { piCache?: { telemetry?: boolean } };
    assertEq(saved.piCache?.telemetry, false, "telemetry persisted off");

    // A second turn is dropped, so the ledger stays at one row.
    await pi.emit("message_end", usageEvent, { model: { id: "m1" } });
    await pi.commands.get("cache-stats")!.handler([], statsCtx as never);
    assert(notified.includes("global (all time): 1 req"), "telemetry off drops the new turn: " + notified);
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: /cache-settings restore clears the stored overrides", async () => {
  const root = join(scratchDir(), "e2e-restore");
  mkdirSync(root, { recursive: true });
  const settingsFile = join(root, "settings.json");
  writeFileSync(
    settingsFile,
    JSON.stringify({ piCache: { telemetry: false, anchor: false } }) + "\n",
    { mode: 0o600 },
  );
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(settingsFile),
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    let notified = "";
    const notifyCtx = {
      mode: "print",
      ui: { notify: (text: string) => { notified = text; } },
    };
    await pi.commands.get("cache-settings")!.handler("restore", notifyCtx as never);
    assert(notified.includes("Restored pi-cache default configuration"), "notify: " + notified);
    assertEq(readFileSync(settingsFile, "utf8").trim(), "{}", "overrides cleared");

    // The `reset` alias behaves the same.
    await pi.commands.get("cache-settings")!.handler("reset", notifyCtx as never);
    assert(notified.includes("Restored pi-cache default configuration"), "alias: " + notified);

    // The stderr fallback listing still names the action row.
    let printed = "";
    const original = console.error;
    console.error = (line?: unknown) => {
      printed += String(line);
    };
    try {
      await pi.commands.get("cache-settings")!.handler("", { mode: "print" } as never);
    } finally {
      console.error = original;
    }
    assert(printed.includes("Restore default configuration"), "fallback lists the row");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: the pricing pull follows the model's endpoint, not a provider name", async () => {
  const root = join(scratchDir(), "params-gate");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_MODEL_PARAMS: join(root, "model-params.json"),
    PI_CACHE_MODEL_PARAMS_URL: "https://pricing.example.com/models",
  });
  const fetched: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    fetched.push(url);
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "m1", pricing: { prompt: "0.000001" } }] }),
    };
  }) as typeof fetch;
  try {
    const { default: factory } = await import("../src/index.ts");
    const mock = new MockPi();
    factory(mock as never);

    // A model served from another origin is not priced from this catalog.
    await mock.emit(
      "session_start",
      {},
      { model: { provider: "pricing", id: "m1", baseUrl: "https://api.other.example.com/v1" } },
    );
    assertEq(fetched.length, 0, "an unrelated endpoint is never pulled");

    // The same provider name on the priced origin is.
    await mock.emit(
      "session_start",
      {},
      { model: { provider: "any", id: "m1", baseUrl: "https://pricing.example.com/v1" } },
    );
    assertEq(fetched.length, 1, "the priced origin is pulled");
    assertEq(fetched[0], "https://pricing.example.com/models", "the configured endpoint");
  } finally {
    globalThis.fetch = originalFetch;
    unsetEnv([...PI_CACHE_KEYS, "PI_CACHE_MODEL_PARAMS", "PI_CACHE_MODEL_PARAMS_URL"]);
  }
});

test("extension: fetched rates price the model only on the priced origin", async () => {
  const root = join(scratchDir(), "params-costs");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_MODEL_PARAMS: join(root, "model-params.json"),
    PI_CACHE_MODEL_PARAMS_URL: "https://pricing.example.com/models",
    PI_CACHE_PRESSURE_MIN_TOKENS: "1",
    PI_CACHE_AUTO_COMPACT: "0",
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: [{ id: "m1", pricing: { prompt: "0.000001", input_cache_read: "0.00000001" } }] }),
  })) as unknown as typeof fetch;
  try {
    const { default: factory } = await import("../src/index.ts");
    const mock = new MockPi();
    factory(mock as never);
    const priced = { model: { provider: "any", id: "m1", baseUrl: "https://pricing.example.com/v1" } };
    await mock.emit("session_start", {}, priced);
    // A warm turn: the cache carries almost the whole request, so the read
    // rate the fetched prices set is what the economics compares.
    await mock.emit(
      "message_end",
      { message: { role: "assistant", usage: { input: 10, output: 10, cacheRead: 990, cacheWrite: 0, totalTokens: 1010 } } },
      priced,
    );
    await waitFor(() => existsSync(join(root, "model-params.json")), "snapshot persisted");

    const statsText = async (model: Record<string, unknown>): Promise<string> => {
      let notified = "";
      const statsCtx = {
        getContextUsage: () => ({ percent: 40, tokens: 40_000, contextWindow: 100_000 }),
        ui: { notify: (text: string) => { notified = text; } },
        ...model,
      };
      await mock.commands.get("cache-stats")!.handler([], statsCtx as never);
      return notified;
    };
    const piRates = { cost: { input: 1, cacheRead: 1, cacheWrite: 0 } };
    const pressureOf = (text: string): number => {
      const match = /pressure ([\d.]+)/.exec(text);
      assert(match !== null, "pressure rendered: " + text);
      return Number(match![1]);
    };
    const pricedPressure = pressureOf(await statsText({ model: { ...priced.model, ...piRates } }));
    const otherPressure = pressureOf(
      await statsText({ model: { ...priced.model, baseUrl: "https://api.other.example.com/v1", ...piRates } }),
    );
    // The fetched read rate makes continuing nearly free, so the priced
    // origin sees no economics pressure where pi's own rates still do.
    assert(pricedPressure < otherPressure, "fetched rates price the priced origin");
    assert(otherPressure > 0, "pi's own rates still pressure the other origin");
  } finally {
    globalThis.fetch = originalFetch;
    unsetEnv([...PI_CACHE_KEYS, "PI_CACHE_MODEL_PARAMS", "PI_CACHE_MODEL_PARAMS_URL", "PI_CACHE_PRESSURE_MIN_TOKENS"]);
  }
});

test("extension: turn_end adds one context notice per changed response", async () => {
  const root = join(scratchDir(), "context-notice-wiring");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    const usage = { percent: 40, tokens: 40_000, contextWindow: 100_000 };
    const ctx = makeCtx({ getContextUsage: () => usage }).ctx;
    const turn = { turnIndex: 0, toolResults: [{}], message: { stopReason: "toolUse" } };

    const first = (await pi.emit("turn_end", turn, ctx))[0] as
      | { entries?: Array<{ customType?: string }>; continue?: boolean }
      | undefined;
    assertEq(first?.entries?.[0]?.customType, "pi-cache-context", "adds the notice");
    assertEq(first?.continue, undefined, "does not request a turn");

    const repeat = await pi.emit("turn_end", turn, ctx);
    assertEq(repeat[0], undefined, "unchanged usage gives no entry");

    await pi.emit("session_compact", {}, ctx);
    const afterCompact = (await pi.emit("turn_end", turn, ctx))[0] as
      | { entries?: Array<{ customType?: string }> }
      | undefined;
    assertEq(
      afterCompact?.entries?.[0]?.customType,
      "pi-cache-context",
      "compaction re-arms the notice",
    );

    const changed = makeCtx({
      getContextUsage: () => ({ percent: 41, tokens: 41_000, contextWindow: 100_000 }),
    }).ctx;
    const aborted = await pi.emit(
      "turn_end",
      { turnIndex: 1, toolResults: [], message: { stopReason: "aborted" } },
      changed,
    );
    assertEq(aborted[0], undefined, "aborted responses are skipped");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: context notice honors PI_CACHE_CONTEXT_NOTICE=0", async () => {
  const root = join(scratchDir(), "context-notice-off");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "0",
    PI_CACHE_CONTEXT_NOTICE: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    const ctx = makeCtx({
      getContextUsage: () => ({ percent: 40, tokens: 40_000, contextWindow: 100_000 }),
    }).ctx;
    const result = await pi.emit(
      "turn_end",
      { turnIndex: 0, toolResults: [], message: { stopReason: "stop" } },
      ctx,
    );
    assertEq(result[0], undefined, "the flag disables the notice");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: a throwing usage reader never breaks the turn", async () => {
  const root = join(scratchDir(), "context-notice-throw");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "0",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    const ctx = makeCtx({
      getContextUsage: () => {
        throw new Error("usage unavailable");
      },
    }).ctx;
    const result = await pi.emit(
      "turn_end",
      { turnIndex: 0, toolResults: [], message: { stopReason: "stop" } },
      ctx,
    );
    assertEq(result[0], undefined, "the notice fails open");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: compaction warning blocks tools until acknowledged, then midterm compacts after the lead", async () => {
  const root = join(scratchDir(), "compaction-warning-midterm");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "1",
    PI_CACHE_COMPACTION_WARN_LEAD_TURNS: "1",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1001 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(root, "ledger.jsonl")), "ledger persisted");
    const { ctx, compactCalls } = makeCtx({
      model: { cost: { input: 0.8, cacheRead: 0.2, cacheWrite: 0 } },
      getContextUsage: () => ({ percent: 50, tokens: 50_000, contextWindow: 100_000 }),
      sessionManager: {
        getSessionId: () => "sess1",
        getSessionFile: () => "/x/s1.jsonl",
        buildSessionProjection: () => toolTurnProjection(),
      },
    });

    const first = await pi.emit("turn_end", { turnIndex: 0, toolResults: [{}] }, ctx);
    const boundary = first[0] as
      | { entries?: Array<{ type: string; customType?: string }>; continue?: boolean }
      | undefined;
    assertEq(
      boundary?.entries?.some((entry) => entry.type === "compaction"),
      false,
      "midterm draft is held until the warning is acknowledged",
    );
    assertEq(
      boundary?.entries?.at(-1)?.customType,
      "pi-cache-compaction-warning",
      "the warning is the last tail entry",
    );

    const blocked = await pi.emit("tool_call", { toolName: "read" });
    assert(
      blocked.some(
        (result) =>
          (result as { block?: boolean; reason?: string } | undefined)?.block === true &&
          /cache_compaction_ack/.test(
            (result as { reason?: string } | undefined)?.reason ?? "",
          ),
      ),
      "read is blocked until acknowledged",
    );
    const exempt = await pi.emit("tool_call", { toolName: "cache_compact" });
    assertEq(
      exempt.some((result) =>
        /cache_compaction_ack/.test(
          (result as { reason?: string } | undefined)?.reason ?? "",
        ),
      ),
      false,
      "cache_compact is exempt from the warning gate",
    );
    const pre = await pi.emit("tool_call", { toolName: "pre_cache" });
    assertEq(
      pre.some((result) =>
        /cache_compaction_ack/.test(
          (result as { reason?: string } | undefined)?.reason ?? "",
        ),
      ),
      false,
      "pre_cache is exempt from the warning gate",
    );

    const ack = pi.tools.get("cache_compaction_ack") as
      | { execute?: () => Promise<{ details?: { acknowledged?: boolean } }> }
      | undefined;
    assert(ack?.execute !== undefined, "cache_compaction_ack registered");
    const ackResult = await ack!.execute!();
    assertEq(ackResult.details?.acknowledged, true, "acknowledged");
    const afterAck = await pi.emit("tool_call", { toolName: "read" });
    assertEq(
      afterAck.some((result) =>
        /cache_compaction_ack/.test(
          (result as { reason?: string } | undefined)?.reason ?? "",
        ),
      ),
      false,
      "read is unblocked after acknowledgement",
    );

    const ackTurn = await pi.emit("turn_end", { turnIndex: 1, toolResults: [{}] }, ctx);
    const ackBoundary = ackTurn[0] as
      | { entries?: Array<{ type: string; customType?: string }> }
      | undefined;
    assertEq(
      ackBoundary?.entries?.some((entry) => entry.type === "compaction") ?? false,
      false,
      "midterm waits the lead turns after acknowledgement",
    );
    const afterLead = await pi.emit("turn_end", { turnIndex: 2, toolResults: [{}] }, ctx);
    const compactionBoundary = afterLead[0] as
      | { entries?: Array<{ type: string }>; continue?: boolean }
      | undefined;
    assertEq(
      compactionBoundary?.entries?.at(-1)?.type,
      "compaction",
      "the midterm draft runs after the lead turns",
    );
    assertEq(compactionBoundary?.continue, true, "the draft continues the run");
    assertEq(compactCalls.length, 0, "the draft path never calls ctx.compact");

    const afterCompaction = await pi.emit(
      "turn_end",
      { turnIndex: 3, toolResults: [{}] },
      ctx,
    );
    const cooldown = afterCompaction[0] as
      | { entries?: Array<{ customType?: string }> }
      | undefined;
    assertEq(
      cooldown?.entries?.some((entry) => entry.customType === "pi-cache-compaction-warning"),
      false,
      "no new warning during the cooldown",
    );
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: settled compaction waits until the warning was seen", async () => {
  const root = join(scratchDir(), "compaction-warning-settle");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "1",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1001 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(root, "ledger.jsonl")), "ledger persisted");
    const { ctx, compactCalls } = makeCtx({
      model: { cost: { input: 0.8, cacheRead: 0.2, cacheWrite: 0 } },
      getContextUsage: () => ({ percent: 60, tokens: 60_000, contextWindow: 100_000 }),
    });
    const warned = await pi.emit("turn_end", { turnIndex: 0 }, ctx);
    const warning = (warned[0] as { entries?: Array<{ customType?: string }> } | undefined)
      ?.entries?.find((entry) => entry.customType === "pi-cache-compaction-warning");
    assert(warning !== undefined, "warning raised");
    await pi.emit("agent_settled", {}, ctx);
    assertEq(compactCalls.length, 0, "settle waits until the warning is seen");
    await pi.emit("turn_end", { turnIndex: 0 }, ctx);
    await pi.emit("agent_settled", {}, ctx);
    assertEq(compactCalls.length, 1, "settle compacts once the warning was seen");
    await pi.emit(
      "session_compact",
      { compactionEntry: { firstKeptEntryId: "E1", tokensBefore: 60_000, fromHook: true } },
      ctx,
    );
    const after = await pi.emit("tool_call", { toolName: "read" });
    assertEq(
      after.some((result) =>
        /cache_compaction_ack/.test(
          (result as { reason?: string } | undefined)?.reason ?? "",
        ),
      ),
      false,
      "compaction clears the gate",
    );
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: session_start and disabling the warning lift the gate", async () => {
  const root = join(scratchDir(), "compaction-warning-reset");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "1",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1001 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(root, "ledger.jsonl")), "ledger persisted");
    const { ctx } = makeCtx({
      model: { cost: { input: 0.8, cacheRead: 0.2, cacheWrite: 0 } },
      getContextUsage: () => ({ percent: 50, tokens: 50_000, contextWindow: 100_000 }),
      sessionManager: {
        getSessionId: () => "sess1",
        getSessionFile: () => "/x/s1.jsonl",
        buildSessionProjection: () => toolTurnProjection(),
      },
    });
    await pi.emit("turn_end", { turnIndex: 0, toolResults: [{}] }, ctx);
    const blocked = await pi.emit("tool_call", { toolName: "read" });
    assert(
      blocked.some((result) => (result as { block?: boolean } | undefined)?.block === true),
      "gate armed",
    );
    await pi.emit("session_start", { reason: "new" }, ctx);
    const afterStart = await pi.emit("tool_call", { toolName: "read" });
    assertEq(
      afterStart.some((result) => (result as { block?: boolean } | undefined)?.block === true),
      false,
      "session_start lifts the gate",
    );

    const offRoot = join(scratchDir(), "compaction-warning-off");
    mkdirSync(offRoot, { recursive: true });
    setEnv({
      PI_CACHE_LEDGER: join(offRoot, "ledger.jsonl"),
      PI_CODING_AGENT_DIR: dirname(join(offRoot, "settings.json")),
      PI_CACHE_FAST_COMPACT: "1",
      PI_CACHE_COMPACTION_WARNING: "0",
    });
    const offPi = new MockPi();
    factory(offPi as never);
    await offPi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1001 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(offRoot, "ledger.jsonl")), "ledger persisted");
    const off = makeCtx({
      model: { cost: { input: 0.8, cacheRead: 0.2, cacheWrite: 0 } },
      getContextUsage: () => ({ percent: 50, tokens: 50_000, contextWindow: 100_000 }),
      sessionManager: {
        getSessionId: () => "sess2",
        getSessionFile: () => "/x/s2.jsonl",
        buildSessionProjection: () => toolTurnProjection(),
      },
    });
    const offResult = await offPi.emit("turn_end", { turnIndex: 0, toolResults: [{}] }, off.ctx);
    const offEntries = (offResult[0] as { entries?: Array<{ customType?: string }> } | undefined)
      ?.entries ?? [];
    assertEq(
      offEntries.some((entry) => entry.customType === "pi-cache-compaction-warning"),
      false,
      "disabled never warns",
    );
    const offTool = await offPi.emit("tool_call", { toolName: "read" });
    assertEq(
      offTool.some((result) => (result as { block?: boolean } | undefined)?.block === true),
      false,
      "disabled never blocks",
    );
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: a hold lifts the gate, suppresses midterm and settle, then the warning returns", async () => {
  const root = join(scratchDir(), "compaction-warning-hold");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "1",
    PI_CACHE_COMPACTION_WARN_LEAD_TURNS: "1",
    PI_CACHE_COMPACTION_WARN_MAX_HOLD_TURNS: "10",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1001 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(root, "ledger.jsonl")), "ledger persisted");
    const { ctx, compactCalls } = makeCtx({
      model: { cost: { input: 0.8, cacheRead: 0.2, cacheWrite: 0 } },
      getContextUsage: () => ({ percent: 50, tokens: 50_000, contextWindow: 100_000 }),
      sessionManager: {
        getSessionId: () => "sess1",
        getSessionFile: () => "/x/s1.jsonl",
        buildSessionProjection: () => toolTurnProjection(),
      },
    });
    const ack = pi.tools.get("cache_compaction_ack") as
      | {
          execute: (id: string, params?: { holdTurns?: number }) => Promise<{
            content: Array<{ text: string }>;
            details: { outcome?: string; acknowledged?: boolean; holdTurns?: number };
            isError?: boolean;
          }>;
        }
      | undefined;
    assert(ack?.execute !== undefined, "cache_compaction_ack registered");

    const first = await pi.emit("turn_end", { turnIndex: 0, toolResults: [{}] }, ctx);
    const boundary = first[0] as
      | { entries?: Array<{ type: string; customType?: string }> }
      | undefined;
    assertEq(
      boundary?.entries?.at(-1)?.customType,
      "pi-cache-compaction-warning",
      "warning raised",
    );

    const heldResult = await ack!.execute("c1", { holdTurns: 2 });
    assertEq(heldResult.details.outcome, "held", "hold granted");
    assertEq(heldResult.details.holdTurns, 2, "hold turns");
    const readOpen = await pi.emit("tool_call", { toolName: "read" });
    assertEq(
      readOpen.some((result) => (result as { block?: boolean } | undefined)?.block === true),
      false,
      "read is unblocked during a hold",
    );

    for (const turnIndex of [1, 2]) {
      const heldTurn = await pi.emit("turn_end", { turnIndex, toolResults: [{}] }, ctx);
      const heldBoundary = heldTurn[0] as
        | { entries?: Array<{ type: string; customType?: string }> }
        | undefined;
      assertEq(
        heldBoundary?.entries?.some((entry) => entry.type === "compaction") ?? false,
        false,
        `no draft during hold (turn ${turnIndex + 1})`,
      );
      assertEq(
        heldBoundary?.entries?.some((entry) => entry.customType === "pi-cache-compaction-warning") ?? false,
        false,
        `no warning during hold (turn ${turnIndex + 1})`,
      );
      await pi.emit("agent_settled", {}, ctx);
      assertEq(compactCalls.length, 0, `settle held during hold (turn ${turnIndex + 1})`);
    }

    const returned = await pi.emit("turn_end", { turnIndex: 3, toolResults: [{}] }, ctx);
    const returnedBoundary = returned[0] as
      | { entries?: Array<{ type: string; customType?: string }> }
      | undefined;
    assertEq(
      returnedBoundary?.entries?.at(-1)?.customType,
      "pi-cache-compaction-warning",
      "the warning returns after the hold",
    );
    const blockedAgain = await pi.emit("tool_call", { toolName: "read" });
    assert(
      blockedAgain.some((result) => (result as { block?: boolean } | undefined)?.block === true),
      "read is blocked again after the hold",
    );

    const secondHold = await ack!.execute("c3", { holdTurns: 2 });
    assertEq(secondHold.isError, true, "second hold refused");
    assertEq(secondHold.details.outcome, "holdUsed", "hold used outcome");
    const stillBlocked = await pi.emit("tool_call", { toolName: "read" });
    assert(
      stillBlocked.some((result) => (result as { block?: boolean } | undefined)?.block === true),
      "read is blocked after the refused second hold",
    );

    const acknowledged = await ack!.execute("c2", {});
    assertEq(acknowledged.details.outcome, "acknowledged", "acknowledged after the hold");
    const leadTurn = await pi.emit("turn_end", { turnIndex: 4, toolResults: [{}] }, ctx);
    const leadBoundary = leadTurn[0] as
      | { entries?: Array<{ type: string }> }
      | undefined;
    assertEq(
      leadBoundary?.entries?.some((entry) => entry.type === "compaction") ?? false,
      false,
      "midterm waits the lead turn after the hold",
    );
    const finalTurn = await pi.emit("turn_end", { turnIndex: 5, toolResults: [{}] }, ctx);
    const finalBoundary = finalTurn[0] as
      | { entries?: Array<{ type: string }>; continue?: boolean }
      | undefined;
    assertEq(
      finalBoundary?.entries?.at(-1)?.type,
      "compaction",
      "midterm runs after the lead turn",
    );
    assertEq(finalBoundary?.continue, true, "draft continues the run");
    assertEq(compactCalls.length, 0, "the draft path never calls ctx.compact");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: session_start restores the one hold-off", async () => {
  const root = join(scratchDir(), "compaction-warning-hold-restore");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "1",
    PI_CACHE_COMPACTION_WARN_LEAD_TURNS: "1",
    PI_CACHE_COMPACTION_WARN_MAX_HOLD_TURNS: "10",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1001 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(root, "ledger.jsonl")), "ledger persisted");
    const { ctx } = makeCtx({
      model: { cost: { input: 0.8, cacheRead: 0.2, cacheWrite: 0 } },
      getContextUsage: () => ({ percent: 50, tokens: 50_000, contextWindow: 100_000 }),
      sessionManager: {
        getSessionId: () => "sess1",
        getSessionFile: () => "/x/s1.jsonl",
        buildSessionProjection: () => toolTurnProjection(),
      },
    });
    const ack = pi.tools.get("cache_compaction_ack") as
      | {
          execute: (id: string, params?: { holdTurns?: number }) => Promise<{
            content: Array<{ text: string }>;
            details: { outcome?: string; holdTurns?: number };
            isError?: boolean;
          }>;
        }
      | undefined;
    assert(ack?.execute !== undefined, "cache_compaction_ack registered");

    await pi.emit("turn_end", { turnIndex: 0, toolResults: [{}] }, ctx);
    const held = await ack!.execute("c1", { holdTurns: 1 });
    assertEq(held.details.outcome, "held", "first hold granted");

    await pi.emit("turn_end", { turnIndex: 1, toolResults: [{}] }, ctx);
    const returned = await pi.emit("turn_end", { turnIndex: 2, toolResults: [{}] }, ctx);
    const returnedBoundary = returned[0] as
      | { entries?: Array<{ type: string; customType?: string; content?: string }> }
      | undefined;
    assertEq(
      returnedBoundary?.entries?.at(-1)?.customType,
      "pi-cache-compaction-warning",
      "warning returns after a one-turn hold",
    );
    const used = await ack!.execute("c2", { holdTurns: 1 });
    assertEq(used.details.outcome, "holdUsed", "second hold refused before reset");

    await pi.emit("session_start", { reason: "new" }, ctx);
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1001 },
        },
      },
      ctx,
    );
    const fresh = await pi.emit("turn_end", { turnIndex: 3, toolResults: [{}] }, ctx);
    const freshBoundary = fresh[0] as
      | { entries?: Array<{ type: string; customType?: string; content?: string }> }
      | undefined;
    assertMatches(
      freshBoundary?.entries?.at(-1)?.content ?? "",
      /instead, once/,
      "session_start restores the hold offer",
    );
    const restored = await ack!.execute("c3", { holdTurns: 1 });
    assertEq(restored.details.outcome, "held", "hold granted after session_start");
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});

test("extension: hold cap truncates and disabled hold-off re-arms the gate", async () => {
  const root = join(scratchDir(), "compaction-warning-hold-cap");
  mkdirSync(root, { recursive: true });
  setEnv({
    PI_CACHE_LEDGER: join(root, "ledger.jsonl"),
    PI_CODING_AGENT_DIR: dirname(join(root, "settings.json")),
    PI_CACHE_FAST_COMPACT: "1",
    PI_CACHE_COMPACTION_WARN_MAX_HOLD_TURNS: "1",
  });
  try {
    const { default: factory } = await import("../src/index.ts");
    const pi = new MockPi();
    factory(pi as never);
    await pi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1001 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(root, "ledger.jsonl")), "ledger persisted");
    const { ctx } = makeCtx({
      model: { cost: { input: 0.8, cacheRead: 0.2, cacheWrite: 0 } },
      getContextUsage: () => ({ percent: 50, tokens: 50_000, contextWindow: 100_000 }),
      sessionManager: {
        getSessionId: () => "sess1",
        getSessionFile: () => "/x/s1.jsonl",
        buildSessionProjection: () => toolTurnProjection(),
      },
    });
    await pi.emit("turn_end", { turnIndex: 0, toolResults: [{}] }, ctx);
    const ack = pi.tools.get("cache_compaction_ack") as {
      execute: (id: string, params?: { holdTurns?: number }) => Promise<{
        content: Array<{ text: string }>;
        details: { outcome?: string; holdTurns?: number };
        isError?: boolean;
      }>;
    };
    const capped = await ack.execute("c1", { holdTurns: 5 });
    assertEq(capped.details.outcome, "held", "hold granted");
    assertEq(capped.details.holdTurns, 1, "hold capped to one turn");
    assertMatches(capped.content[0].text, /capped at 1/, "receipt names the cap");

    const offRoot = join(scratchDir(), "compaction-warning-hold-off-disabled");
    mkdirSync(offRoot, { recursive: true });
    setEnv({
      PI_CACHE_LEDGER: join(offRoot, "ledger.jsonl"),
      PI_CODING_AGENT_DIR: dirname(join(offRoot, "settings.json")),
      PI_CACHE_FAST_COMPACT: "1",
      PI_CACHE_COMPACTION_WARN_MAX_HOLD_TURNS: "0",
    });
    const offPi = new MockPi();
    factory(offPi as never);
    await offPi.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1001 },
        },
      },
      { model: { id: "m1" } },
    );
    await waitFor(() => existsSync(join(offRoot, "ledger.jsonl")), "ledger persisted");
    const off = makeCtx({
      model: { cost: { input: 0.8, cacheRead: 0.2, cacheWrite: 0 } },
      getContextUsage: () => ({ percent: 50, tokens: 50_000, contextWindow: 100_000 }),
      sessionManager: {
        getSessionId: () => "sess2",
        getSessionFile: () => "/x/s2.jsonl",
        buildSessionProjection: () => toolTurnProjection(),
      },
    });
    await offPi.emit("turn_end", { turnIndex: 0, toolResults: [{}] }, off.ctx);
    const offAck = offPi.tools.get("cache_compaction_ack") as typeof ack;
    await offPi.emit("tool_call", { toolName: "cache_compaction_ack" });
    const disabled = await offAck.execute("c2", { holdTurns: 2 });
    assertEq(disabled.isError, true, "hold-off disabled reports an error");
    const blocked = await offPi.emit("tool_call", { toolName: "read" });
    assert(
      blocked.some((result) => (result as { block?: boolean } | undefined)?.block === true),
      "gate re-arms after a refused hold",
    );
  } finally {
    unsetEnv(PI_CACHE_KEYS);
  }
});
