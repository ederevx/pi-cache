/**
 * pi-cache — context-notice tests.
 * The notice is one persisted, model-visible line per changed response: pi's
 * actual context usage plus the reminder that context is handled
 * automatically. An unchanged whole percent is skipped, and a context rewrite
 * re-arms the next report.
 */

import { test, assert, assertEq, assertMatches } from "./harness.ts";

import { ContextNotice } from "../src/context-notice.ts";

const KNOWN =
  "[pi-cache] Context: 84,213 of 200,000 tokens in use (42%), as reported by pi " +
  "after the last response. Context is handled automatically by pi-cache (prompt " +
  "caching and compaction); do not estimate usage or cut work short over it.";

const UNKNOWN =
  "[pi-cache] Context: usage is not measured yet after the last compaction; pi " +
  "reports it after the next response. Context is handled automatically by " +
  "pi-cache (prompt caching and compaction); do not estimate usage or cut work " +
  "short over it.";

test("context-notice: known usage renders one model-visible entry", () => {
  const entry = new ContextNotice(true).entryFor({
    tokens: 84_213,
    contextWindow: 200_000,
    percent: 42.1,
  });
  assert(entry !== undefined, "entry");
  assertEq(entry!.type, "custom_message", "type");
  assertEq(entry!.customType, "pi-cache-context", "custom type");
  assertEq(entry!.display, false, "hidden from the transcript");
  assertEq(entry!.content, KNOWN, "content");
});

test("context-notice: an unchanged whole percent is skipped", () => {
  const notice = new ContextNotice(true);
  assert(notice.entryFor({ tokens: 84_213, contextWindow: 200_000, percent: 42.1 }) !== undefined);
  assertEq(
    notice.entryFor({ tokens: 84_700, contextWindow: 200_000, percent: 42.4 }),
    undefined,
    "same whole percent",
  );
  assert(
    notice.entryFor({ tokens: 86_000, contextWindow: 200_000, percent: 43 }) !== undefined,
    "next whole percent",
  );
});

test("context-notice: a changed window reports even at the same percent", () => {
  const notice = new ContextNotice(true);
  assert(notice.entryFor({ tokens: 42_000, contextWindow: 200_000, percent: 21 }) !== undefined);
  assert(
    notice.entryFor({ tokens: 21_000, contextWindow: 100_000, percent: 21 }) !== undefined,
    "window changed",
  );
});

test("context-notice: unknown usage after compaction reads as not measured", () => {
  const notice = new ContextNotice(true);
  const entry = notice.entryFor({ tokens: null, contextWindow: 200_000, percent: null });
  assert(entry !== undefined, "entry");
  assertEq(entry!.content, UNKNOWN, "content");
  assertEq(
    notice.entryFor({ tokens: null, contextWindow: 200_000, percent: null }),
    undefined,
    "the same unknown is not repeated",
  );
});

test("context-notice: reset re-reports identical usage", () => {
  const notice = new ContextNotice(true);
  assert(notice.entryFor({ tokens: 40_000, contextWindow: 100_000, percent: 40 }) !== undefined);
  notice.reset();
  assert(
    notice.entryFor({ tokens: 40_000, contextWindow: 100_000, percent: 40 }) !== undefined,
    "reports again",
  );
});

test("context-notice: a missing window reports nothing", () => {
  const notice = new ContextNotice(true);
  assertEq(notice.entryFor(undefined), undefined, "no usage");
  assertEq(notice.entryFor({ tokens: 1, percent: 1 } as never), undefined, "no window");
  assertEq(notice.entryFor({ tokens: 1, contextWindow: 0 } as never), undefined, "zero window");
});

test("context-notice: aborted and errored responses are skipped", () => {
  const usage = { tokens: 50_000, contextWindow: 100_000, percent: 50 };
  for (const stop of ["aborted", "error"]) {
    const notice = new ContextNotice(true);
    assertEq(notice.entryFor(usage, stop), undefined, stop);
  }
  for (const stop of ["toolUse", "stop", "length"]) {
    const notice = new ContextNotice(true);
    assert(notice.entryFor(usage, stop) !== undefined, stop);
  }
});

test("context-notice: the switch gates the entry live", () => {
  const notice = new ContextNotice(false);
  assertEq(notice.entryFor({ tokens: 50_000, contextWindow: 100_000, percent: 50 }), undefined);
  notice.setEnabled(true);
  assert(
    notice.entryFor({ tokens: 50_000, contextWindow: 100_000, percent: 50 }) !== undefined,
    "enabled",
  );
  notice.setEnabled(false);
  assertEq(notice.entryFor({ tokens: 60_000, contextWindow: 100_000, percent: 60 }), undefined);
});

test("context-notice: a missing percent is derived from the token count", () => {
  const entry = new ContextNotice(true).entryFor({ tokens: 50_000, contextWindow: 200_000 });
  assert(entry !== undefined, "entry");
  assertMatches(entry!.content, /\(25%\)/, "derived percent");
});
