/**
 * What the chat's markup actually says.
 *
 * **The one claim in this slice that cannot be tested any other way is the composer's.**
 * Ruling 1 of the brief is that the chat is parameterised rather than planner-specific,
 * because slice 9 renders this same component with its composer enabled — so "the composer
 * is absent in read-only mode and present when the prop says otherwise" is the interface
 * that slice depends on, and it is a fact about rendered markup. `test/runes.ts` compiles
 * `.svelte` for the server for exactly this, with no new dependency and no second runner.
 *
 * **It is server output, so no `$effect` runs.** The scroll-following and the ticking clock
 * are therefore not exercised here; that is the division `scroll.test.ts` records and the
 * reason the rules live in `chat.ts` and `scroll.ts` rather than in a component.
 */
import { describe, expect, test } from "bun:test";
import { createRawSnippet, type ComponentProps } from "svelte";
import { render } from "svelte/server";

import {
  bareToolName,
  plannerStageServerName,
  claudeCodeToolName,
  type LiveItem,
  type LiveUsage,
  type PlanRoundView,
  MessageUploadRefused,
} from "@bit/contracts";

import Chat from "../src/lib/components/Chat.svelte";
import ContextMeter from "../src/lib/components/ContextMeter.svelte";
import GoalAgentChat from "../src/lib/components/GoalAgentChat.svelte";
import { App } from "../src/lib/app.svelte";
import {
  AT,
  FakeServer,
  goalConversationView,
  goalTurnAccepted,
  goalView,
  liveGoalAgentCall,
  liveItem,
  liveOpened,
  ok,
  refused,
  replayItem,
  targetSummary,
} from "./fakeServer";
import { FakeCountdown } from "./fakeCountdown";
import {
  THINKING_KIND,
  contextMeter,
  rowsFor,
  type ChatGroup,
  type ContextMeter as ContextMeterView,
} from "../src/lib/chat";

/** A planner round as a chat group: the subject a caller's separator reads. */
type ChatRound = ChatGroup<{
  readonly round: PlanRoundView;
  readonly inFlight: boolean;
}>;

/**
 * Lets everything already in flight finish. `app.test.ts`'s helper, for its reason:
 * `openTarget` and `openGoal` are fire-and-forget, so a test has to wait for work it was
 * not handed a promise for.
 */
const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

const row = (over: Partial<PlanRoundView> = {}): PlanRoundView => ({
  roundId: "rnd_1",
  goalId: "goal_1",
  targetId: "acme-corp",
  status: "settled",
  disposition: "actionable",
  dispositionRationale: "Two dimensions had no work out.",
  budget: 5,
  intentsAdded: 2,
  harnessSessionId: "ses_1",
  instanceId: "pi",
  providerId: "openai",
  modelId: "gpt-5.6-sol",
  startedAtSequence: 4,
  startedAt: AT,
  endedAt: AT + 1_000,
  number: 1,
  stages: [],
  closed: 0,
  nothingNew: null,
  nothingNewStreak: 0,
  nothingNewInFlight: false,
  notChecked: false,
  stopped: null,
  startedBy: "plan_next",
  startedFor: [],
  notMetAfter: null,
  steers: [],
  notes: [],
  ...over,
});

const chatRound = (over: Partial<ChatRound> = {}): ChatRound => ({
  key: "rnd_1",
  subject: { round: row(), inFlight: false },
  prose: { _tag: "loading" },
  rows: [],
  ...over,
});

/**
 * The separator every case here renders, standing in for a caller's own.
 *
 * `Chat.svelte` knows nothing about what a group *is*, so a test of the component has to
 * supply this exactly as a real caller does.
 */
const separator = createRawSnippet<[ChatRound]>((group) => ({
  render: () => `<span data-probe="sep">${group().key}</span>`,
}));

/** The committed record a write collapsed into: the row, and the durable half of it. */
const committed = (): LiveItem => ({
  _tag: "item",
  id: "record:evt-real",
  origin: "record",
  sequence: 7,
  kind: "intent.added",
  at: AT,
  attemptId: null,
  roundId: "rnd_1",
  goalId: null,
  importId: null,
  headline: "Intent added",
  body: "intent int_real was added",
  tool: null,
  toolName: null,
  input: null,
  output: null,
  callId: null,
  outcome: null,
});

/**
 * The `tool.call` folded into it, named the way a driver names it.
 *
 * Built from `@bit/contracts` rather than typed out, for the reason `fakeServer.ts`'s
 * `livePlannerCall` is: a fixture that fabricates the bare name asserts against a tool-name
 * space the server never produces.
 */
const proposed = (): LiveItem => {
  const server = plannerStageServerName("main");
  const wire = claudeCodeToolName(server, "create_exploration_intent");
  return {
    ...committed(),
    id: "activity:7",
    origin: "activity",
    sequence: null,
    kind: "tool.call",
    headline: wire,
    body: "",
    tool: wire,
    toolName: bareToolName(wire, server) ?? null,
    callId: "toolu_01C1CDQ1",
    input: '{"question":"can the limiter be bypassed?"}',
  };
};

const composer = createRawSnippet(() => ({
  render: () => `<form data-probe="composer"></form>`,
}));

const controls = createRawSnippet(() => ({
  render: () => `<button data-probe="stop">Stop</button>`,
}));

/**
 * Renders the chat with the two props every case shares already filled.
 *
 * Typed against the component's own props rather than a loose record, so a test cannot
 * pass a prop the component does not declare — which is the whole value of rendering the
 * real component instead of asserting on a string.
 */
const body = (
  props: Omit<
    ComponentProps<typeof Chat<ChatRound["subject"]>>,
    "label" | "empty" | "separator"
  >,
): string => {
  /*
   * Assembled into a typed local first, so the component's `Subject` parameter is inferred
   * from the whole props object rather than from each argument on its own. Passed inline,
   * TypeScript resolves `Subject` to `unknown` before it sees the separator and then
   * reports the separator as the mismatch — which is the generic failing to bind, not a
   * wrong snippet.
   */
  const all = {
    label: "Planner conversation",
    empty: "Nothing yet.",
    separator,
    ...props,
  } satisfies ComponentProps<typeof Chat<ChatRound["subject"]>>;
  return render(Chat<ChatRound["subject"]>, { props: all }).body;
};

describe("the composer, which slice 9 depends on", () => {
  test("read-only renders no composer even when one is passed", () => {
    // Hidden rather than disabled: a disabled box reads as "not yet", and an operator may
    // not prompt a planner round ever — the round's prompt is assembled server-side.
    const html = body({ groups: [], readonly: true, composer });
    expect(html).not.toContain(`data-probe="composer"`);
  });

  test("the same component renders the composer when the prop says otherwise", () => {
    const html = body({ groups: [], readonly: false, composer });
    expect(html).toContain(`data-probe="composer"`);
  });

  test("the controls strip is rendered either way, because stopping is not a message", () => {
    expect(body({ groups: [], readonly: true, controls })).toContain(
      `data-probe="stop"`,
    );
    expect(body({ groups: [], readonly: false, controls })).toContain(
      `data-probe="stop"`,
    );
  });

  test("read-only with no composer passed renders none, which is the planner's case", () => {
    const html = body({ groups: [], readonly: true });
    expect(html).not.toContain("<form");
  });
});

/* ── Thinking ────────────────────────────────────────────────────────────────── */

/**
 * What the agent considered, and the two rulings that decide how it is drawn.
 *
 * Ruling 2: **collapsed by default, and never presented as a record of what happened.** So
 * the text is inside a `<details>` — shut, it is out of the accessibility tree, which is
 * the same argument a tool's arguments are behind one — and the row says in words that it
 * is a record of what was *considered*.
 */
describe("a thinking row", () => {
  const thought = (body: string): LiveItem => ({
    ...committed(),
    id: "activity:9",
    origin: "activity",
    sequence: null,
    kind: THINKING_KIND,
    headline: "Thinking",
    body,
  });

  const withRow = (item: LiveItem): string =>
    body({
      groups: [
        chatRound({
          rows: [
            {
              key: item.id,
              item,
              proposedBy: null,
              result: null,
              write: null,
              summary: null,
            },
          ],
        }),
      ],
      readonly: true,
    });

  test("it is collapsed, and says what it is rather than what happened", () => {
    const html = withRow(thought("The limiter is probably per-IP."));
    // Inside the disclosure, not in the row's own body: an open `<details>` is a reader
    // asking for it.
    expect(html).toContain("What it considered");
    expect(html).toContain("<details");
    // Shut by default — a rendered `<details>` with no `open` attribute.
    expect(html).not.toContain("<details open");
    expect(html).toContain("The limiter is probably per-IP.");
    // No explanatory note under the thought any more (bug-forge 8).
    expect(html).not.toContain("Not stored here");
  });

  test("a thinking row with nothing in it renders no disclosure at all", () => {
    /*
     * The server drops an empty block, so this should not be reachable — and the component
     * still has to be right about it, because "the harness closed a block it put nothing
     * in" must never render as "the agent considered nothing".
     */
    const html = withRow(thought(""));
    expect(html).not.toContain("What it considered");
    expect(html).not.toContain("not what it did");
    // The row itself is still there with its label, which is the honest minimum.
    expect(html).toContain("Thinking");
  });
});

/* ── The context meter ───────────────────────────────────────────────────────── */

/**
 * The figure at the top of the pane, and the one thing it must never do.
 *
 * A percentage is drawn **only when a limit is known** (ruling 3). The rules are
 * `chat.ts`'s and are tested there; what is asserted here is that the markup obeys them —
 * including the sentence that says why there is no percentage, which is the part a reader
 * actually needs.
 */
describe("the context meter", () => {
  const meterBody = (
    meter: ContextMeterView | undefined,
    facts: readonly { readonly term: string; readonly value: string }[] = [],
  ): string =>
    render(ContextMeter, {
      props: { meter, label: "Planner round context", facts },
    }).body;

  const usage = (over: Partial<LiveUsage> = {}): LiveUsage => ({
    _tag: "usage",
    callId: "msg_1",
    promptTokens: 13_750,
    outputTokens: 3,
    contextLimit: 200_000,
    compactionAt: 170_000,
    model: null,
    attemptId: null,
    roundId: "rnd_1",
    goalId: null,
    importId: null,
    at: AT,
    ...over,
  });

  test("a known window gets a figure, a percentage and the call it measured", () => {
    const html = meterBody(contextMeter(usage()), [
      { term: "Model", value: "openai/gpt-5.6-sol" },
    ]);
    expect(html).toContain("13,753 / 200,000");
    expect(html).toContain("7%");
    expect(html).toContain("msg_1");
    expect(html).toContain("openai/gpt-5.6-sol");
    // The sentence that keeps the figure from being read as a session's spend, which is
    // the mistake the whole design is organised around.
    expect(html).toContain("one model call");
  });

  test("no window means no percentage, and a sentence saying so", () => {
    const html = meterBody(
      contextMeter(usage({ contextLimit: null, outputTokens: null })),
    );
    expect(html).toContain("13,750 tokens");
    expect(html).not.toContain("%");
    expect(html).toContain("No context window was reported");
    // And the output side says it is unstated rather than showing a zero.
    expect(html).toContain("not stated yet");
  });

  test("the harness's own compaction point is on the meter and in the panel", () => {
    /*
     * The finding this exists for: "this application does not compact" was false. bit never
     * calls compaction and a harness compacts anyway — here at 231 200 tokens, **58 %** of
     * the 400 000 this bar is drawn against. An operator shown only the
     * window would watch it pass halfway with the session being rewritten underneath.
     */
    const html = meterBody(
      contextMeter(
        usage({
          promptTokens: 120_000,
          outputTokens: 500,
          contextLimit: 400_000,
          compactionAt: 231_200,
        }),
      ),
    );
    // The number, in the panel, in words.
    expect(html).toContain("Summarised at");
    expect(html).toContain("231,200 tokens");
    expect(html).toContain("summarises a session on its own at");
    // And marked on the track, at its own fraction of the window rather than at the fill.
    expect(html).toContain("left: 58%");
    // Said as what it is: read from the harness's policy, not reported by it.
    expect(html).toContain("rather than reported");
  });

  test("past the compaction point the panel says the figure may go backwards", () => {
    const html = meterBody(
      contextMeter(
        usage({
          promptTokens: 235_000,
          outputTokens: 0,
          contextLimit: 400_000,
          compactionAt: 231_200,
        }),
      ),
    );
    expect(html).toContain("Past the point where this harness summarises");
    /*
     * The tense is load-bearing, which is why it is asserted.
     *
     * This call was **sent** at this size — the rewrite had not happened when it went — so
     * the figure is a true measurement and the sentence must not retract it. What is true
     * past this point is about the *next* call. Asserted with whitespace collapsed, because
     * prettier wraps the markup.
     */
    const flat = html.replace(/\s+/gu, " ");
    expect(flat).toContain("is about to be, or has already been, rewritten");
    expect(flat).not.toContain("has most likely already been rewritten");
    // The one thing an operator cannot work out for themselves: the next figure is smaller,
    // and that is not the meter losing count.
    expect(html).toContain("smaller");
    expect(html).toContain(`role="status"`);
  });

  test("a harness that states no threshold draws no mark and claims nothing", () => {
    const html = meterBody(contextMeter(usage({ compactionAt: null })));
    expect(html).toContain("not stated by this harness");
    // No tick, and no sentence about a policy nobody measured.
    expect(html).not.toContain("left:");
    expect(html).not.toContain("summarises a session on its own");
  });

  test("a session that has not called a model renders nothing at all", () => {
    // Not a zero and not a placeholder: there is no context to be a fraction of. The
    // render is Svelte's own anchor comments and nothing else.
    const html = meterBody(undefined);
    expect(html).not.toContain("<details");
    expect(html).not.toContain("tokens");
    expect(html.replace(/<!--.*?-->/gu, "").trim()).toBe("");
  });
});

describe("the separator, which the caller owns", () => {
  test("the group's heading is the caller's snippet and this component adds nothing to it", () => {
    // The other half of ruling 1. `Chat` renders the separator it is handed and knows
    // nothing about what a group is, so slice 9's goal conversation — which has no rounds in
    // it at all — writes its own heading and changes nothing in this file.
    const html = body({ groups: [chatRound()], readonly: true });
    expect(html).toContain(`data-probe="sep"`);
    expect(html).toContain("rnd_1");
    // No planner vocabulary of its own: nothing here knows a round has a status or a
    // disposition.
    expect(html).not.toContain("Finished");
    expect(html).not.toContain("Added work worth running");
  });

  test("draws no durability footnote (bug-forge 8: the explanatory notes are gone)", () => {
    const html = body({ groups: [], readonly: true });
    expect(html).not.toContain(`class="footnote`);
    expect(html).not.toContain("committed event");
  });

  test("a group whose prose the harness has forgotten keeps its heading and says so", () => {
    // The whole of decision 16: the structure comes from rows and the prose from the
    // harness, so a reload degrades to this rather than to a blank chat.
    const html = body({
      groups: [
        chatRound({
          prose: {
            _tag: "forgotten",
            note: "Pi no longer holds session ses_1.",
          },
        }),
      ],
      readonly: true,
    });
    expect(html).toContain(`data-probe="sep"`);
    expect(html).toContain("no longer holds session ses_1");
    // "The harness no longer has this" is not an error state and must not render as one.
    expect(html).not.toContain(`role="alert"`);
  });

  test("a group with no narration yet is announced; a forgotten one is not", () => {
    const pending = body({
      groups: [
        chatRound({
          subject: {
            round: row({ status: "running", endedAt: null, disposition: null }),
            inFlight: true,
          },
          prose: { _tag: "pending", note: "Nothing from it yet." },
        }),
      ],
      readonly: true,
    });
    expect(pending).toContain("Nothing from it yet.");
    expect(pending).toContain(`role="status"`);
  });

  /** A replay's items as a group's rows, the way every builder makes them (A6 F10). */
  const replayRows = (items: readonly LiveItem[]) => rowsFor(items, false);

  test("a replayed group labels what it is, and its rows are drawn like live ones", () => {
    const html = body({
      groups: [
        chatRound({
          prose: {
            _tag: "replayed",
            note: "From Pi, which may delete it.",
            ephemeral: true,
            truncated: true,
          },
          rows: replayRows([
            replayItem(0, "turn.reply", "two dimensions are untested"),
          ]),
        }),
      ],
      readonly: true,
    });
    expect(html).toContain("which may delete it");
    expect(html).toContain("two dimensions are untested");
    expect(html).toContain("Shortened");
  });

  /*
   * S3: a thread drops the label over the agent's own words, and only those. A harness entry
   * that is neither side — a harness's own `shell` or `synthetic` entry, an error on a turn — is a
   * `turn.other` item under the harness's own word, which must not read as the agent.
   */
  const mixed = (): ChatRound =>
    chatRound({
      prose: {
        _tag: "replayed",
        note: "From Pi, which may delete it.",
        ephemeral: true,
        truncated: false,
      },
      rows: replayRows([
        replayItem(0, "turn.reply", "reading the policy page"),
        replayItem(1, "turn.other", "$ curl -sI https://acme.com", {
          headline: "shell",
        }),
        replayItem(2, "turn.other", "injected by the harness", {
          headline: "synthetic",
        }),
        replayItem(3, "turn.reply", "three entries are in scope"),
        replayItem(4, "turn.other", "the model stopped", {
          headline: "error",
          outcome: "failed",
        }),
      ]),
    });
  /**
   * The harness's word on each narrated `turn.other` block, in order. Svelte's hydration
   * comments are taken out first: the word is drawn through `MarkedText`, which wraps it
   * in its own.
   */
  const labels = (html: string): string[] =>
    [
      ...html.replace(/<!--[^]*?-->/g, "").matchAll(
        // The word sits in the one-line headline's own span (fix 2, N1).
        /<span class="what[^"]*">[^<]*<\/span>\s*(?:<span class="headline-line[^"]*"[^>]*>)?\s*([^<\s][^<]*?)\s*</g,
      ),
    ].map((match) => match[1] ?? "");

  test("a thread labels every harness entry but the agent's own words", () => {
    const html = body({ groups: [mixed()], readonly: true, layout: "thread" });
    expect(labels(html)).toEqual(["shell", "synthetic"]);
    expect(html).toContain("three entries are in scope");
    // The agent's words are prose, unlabelled.
    expect(html.match(/<li class="prose svelte-/g)).toHaveLength(2);
    // A harness's error is its sentence, said to be the harness's (A6 U4), not a ledger line.
    expect(html.match(/<li class="prose harness-error/g)).toHaveLength(1);
    expect(html).toContain("The harness stopped this turn with an error:");
    expect(html).toContain("the model stopped");
  });

  test("a panel keeps a kind on every replayed row, the agent's included", () => {
    const html = body({ groups: [mixed()], readonly: true });
    expect(
      [...html.matchAll(/<span class="kind mono[^"]*">([^<]*)</g)].map(
        (match) => match[1],
      ),
    ).toEqual(["Reply", "Harness", "Harness", "Reply", "Harness"]);
  });

  /*
   * S4: the agent's words render as markdown, replayed and live alike — one path now, since
   * a replayed reply is the same `turn.reply` item. What markdown does to the text is
   * `test/dom/markdown.test.ts`; this is only that both reach it.
   */
  test("the agent's words are markdown on both paths, live and replayed", () => {
    const reply: LiveItem = {
      ...committed(),
      id: "activity:1",
      origin: "activity",
      sequence: null,
      kind: "turn.reply",
      headline: "Reply",
      body: "Layout:\n\n```text\nsrc/\n  lib/\n```",
    };
    const html = body({
      groups: [
        chatRound({
          prose: {
            _tag: "replayed",
            note: "From Pi, which may delete it.",
            ephemeral: true,
            truncated: false,
          },
          rows: replayRows([
            replayItem(
              0,
              "turn.reply",
              "| Asset | In |\n| --- | --- |\n| `acme.com` | yes |",
            ),
          ]),
        }),
        chatRound({
          key: "rnd_2",
          prose: { _tag: "live" },
          rows: [
            {
              key: reply.id,
              item: reply,
              proposedBy: null,
              result: null,
              write: null,
              summary: null,
            },
          ],
        }),
      ],
      readonly: true,
      layout: "thread",
    });
    // Replayed: a table in its scroller, not a row of pipes.
    expect(html).toContain(`<div class="table-wrap"><table>`);
    expect(html).toContain("<td><code>acme.com</code></td>");
    expect(html).not.toContain("| Asset |");
    // Live: a fence, its indentation intact, and no backticks left.
    expect(html).toContain(
      `<pre data-language="text"><code class="language-text">src/\n  lib/\n</code></pre>`,
    );
    expect(html).not.toContain("```");
  });

  const foot = createRawSnippet<[ChatRound]>((group) => ({
    render: () => `<span data-probe="foot">${group().key}</span>`,
  }));
  /** The text of the element the footer probe was rendered inside. */
  const captioned = (html: string): string | undefined => {
    const at = html.indexOf(`data-probe="foot"`);
    if (at === -1) return undefined;
    const open = html.lastIndexOf("<li", at);
    return html.slice(open, at);
  };

  test("a thread's footer sits inside the last entry the agent said words in", () => {
    const html = body({
      groups: [mixed()],
      readonly: true,
      layout: "thread",
      footer: foot,
    });
    expect(html.match(/data-probe="foot"/g)).toHaveLength(1);
    // Not the error-only entry after it, and not the `shell` or `synthetic` ones.
    expect(captioned(html)).toContain("three entries are in scope");
  });

  test("a live reply takes the footer over the replayed copy, and a call after it does not", () => {
    const reply = (id: string, text: string): LiveItem => ({
      ...committed(),
      id,
      origin: "activity",
      sequence: null,
      kind: "turn.reply",
      headline: "Reply",
      body: text,
    });
    const rows = [
      reply("activity:1", "first words"),
      reply("activity:2", "I will add the intent now"),
      reply("activity:3", "   "),
    ].map((item) => ({
      key: item.id,
      item,
      proposedBy: null,
      result: null,
      write: null,
      summary: null,
    }));
    const html = body({
      groups: [
        chatRound({
          prose: { _tag: "live" },
          rows: [
            ...rows,
            {
              key: "record:evt-real",
              item: committed(),
              proposedBy: proposed(),
              result: null,
              write: "recorded",
              summary: null,
            },
          ],
        }),
      ],
      readonly: true,
      layout: "thread",
      footer: foot,
    });
    expect(html.match(/data-probe="foot"/g)).toHaveLength(1);
    expect(captioned(html)).toContain("I will add the intent now");
  });

  test("no footer on a group with no words, nor in a panel", () => {
    const silent = chatRound({
      prose: { _tag: "none", note: "The importer wrote nothing." },
    });
    expect(
      body({
        groups: [silent],
        readonly: true,
        layout: "thread",
        footer: foot,
      }),
    ).not.toContain(`data-probe="foot"`);
    expect(
      body({ groups: [mixed()], readonly: true, footer: foot }),
    ).not.toContain(`data-probe="foot"`);
  });

  test("an empty chat says what would fill it, and a failed read is an alert", () => {
    expect(body({ groups: [], readonly: true })).toContain("Nothing yet.");
    const failed = body({
      groups: [],
      readonly: true,
      detail: "No server answered at this address.",
    });
    expect(failed).toContain(`role="alert"`);
    expect(failed).toContain("No server answered");
  });

  test("a recorded row shows the record's own id, which is what its sentence calls real", () => {
    /*
     * The row used to render only `proposedBy.callId` — the harness's local, non-durable
     * tool-call id — beneath a sentence saying "the id above is the real one". That told an
     * operator the opposite of the distinction the merge rule exists to draw: the record
     * wins *because* its id is the durable one.
     *
     * Both are now rendered, and the sentence names which is which.
     */
    const html = body({
      groups: [
        chatRound({
          rows: [
            {
              key: "record:evt-real",
              item: committed(),
              proposedBy: proposed(),
              result: null,
              write: "recorded",
              summary: "can the limiter be bypassed?",
            },
          ],
        }),
      ],
      readonly: true,
    });
    // The store's own event id, on the row.
    expect(html).toContain("record:evt-real");
    expect(html).toContain("durable identity");
    // The harness's call id too, said to be the one that is not durable.
    expect(html).toContain("call toolu_01");
    expect(html).toContain("not durable");
    // And the sentence no longer claims an id the row does not show.
    expect(html).toContain("The store's own event id is above");
    expect(html).not.toContain("the id above is the real one");
  });

  test("a recorded row keeps the record's own sentence, not the call's summary", () => {
    // `ChatItem`'s `{:else if}`: a committed record has a body of its own, so the summary of
    // the request that produced it is not shown beneath it as a second version of the fact.
    const html = body({
      groups: [
        chatRound({
          rows: [
            {
              key: "record:evt-real",
              item: committed(),
              proposedBy: proposed(),
              result: null,
              write: "recorded",
              summary: "can the limiter be bypassed?",
            },
          ],
        }),
      ],
      readonly: true,
    });
    expect(html).toContain(">intent int_real was added<");
    // Not as the row's own text. The question is still on the row inside the collapsed
    // "Arguments the round asked with" block, which is the whole reason the call is kept —
    // so the assertion is about the element's text, not about the string being absent.
    expect(html).not.toContain(">can the limiter be bypassed?<");
  });

  test("a caller's note about what is not shown is rendered as a note, not an alert", () => {
    const html = body({
      groups: [chatRound()],
      readonly: true,
      note: "3 older rounds are not here.",
    });
    expect(html).toContain("3 older rounds are not here.");
    expect(html).not.toContain(`role="alert"`);
  });
});

describe("the goal agent's own half of the chat", () => {
  /**
   * The real component, with a real {@link App} the fake server has answered into.
   *
   * The same arrangement as the planner's body above, and the contrast between the two is
   * the point: one renders `Chat` read-only with controls where a composer would be, the
   * other renders it with a composer — and `Chat.svelte` is the same file in both cases,
   * unmodified by this slice. That is ruling 1 holding.
   */
  const goalBody = async (
    arrange: (fake: FakeServer) => void = () => {},
  ): Promise<{ html: string; app: App; fake: FakeServer }> => {
    const fake = new FakeServer();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: "goal_1" })] });
    arrange(fake);
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1");
    await settle();
    return { html: render(GoalAgentChat, { props: { app } }).body, app, fake };
  };

  test("an active goal gets a composer, which is the half the planner's chat has not", async () => {
    const { html } = await goalBody();
    expect(html).toContain("<form");
    expect(html).toContain("<textarea");
    expect(html).toContain("Send to the goal agent");
    expect(html).toContain('placeholder="Message the goal agent…"');
    // The ruling, on the screen as well as in the toolkit: an operator reading this knows
    // why asking for an intent produces a steer rather than a row.
    expect(html).toContain("it never drafts intents itself");
  });

  test("a goal nobody has talked to says so instead of showing an empty conversation", async () => {
    const { html } = await goalBody();
    expect(html).toContain("Nobody has talked to this goal's agent yet");
    // No separator, because there is no conversation to put one over.
    expect(html).not.toContain("Goal agent</span>");
  });

  test("a conversation the harness still has is labelled as the harness's copy", async () => {
    const { html } = await goalBody((fake) => {
      fake.onGoalConversation = (_baseUrl, targetId, goalId) =>
        ok(
          goalConversationView({
            targetId,
            goalId,
            harnessSessionId: "ses_goal_1",
            live: true,
            source: "harness",
            ephemeral: true,
            items: [
              replayItem(0, "turn.operator", "what is happening?", { goalId }),
              replayItem(1, "turn.reply", "One round has run.", { goalId }),
            ],
            note: "From Pi, which may delete it: this build stores no part of a conversation.",
          }),
        );
    });

    expect(html).toContain("One round has run.");
    // The operator's own half of it comes back from the harness as a `user` entry, which is
    // the only reason a reload is not one-sided: drawn as their bubble (bug-forge C2, A9 H2).
    expect(html.replace(/<!--.*?-->/g, "")).toMatch(
      /<div class="bubble[^"]*">what is happening\?<\/div>/,
    );
    // The turn's footer names the goal agent, as every chat's footer names its agent.
    expect(html).toContain("Goal agent");
    // No long note over words the harness did answer with (bug-forge C1/C2).
    expect(html).not.toContain("may delete it");
  });

  test("a conversation this process no longer holds is marked, not silently shown", async () => {
    const { html } = await goalBody((fake) => {
      fake.onGoalConversation = (_baseUrl, targetId, goalId) =>
        ok(
          goalConversationView({
            targetId,
            goalId,
            harnessSessionId: "ses_before",
            live: false,
            source: "harness",
            ephemeral: true,
            items: [replayItem(0, "turn.reply", "earlier words", { goalId })],
            note: "This conversation was opened by a server process that is no longer running.",
          }),
        );
    });

    expect(html).toContain("earlier words");
    // Readable and dormant (A9 H2: "your next message reopens it"), said in a line above the
    // box rather than by a colour, and not as the server's long note.
    expect(html).toContain(
      "This server no longer holds this session: your next message reopens it.",
    );
    expect(html).not.toContain("no longer running");
  });

  test("an ended goal's chat keeps its composer, with a line saying the goal has ended (bug-forge B: goal chats are never ended by End or completion)", async () => {
    const ended = (targetId: string) =>
      goalView({
        targetId,
        goalId: "goal_1",
        status: "ended",
        endedAt: AT + 1,
        endedBy: "goal_agent",
        endReason: "The operator asked me to stop.",
      });
    const { html } = await goalBody((fake) => {
      fake.onGoals = (_baseUrl, targetId) => ok({ goals: [ended(targetId)] });
      // And the single-goal read, which `openGoal` makes straight after the list and which
      // replaces the row: overriding only the list would leave an active goal on screen.
      fake.onGoal = (_baseUrl, targetId) => ok(ended(targetId));
    });

    // The operator talks the result over with the goal agent: the box stays, and a line
    // says what the agent can no longer do.
    expect(html).toContain("<textarea");
    expect(html.replace(/\s+/g, " ")).toContain(
      "This goal is over. This chat stays open: its agent can talk it over and read what was recorded, and anything it would change is refused.",
    );
    expect(html).not.toContain("has no authority left");
  });

  test("the conversation's panel counts the messages the harness holds", async () => {
    // The brief's "message counts" on this surface. The harness's replayed copy, labelled
    // as such: not a word of this conversation is stored, so there is no other count — and
    // this tab's own unreplayed turns are deliberately not added in, because a single
    // number covering both would be counting two different things.
    const { html, app, fake } = await goalBody((server) => {
      server.onGoalConversation = (_baseUrl, targetId, goalId) =>
        ok(
          goalConversationView({
            targetId,
            goalId,
            harnessSessionId: "ses_live",
            source: "harness",
            ephemeral: true,
            items: [
              replayItem(0, "turn.operator", "look at the lockout path", {
                goalId,
              }),
              replayItem(1, "turn.reply", "steering the planner", { goalId }),
            ],
            note: "From Claude Code, which may delete it.",
          }),
        );
    });
    expect(html).toContain("steering the planner");

    // The count rides the panel, so it needs a model call to open a panel at all.
    fake.watch.send(liveOpened({ from: 0, latest: 0 }));
    fake.watch.send({
      _tag: "usage",
      callId: "msg_g1",
      promptTokens: 21_388,
      outputTokens: null,
      // Claude Code states neither, which is also what this asserts: the panel's
      // threshold row says so rather than drawing a mark.
      contextLimit: null,
      compactionAt: null,
      model: null,
      attemptId: null,
      roundId: null,
      goalId: "goal_1",
      importId: null,
      at: AT,
    });
    await settle();

    const withMeter = render(GoalAgentChat, { props: { app } }).body;
    expect(withMeter).toContain("2 items held by the harness");
    expect(withMeter).toContain("ses_live");
    expect(withMeter).toContain("not stated by this harness");
  });

  /**
   * The goal agent's own writes, on the screen rather than in the reducer.
   *
   * `chat.test.ts` asserts the merge rule over these three tools; this asserts that the
   * rule reaches the markup an operator reads, which is where the defect was *seen*: a
   * review found a steer rendered as two rows, one saying a tool was called and one saying
   * the same steer landed. Every tool name here is built by `@bit/contracts` from the goal's
   * own MCP server name — `bit-<goalId>` — because a fixture that typed `"steer_planner"`
   * would assert against a name no harness sends, which is exactly how this survived.
   */
  describe("the goal agent's writes on screen", () => {
    /** The app with the live stream opened, so items can be pushed onto it. */
    const withLive = async (
      items: readonly LiveItem[],
    ): Promise<{ html: string; app: App }> => {
      const { app, fake } = await goalBody((server) => {
        server.onGoalConversation = (_baseUrl, targetId, goalId) =>
          ok(
            goalConversationView({
              targetId,
              goalId,
              harnessSessionId: "ses_goal_1",
              source: "harness",
              ephemeral: true,
              items: [
                replayItem(0, "turn.operator", "steer the planner", { goalId }),
              ],
            }),
          );
      });
      fake.watch.send(liveOpened({ from: 0, latest: 0 }));
      for (const item of items) fake.watch.send(item);
      await settle();
      return { html: render(GoalAgentChat, { props: { app } }).body, app };
    };

    /**
     * Rows in the rendered conversation. One `<li class="item …">` each.
     *
     * Matched on the class with its scoping suffix left open, because Svelte appends a
     * per-component hash — and anchored on the word boundary so the surrounding
     * `class="items …"` list is not counted as a row.
     */
    // The thread's rows (bug-forge C2: the goal chat draws the shared thread): one `<li>`
    // each in a turn's list. The operator's message is its turn's bubble, not a row.
    const rowCount = (html: string): number =>
      [...html.matchAll(/<li class="(?!group|run)/g)].length;

    test("a steer is one row, carrying the record and the call it came from", async () => {
      const { html } = await withLive([
        liveGoalAgentCall("steer_planner", {
          goalId: "goal_1",
          over: { callId: "toolu_steer" },
        }),
        liveItem({
          id: "record:evt-steer",
          sequence: 9,
          kind: "plan.round.steered",
          attemptId: null,
          roundId: "rnd_1",
          goalId: "goal_1",
          headline: "Round steered",
          body: "a directive was delivered to round rnd_1 at queued urgency",
          outcome: null,
        }),
      ]);

      // One row, where this shipped as two: the record took the call's place.
      expect(rowCount(html)).toBe(1);
      expect(html).toContain('data-origin="record"');
      expect(html).toContain("a directive was delivered");
    });

    /** A `message_worker` call sent with `operation_id`, as the goal agent sends it. */
    const workerCall = (callId: string, operationId: string) =>
      liveGoalAgentCall("message_worker", {
        goalId: "goal_1",
        over: {
          callId,
          input: JSON.stringify({
            operation_id: operationId,
            attempt_id: "att_1",
            message: "apply the coupon to cart 2",
            why: "it changes another customer's order",
            critical: true,
          }),
        },
      });
    const chainRecord = (
      sequence: number,
      body: string,
      writeId: string | undefined,
    ) =>
      liveItem({
        id: `record:evt-${String(sequence)}`,
        sequence,
        kind: "intent.chain",
        attemptId: null,
        roundId: null,
        goalId: "goal_1",
        headline: "Is the coupon bound to one cart?",
        body,
        outcome: null,
        ...(writeId === undefined ? {} : { writeId }),
      });

    test("a critical message asked for is one row: the call and its intent record (bug-forge C2)", async () => {
      const { html } = await withLive([
        workerCall("toolu_msg", "op_1"),
        chainRecord(
          11,
          "Asked you to approve a critical message to Worker 1: it changes another customer's order.",
          "op_1",
        ),
      ]);
      expect(rowCount(html)).toBe(1);
      expect(html).toContain('data-origin="record"');
      expect(html).toContain("Asked you to approve a critical message");
      // Named by the intent's question, not its id (bug-forge C2 fix 1).
      expect(html).toContain("Is the coupon bound to one cart?");
      expect(html).not.toContain("int_1");
    });

    test("a second critical message after Approve once asks; the approval's delivery is its own row before it (bug-forge C2 fix 1, M1)", async () => {
      const { html } = await withLive([
        workerCall("toolu_msg_1", "op_1"),
        chainRecord(
          11,
          "Asked you to approve a critical message to Worker 1: first.",
          "op_1",
        ),
        chainRecord(
          12,
          "Messaged Worker 1 from the goal chat, with your approval.",
          undefined,
        ),
        workerCall("toolu_msg_2", "op_2"),
        chainRecord(
          13,
          "Asked you to approve a critical message to Worker 1: second.",
          "op_2",
        ),
      ]);
      // Three rows, in order: the first ask, bit's delivery, the second ask.
      const bodies = [
        ...html.matchAll(
          /(Asked you to approve a critical message to Worker 1: \w+\.|with your approval)/g,
        ),
      ].map((match) => match[1]);
      expect(bodies).toEqual([
        "Asked you to approve a critical message to Worker 1: first.",
        "with your approval",
        "Asked you to approve a critical message to Worker 1: second.",
      ]);
      expect(rowCount(html)).toBe(3);
      // Nothing is drawn after the turn's footer: the last request is in its call's row.
      const footer = html.lastIndexOf('class="foot');
      expect(footer === -1 || !html.slice(footer).includes("second.")).toBe(
        true,
      );
    });

    test("a goal ending is one row too", async () => {
      const { html } = await withLive([
        liveGoalAgentCall("end_goal", {
          goalId: "goal_1",
          over: { callId: "toolu_end" },
        }),
        liveItem({
          id: "record:evt-ended",
          sequence: 10,
          kind: "goal.ended",
          attemptId: null,
          roundId: null,
          goalId: "goal_1",
          headline: "Goal ended",
          body: "this goal was ended: met",
          outcome: null,
        }),
      ]);

      expect(rowCount(html)).toBe(1);
      expect(html).toContain("this goal was ended: met");
      expect(html).toContain('data-origin="record"');
    });

    test("a wake is one row with no write chip, because its record is the round's", async () => {
      // The decision, on screen: `plan.round.started` is written with no caller scope, so
      // it never reaches this conversation and the call is shown as a call. A `pending`
      // chip here would be the chat waiting on something that cannot arrive.
      const { html } = await withLive([
        liveGoalAgentCall("wake_planner", {
          goalId: "goal_1",
          over: { callId: "toolu_wake" },
        }),
      ]);

      // One tool run, folded as the thread folds every run of calls.
      expect([...html.matchAll(/class="run[\s"]/g)]).toHaveLength(1);
      expect(html).toContain("wake_planner");
      expect(html).not.toContain(">pending<");
      expect(html).not.toContain(">unresolved<");
    });
  });

  test("the operator's own turn and the agent's are distinguishable without colour", async () => {
    const { app } = await goalBody();
    app.goalMessage = "look at the lockout path";
    await app.sendGoalMessage();
    const html = render(GoalAgentChat, { props: { app } }).body;

    // The label, as a word: "You" on the minted turn, and the activity marker that says it
    // is not part of the record.
    // The operator's words are their bubble, said "You" beside its time; the agent's turn
    // is still to come, said as the agent working.
    expect(html.replace(/<!--.*?-->/g, "")).toMatch(
      /<div class="bubble[^"]*">look at the lockout path<\/div>/,
    );
    expect(html).toContain("You ·");
    expect(html).toContain("The goal agent is working.");
  });

  test("the composer offers a file control: a real input behind the `+` (A6 U13)", async () => {
    const { html } = await goalBody();
    // A real `<input type="file">`, not only a button: a browser cannot produce bytes
    // without one, and it stays in the accessibility tree with its own label.
    expect(html).toContain('type="file"');
    expect(html).toContain("Attach files to this message");
    // The retired attach route's words are gone with it.
    expect(html).not.toContain("Attach files to this goal");
    expect(html).not.toContain("your next message");
  });

  test("files wait in the tray by name and size, and go with the message; its turn shows the server's names (A6 U13)", async () => {
    const { app, fake } = await goalBody();
    fake.onSendGoalMessage = (_baseUrl, targetId, goalId) =>
      ok(
        goalTurnAccepted({
          targetId,
          goalId,
          // Not the name picked: the turn shows what the server stored.
          attachments: [
            {
              kind: "file",
              name: "SCOPE LETTER.pdf",
              mimeType: "application/pdf",
              path: "/hunt/targets/acme-corp/goal/goal_1/uploads/SCOPE LETTER.pdf",
            },
          ],
        }),
      );
    app.goalFiles.add([
      new File(["a scope letter"], "SCOPE LETTER.pdf", {
        type: "application/pdf",
      }),
    ]);
    const before = render(GoalAgentChat, { props: { app } }).body;
    expect(before).toContain("1 file to send with this message");
    expect(before).toContain("SCOPE LETTER.pdf");
    expect(before).toContain("14 bytes");
    expect(before).toContain('aria-label="Remove SCOPE LETTER.pdf"');

    app.goalMessage = "Read the letter.";
    await app.sendGoalMessage();
    const call = fake.calls.find((each) => each.method === "sendGoalMessage");
    const files = call?.args[5] as readonly File[] | undefined;
    expect(files?.map((file) => file.name)).toEqual(["SCOPE LETTER.pdf"]);

    const after = render(GoalAgentChat, { props: { app } }).body;
    // The tray is empty, and the turn carries the file as a chip with its path to copy.
    expect(app.goalFiles.items).toHaveLength(0);
    expect(after).not.toContain("to send with this message");
    expect(after).toContain("1 file sent with this message");
    expect(after).toContain("Copy the path of SCOPE LETTER.pdf");
  });

  test("a message refused for its files says why in the dialog, and keeps the words and the files (A6 U13)", async () => {
    const { app, fake } = await goalBody();
    const detail =
      "'huge.png' is an image over 10485760 bytes (10.0 MiB), this server's cap per image, so reading it stopped there and nothing in that message was stored or sent.";
    fake.onSendGoalMessage = () =>
      refused(new MessageUploadRefused({ reason: "too_large", detail }));
    app.goalFiles.add([new File(["x"], "huge.png", { type: "image/png" })]);
    app.goalMessage = "Look at this.";
    await app.sendGoalMessage();
    expect(app.goalFiles.refusal).toEqual({
      title: "Message not sent",
      sentence: detail,
    });
    expect(app.goalFiles.items).toHaveLength(1);
    expect(app.goalMessage).toBe("Look at this.");
    // Not beside the composer: the dialog is where an upload's refusal goes (F2).
    expect(app.goalSendDetail).toBe("");
  });

  test("files with no words are not sent, and a HEIC or an empty file is not taken (A6 U13)", async () => {
    const { app, fake } = await goalBody();
    app.goalFiles.add([
      new File(["notes"], "notes.txt", { type: "text/plain" }),
    ]);
    app.goalMessage = "   ";
    await app.sendGoalMessage();
    expect(fake.calls.some((each) => each.method === "sendGoalMessage")).toBe(
      false,
    );
    expect(app.goalFiles.refusal?.sentence).toContain("needs words too");
    app.goalFiles.dismiss();

    app.goalFiles.add([
      new File(["x"], "IMG_1.HEIC", { type: "" }),
      new File([], "empty.txt", { type: "text/plain" }),
      new File(["ok"], "ok.txt", { type: "text/plain" }),
    ]);
    expect(app.goalFiles.items.map((item) => item.file.name)).toEqual([
      "notes.txt",
      "ok.txt",
    ]);
    expect(app.goalFiles.refusal?.title).toBe("Files not attached");
    expect(app.goalFiles.refusal?.sentence).toContain(
      "'IMG_1.HEIC' is a HEIC/HEIF image",
    );
    expect(app.goalFiles.refusal?.sentence).toContain("'empty.txt' is empty");
  });

  test("an ended goal's chat still takes files, as its composer stays (bug-forge B)", async () => {
    const ended = (targetId: string) =>
      goalView({
        targetId,
        goalId: "goal_1",
        status: "completed_met",
        endedAt: AT,
        endedBy: "operator",
        endReason: "established",
      });
    const { html } = await goalBody((fake) => {
      fake.onGoals = (_baseUrl, targetId) => ok({ goals: [ended(targetId)] });
      // `openGoal` re-reads the one goal and that answer replaces the row in the list, so
      // both have to say it ended or the list's version is overwritten by the default.
      fake.onGoal = (_baseUrl, targetId) => ok(ended(targetId));
    });

    // The composer stays whole, its attach control with it.
    expect(html).toContain('type="file"');
    expect(html).toContain("This chat stays open");
  });
});
