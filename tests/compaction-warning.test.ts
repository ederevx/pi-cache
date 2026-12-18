/**
 * pi-cache — compaction warning tests.
 * The warning is one model-visible tail entry raised when automatic
 * compaction is imminent, paired with a tool-call gate that blocks every
 * tool except the acknowledgement until the agent calls it.
 */

import { test, assert, assertEq, assertMatches } from "./harness.ts";
import { CompactionWarning } from "../src/compaction-warning.ts";

type Handler = (event: unknown, ctx?: unknown) => unknown | Promise<unknown>;

class FakePi {
  readonly handlers = new Map<string, Handler[]>();
  tool?: Record<string, unknown>;

  on(name: string, handler: Handler): void {
    const list = this.handlers.get(name) ?? [];
    list.push(handler);
    this.handlers.set(name, list);
  }

  registerTool(def: { name: string } & Record<string, unknown>): void {
    this.tool = def;
  }

  async emit(name: string, event: unknown, ctx?: unknown): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const handler of this.handlers.get(name) ?? []) {
      results.push(await handler(event, ctx));
    }
    return results;
  }
}

const WARNING_LEAD_2 =
  "[pi-cache] Compaction warning: automatic compaction is due and will run " +
  "within the next few turns. Call cache_compaction_ack first; every other " +
  "tool call is blocked until you do. After acknowledging you have 2 more " +
  "turns before it may run in this run (it may also run when this run ends): " +
  "save anything you still need (decisions, open tasks, file paths, findings) " +
  "to a file or your reply. Older context will be replaced by a summary; the " +
  "most recent turns stay verbatim.";

function makeWarning(
  state: { turn: number },
  overrides: { enabled?: boolean; leadTurns?: number } = {},
): CompactionWarning {
  return new CompactionWarning({
    enabled: overrides.enabled ?? true,
    leadTurns: overrides.leadTurns ?? 2,
    exemptTools: ["pre_cache", "cache_compact"],
    turn: () => state.turn,
  });
}

test("compaction-warning: raise renders one hidden warning entry", () => {
  const warning = makeWarning({ turn: 3 });
  const entry = warning.raise(true);
  assert(entry !== undefined, "entry");
  assertEq(entry!.type, "custom_message", "type");
  assertEq(entry!.customType, "pi-cache-compaction-warning", "custom type");
  assertEq(entry!.display, false, "hidden from the transcript");
  assertEq(entry!.content, WARNING_LEAD_2, "content");
  assertEq(warning.raise(true), undefined, "only one warning per cycle");
});

test("compaction-warning: raise is disabled, not imminent or skipped", () => {
  assertEq(makeWarning({ turn: 0 }, { enabled: false }).raise(true), undefined, "disabled");
  assertEq(makeWarning({ turn: 0 }).raise(false), undefined, "not imminent");
  for (const stop of ["aborted", "error"]) {
    assertEq(makeWarning({ turn: 0 }).raise(true, stop), undefined, stop);
  }
  for (const stop of ["toolUse", "stop", "length"]) {
    assert(makeWarning({ turn: 0 }).raise(true, stop) !== undefined, stop);
  }
});

test("compaction-warning: the gate blocks every other tool and exempts the ack", () => {
  const warning = makeWarning({ turn: 0 });
  assertEq(warning.blockFor("read"), undefined, "open before the warning");
  warning.raise(true);
  const blocked = warning.blockFor("read");
  assertEq(blocked?.block, true, "blocks read");
  assertMatches(blocked?.reason ?? "", /cache_compaction_ack/, "names the ack tool");
  assertEq(warning.blockFor("bash")?.block, true, "blocks bash");
  assertEq(warning.blockFor("pre_cache"), undefined, "pre_cache stays usable");
  assertEq(warning.blockFor("cache_compact"), undefined, "cache_compact stays usable");
  assertEq(warning.blockFor("cache_compaction_ack"), undefined, "ack tool stays usable");
  warning.acknowledge();
  assertEq(warning.blockFor("read"), undefined, "gate lifts after acknowledging");
});

test("compaction-warning: settled readiness follows seeing or acknowledging", () => {
  const state = { turn: 1 };
  const warning = makeWarning(state);
  assertEq(warning.readyAtSettle(), false, "nothing raised");
  warning.raise(true);
  assertEq(warning.readyAtSettle(), false, "not seen on the warning turn");
  state.turn = 2;
  assertEq(warning.readyAtSettle(), true, "seen on a later turn");
  const acked = makeWarning(state);
  acked.raise(true);
  acked.acknowledge();
  assertEq(acked.readyAtSettle(), true, "acknowledged");
});

test("compaction-warning: in-run readiness waits the configured lead turns", () => {
  const state = { turn: 1 };
  const warning = makeWarning(state);
  warning.raise(true);
  assertEq(warning.acknowledge(), true, "acknowledged");
  assertEq(warning.readyInRun(), false, "at the acknowledging turn");
  state.turn = 2;
  assertEq(warning.readyInRun(), false, "one full turn later");
  state.turn = 3;
  assertEq(warning.readyInRun(), false, "two full turns later");
  state.turn = 4;
  assertEq(warning.readyInRun(), true, "lead turns elapsed");
  const immediateState = { turn: 1 };
  const immediate = makeWarning(immediateState, { leadTurns: 0 });
  immediate.raise(true);
  immediate.acknowledge();
  immediateState.turn = 2;
  assertEq(immediate.readyInRun(), true, "zero lead turns");
});

test("compaction-warning: acknowledge, reset and disable", () => {
  const warning = makeWarning({ turn: 0 });
  assertEq(warning.acknowledge(), false, "nothing to acknowledge");
  warning.raise(true);
  assertEq(warning.pending, true, "armed");
  warning.reset();
  assertEq(warning.pending, false, "reset lifts the gate");
  assertEq(warning.blockFor("read"), undefined, "no block after reset");
  assert(warning.raise(true) !== undefined, "a fresh cycle can raise again");
  warning.setEnabled(false);
  assertEq(warning.readyInRun(), false, "disabled never ready in-run");
  assertEq(warning.readyAtSettle(), false, "disabled never ready at settle");
  assertEq(warning.blockFor("read"), undefined, "disabling lifts the gate");
});

test("compaction-warning: registers the ack tool and gate", async () => {
  const state = { turn: 0 };
  const warning = makeWarning(state);
  const pi = new FakePi();
  warning.register(pi as never);
  assertEq(pi.tool?.name, "cache_compaction_ack", "tool name");
  const parameters = pi.tool?.parameters as { type?: string };
  assertEq(parameters?.type, "object", "object schema");
  assertEq(pi.handlers.get("tool_call")?.length, 1, "one tool_call handler");

  const execute = pi.tool!.execute as () => Promise<{
    content: Array<{ text: string }>;
    details: { acknowledged: boolean };
  }>;
  const first = await execute();
  assertEq(first.details.acknowledged, false, "no warning pending");
  assertMatches(first.content[0].text, /nothing to acknowledge/, "receipt");

  warning.raise(true);
  await pi.emit("tool_call", { toolName: "cache_compaction_ack" });
  const [afterAck] = (await pi.emit("tool_call", { toolName: "read" })) as unknown[];
  assertEq(afterAck, undefined, "read allowed after the ack");
  const second = await execute();
  assertEq(second.details.acknowledged, true, "acknowledged");

  const [badEvent] = (await pi.emit("tool_call", null)) as unknown[];
  assertEq(badEvent, undefined, "malformed event fails open");
});
