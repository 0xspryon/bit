/**
 * The proxy-lookup guard (Follow-ups F, A; Follow-ups J, R1-L2; Follow-ups K): which sessions
 * are refused a verdict, and that each is refused once at most.
 */
import { describe, expect, test } from "bun:test";

import { Deferred, Effect, Fiber, Scheduler } from "effect";
import { TestClock } from "effect/testing";

import type {
  HarnessFailure,
  MessageEntry,
  MessagePart,
} from "../harness/agentHarness";
import { HarnessTransportError } from "../harness/errors";
import {
  carriesId,
  looked,
  makeProxyLookups,
  readsEvery,
  refusedLastCall,
  searchCounts,
  type VerdictAsked,
  whyNoVerdict,
} from "./proxyLookup";

let calls = 0;

/** A call and its result: `failed` as the harness marks it, `output` what came back. */
const answered = (
  tool: string | undefined,
  input = "{}",
  result: { readonly output?: string; readonly failed?: boolean } | null = {},
): MessageEntry[] => {
  calls += 1;
  const callId = `c${String(calls)}`;
  return [
    entry({ _tag: "toolCall", callId, tool, input }),
    ...(result === null
      ? []
      : [
          {
            ...entry({
              _tag: "toolResult",
              callId,
              tool: undefined,
              output: result.output ?? "{}",
              failed: result.failed ?? false,
            }),
            type: "user",
          },
        ]),
  ];
};

const entry = (...parts: MessagePart[]): MessageEntry => ({
  type: "assistant",
  text: "",
  error: undefined,
  parts,
  model: undefined,
  at: undefined,
});

const reply: MessagePart = { _tag: "reply", text: "Checking." };

const unreachable: VerdictAsked = {
  verdict: "couldnt_check",
  cause: "proxy_unreachable",
};
const valid: VerdictAsked = { verdict: "valid", cause: null };
const dismissed: VerdictAsked = { verdict: "dismissed", cause: null };
const notFound: VerdictAsked = {
  verdict: "couldnt_check",
  cause: "request_not_found",
};

const GET = "mcp__caido__caido_get_request";
const read = (ids: readonly string[]) => answered(GET, JSON.stringify({ ids }));
const search = (tool = "ToolSearch") => answered(tool, '{"query":"caido"}');
const CITED = ["12", "40"];

describe("an id is carried as a whole token (Follow-ups L)", () => {
  test("12 is in a JSON value, a query and a result, never inside a longer id or number", () => {
    for (const text of [
      '{"ids":["12"]}',
      '{"id":12}',
      "id:12 OR id:40",
      '{"requests":[{"id":"12","error":"request not found"}]}',
      "12",
    ])
      expect(carriesId(text, "12")).toBe(true);
    for (const text of [
      '{"ids":["123"]}',
      '{"ids":["412"]}',
      "id:12.5",
      "req-12",
      "a12",
      "12_b",
      "",
    ])
      expect(carriesId(text, "12")).toBe(false);
  });

  test("an id with characters a pattern reads is matched as written", () => {
    expect(carriesId("x (1+2) y", "(1+2)")).toBe(true);
    expect(carriesId("x 112 y", "1+2")).toBe(false);
  });
});

describe("what counts as having looked (Follow-ups L, fuk R1-L1)", () => {
  test("no call at all, or only bit's own submit_verdict under either harness's spelling, is no look for any verdict", () => {
    for (const asked of [unreachable, valid, dismissed, notFound]) {
      expect(looked([], asked, CITED)).toBe(false);
      expect(looked([entry(reply)], asked, CITED)).toBe(false);
      expect(
        looked(
          [
            ...answered(
              "mcp__bit-trun_1__submit_verdict",
              '{"ids":["12","40"]}',
            ),
            ...answered("bit_submit_verdict", "12 40"),
          ],
          asked,
          CITED,
        ),
      ).toBe(false);
    }
  });

  test("valid and dismissed need a successful proxy read of every cited id", () => {
    for (const asked of [valid, dismissed]) {
      expect(looked(read(["12", "40"]), asked, CITED)).toBe(true);
      expect(looked([...read(["12"]), ...read(["40"])], asked, CITED)).toBe(
        true,
      );
      expect(looked(read(["12"]), asked, CITED)).toBe(false);
      expect(looked(read(["120", "4"]), asked, CITED)).toBe(false);
    }
  });

  test("an id the result carries counts as much as one the input carries", () => {
    expect(
      looked(
        answered("mcp__caido__caido_list_requests", '{"query":"GET"}', {
          output: '[{"id":"12"},{"id":"40"}]',
        }),
        valid,
        CITED,
      ),
    ).toBe(true);
  });

  test("request_not_found needs one cited id asked for; the proxy's 'not found' answer is a success", () => {
    expect(
      looked(
        answered(GET, '{"ids":["40"]}', {
          output: '{"id":"40","error":"request not found"}',
        }),
        notFound,
        CITED,
      ),
    ).toBe(true);
    expect(looked(read(["7"]), notFound, CITED)).toBe(false);
  });

  test("a call the harness refused or denied, one that failed, or one still waiting for its result is no look", () => {
    const denied = answered(GET, '{"ids":["12","40"]}', {
      output:
        "Permission to use mcp__caido__caido_get_request has been denied because Claude Code is running in don't ask mode.",
      failed: true,
    });
    const failed = answered(GET, '{"id":"12"}', {
      output: 'validating root: unexpected additional properties ["id"]',
      failed: true,
    });
    const waiting = answered(GET, '{"ids":["12","40"]}', null);
    for (const asked of [unreachable, valid, dismissed, notFound])
      for (const messages of [denied, failed, waiting])
        expect(looked(messages, asked, CITED)).toBe(false);
  });

  test("a tool that is not an MCP tool, or is bit's own, is no read, whatever it carries", () => {
    for (const tool of ["Read", "Bash", "read", "ToolSearch", "tool_search"])
      expect(looked(answered(tool, '{"ids":["12","40"]}'), valid, CITED)).toBe(
        false,
      );
    expect(
      looked(
        answered("mcp__bit-rrun_1__read_report", '["12","40"]'),
        valid,
        CITED,
      ),
    ).toBe(false);
  });

  test("a call the harness did not name is judged by what it carries", () => {
    expect(
      looked(answered(undefined, '{"ids":["12","40"]}'), valid, CITED),
    ).toBe(true);
    expect(looked(answered(undefined, "{}"), valid, CITED)).toBe(false);
  });

  test("a claim that cites nothing needs one successful proxy call", () => {
    expect(looked(read(["5"]), valid, [])).toBe(true);
    expect(looked(search(), valid, [])).toBe(false);
  });
});

describe("a tool search counts only for proxy_unreachable (Follow-ups K, fuj R1-L1)", () => {
  test("Claude Code's ToolSearch and Pi's tool_search are no look for any verdict but proxy_unreachable", () => {
    for (const tool of ["ToolSearch", "tool_search"]) {
      expect(looked(search(tool), unreachable, CITED)).toBe(true);
      for (const asked of [valid, dismissed, notFound])
        expect(looked(search(tool), asked, CITED)).toBe(false);
    }
  });

  test("for proxy_unreachable any successful call but bit's own counts, and a failed one does not", () => {
    expect(looked(read(["7"]), unreachable, CITED)).toBe(true);
    expect(
      looked(answered("Read", '{"file_path":"report.md"}'), unreachable, CITED),
    ).toBe(true);
    expect(
      looked(
        answered(GET, '{"id":"12"}', { failed: true }),
        unreachable,
        CITED,
      ),
    ).toBe(false);
  });

  test("a valid that carries the cause proxy_unreachable is a valid: the search is no look for it (fuk R1-n1)", () => {
    // A rule that read only the cause would take this valid unread. On the report path
    // reportStore drops a cause that is not couldnt_check's and takes the valid.
    const validWithCause: VerdictAsked = {
      verdict: "valid",
      cause: "proxy_unreachable",
    };
    expect(searchCounts(validWithCause)).toBe(false);
    expect(looked(search(), validWithCause, CITED)).toBe(false);
    expect(looked(read(["7"]), validWithCause, CITED)).toBe(false);
  });

  test("only couldnt_check with proxy_unreachable lets the search count", () => {
    expect(searchCounts(unreachable)).toBe(true);
    expect(searchCounts(valid)).toBe(false);
    expect(searchCounts(dismissed)).toBe(false);
    expect(searchCounts(notFound)).toBe(false);
  });
});

describe("a report reviewer reads report.md and every cited request (Follow-ups M, item 4)", () => {
  const accepted: VerdictAsked = { verdict: "accepted", cause: null };
  const returned: VerdictAsked = { verdict: "returned", cause: null };
  const REVIEW = { files: ["report.md"] };
  const readReport = (
    path = "/w/acme/reviews/rpt_1/report.md",
    tool = "Read",
  ) => answered(tool, JSON.stringify({ file_path: path }));

  test("accepted and returned need every cited id read, as valid and dismissed do", () => {
    for (const asked of [accepted, returned]) {
      expect(readsEvery(asked)).toBe(true);
      expect(
        looked([...readReport(), ...read(["12"])], asked, CITED, REVIEW),
      ).toBe(false);
      expect(
        looked([...readReport(), ...read(CITED)], asked, CITED, REVIEW),
      ).toBe(true);
    }
  });

  test("…and report.md read by a successful call of the harness's file-reading tool, named as a whole token", () => {
    expect(looked(read(CITED), accepted, CITED, REVIEW)).toBe(false);
    // Pi's read, by path.
    expect(
      looked(
        [...answered("read", '{"path":"report.md"}'), ...read(CITED)],
        accepted,
        CITED,
        REVIEW,
      ),
    ).toBe(true);
    for (const miss of [
      answered("Read", '{"file_path":"report.md"}', { failed: true }),
      answered("Read", '{"file_path":"report.md"}', null),
      readReport("/w/notreport.md"),
      readReport("/w/report.md.bak"),
      readReport("report.md", "mcp__files__read"),
      readReport("report.md", "mcp__bit-reviewer__read_finding"),
      // A search or a glob that names the file has not read it (encv R1-n1).
      answered("ToolSearch", '{"query":"read report.md"}'),
      answered("tool_search", '{"query":"report.md"}'),
      answered("Glob", '{"pattern":"report.md"}'),
      answered("Grep", '{"pattern":"x","path":"report.md"}'),
    ])
      expect(looked([...miss, ...read(CITED)], returned, CITED, REVIEW)).toBe(
        false,
      );
  });

  test("a triage run names no file: what it is held to is unchanged", () => {
    expect(looked(read(CITED), valid, CITED)).toBe(true);
    expect(looked(read(CITED), valid, CITED, { files: [] })).toBe(true);
  });
});

describe("on Pi, proxy_unreachable needs the proxy to have failed, or to be absent after a search (Follow-ups M, item 5; encv R1-M1, R1-L2)", () => {
  const PI = { driver: "pi" };
  const offering = (tools: readonly string[]): MessageEntry => ({
    ...entry(reply),
    offered: tools,
  });
  const CAIDO = [
    "tool_search",
    "bit-triager_submit_verdict",
    "mcp__caido__caido_get_request",
  ];

  test("a tool search is no look on Pi, as it still is on Claude Code", () => {
    expect(looked(search("tool_search"), unreachable, CITED, PI)).toBe(false);
    expect(
      looked(
        [offering(CAIDO), ...search("tool_search")],
        unreachable,
        CITED,
        PI,
      ),
    ).toBe(false);
    expect(
      looked(search("ToolSearch"), unreachable, CITED, {
        driver: "claude-code",
      }),
    ).toBe(true);
    expect(looked(search("ToolSearch"), unreachable, CITED)).toBe(true);
  });

  test("a call to a non-bit MCP tool that failed is a look; one to bit's own is not", () => {
    expect(
      looked(
        [offering(CAIDO), ...answered(GET, '{"id":"12"}', { failed: true })],
        unreachable,
        CITED,
        PI,
      ),
    ).toBe(true);
    expect(
      looked(
        answered("mcp__bit-triager__submit_verdict", "{}", { failed: true }),
        unreachable,
        CITED,
        PI,
      ),
    ).toBe(false);
    // A failed call counts whatever it asked for: a list that names no cited id (R1-L2).
    expect(
      looked(
        [
          offering(CAIDO),
          ...answered("mcp__caido__caido_list_requests", '{"limit":5}', {
            failed: true,
          }),
        ],
        unreachable,
        CITED,
        PI,
      ),
    ).toBe(true);
    // A failed shell call is no proxy call either.
    expect(
      looked(answered("bash", "{}", { failed: true }), unreachable, CITED, PI),
    ).toBe(false);
  });

  test("a successful call is a look only if it carries a cited id: a read of the claim, or a dead backend reported inside the result (R1-L2)", () => {
    expect(
      looked([offering(CAIDO), ...read(["12"])], unreachable, CITED, PI),
    ).toBe(true);
    // A proxy that reports its dead backend inside a successful result still names the id.
    expect(
      looked(
        [
          offering(CAIDO),
          ...answered(GET, "{}", {
            output: '{"id":"40","error":"connection refused"}',
          }),
        ],
        unreachable,
        CITED,
        PI,
      ),
    ).toBe(true);
    // A successful call that reads no cited request says nothing about the claim.
    expect(
      looked(
        [
          offering(CAIDO),
          ...answered("mcp__caido__caido_list_requests", '{"limit":5}', {
            output: '{"requests":[{"id":"7"}]}',
          }),
        ],
        unreachable,
        CITED,
        PI,
      ),
    ).toBe(false);
    expect(
      looked([offering(CAIDO), ...read(["123"])], unreachable, CITED, PI),
    ).toBe(false);
  });

  test("no proxy tool offered counts only after an answered tool search that loaded none (R1-M1)", () => {
    const bare = ["tool_search", "mcp__bit-triager__submit_verdict"];
    // Deferred or codemode: the proxy is offered by no loadout until searched for, so a
    // session that never searched may not say it is unreachable.
    expect(looked([offering(bare)], unreachable, CITED, PI)).toBe(false);
    expect(looked([offering(bare), entry(reply)], unreachable, CITED, PI)).toBe(
      false,
    );
    // It searched, and the search loaded nothing that is not bit's.
    expect(
      looked(
        [offering(bare), ...search("tool_search")],
        unreachable,
        CITED,
        PI,
      ),
    ).toBe(true);
    // Any other answered call is no search (fun, R1-L8, R7): a lazy triager that only read
    // its task, or called bit's own tools, never looked for the proxy.
    for (const other of [
      "read",
      "bit-triager_read_task",
      "mcp__bit-triager__submit_verdict",
    ])
      expect(
        `${other}: ${String(
          looked(
            [offering(bare), ...answered(other, '{"path":"task.md"}')],
            unreachable,
            CITED,
            PI,
          ),
        )}`,
      ).toBe(`${other}: false`);
    // A search that failed searched nothing.
    expect(
      looked(
        [
          offering(bare),
          ...answered("tool_search", '{"query":"caido"}', { failed: true }),
        ],
        unreachable,
        CITED,
        PI,
      ),
    ).toBe(false);
    // The search loaded the proxy's tools: they were there to call.
    expect(
      looked(
        [offering(bare), ...search("tool_search"), offering(CAIDO)],
        unreachable,
        CITED,
        PI,
      ),
    ).toBe(false);
    // Offered once and narrowed away later is still offered: it was there to call.
    expect(
      looked(
        [offering(CAIDO), ...search("tool_search"), offering(bare)],
        unreachable,
        CITED,
        PI,
      ),
    ).toBe(false);
    // With no loadout to read, the search is no proof that nothing was offered.
    expect(looked(search("tool_search"), unreachable, CITED, PI)).toBe(false);
    expect(looked([entry(reply)], unreachable, CITED, PI)).toBe(false);
  });

  test("every other verdict on Pi is held as before", () => {
    expect(looked(read(CITED), valid, CITED, PI)).toBe(true);
    expect(looked([offering([])], valid, CITED, PI)).toBe(false);
  });
});

describe("the guard of one service", () => {
  const run = (
    read: Effect.Effect<readonly MessageEntry[], HarnessFailure>,
    body: (
      lookups: ReturnType<typeof makeProxyLookups>,
      given: Deferred.Deferred<void>,
    ) => Effect.Effect<readonly boolean[]>,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const lookups = makeProxyLookups();
        const given = yield* Deferred.make<void>();
        yield* lookups.watch("run-1", read, given, CITED);
        return yield* body(lookups, given);
      }),
    );

  test("a session that never looked is refused once; the second proxy_unreachable of the run is taken", async () => {
    expect(
      await run(Effect.succeed([entry(reply)]), (lookups) =>
        Effect.all([
          lookups.refuse("run-1", unreachable),
          lookups.refuse("run-1", unreachable),
        ]),
      ),
    ).toEqual([true, false]);
  });

  test("a session that looked is never refused", async () => {
    expect(
      await run(Effect.succeed(search()), (lookups) =>
        Effect.all([
          lookups.refuse("run-1", unreachable),
          lookups.refuse("run-1", unreachable),
        ]),
      ),
    ).toEqual([false, false]);
  });

  test("a session that only searched is refused a valid once, and never a proxy_unreachable (Follow-ups K)", async () => {
    const searched = Effect.succeed(search());
    expect(
      await run(searched, (lookups) =>
        Effect.all([
          lookups.refuse("run-1", valid),
          lookups.refuse("run-1", valid),
        ]),
      ),
    ).toEqual([true, false]);
    expect(
      await run(searched, (lookups) =>
        Effect.all([
          lookups.refuse("run-1", unreachable),
          lookups.refuse("run-1", valid),
        ]),
      ),
    ).toEqual([false, false]);
  });

  test("a run whose verdict is already taken is not refused: its next call is answered with that verdict", async () => {
    expect(
      await run(Effect.succeed([]), (lookups, given) =>
        Effect.andThen(
          Deferred.succeed(given, undefined),
          Effect.all([lookups.refuse("run-1", unreachable)]),
        ),
      ),
    ).toEqual([false]);
  });

  test("messages that cannot be read never block a verdict", async () => {
    expect(
      await run(
        Effect.fail(
          new HarnessTransportError({
            operation: "session.messages",
            status: undefined,
            tag: undefined,
            detail: "transcript gone",
            cause: undefined,
          }),
        ),
        (lookups) => Effect.all([lookups.refuse("run-1", unreachable)]),
      ),
    ).toEqual([false]);
  });

  test("two proxy_unreachable calls of one never-looked run that arrive together: one is refused, the other taken (L1)", async () => {
    // The read yields, so both calls are inside it at once.
    const slow = Effect.as(Effect.sleep("50 millis"), [entry(reply)]);
    const answers = await run(slow, (lookups) =>
      Effect.all(
        [
          lookups.refuse("run-1", unreachable),
          lookups.refuse("run-1", unreachable),
        ],
        {
          concurrency: "unbounded",
        },
      ),
    );
    expect(answers.filter((refused) => refused)).toHaveLength(1);
  });

  test("…and still one of two when the scheduler may switch fibres every few operations (Follow-ups G review 1, R1-L1)", async () => {
    // A budget of 3 operations put the switch between the check of `asked` and its mark:
    // both calls were refused in 40 of 40 trials before the mark moved above every yield.
    // 1 and 2 hang the probe (a sleep among constant yields), so the smallest is 3.
    for (const budget of [3, 4, 5, 8]) {
      for (let trial = 0; trial < 5; trial += 1) {
        const answers = await Effect.runPromise(
          Effect.gen(function* () {
            const lookups = makeProxyLookups();
            const given = yield* Deferred.make<void>();
            yield* lookups.watch(
              "run-1",
              Effect.as(Effect.sleep("2 millis"), [entry(reply)]),
              given,
              CITED,
            );
            return yield* Effect.all(
              [
                lookups.refuse("run-1", unreachable),
                lookups.refuse("run-1", unreachable),
              ],
              { concurrency: "unbounded" },
            );
          }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget)),
        );
        expect(answers.filter((refused) => refused)).toHaveLength(1);
      }
    }
  });

  test("a read that does not answer is given 3 s, then the verdict is taken unread (n1, G2)", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const lookups = makeProxyLookups();
        const given = yield* Deferred.make<void>();
        yield* lookups.watch("run-1", Effect.never, given, CITED);
        const fiber = yield* Effect.forkChild(
          lookups.refuse("run-1", unreachable),
        );
        yield* TestClock.adjust("2999 millis");
        const before = fiber.pollUnsafe();
        yield* TestClock.adjust("1 millis");
        return { before, answer: yield* Fiber.join(fiber) };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(outcome.before).toBeUndefined();
    expect(outcome.answer).toBe(false);
  });

  test("a run it does not watch, or no longer does, is not refused", async () => {
    expect(
      await run(Effect.succeed([]), (lookups) =>
        Effect.gen(function* () {
          const other = yield* lookups.refuse("run-2", unreachable);
          yield* lookups.forget("run-1");
          return [other, yield* lookups.refuse("run-1", unreachable)];
        }),
      ),
    ).toEqual([false, false]);
  });
});

describe("why a check's session ended with no verdict (round goaldef, part D)", () => {
  const DENIED =
    "Permission to use mcp__caido__caido_get_request has been denied because Claude Code is running in don't ask mode.";

  test("the last call was refused: the tool and the refusal's own words", () => {
    const messages = [
      ...answered("ToolSearch", '{"query":"caido"}'),
      ...answered(GET, '{"ids":["12"]}', { output: DENIED, failed: true }),
      entry({ _tag: "reply", text: "I need permission to read the proxy." }),
    ];
    expect(refusedLastCall(messages)).toBe(
      `; its last tool call (${GET}) was refused or failed: "${DENIED}"`,
    );
  });

  test("nothing to say when the last call succeeded, or the session called nothing", () => {
    expect(refusedLastCall([])).toBe("");
    expect(refusedLastCall([entry(reply)])).toBe("");
    expect(
      refusedLastCall([
        ...answered(GET, '{"ids":["12"]}', { output: DENIED, failed: true }),
        ...answered(GET, '{"ids":["12"]}'),
      ]),
    ).toBe("");
  });

  test("a long refusal is cut at 200 characters, its line breaks folded; a call with no name is not named", () => {
    const long = `denied\n  ${"x".repeat(400)}`;
    const said = refusedLastCall(
      answered(undefined, "{}", { output: long, failed: true }),
    );
    expect(
      said.startsWith('; its last tool call was refused or failed: "denied x'),
    ).toBe(true);
    expect(said.endsWith('…"')).toBe(true);
    expect(said.length).toBe(
      '; its last tool call was refused or failed: "'.length +
        200 +
        '…"'.length,
    );
    expect(
      refusedLastCall(answered(GET, "{}", { output: "  ", failed: true })),
    ).toBe(`; its last tool call (${GET}) was refused or failed`);
  });

  test("a read that fails says nothing rather than fail the check", async () => {
    const refused = answered(GET, "{}", { output: DENIED, failed: true });
    expect(
      await Effect.runPromise(whyNoVerdict(Effect.succeed(refused))),
    ).toContain("was refused or failed");
    const failure: HarnessFailure = new HarnessTransportError({
      operation: "session.messages",
      status: 500,
      tag: undefined,
      detail: "down",
      cause: undefined,
    });
    expect(await Effect.runPromise(whyNoVerdict(Effect.fail(failure)))).toBe(
      "",
    );
  });
});
