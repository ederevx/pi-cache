/**
 * pi-cache — compaction warning tests.
 * The warning is one model-visible tail entry raised when automatic
 * compaction is imminent, paired with a tool-call gate that blocks every
 * tool except the acknowledgement until the agent answers. The answer may
 * acknowledge or hold compaction off for whole turns.
 */

import { test, assert, assertEq, assertMatches } from "./harness.ts";
import { CompactionWarning, type WarningResponse } from "../src/compaction-warning.ts";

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

const HOLD_SENTENCE_10 =
  " If you need longer, call cache_compaction_ack with holdTurns " +
  "(1 to 10 whole turns) instead, once: automatic compaction then holds " +
  "off for those turns and this warning returns afterwards, when it must be " +
  "acknowledged.";

const HOLD_USED_SENTENCE =
  " The one hold-off allowed before this compaction is already used, so " +
  "acknowledge this warning.";

function makeWarning(
  state: { turn: number },
  overrides: { enabled?: boolean; leadTurns?: number; maxHoldTurns?: number } = {},
): CompactionWarning {
  return new CompactionWarning({
    enabled: overrides.enabled ?? true,
    leadTurns: overrides.leadTurns ?? 2,
    maxHoldTurns: overrides.maxHoldTurns ?? 10,
    exemptTools: ["pre_cache", "cache_compact"],
    turn: () => state.turn,
  });
}

type AckTool = {
  parameters?: { type?: string; properties?: Record<string, unknown> };
  execute: (
    id: string,
    params?: { holdTurns?: unknown },
  ) => Promise<{
    content: Array<{ text: string }>;
    details: { outcome: string; acknowledged: boolean; holdTurns?: number };
    isError?: boolean;
  }>;
};

function registeredTool(warning: CompactionWarning): { pi: FakePi; tool: AckTool } {
  const pi = new FakePi();
  warning.register(pi as never);
  return { pi, tool: pi.tool as unknown as AckTool };
}

test("compaction-warning: raise renders one hidden warning entry", () => {
  const warning = makeWarning({ turn: 3 });
  const entry = warning.raise(true);
  assert(entry !== undefined, "entry");
  assertEq(entry!.type, "custom_message", "type");
  assertEq(entry!.customType, "pi-cache-compaction-warning", "custom type");
  assertEq(entry!.display, false, "hidden from the transcript");
  assertEq(entry!.content, WARNING_LEAD_2 + HOLD_SENTENCE_10, "content");
  assertEq(warning.raise(true), undefined, "only one warning per cycle");

  const noHold = makeWarning({ turn: 0 }, { maxHoldTurns: 0 });
  const plain = noHold.raise(true);
  assertEq(plain?.content, WARNING_LEAD_2, "hold offer disappears when disabled");
  assertEq(noHold.blockFor("read")?.reason.includes("holdTurns"), false, "no hold in block reason");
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
  assertMatches(blocked?.reason ?? "", /holdTurns/, "offers the hold-off");
  assertEq(warning.blockFor("bash")?.block, true, "blocks bash");
  assertEq(warning.blockFor("pre_cache"), undefined, "pre_cache stays usable");
  assertEq(warning.blockFor("cache_compact"), undefined, "cache_compact stays usable");
  assertEq(warning.blockFor("cache_compaction_ack"), undefined, "ack tool stays usable");
  warning.liftGate();
  assertEq(warning.blockFor("read"), undefined, "gate lifts provisionally on the tool call");
  const response = warning.respond();
  assertEq(response.outcome, "acknowledged", "acknowledged on execute");
  assertEq(warning.blockFor("read"), undefined, "gate stays lifted after acknowledging");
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
  assertEq(acked.respond().outcome, "acknowledged", "acknowledged");
  assertEq(acked.readyAtSettle(), true, "acknowledged");
});

test("compaction-warning: in-run readiness waits the configured lead turns", () => {
  const state = { turn: 1 };
  const warning = makeWarning(state);
  warning.raise(true);
  assertEq(warning.respond().outcome, "acknowledged", "acknowledged");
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
  immediate.respond();
  immediateState.turn = 2;
  assertEq(immediate.readyInRun(), true, "zero lead turns");
});

test("compaction-warning: hold lifts the gate and returns the warning after its turns", () => {
  const state = { turn: 1 };
  const warning = makeWarning(state);
  warning.raise(true);
  const response = warning.respond(2);
  assertEq(response.outcome, "held", "held");
  assertEq(response.outcome === "held" ? response.granted : 0, 2, "granted turns");
  assertEq(response.outcome === "held" ? response.requested : 0, 2, "requested turns");
  assertEq(warning.blockFor("read"), undefined, "hold lifts the gate");
  assertEq(warning.readyInRun(), false, "not ready in-run while held");
  assertEq(warning.readyAtSettle(), false, "not ready at settle while held");
  for (const turn of [2, 3]) {
    state.turn = turn;
    assertEq(warning.raise(true), undefined, `still held at turn ${turn}`);
    assertEq(warning.readyInRun(), false, `still not ready in-run at turn ${turn}`);
    assertEq(warning.readyAtSettle(), false, `still not ready at settle at turn ${turn}`);
  }
  state.turn = 4;
  const returned = warning.raise(true);
  assert(returned !== undefined, "warning returns after the hold");
  assertEq(
    returned?.content,
    WARNING_LEAD_2 + HOLD_USED_SENTENCE,
    "re-warning notes the used hold",
  );
  assertEq(warning.pending, true, "gate re-armed");
  assertEq(warning.blockFor("read")?.block, true, "tools blocked again");
  assertEq(
    warning.blockFor("read")?.reason.includes("holdTurns"),
    false,
    "no hold in the re-armed block reason",
  );
  assertEq(warning.respond(2).outcome, "holdUsed", "second hold refused");
  assertEq(warning.blockFor("read")?.block, true, "gate stays armed after the refused hold");
  assertEq(warning.respond().outcome, "acknowledged", "re-warning is acknowledged");
  assertEq(warning.readyInRun(), false, "lead turns start after the re-acknowledgement");
  state.turn = 7;
  assertEq(warning.readyInRun(), true, "lead turns elapse after the re-acknowledgement");
});

test("compaction-warning: a hold that ends while not due returns to idle", () => {
  const state = { turn: 1 };
  const warning = makeWarning(state);
  warning.raise(true);
  assertEq(warning.respond(1).outcome, "held", "held one turn");
  state.turn = 3;
  assertEq(warning.raise(false), undefined, "not due after the hold");
  assertEq(warning.pending, false, "gate stays open");
  const later = warning.raise(true);
  assert(later !== undefined, "later imminence raises");
  assertEq(later?.content, WARNING_LEAD_2 + HOLD_USED_SENTENCE, "later warning notes the used hold");
  assertEq(warning.respond(1).outcome, "holdUsed", "allowance persists through idle");
});

test("compaction-warning: hold cap truncates and disabled hold-off refuses", async () => {
  const state = { turn: 1 };
  const capped = makeWarning(state, { maxHoldTurns: 3 });
  capped.raise(true);
  const { tool } = registeredTool(capped);
  const result = await tool.execute("id", { holdTurns: 50 });
  assertEq(result.details.outcome, "held", "held");
  assertEq(result.details.holdTurns, 3, "capped grant");
  assertMatches(result.content[0].text, /capped at 3/, "receipt mentions the cap");

  const offState = { turn: 1 };
  const off = makeWarning(offState, { maxHoldTurns: 0 });
  off.raise(true);
  const offResult = off.respond(2);
  assertEq(offResult.outcome, "holdDisabled", "disabled");
  assertEq(off.blockFor("read")?.block, true, "gate stays armed");
});

test("compaction-warning: invalid hold inputs stay armed and preserve an ack", () => {
  for (const bad of [0, 2.5, -1, "3"]) {
    const state = { turn: 1 };
    const warning = makeWarning(state);
    warning.raise(true);
    const response = warning.respond(bad);
    assertEq(response.outcome, "invalid", `invalid ${String(bad)}`);
    assertEq(warning.blockFor("read")?.block, true, `gate armed after ${String(bad)}`);
  }
  const state = { turn: 1 };
  const acked = makeWarning(state);
  acked.raise(true);
  assertEq(acked.respond().outcome, "acknowledged", "acknowledged");
  assertEq(acked.respond(0).outcome, "invalid", "invalid hold after ack");
  assertEq(acked.readyAtSettle(), true, "ack stays in place");
  assertEq(acked.blockFor("read"), undefined, "gate stays open after ack");
});

test("compaction-warning: calling while holding reports the remaining turns", () => {
  const state = { turn: 1 };
  const warning = makeWarning(state);
  warning.raise(true);
  assertEq(warning.respond(2).outcome, "held", "held two turns");
  const sameTurn = warning.respond(5);
  assertEq(sameTurn.outcome, "holding", "still holding");
  assertEq(sameTurn.outcome === "holding" ? sameTurn.remaining : -1, 2, "2 remaining at turn 1");
  state.turn = 2;
  const nextTurn = warning.respond();
  assertEq(nextTurn.outcome === "holding" ? nextTurn.remaining : -1, 2, "2 remaining at turn 2");
  state.turn = 3;
  const later = warning.respond(9);
  assertEq(later.outcome === "holding" ? later.remaining : -1, 1, "1 remaining at turn 3");
});

test("compaction-warning: a hold after acknowledging overrides the ack", () => {
  const state = { turn: 1 };
  const warning = makeWarning(state);
  warning.raise(true);
  assertEq(warning.respond().outcome, "acknowledged", "acknowledged");
  const held = warning.respond(2);
  assertEq(held.outcome, "held", "then held");
  assertEq(warning.readyInRun(), false, "not ready in-run after hold");
  assertEq(warning.readyAtSettle(), false, "not ready at settle after hold");
  state.turn = 4;
  assert(warning.raise(true) !== undefined, "warning returns after ack-then-hold");
  assertEq(warning.respond(2).outcome, "holdUsed", "second hold after ack-then-hold refused");
});

test("compaction-warning: reset restores the one hold-off", () => {
  const state = { turn: 1 };
  const warning = makeWarning(state);
  warning.raise(true);
  assertEq(warning.respond(2).outcome, "held", "held");
  warning.reset();
  const restored = warning.raise(true);
  assertEq(restored?.content, WARNING_LEAD_2 + HOLD_SENTENCE_10, "offer restored after reset");
  assertEq(warning.respond(2).outcome, "held", "hold granted again after reset");

  warning.reset();
  warning.raise(true);
  assertEq(warning.respond(1).outcome, "held", "held before disable");
  warning.setEnabled(false);
  warning.setEnabled(true);
  const reenabled = warning.raise(true);
  assertEq(reenabled?.content, WARNING_LEAD_2 + HOLD_SENTENCE_10, "offer restored after re-enable");
  assertEq(warning.respond(2).outcome, "held", "hold granted after re-enable");
});

test("compaction-warning: holdUsed keeps an acknowledgement and reports invalid input first", () => {
  const state = { turn: 1 };
  const warning = makeWarning(state);
  warning.raise(true);
  assertEq(warning.respond(2).outcome, "held", "held");
  state.turn = 4;
  assert(warning.raise(true) !== undefined, "warning returns");
  assertEq(warning.respond("3").outcome, "invalid", "invalid string first");
  assertEq(warning.respond(0).outcome, "invalid", "invalid number first");
  assertEq(warning.respond().outcome, "acknowledged", "acknowledged");
  assertEq(warning.respond(2).outcome, "holdUsed", "hold refused after ack");
  assertEq(warning.readyAtSettle(), true, "ack stays in place");
  assertEq(warning.blockFor("read"), undefined, "gate stays open");

  const off = makeWarning({ turn: 1 }, { maxHoldTurns: 0 });
  off.raise(true);
  off.reset();
  off.raise(true);
  assertEq(off.respond(2).outcome, "holdDisabled", "disabled stays disabled after reset");
});

test("compaction-warning: reset and disable clear a hold", () => {
  const state = { turn: 1 };
  const warning = makeWarning(state);
  warning.raise(true);
  warning.respond(2);
  warning.reset();
  assertEq(warning.pending, false, "reset clears the hold");
  assert(warning.raise(true) !== undefined, "a fresh cycle can raise again");
  warning.setEnabled(false);
  assertEq(warning.readyInRun(), false, "disabled never ready in-run");
  assertEq(warning.readyAtSettle(), false, "disabled never ready at settle");
  assertEq(warning.blockFor("read"), undefined, "disabling lifts the gate");
  assertEq(warning.respond(2).outcome, "none", "no warning to answer when disabled");
});

test("compaction-warning: registers the ack tool with holdTurns and gate", async () => {
  const state = { turn: 1 };
  const warning = makeWarning(state);
  const { pi, tool } = registeredTool(warning);
  assertEq(pi.tool?.name, "cache_compaction_ack", "tool name");
  assertEq(tool.parameters?.type, "object", "object schema");
  assert("holdTurns" in (tool.parameters?.properties ?? {}), "holdTurns property");
  assertEq(pi.handlers.get("tool_call")?.length, 1, "one tool_call handler");

  const none = await tool.execute("id", {});
  assertEq(none.details.outcome, "none", "no warning pending");
  assertEq(none.details.acknowledged, false, "no warning pending");
  assertMatches(none.content[0].text, /nothing to acknowledge/, "receipt");

  warning.raise(true);
  await pi.emit("tool_call", { toolName: "cache_compaction_ack" });
  const [afterAck] = (await pi.emit("tool_call", { toolName: "read" })) as unknown[];
  assertEq(afterAck, undefined, "read allowed after the provisional lift");
  const ack = await tool.execute("id", {});
  assertEq(ack.details.acknowledged, true, "acknowledged");

  warning.reset();
  warning.raise(true);
  await pi.emit("tool_call", { toolName: "cache_compaction_ack" });
  const invalid = await tool.execute("id", { holdTurns: 0 });
  assertEq(invalid.isError, true, "invalid hold reports an error");
  const [blockedAgain] = (await pi.emit("tool_call", { toolName: "read" })) as Array<{
    block?: boolean;
  }>;
  assertEq(blockedAgain?.block, true, "invalid hold re-arms the gate");

  warning.reset();
  warning.raise(true);
  const firstHold = await tool.execute("id", { holdTurns: 1 });
  assertEq(firstHold.details.outcome, "held", "first hold granted");
  state.turn = 4;
  warning.raise(true);
  await pi.emit("tool_call", { toolName: "cache_compaction_ack" });
  const used = await tool.execute("id", { holdTurns: 2 });
  assertEq(used.isError, true, "second hold reports an error");
  assertEq(used.details.outcome, "holdUsed", "second hold refused");
  assertMatches(used.content[0].text, /already used/, "used receipt");
  const [blockedUsed] = (await pi.emit("tool_call", { toolName: "read" })) as Array<{
    block?: boolean;
  }>;
  assertEq(blockedUsed?.block, true, "gate re-arms after a refused second hold");

  warning.reset();
  const [badEvent] = (await pi.emit("tool_call", null)) as unknown[];
  assertEq(badEvent, undefined, "malformed event fails open");
});

test("compaction-warning: response variants are shaped as expected", () => {
  const state = { turn: 1 };
  const warning = makeWarning(state);
  const none: WarningResponse = warning.respond();
  assertEq(none.outcome, "none", "no warning");
  warning.raise(true);
  const ack: WarningResponse = warning.respond();
  assertEq(ack.outcome, "acknowledged", "acknowledged");
  warning.reset();
  warning.raise(true);
  const held: WarningResponse = warning.respond(1);
  assertEq(held.outcome, "held", "held");
  const holding: WarningResponse = warning.respond();
  assertEq(holding.outcome, "holding", "holding");
  state.turn = 3;
  assert(warning.raise(true) !== undefined, "warning returns after a held turn");
  const used: WarningResponse = warning.respond(1);
  assertEq(used.outcome, "holdUsed", "hold used");
});
