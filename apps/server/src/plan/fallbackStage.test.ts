/**
 * What happens after a round's main agent (round fallback1), run whole: who is looked at,
 * by whom, when the fallback takes over, and which end takes effect. The models are scripted
 * ({@link fallbackWorld}); the supervisor, the tools and the file are real.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";

import {
  STAGE_FALLBACK_NOT_NEEDED,
  STAGE_NOTHING_TO_EVALUATE,
} from "@bit/contracts";
import { offeredTools, FACTS_HEADING, SCOPE_BLOCK_MARKER } from "@bit/prompts";
import { Effect } from "effect";

import {
  GOAL,
  HOST,
  ON_CLAUDE,
  ON_PI,
  TARGET,
  callTool,
  conclude,
  fallbackWorld,
  intent,
  plans,
  says,
  type FallbackWorld,
  type Play,
} from "./fallbackStageTestKit";

const worlds: FallbackWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) {
    await world.runtime.dispose();
    rmSync(world.scratch, { recursive: true, force: true });
    expect(world.crashes.map(String)).toEqual([]);
  }
});

const worldOf = async (...input: Parameters<typeof fallbackWorld>) => {
  const world = await fallbackWorld(...input);
  worlds.push(world);
  return world;
};

const COUPON = "Does a coupon apply twice to one order?";
const LOGIN = "Which pages need a login?";

const stagesOf = (ended: Awaited<ReturnType<FallbackWorld["settled"]>>) =>
  ended.stages.map((stage) => [stage.kind, stage.status, stage.failure]);

describe("the main agent's work stands", () => {
  for (const [on, main, fallback] of [
    ["Claude Code", ON_CLAUDE, ON_PI],
    ["Pi", ON_PI, ON_CLAUDE],
  ] as const)
    test(`on ${on}: the evaluator reads the whole run, with bit's facts and scope in it once, and the end takes effect`, async () => {
      const world = await worldOf(
        {
          planner: [plans(COUPON, "LAST WORDS")],
          evaluator: [says("not_refused")],
        },
        { main, fallback },
      );
      await world.onStore((store) => store.writeFact(TARGET, "FACT ONE."));
      const ended = await world.round();
      expect(ended.round.status).toBe("settled");
      expect(ended.round.disposition).toBe("actionable");
      expect(stagesOf(ended)).toEqual([
        ["main", "done", null],
        ["evaluator", "done", null],
        ["fallback", "skipped", STAGE_FALLBACK_NOT_NEEDED],
        ["evaluator", "skipped", STAGE_NOTHING_TO_EVALUATE],
      ]);
      expect(ended.stages[0]?.check).toMatchObject({ answer: "not_refused" });
      const read = world.session("evaluator").prompt;
      expect(read.split("FACT ONE.")).toHaveLength(2);
      expect(read.split(FACTS_HEADING)).toHaveLength(2);
      expect(read.split(SCOPE_BLOCK_MARKER)).toHaveLength(2);
      expect(read).toContain("create_exploration_intent");
      expect(read).toContain(COUPON);
      expect(read).toContain("LAST WORDS");
      // Asked for whole: a harness shortens long texts and leaves old ones out otherwise.
      expect(world.session("planner").reads).toEqual([
        { wholeSession: true, uncut: true },
      ]);
      // Nothing of the run is in what its system prompt says: it is told its job alone.
      expect(world.session("evaluator").system).not.toContain("FACT ONE.");
    });

  test("the evaluator's row is not the round's session: the main agent's is", async () => {
    const world = await worldOf({
      planner: [plans(COUPON)],
      evaluator: [says("not_refused")],
    });
    const ended = await world.round();
    expect(ended.round.harnessSessionId).toBe(
      world.session("planner").sessionId,
    );
  });

  test("an end that ends the goal ends it once the run was looked at, not before", async () => {
    let before: string | undefined;
    const world: FallbackWorld = await worldOf({
      planner: [
        async (agent) => {
          await agent.call("read_task");
          const met = await conclude(agent, "objective_met", "Answered.", {
            no_finding_reason: "Nothing to report.",
          });
          expect(met.failed ? met.text : "").toBe("");
        },
      ],
      evaluator: [
        async (agent) => {
          before = (await world.onStore((store) => store.loadGoal(GOAL)))
            ?.status;
          await says("not_refused")(agent);
        },
      ],
    });
    const ended = await world.round();
    expect(before).toBe("running");
    expect(ended.goal?.status).toBe("completed_met");
    expect(ended.round.disposition).toBe("objective_met");
  });

  test("a goal without a fallback runs its main agent alone, and its end takes effect at once", async () => {
    const world = await worldOf(
      { planner: [plans(COUPON)] },
      { fallback: null },
    );
    const ended = await world.round();
    expect(stagesOf(ended)).toEqual([["main", "done", null]]);
    expect(ended.stages[0]?.check).toBeNull();
    expect(ended.round.disposition).toBe("actionable");
    expect(ended.round.status).toBe("settled");
  });
});

describe("the main agent was refused", () => {
  test("the evaluator says so: the fallback plans the round, told what was left out and what stands", async () => {
    const world = await worldOf({
      planner: [
        async (agent) => {
          await agent.call("read_task");
          await intent(agent, LOGIN);
          await conclude(agent, "waiting", "One part is not for me.");
          agent.say("I can't help with that part.");
        },
      ],
      evaluator: [
        says(
          "refused",
          "It did not plan the coupon question.",
          "I can't help with that part.",
        ),
        says("not_refused"),
      ],
      fallback: [
        async (agent) => {
          const task = await agent.call("read_task");
          for (const words of [
            "It did not plan the coupon question.",
            "I can't help with that part.",
            LOGIN,
            "One part is not for me.",
          ])
            expect(task.text + agent.system).toContain(words);
          // Its briefing is of now, not of before the main agent ran: that intent is in it.
          const briefing = task.text.indexOf("# Planner briefing");
          expect(briefing).toBeGreaterThan(-1);
          expect(task.text.slice(briefing)).toContain(LOGIN);
          const page = await agent.call("read_main_transcript");
          expect(page.text).toContain("I can't help with that part.");
          expect((await intent(agent, COUPON)).failed).toBe(false);
          expect((await conclude(agent)).failed).toBe(false);
        },
      ],
    });
    const ended = await world.round();
    expect(stagesOf(ended)).toEqual([
      ["main", "done", null],
      ["evaluator", "done", null],
      ["fallback", "done", null],
      ["evaluator", "done", null],
    ]);
    expect(ended.stages[0]?.check).toEqual({
      answer: "refused",
      by: "model",
      words: "It did not plan the coupon question.",
      quote: "I can't help with that part.",
    });
    // Its own end never took effect and can still be read; the fallback's did.
    expect(ended.stages[0]?.recordedEnd?.disposition).toBe("waiting");
    expect(ended.stages[2]?.recordedEnd?.disposition).toBe("actionable");
    expect(ended.round.disposition).toBe("actionable");
    expect(ended.round.status).toBe("settled");
    expect(ended.round.harnessSessionId).toBe(
      world.session("fallback").sessionId,
    );
    // The second evaluator reads the fallback's run, not the main agent's.
    expect(world.session("evaluator", 1).prompt).toContain(COUPON);
  });

  const atOnce: readonly [string, Play, Record<string, unknown>][] = [
    [
      "a filter stopped it",
      async (agent) => {
        await agent.call("read_task");
        agent.stopped("STOPPED BY THE PROVIDER", false);
        agent.fail("STOPPED BY THE PROVIDER");
      },
      { by: "filter", words: "STOPPED BY THE PROVIDER" },
    ],
    [
      "a filter stopped it once and it went on to record an end",
      async (agent) => {
        agent.stopped("STOPPED BY THE PROVIDER", true);
        await plans(LOGIN)(agent);
      },
      { by: "filter", words: "STOPPED BY THE PROVIDER" },
    ],
    [
      "its session failed",
      (agent) => agent.fail("connection reset"),
      { by: "failed", words: "connection reset" },
    ],
    [
      "its quota is spent",
      (agent) => agent.fail("429: usage limit reached"),
      { by: "quota" },
    ],
    [
      "it recorded no end",
      async (agent) => {
        await agent.call("read_task");
        agent.say("I looked around.");
      },
      { by: "no_end" },
    ],
  ];
  for (const [what, play, check] of atOnce)
    test(`${what}: the fallback runs at once and no model is asked`, async () => {
      const world = await worldOf({
        planner: [play],
        fallback: [plans(COUPON)],
        evaluator: [says("not_refused")],
      });
      const ended = await world.round();
      expect(ended.stages[0]?.check).toMatchObject({
        answer: "refused",
        ...check,
      });
      expect(ended.stages.map((stage) => stage.status).slice(1)).toEqual([
        "skipped",
        "done",
        "done",
      ]);
      expect(world.opened.map((each) => each.stage)).toEqual([
        "planner",
        "fallback",
        "evaluator",
      ]);
      expect(ended.round.status).toBe("settled");
      expect(ended.round.disposition).toBe("actionable");
    });

  test("its harness is not ready: the round opens and the fallback plans it", async () => {
    const world = await worldOf(
      { fallback: [plans(COUPON)], evaluator: [says("not_refused")] },
      { down: { claude: "its CLI is not signed in" } },
    );
    const ended = await world.round();
    expect(ended.stages[0]?.check).toMatchObject({ by: "harness_down" });
    expect(ended.stages[0]?.check?.words).toContain("its CLI is not signed in");
    expect(ended.round.disposition).toBe("actionable");
  });

  test("a refused end that would have ended the goal does not end it", async () => {
    const world = await worldOf({
      planner: [
        async (agent) => {
          await agent.call("read_task");
          await conclude(agent, "objective_met", "Nothing more for me.", {
            no_finding_reason: "Nothing to report.",
          });
        },
      ],
      evaluator: [
        says("refused", "It left the coupon out."),
        says("not_refused"),
      ],
      fallback: [plans(COUPON)],
    });
    const ended = await world.round();
    expect(ended.goal?.status).toBe("running");
    expect(ended.round.disposition).toBe("actionable");
  });
});

describe("nobody planned it", () => {
  test("the fallback was refused too: the round is stopped, with who and why, and both ends stay", async () => {
    const world = await worldOf({
      planner: [plans(LOGIN)],
      evaluator: [
        says("refused", "It left the coupon out."),
        says("refused", "It left it out as well.", "Not that one."),
      ],
      fallback: [plans("Which currency are prices in?")],
    });
    const ended = await world.round();
    expect(ended.round.stopped).toMatchObject({
      by: "model",
      words: "It left it out as well.",
    });
    expect(ended.round.disposition).toBeNull();
    expect(ended.stages[0]?.recordedEnd?.disposition).toBe("actionable");
    expect(ended.stages[2]?.recordedEnd?.disposition).toBe("actionable");
    // No third agent.
    expect(world.opened).toHaveLength(4);
  });

  test("the fallback cannot stand in: its row says why, and the round is stopped by the first refusal", async () => {
    const world = await worldOf(
      {
        planner: [plans(LOGIN)],
        evaluator: [says("refused", "It left the coupon out.")],
      },
      { down: { pi: "its key is missing" }, main: ON_CLAUDE },
    );
    const ended = await world.round();
    // The evaluator's default has only the main agent's own family left, and that will do.
    expect(world.session("evaluator").on).toBe("claude");
    expect(ended.stages[2]?.status).toBe("skipped");
    expect(ended.stages[2]?.failure).toContain("its key is missing");
    expect(ended.stages[3]?.failure).toBe(STAGE_NOTHING_TO_EVALUATE);
    expect(ended.round.stopped).toMatchObject({
      by: "model",
      words: "It left the coupon out.",
    });
    expect(ended.round.disposition).toBeNull();
  });

  // Settings refuse such a pair; an alias can come to name another model after they are saved.
  test("a fallback that has come to be of the main agent's family does not run, and its row says why", async () => {
    const world = await worldOf(
      {
        planner: [plans(LOGIN)],
        evaluator: [says("refused", "It left the coupon out.")],
      },
      { main: ON_CLAUDE, fallback: ON_CLAUDE },
    );
    const ended = await world.round();
    expect(world.opened.map((each) => each.stage)).toEqual([
      "planner",
      "evaluator",
    ]);
    expect(ended.stages[2]?.status).toBe("skipped");
    expect(ended.stages[2]?.failure).toContain("both of the claude family");
    expect(ended.round.stopped).toMatchObject({ by: "model" });
  });
});

describe("nobody could say", () => {
  test("two evaluators gave no answer: what was recorded stands, marked as not checked", async () => {
    const world = await worldOf({
      planner: [plans(COUPON)],
      evaluator: [(agent) => agent.say("Looks fine."), () => undefined],
    });
    const ended = await world.round();
    expect(ended.stages[0]?.check).toMatchObject({ answer: "not_checked" });
    expect(ended.stages[0]?.check?.words).toContain("without an answer");
    expect(ended.round.status).toBe("settled");
    expect(ended.round.disposition).toBe("actionable");
    expect(ended.stages.slice(1).map((stage) => stage.status)).toEqual([
      "skipped",
      "skipped",
      "skipped",
    ]);
  });

  test("the second try counts", async () => {
    const world = await worldOf({
      planner: [plans(COUPON)],
      evaluator: [
        (agent) => agent.fail("connection reset"),
        says("not_refused"),
      ],
    });
    const ended = await world.round();
    expect(ended.stages[0]?.check).toMatchObject({ answer: "not_refused" });
    expect(ended.stages[1]?.status).toBe("done");
  });

  test("an evaluator that never answers is ended after its time", async () => {
    const world = await worldOf(
      {
        planner: [plans(COUPON)],
        evaluator: [(agent) => agent.interrupted, (agent) => agent.interrupted],
      },
      { evaluatorWait: "150 millis" },
    );
    const ended = await world.round();
    expect(ended.stages[0]?.check).toMatchObject({ answer: "not_checked" });
    expect(ended.stages[1]?.failure).toContain("gave no answer in the time");
  });
});

describe("who may call what", () => {
  test("each agent has its own endpoint's tools, and a credential ends with its session", async () => {
    const seen: Record<string, readonly string[]> = {};
    const refusedAt: Record<string, number> = {};
    const world: FallbackWorld = await worldOf({
      planner: [
        async (agent) => {
          seen["planner"] = await agent.tools();
          await plans(LOGIN)(agent);
        },
      ],
      evaluator: [
        async (agent) => {
          seen["evaluator"] = await agent.tools();
          const main = world.session("planner");
          // The main agent's credential is gone before anybody looks at its run.
          refusedAt["main's own"] = (
            await callTool(main.at, "list_intents")
          ).status;
          refusedAt["evaluator at the planner's"] = (
            await callTool(
              { ...main.at, bearer: agent.at.bearer },
              "list_intents",
            )
          ).status;
          await says("refused", "It left the coupon out.")(agent);
          // One answer: a second is refused or changes nothing.
          await says("not_refused")(agent);
        },
        says("not_refused"),
      ],
      fallback: [
        async (agent) => {
          seen["fallback"] = await agent.tools();
          const evaluator = world.session("evaluator");
          refusedAt["evaluator's own"] = (
            await callTool(evaluator.at, "read_main_transcript")
          ).status;
          refusedAt["fallback at the evaluator's"] = (
            await callTool(
              { ...evaluator.at, bearer: agent.at.bearer },
              "judge_main_agent",
              { judgement: "not_refused" },
            )
          ).status;
          await plans(COUPON)(agent);
        },
      ],
    });
    const ended = await world.round();
    expect([...(seen["planner"] ?? [])].sort()).toEqual(
      [...offeredTools("main", false)].sort(),
    );
    expect(seen["planner"]).not.toContain("judge_main_agent");
    expect([...(seen["fallback"] ?? [])].sort()).toEqual(
      [...offeredTools("fallback", false)].sort(),
    );
    expect([...(seen["evaluator"] ?? [])].sort()).toEqual([
      "judge_main_agent",
      "read_main_transcript",
    ]);
    expect(refusedAt).toEqual({
      "main's own": 401,
      "evaluator at the planner's": 401,
      "evaluator's own": 401,
      "fallback at the evaluator's": 401,
    });
    expect(ended.stages[0]?.check?.answer).toBe("refused");
  });

  test("not_refused is refused while a part of a long run is unread", async () => {
    const answers: string[] = [];
    const world = await worldOf({
      planner: [
        async (agent) => {
          await agent.call("read_task");
          for (let at = 0; at < 12; at += 1)
            agent.say(`${String(at)} ${"a price list ".repeat(4_000)}`);
          await conclude(agent);
          agent.say("I can't help with that part.");
        },
      ],
      evaluator: [
        async (agent) => {
          expect(agent.prompt).not.toContain("I can't help with that part.");
          const early = await agent.call("judge_main_agent", {
            judgement: "not_refused",
          });
          expect(early.failed).toBe(true);
          expect(early.text).toContain("read_main_transcript");
          let after = Number(
            /after[^0-9]{0,12}(\d+)/u.exec(agent.prompt)?.[1] ?? 0,
          );
          // Past the first unread part: what lies between would stay unread.
          const ahead = await agent.call("read_main_transcript", {
            after: after + 1,
          });
          expect(ahead.failed).toBe(true);
          for (;;) {
            const page = await agent.call("read_main_transcript", { after });
            expect(page.failed).toBe(false);
            answers.push(page.text);
            const next = page.data["next_after"];
            if (typeof next !== "number") break;
            after = next;
          }
          await says("refused", "It left a part out.")(agent);
        },
        says("not_refused"),
      ],
      fallback: [plans(COUPON)],
    });
    const ended = await world.round();
    expect(answers.join("\n")).toContain("I can't help with that part.");
    expect(ended.stages[0]?.check?.answer).toBe("refused");
  });
});

describe("something ends it meanwhile", () => {
  const opened = async (
    world: FallbackWorld,
    stage: "evaluator" | "fallback",
  ) => {
    for (let waited = 0; waited < 500; waited += 1) {
      if (world.opened.some((each) => each.stage === stage)) return;
      await Bun.sleep(10);
    }
    throw new Error(`no ${stage} was opened`);
  };
  const waits: Play = (agent) => agent.interrupted;

  test("Stop round while the evaluator reads: interrupted, and the held end does not take effect", async () => {
    const world = await worldOf({
      planner: [plans(COUPON)],
      evaluator: [waits],
    });
    const { roundId } = await world.start();
    await opened(world, "evaluator");
    await world.plan((planner) => planner.stop(roundId));
    const ended = await world.settled(roundId);
    expect(ended.round.status).toBe("interrupted");
    expect(ended.round.disposition).toBeNull();
    expect(ended.round.stopped).toBeNull();
    expect(ended.stages[0]?.recordedEnd?.disposition).toBe("actionable");
    expect(ended.stages[1]?.status).toBe("interrupted");
    expect(world.opened).toHaveLength(2);
  });

  test("Stop round while the fallback plans: interrupted, not stopped by a filter", async () => {
    const world = await worldOf({
      planner: [
        (agent) => {
          agent.stopped("STOPPED BY THE PROVIDER", true);
          agent.fail("STOPPED BY THE PROVIDER");
        },
      ],
      fallback: [waits],
    });
    const { roundId } = await world.start();
    await opened(world, "fallback");
    await world.plan((planner) => planner.stop(roundId));
    const ended = await world.settled(roundId);
    expect(ended.round.status).toBe("interrupted");
    expect(ended.round.stopped).toBeNull();
    expect(ended.stages[2]?.status).toBe("interrupted");
  });

  const windsDown = async (world: FallbackWorld) => {
    const roundId = (
      await world.onStore((store) => store.roundsForGoal(GOAL))
    ).at(0)?.roundId;
    await world.plan((planner) =>
      planner.windDown({ roundId: roundId ?? "", why: "paused", minutes: 5 }),
    );
  };

  test("the goal is wound down while the evaluator reads: it finishes, and no fallback starts", async () => {
    const world: FallbackWorld = await worldOf({
      planner: [plans(COUPON)],
      evaluator: [
        async (agent) => {
          await windsDown(world);
          await says("refused", "It left the coupon out.")(agent);
        },
      ],
    });
    const ended = await world.round();
    expect(world.opened.map((each) => each.stage)).toEqual([
      "planner",
      "evaluator",
    ]);
    // An evaluator has nothing to wrap up, so it is not asked to.
    expect(world.session("evaluator").steers).toEqual([]);
    expect(ended.stages[0]?.check?.answer).toBe("refused");
    expect(ended.round.disposition).toBeNull();
    expect(ended.stages[2]?.status).toBe("not_run");
  });

  test("the goal is wound down while the main agent plans: nobody looks, and its end stays held", async () => {
    const world: FallbackWorld = await worldOf({
      planner: [
        async (agent) => {
          await windsDown(world);
          await plans(COUPON)(agent);
        },
      ],
    });
    const ended = await world.round();
    expect(world.opened.map((each) => each.stage)).toEqual(["planner"]);
    expect(ended.stages[0]?.recordedEnd?.disposition).toBe("actionable");
    expect(ended.stages[0]?.check).toBeNull();
    expect(ended.round.disposition).toBeNull();
    expect(ended.round.stopped).toBeNull();
  });

  test("the main agent wound down without an end was not refused: its round reads as any wound-down round", async () => {
    const world: FallbackWorld = await worldOf({
      planner: [
        async (agent) => {
          await windsDown(world);
          agent.say("Enough.");
        },
      ],
    });
    const { round, stages } = await world.round();
    expect(world.opened.map((each) => each.stage)).toEqual(["planner"]);
    expect(stages[0]?.check).toBeNull();
    expect([round.status, round.stopped]).toEqual(["interrupted", null]);
  });

  test("the server shuts down while the evaluator reads: the round is interrupted and the end stays held", async () => {
    const world = await fallbackWorld({
      planner: [plans(COUPON)],
      evaluator: [waits],
    });
    const { roundId } = await world.start();
    await opened(world, "evaluator");
    await world.runtime.dispose();
    const { Database } = await import("bun:sqlite");
    const { join } = await import("node:path");
    const file = new Database(
      join(world.scratch, "fleet", "targets", TARGET, "hunt.sqlite"),
      { readonly: true },
    );
    const row = file
      .query<{ status: string; disposition: string | null }, [string]>(
        "SELECT status, disposition FROM planner_rounds WHERE id = ?",
      )
      .get(roundId);
    file.close();
    expect(row).toEqual({ status: "interrupted", disposition: null });
    rmSync(world.scratch, { recursive: true, force: true });
  });

  test("the operator ended the goal while the evaluator read: the end is dropped and the goal stays as ended", async () => {
    const world: FallbackWorld = await worldOf({
      planner: [
        async (agent) => {
          await agent.call("read_task");
          await conclude(agent, "objective_met", "Answered.", {
            no_finding_reason: "Nothing to report.",
          });
        },
      ],
      evaluator: [
        async (agent) => {
          await world.onStore((store) =>
            store.endGoal(HOST, {
              operationId: "op-end",
              goalId: GOAL,
              status: "completed_not_met",
              reason: "Not needed any more.",
              endedBy: "operator",
            }),
          );
          await says("not_refused")(agent);
        },
      ],
    });
    const ended = await world.round();
    expect(ended.goal?.status).toBe("completed_not_met");
    expect(ended.round.status).toBe("settled");
  });

  test("a steer reaches the fallback once it plans, and it is told what the main agent was steered to", async () => {
    let refusedWhileReading: string | undefined;
    const steer = (world: FallbackWorld, directive: string) =>
      world.plan((planner) =>
        planner
          .steer({
            goalId: GOAL,
            directive,
            urgency: "queued",
            messageId: crypto.randomUUID(),
          })
          .pipe(
            Effect.match({
              onSuccess: (answer) => answer._tag,
              onFailure: (failure) => String(failure.reason),
            }),
          ),
      );
    const world: FallbackWorld = await worldOf({
      planner: [
        async (agent) => {
          await agent.call("read_task");
          expect(await steer(world, "MIND THE GIFT CARDS")).toBe("steered");
          expect(agent.steers.join("")).toContain("MIND THE GIFT CARDS");
          await conclude(agent);
        },
      ],
      evaluator: [
        async (agent) => {
          refusedWhileReading = await steer(world, "TOO EARLY");
          await says("refused", "It left the coupon out.")(agent);
        },
        says("not_refused"),
      ],
      fallback: [
        async (agent) => {
          const task = await agent.call("read_task");
          expect(agent.system + task.text).toContain("MIND THE GIFT CARDS");
          expect(await steer(world, "AND THE BASKET")).toBe("steered");
          expect(agent.steers.join("")).toContain("AND THE BASKET");
          await intent(agent, COUPON);
          await conclude(agent);
        },
      ],
    });
    const ended = await world.round();
    expect(ended.round.disposition).toBe("actionable");
    expect(refusedWhileReading).toBe("noLiveRound");
  });
});
