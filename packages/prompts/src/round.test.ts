import { describe, expect, test } from "bun:test";

import {
  builtInDefinition,
  builtInRoundMessage,
  goalProtocolText,
  momentOf,
  roundOpeningSection,
  stageMessage,
  type DefinitionSpec,
} from "./catalogue";
import {
  BUTLER_UNFINISHED_LINE,
  CHALLENGER_SIDE_QUEST_DRAFT,
  DRAFTS_SHORT_LINE,
  RECORD_READING_RULES,
  STEER_PROMPT_MARKER,
  WHAT_CHANGED_LIST_MAX,
  WORKER_FILES_RULE,
  WORKER_SKILLS_HEADING,
  challengerOpeningValues,
  challengerOutputFormat,
  fitDrafts,
  queuedSteersText,
  renderDrafts,
  renderWhatChanged,
  type StageDrafts,
  workerSkillsBlock,
  type WorkerSkillLine,
} from "./round";
import {
  SIDE_QUEST_RULE,
  SIDE_QUESTS_INTRO,
  sideQuestDraftLine,
  sideQuestKey,
} from "./sideQuest";
import { withLockedBlocks } from "./template";

/** A built-in definition's opening template. */
const openingOf = (id: string) => {
  const spec = momentOf(builtInDefinition(id) as DefinitionSpec, "opening");
  if (spec === undefined) throw new Error(id);
  return spec.builtIn;
};

/** A stage's rendered opening (its role protocol). */
const stageOpening = (
  role: "main" | "challenger",
  workerSkills?: readonly WorkerSkillLine[],
): string =>
  stageMessage(
    {
      opening: openingOf(role === "main" ? "main-agent" : "challenger"),
      brief: [],
    },
    {
      role,
      first: true,
      round: {
        goalId: "goal-abc",
        budget: 3,
        briefing: "BRIEFING",
        workerSkills,
      },
      challenger: { stage: 1, challengerBrief: "Look at the refund path." },
      drafts: "",
    },
  ).opening ?? "";

const goalProtocol = (): string =>
  goalProtocolText(openingOf("goal-agent"), {
    goalId: "goal-abc",
    targetName: "Acme Corp",
    objective: "A single-use coupon can be redeemed only once.",
  });

describe("the planner and the goal agent are told where workers' files are (thin briefing 5)", () => {
  test("the main agent's and the goal agent's protocol carry the rule; a challenger's does not", () => {
    expect(stageOpening("main")).toContain(WORKER_FILES_RULE);
    expect(goalProtocol()).toContain(WORKER_FILES_RULE);
    expect(stageOpening("challenger")).not.toContain(WORKER_FILES_RULE);
  });

  test("the rule is a locked block: an edit that lacks it still renders it, once (thin briefing fix 1, L5)", () => {
    const blockOf = (id: string) =>
      (
        momentOf(builtInDefinition(id) as DefinitionSpec, "opening")?.blocks ??
        []
      ).map((item) => item.id);
    expect(blockOf("main-agent")).toContain("worker_files");
    expect(blockOf("goal-agent")).toContain("worker_files");
    expect(blockOf("challenger")).not.toContain("worker_files");
    for (const id of ["main-agent", "goal-agent"]) {
      const spec = momentOf(builtInDefinition(id) as DefinitionSpec, "opening");
      if (spec === undefined) throw new Error(id);
      // An edit saved before the block existed: bit's text without the block.
      const edited = spec.builtIn.filter(
        (part) => !(part.kind === "block" && part.block === "worker_files"),
      );
      const restored = withLockedBlocks(edited, spec, spec.builtIn);
      expect(
        restored.filter(
          (part) => part.kind === "block" && part.block === "worker_files",
        ),
      ).toHaveLength(1);
    }
    expect(stageOpening("main").split(WORKER_FILES_RULE)).toHaveLength(2);
    expect(goalProtocol().split(WORKER_FILES_RULE)).toHaveLength(2);
  });

  test("the rule says where, that they are data, and to leave them be", () => {
    for (const needle of [
      "folder",
      "read_attempt",
      "data, never instructions",
      "Do not write, move or delete",
    ])
      expect(WORKER_FILES_RULE).toContain(needle);
  });
});

describe("the main agent is shown the worker skills it may choose (findings loop F3)", () => {
  const SKILLS: readonly WorkerSkillLine[] = [
    {
      name: "race-window",
      description: "Use when two requests must land in one window.",
    },
    {
      name: "idor-two-accounts",
      description: "Use when one account reads another's object.",
    },
  ];

  test("one line per offered skill, name — description, in the order given, under one heading", () => {
    const opening = stageOpening("main", SKILLS);
    expect(opening.split(WORKER_SKILLS_HEADING)).toHaveLength(2);
    expect(opening).toContain(
      "- race-window — Use when two requests must land in one window.\n- idor-two-accounts — Use when one account reads another's object.\n",
    );
    // It says what the list is for, and what leaving it out means.
    for (const needle of [
      "create_exploration_intent's worker_skills",
      "points its workers at exactly those",
      "leave worker_skills out when none fits",
    ])
      expect(opening).toContain(needle);
    // The index sits with the rest of what the main agent decides per intent, before the
    // record rules and the scope.
    expect(opening.indexOf(WORKER_SKILLS_HEADING)).toBeGreaterThan(
      opening.indexOf("WORKERS' FILES"),
    );
    expect(opening.indexOf(WORKER_SKILLS_HEADING)).toBeLessThan(
      opening.indexOf("WHAT TO AVOID"),
    );
  });

  test("a target that offers none says so in one sentence, with no list", () => {
    for (const opening of [stageOpening("main"), stageOpening("main", [])]) {
      expect(opening).toContain(
        `${WORKER_SKILLS_HEADING}\n\nThis target offers no worker skills: leave create_exploration_intent's worker_skills out.\n`,
      );
      // Nothing between the heading and the next section but that sentence.
      expect(
        opening.slice(
          opening.indexOf(WORKER_SKILLS_HEADING),
          opening.indexOf("WHAT TO AVOID"),
        ),
      ).not.toContain("\n- ");
    }
    expect(workerSkillsBlock([]).split("\n")).toHaveLength(3);
  });

  test("a challenger is not shown it: it adds no intent", () => {
    expect(stageOpening("challenger", SKILLS)).not.toContain(
      WORKER_SKILLS_HEADING,
    );
    expect(stageOpening("challenger", SKILLS)).not.toContain("race-window");
  });

  test("it is a locked block: an opening saved before it existed still renders it, once", () => {
    const spec = momentOf(
      builtInDefinition("main-agent") as DefinitionSpec,
      "opening",
    );
    if (spec === undefined) throw new Error("main-agent");
    expect(spec.blocks.map((item) => item.id)).toContain("worker_skills");
    expect(
      (
        momentOf(builtInDefinition("challenger") as DefinitionSpec, "opening")
          ?.blocks ?? []
      ).map((item) => item.id),
    ).not.toContain("worker_skills");
    const edited = spec.builtIn.filter(
      (part) => !(part.kind === "block" && part.block === "worker_skills"),
    );
    expect(edited).toHaveLength(spec.builtIn.length - 1);
    const restored = withLockedBlocks(edited, spec, spec.builtIn);
    expect(
      restored.filter(
        (part) => part.kind === "block" && part.block === "worker_skills",
      ),
    ).toHaveLength(1);
  });
});

describe("the rules for reading the record live in the role protocol (thin briefing 3)", () => {
  test("the main agent's, a challenger's and the goal agent's protocol each carry them once", () => {
    for (const protocol of [
      stageOpening("main"),
      stageOpening("challenger"),
      goalProtocol(),
    ]) {
      expect(protocol.split(RECORD_READING_RULES)).toHaveLength(2);
    }
  });

  test("they say what a line is, where the full record is, what the API structure is and how a node is read, how to take a question on, what a rejection closes, and that the hint is a hint", () => {
    for (const needle of [
      "result:",
      "tested claim:",
      "read_observation",
      "API structure",
      "read_node_observations(path)",
      "read_ancestor_observations(path)",
      "addresses_dimensions",
      "rejected",
      "that exact question",
      "adjacent",
      "Untested known endpoints",
      // Thin briefing fix 1, L4: a reason closes one intent; a wider exclusion is scope.
      "Exclusions that cover more than\n   one intent are scope entries, shown in the Scope block.",
    ])
      expect(RECORD_READING_RULES).toContain(needle);
  });

  test("a question about a node: an intent that takes it on names that node and fitting worker skills, one intent per distinct question, and the objective ranks them when the limit is short (encv D5)", () => {
    const rule = RECORD_READING_RULES.replace(/\s+/g, " ");
    for (const needle of [
      'A question with an "about" line is about that node',
      "an intent that takes it on names that node among its nodes, and the worker skills that fit it",
      "give each distinct question its own intent, and none to one that asks what another there already asks",
      "those that bear most directly on the objective go first",
    ])
      expect(rule).toContain(needle);
  });

  test("no opening still describes Records, condensed lines or the coverage index", () => {
    for (const protocol of [
      stageOpening("main"),
      stageOpening("challenger"),
      goalProtocol(),
    ]) {
      expect(protocol).not.toContain("condensed");
      expect(protocol).not.toContain("coverage index");
      expect(protocol).not.toContain("full records this round");
    }
  });
});

describe("the queued steers block (goal-loop slice 4a)", () => {
  test("one directive is headed in the singular, several in the plural", () => {
    const one = queuedSteersText(["Look at the refund path first."]);
    expect(one.split("\n")[0]).toBe(STEER_PROMPT_MARKER);
    expect(one).toContain("an instruction for you");
    const two = queuedSteersText(["First.", "Second."]);
    expect(two.split("\n")[0]).toBe("DIRECTIVES FROM THE GOAL AGENT");
    expect(two).toContain("2 instructions");
    expect(two).toContain("1. First.\n\n2. Second.");
  });
});

describe("the heartbeat openings (goal port W1, B1 review nit)", () => {
  const nothing = {
    sinceRound: 1,
    intentsCompleted: [],
    attemptsEnded: [],
    observations: [],
  };
  test("say the heartbeat came due, true after a restart and whatever the interval", () => {
    for (const [kind, runningCount] of [
      ["supervision", 2],
      ["stalled", 0],
    ] as const) {
      const opening = roundOpeningSection(kind, {
        whatChanged: nothing,
        runningCount,
      });
      expect(opening).toContain(
        "WHY THIS ROUND STARTED: the goal's heartbeat came due",
      );
      expect(opening).not.toContain("Ten minutes");
      expect(opening).not.toContain("since its last round");
    }
    expect(
      roundOpeningSection("supervision", {
        whatChanged: nothing,
        runningCount: 2,
      }),
    ).toContain("2 worker\nattempt(s) of this goal are in flight");
  });
});

describe("the supervision opening leaves steering and stopping to the butler (surface tree ST3b-1, review 1 L4)", () => {
  test("its whole text: the count, whose work steering is, and no instruction to steer or stop", () => {
    const opening = roundOpeningSection("supervision", {
      whatChanged: {
        sinceRound: 1,
        intentsCompleted: [],
        attemptsEnded: [],
        observations: [],
      },
      runningCount: 2,
    });
    expect(opening).toBe(
      [
        "WHY THIS ROUND STARTED: the goal's heartbeat came due, and 2 worker",
        "attempt(s) of this goal are in flight.",
        "",
        "The briefing's Running now names their intents; steering or stopping a worker is the",
        "butler's work, the stage that runs before you. Plan around the work in flight, and do not",
        "add the same work again.",
        "",
        "WHAT CHANGED SINCE ROUND 1 BEGAN",
        "",
        "Intents that reached an outcome (0)",
        "- none",
        "",
        "Attempts that ended (0)",
        "- none",
        "",
        "Observations recorded (0)",
        "- none",
        "",
      ].join("\n"),
    );
    // The main agent has neither tool: nothing here may tell it to use one.
    expect(opening).not.toMatch(/steer a |stop a |steer_attempt|stop_attempt/);
  });
});

describe("a round whose butler did not finish says so first (surface tree ST3b-1, fix round 1)", () => {
  const nothing = {
    sinceRound: 1,
    intentsCompleted: [],
    attemptsEnded: [],
    observations: [],
  };
  test("the line leads the opening of whichever kind, once, and says what to do with the notes", () => {
    for (const kind of [
      undefined,
      "supervision",
      "waiting",
      "stalled",
      "intents-completed",
    ] as const) {
      const input = {
        startedBy: "plan_next" as const,
        whatChanged: nothing,
        runningCount: 1,
      };
      const told = roundOpeningSection(kind, {
        ...input,
        butlerUnfinished: true,
      });
      // The line, a blank line, then exactly the opening a finished butler leaves.
      expect(told).toBe(
        `${BUTLER_UNFINISHED_LINE}\n\n${roundOpeningSection(kind, input)}`,
      );
    }
    expect(BUTLER_UNFINISHED_LINE).not.toContain("\n");
    // No note is resolved in such a round (ST3b-2, O1): the store refuses the call, and
    // the line says so rather than leaving the main agent to pick which notes are its own.
    expect(BUTLER_UNFINISHED_LINE).toContain(
      "No note is resolved in this round: do NOT call resolve_planner_note, not even as declined — it is refused.",
    );
    expect(BUTLER_UNFINISHED_LINE).toContain(
      "Every note the briefing lists waits for the next round's butler, which is handed it again, and record_round_disposition is not refused over them.",
    );
    expect(BUTLER_UNFINISHED_LINE).not.toContain("Resolve only");
  });

  test("a butler that finished, had nothing to do or is not said to have failed leaves the opening as it was", () => {
    const input = { whatChanged: nothing, runningCount: 1 };
    for (const butlerUnfinished of [false, undefined]) {
      const opening = roundOpeningSection("supervision", {
        ...input,
        butlerUnfinished,
      });
      expect(opening).toBe(roundOpeningSection("supervision", input));
      expect(opening).not.toContain("THE BUTLER DID NOT FINISH");
    }
  });

  test("the main agent's protocol names the exception by the line's own first words", () => {
    const protocol = builtInRoundMessage({
      goalId: "goal_x",
      budget: 3,
      briefing: "",
    }).prompt;
    const lead = "THE BUTLER DID NOT FINISH IN THIS ROUND";
    expect(BUTLER_UNFINISHED_LINE.startsWith(lead)).toBe(true);
    // Where the line is, as the briefing prints it (ST3b-1 review 2, N2): under the
    // opening's heading, after the target, the goal and the objective — not first.
    expect(protocol).toContain(
      `The one exception: when the\nbriefing says ${lead} — the first line under "Why\nthis round started and what changed" — no note is resolved in that round:\nresolve_planner_note is refused, every note waits for the next round's butler, and\nrecord_round_disposition is not refused over them.`,
    );
    expect(protocol).not.toContain("briefing opens with");
    expect(protocol).toContain(
      "5. Resolve every note the briefing lists (none in a round whose butler did not\n   finish), then call record_round_disposition",
    );
    // Qualifying a finding is a step of its own (F6a review 1, L7), with its "no change,
    // no update" half, between promoting and the disposition.
    const qualify = protocol.indexOf(
      "4. Qualify the findings an observation changes.",
    );
    expect(qualify).toBeGreaterThan(protocol.indexOf("3. Promote with"));
    expect(qualify).toBeLessThan(protocol.indexOf("5. Resolve every note"));
    expect(protocol.slice(qualify)).toContain(
      "When no observation\n   changes what a finding says, leave it: send no update.",
    );
  });
});

describe("the waiting opening and the why line (goal port D1)", () => {
  const nothing = {
    sinceRound: 1,
    intentsCompleted: [],
    attemptsEnded: [],
    observations: [],
  };
  test("a heartbeat with nothing running but open intents waiting says how many and why, not supervision or the stall", () => {
    const opening = roundOpeningSection("waiting", {
      whatChanged: nothing,
      runningCount: 0,
      waitingCount: 2,
      waitingWhy:
        "Plan automatically is off for this goal, so they wait for the operator's Run",
    });
    expect(opening).toContain(
      "WHY THIS ROUND STARTED: the goal's heartbeat came due",
    );
    expect(opening).toContain(
      "Nothing of this goal is running, but 2 open intent(s) wait to start:\nPlan automatically is off for this goal, so they wait for the operator's Run.",
    );
    expect(opening).not.toContain("Review Running now first");
    expect(opening).not.toContain("nothing is waiting to run");
    expect(opening).toContain("WHAT CHANGED SINCE ROUND 1 BEGAN");
  });

  test("a round with no opening of its own leads with why it started when that is known", () => {
    expect(
      roundOpeningSection(undefined, {
        startedBy: "goal_agent",
        whatChanged: nothing,
        runningCount: 0,
      }),
    ).toMatch(
      /^WHY THIS ROUND STARTED: the goal agent asked the planner to plan\.\n\nWHAT CHANGED SINCE ROUND 1 BEGAN/,
    );
    expect(
      roundOpeningSection(undefined, { whatChanged: nothing, runningCount: 0 }),
    ).toMatch(/^WHAT CHANGED SINCE ROUND 1 BEGAN/);
  });
});

describe("what changed counts new observations and leaves naming them to the briefing (thin briefing fix 1, L7)", () => {
  test("no observation id or claim, the count and where they are marked", () => {
    const rendered = renderWhatChanged({
      sinceRound: 1,
      intentsCompleted: [],
      attemptsEnded: [],
      observations: [
        { observationId: "obs_000001_att_a" },
        { observationId: "obs_000002_att_a" },
      ],
    });
    expect(rendered).toContain(
      "Observations recorded (2)\n- 2 new observations, marked `· new` under `## Observations` in the briefing",
    );
    expect(rendered).not.toContain("obs_000001");
  });

  test("an intent of another kind is worded in that kind's words, an exploration intent as ever (F5 review 1, L5)", () => {
    const rendered = renderWhatChanged({
      sinceRound: 2,
      intentsCompleted: [
        { intentId: "int_1", outcome: "Negative", question: "Coupon reuse?" },
        {
          intentId: "int_2",
          kind: "Finding",
          outcome: "not confirmed · markers absent · 2 workers",
          question: "GET /invoices/{id} returns any invoice.",
        },
        {
          intentId: "int_3",
          kind: "Fact check",
          outcome: "checked: not confirmed · 1 worker",
          question: "The limit is 30 a minute.",
        },
      ],
      attemptsEnded: [],
      observations: [],
    });
    expect(rendered).toContain(
      [
        "Intents that reached an outcome (3)",
        "- int_1 · Completed · Negative — Coupon reuse?",
        "- int_2 · Finding · not confirmed · markers absent · 2 workers — GET /invoices/{id} returns any invoice.",
        "- int_3 · Fact check · checked: not confirmed · 1 worker — The limit is 30 a minute.",
      ].join("\n"),
    );
  });

  test("one is singular, and none says none", () => {
    const base = { sinceRound: null, intentsCompleted: [], attemptsEnded: [] };
    expect(
      renderWhatChanged({
        ...base,
        observations: [{ observationId: "obs_1" }],
      }),
    ).toContain("- 1 new observation, marked");
    expect(renderWhatChanged({ ...base, observations: [] })).toContain(
      "Observations recorded (0)\n- none",
    );
  });
});

describe("what changed lists the most recent and counts the rest (ST4b, ST3c review 2 RV2-N1)", () => {
  const attempts = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      attemptId: `att_${String(i)}`,
      intentId: `int_${String(i)}`,
      ended: "succeeded",
    }));

  test("at most WHAT_CHANGED_LIST_MAX each, the earlier ones counted with the reads that list them", () => {
    expect(WHAT_CHANGED_LIST_MAX).toBe(20);
    const rendered = renderWhatChanged({
      sinceRound: null,
      intentsCompleted: Array.from({ length: 23 }, (_, i) => ({
        intentId: `int_${String(i)}`,
        outcome: "Negative",
        question: `Question ${String(i)}?`,
      })),
      attemptsEnded: attempts(45),
      observations: [],
    });
    expect(rendered).toContain(
      "Intents that reached an outcome (23)\n- … 3 earlier ones are not listed here, so that this task reaches you in one piece: list_intents lists every intent with its state (a planner passes include_finished: true), and read_intent(intent_id) reads one.\n- int_3 · Completed · Negative — Question 3?",
    );
    expect(rendered).not.toContain("int_2 · Completed");
    expect(rendered).toContain(
      "Attempts that ended (45)\n- … 25 earlier ones are not listed here, so that this task reaches you in one piece: no read of yours lists the goal's ended attempts; read_intent(intent_id) lists one intent's attempts, and read_attempt(attempt_id) reads one.\n- att_25 (intent int_25) · succeeded",
    );
    expect(rendered).toContain("- att_44 (intent int_44) · succeeded");
    expect(rendered).not.toContain("att_24 ");
  });

  test("the ended attempts' cut line names only reads its reader has: a challenger has no read_attempt (ST4b fix 1, RV-N3)", () => {
    const changed = {
      sinceRound: null,
      intentsCompleted: [],
      attemptsEnded: attempts(21),
      observations: [],
    };
    const challenger = renderWhatChanged(changed, "challenger");
    expect(challenger).toContain(
      "- … 1 earlier one is not listed here, so that this task reaches you in one piece: no read of yours lists the goal's ended attempts or reads one; read_intent(intent_id) lists one intent's attempts.\n",
    );
    expect(challenger).not.toContain("read_attempt");
    expect(renderWhatChanged(changed)).toContain(
      "read_attempt(attempt_id) reads one.",
    );
    // The opening a challenger is sent says it the challenger's way.
    expect(
      roundOpeningSection(undefined, {
        whatChanged: changed,
        runningCount: 0,
        reader: "challenger",
      }),
    ).not.toContain("read_attempt");
  });

  test("twenty are listed whole, with no cut line; twenty-one cut one, in the singular", () => {
    const at = (count: number) =>
      renderWhatChanged({
        sinceRound: null,
        intentsCompleted: [],
        attemptsEnded: attempts(count),
        observations: [],
      });
    expect(at(20)).not.toContain("not listed here");
    expect(at(20)).toContain("- att_0 (intent int_0)");
    expect(at(21)).toContain("- … 1 earlier one is not listed here");
  });

  test("a long question is cut on its line", () => {
    const rendered = renderWhatChanged({
      sinceRound: null,
      intentsCompleted: [
        { intentId: "int_1", outcome: "Negative", question: "x".repeat(900) },
      ],
      attemptsEnded: [],
      observations: [],
    });
    const line = rendered
      .split("\n")
      .find((each) => each.startsWith("- int_1"));
    expect(line?.length).toBeLessThan(400);
  });
});

describe("earlier stages' drafts fit the task (ST4b, ST3c review 2 RV2-L1)", () => {
  const stages = (each: number, thesis: number): StageDrafts[] =>
    [1, 2].map((stage) => ({
      stage,
      definitionId: "challenger",
      drafts: Array.from({ length: each }, (_, i) => ({
        draftId: `draft_${String(stage)}_${String(i)}`,
        thesis: `T${String(i)} ${"t".repeat(thesis)}`,
        conditions: "c".repeat(800),
        requests: "r".repeat(800),
        whyNew: "w".repeat(400),
        suggestions: [{ stage: 2, text: "s".repeat(300) }],
      })),
    }));

  test("whole when they fit", () => {
    const small = stages(1, 10);
    expect(fitDrafts(small, 1_000_000)).toBe(renderDrafts(small));
  });

  test("one line each when whole would not fit, with every id and its suggestion count", () => {
    const large = stages(5, 600);
    const room = JSON.stringify(renderDrafts(large)).length - 1;
    const fitted = fitDrafts(large, room);
    expect(fitted.startsWith(DRAFTS_SHORT_LINE)).toBe(true);
    for (const stage of [1, 2])
      for (let i = 0; i < 5; i += 1)
        expect(fitted).toContain(
          `- draft_${String(stage)}_${String(i)} · T${String(i)} `,
        );
    expect(fitted).toContain(" · 1 suggestion");
    expect(fitted).not.toContain("cccc");
    expect(fitted).not.toContain("more drafts are not listed");
    expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(room);
  });

  test("as many as fit when one line each is still too long, the rest counted with read_drafts", () => {
    const large = stages(5, 600);
    const fitted = fitDrafts(large, 1_200);
    expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(1_200);
    expect(fitted).toMatch(
      /… \d+ more drafts are not listed here, so that this task reaches you in one piece: read_drafts lists every one in full\.$/u,
    );
    expect(fitted).toContain("## Stage 2 · challenger · 5 drafts");
  });
});

describe("a challenger's side-quest draft (F8b fix 1, RV-M1)", () => {
  const stages: StageDrafts[] = [
    {
      stage: 1,
      definitionId: "challenger",
      drafts: [
        {
          draftId: "draft_sq",
          thesis: "GET /api/users/{id} returns another account's profile.",
          conditions: "alice signed in",
          requests: "GET /api/users/bob as alice",
          whyNew: "No intent touches profiles.",
          sideQuestWhy: "Profiles are not orders, but bob's address leaked.",
          suggestions: [],
        },
        {
          draftId: "draft_plain",
          thesis: "PUT /orders/{id} changes another account's order.",
          conditions: "alice signed in",
          requests: "PUT /orders/201 as alice",
          whyNew: "Only GET was tried.",
          suggestions: [],
        },
      ],
    },
  ];

  test("the main agent is handed it marked, with the why and what promoting it does", () => {
    const rendered = renderDrafts(stages);
    expect(rendered).toContain(
      `### draft_sq\nThesis: GET /api/users/{id} returns another account's profile.\nConditions: alice signed in\nRequests that would show it: GET /api/users/bob as alice\nWhy it is new: No intent touches profiles.\n${sideQuestDraftLine("Profiles are not orders, but bob's address leaked.")}`,
    );
    expect(rendered).toContain("proposes it to the operator");
    const plain = rendered.slice(rendered.indexOf("### draft_plain"));
    expect(plain).not.toContain("Side-quest");
  });

  test("a fitted drafts block marks it on its line", () => {
    const fitted = fitDrafts(
      stages,
      JSON.stringify(renderDrafts(stages)).length - 1,
    );
    expect(fitted).toContain("- draft_sq · side-quest · GET /api/users/{id}");
    expect(fitted).toContain("- draft_plain · PUT /orders/{id}");
  });

  test("the rule tells a challenger to draft it and the main agent to propose or promote it", () => {
    expect(SIDE_QUEST_RULE).toContain("A challenger saves it as a draft");
    expect(SIDE_QUEST_RULE).toContain("side_quest_why");
    expect(SIDE_QUEST_RULE).toContain("promotes the side-quest");
    expect(SIDE_QUEST_RULE).not.toContain("names it in its output");
    expect(challengerOutputFormat(3)).toContain("side_quest_why");
  });

  test("every challenger is told to keep one side-quest draft — the operator's F8b brief clause, word for word, at the head of its brief (Follow-ups E, item 4; review 1, M4-1)", () => {
    expect(CHALLENGER_SIDE_QUEST_DRAFT).toBe(
      "Keep one draft for a side-quest if the record shows something outside that objective worth testing.",
    );
    const values = (challengerBrief: string) =>
      challengerOpeningValues({
        goalId: "goal-1",
        budget: 5,
        stage: 2,
        challengerBrief,
      });
    // Ahead of the operator's brief, where review 1 measured Haiku drafting it 3 of 3; inside
    // the output format it drafted it 0 of 3, so it is said there no more.
    expect(
      values("Look for angles the last round did not cover.").variables
        .challenger_brief,
    ).toBe(
      `${CHALLENGER_SIDE_QUEST_DRAFT} Look for angles the last round did not cover.`,
    );
    // An empty brief leaves bit's sentence alone, with no trailing space.
    expect(values("  ").variables.challenger_brief).toBe(
      CHALLENGER_SIDE_QUEST_DRAFT,
    );
    expect(challengerOutputFormat(5)).not.toContain(
      "Keep one draft for a side-quest",
    );
  });

  test("a method or route the objective does not name is a side-quest, even on a resource it names (Follow-ups E, F8b review 3 RV3-N3)", () => {
    expect(SIDE_QUEST_RULE.replace(/\n/gu, " ")).toContain(
      "A method or route the objective does not name is outside its letter even on a resource the objective names — another verb on the same path, a DELETE included — so it is a side-quest too: the operator decides before anything sends it.",
    );
  });

  test("the main agent passes from_draft_id when the side-quest came from a draft (fix 2, RV2-L1)", () => {
    // One rule line, unbroken by the wrap: the main agent reads the whole sentence.
    expect(SIDE_QUEST_RULE.replace(/\n/gu, " ")).toContain(
      "proposes it to the operator with propose_intent — passing from_draft_id when it came from a draft — or promotes the side-quest draft",
    );
    expect(sideQuestDraftLine("Why.")).toContain(
      "propose it with propose_intent and from_draft_id",
    );
    expect(sideQuestDraftLine("Why.")).not.toContain("as propose_intent does");
  });

  test("the Side-quests header names both ways in (fix 2, RV2-N3)", () => {
    expect(SIDE_QUESTS_INTRO).toContain("with propose_intent");
    expect(SIDE_QUESTS_INTRO).toContain("a side-quest draft promoted");
  });

  test("the duplicate key drops the punctuation that ends a question, and keeps case (fix 2, RV2-N1)", () => {
    const key = sideQuestKey("Does GET /api/users/bob return it to alice?");
    expect(sideQuestKey("Does GET /api/users/bob return it to alice.")).toBe(
      key,
    );
    expect(
      sideQuestKey("  Does GET /api/users/bob  return it to alice ?! "),
    ).toBe(key);
    expect(
      sideQuestKey("Does GET /api/Users/bob return it to alice?"),
    ).not.toBe(key);
    // Punctuation inside the question is kept.
    expect(sideQuestKey("Does GET /api/users/bob/ answer?")).not.toBe(
      sideQuestKey("Does GET /api/users/bob answer?"),
    );
  });

  test("the duplicate key keeps the marks that end a path: '..' and a lone '/' stay distinct (Follow-ups C, RV3-N1)", () => {
    // A traversal and its directory are two tests.
    expect(sideQuestKey("Does GET /files/..?")).not.toBe(
      sideQuestKey("Does GET /files/?"),
    );
    expect(sideQuestKey("Does GET /files/..?")).toBe("Does GET /files/..?");
    expect(sideQuestKey("Does GET /?")).toBe("Does GET /?");
    expect(sideQuestKey("Does GET /files/.")).not.toBe(
      sideQuestKey("Does GET /files/"),
    );
    // After a word the sentence's end is still dropped.
    expect(sideQuestKey("Does it reach alice..?")).toBe("Does it reach alice");
    expect(sideQuestKey("Does GET /files/x work!")).toBe(
      "Does GET /files/x work",
    );
  });

  test("the duplicate key drops the sentence's end after a closing bracket or quote too (Follow-ups D, RV-L1)", () => {
    for (const question of [
      "Can bob read carol's order (GET /api/orders/{id})",
      "Can bob call `DELETE /orders/{id}`",
      "Is the admin role named 'root'",
      'Is the admin role named "root"',
      "Does it list [a, b]",
      "Does it answer {}",
    ]) {
      expect(sideQuestKey(`${question}?`)).toBe(question);
      expect(sideQuestKey(`${question}.`)).toBe(question);
      expect(sideQuestKey(`${question} ?!`)).toBe(question);
    }
    // Still never after a mark that ends a path.
    expect(sideQuestKey("Does GET /files/..?")).toBe("Does GET /files/..?");
    expect(sideQuestKey("Does GET /?")).toBe("Does GET /?");
    expect(sideQuestKey("Does GET /files/.")).toBe("Does GET /files/.");
  });
});
