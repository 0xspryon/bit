/**
 * The worker chain, driven through the real run supervisor and a real target store against
 * a scripted harness (see `workerChain.test.ts`): what a worker is told: the facts and
 * constraints that reach it, its intent's kind, the observations a result check contests,
 * and never to read its nodes first.
 *
 * Split from `workerChain.test.ts` by what it tests (Follow-ups K); the shared world and
 * harness are in `workerChainTestKit.ts`.
 */
import { SessionTasks } from "../agent/sessionTasks";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Deferred, Effect, Stream } from "effect";
import { FINDING_REACHED_GUIDANCE, type ServiceOption } from "@bit/contracts";
import { multiCaseInput } from "../persistence/fixtures";
import { callerScopeOf, ObservationStore } from "../persistence/store";
import { buildGoalBriefing } from "../briefing/goalBriefing";
import { RunNarrations } from "./narration";
import { whatChangedOf } from "../plan/planSupervisor";
import { RunSupervisor } from "./supervisor";
import { contestedLines, sessionAttemptIds } from "./workerChain";
import {
  WORKER_ASSET_LINKS_PROTOCOL,
  FACTS_HEADING,
  renderWhatChanged,
  findingRerunNote,
  CONTESTED_EARLIER_HEADING,
  CONTESTED_HEADING,
  CONTESTED_NOW_HEADING,
  TASK_UNCHANGED_LINE,
} from "@bit/prompts";
import { bodiesBlock, idsOut } from "../fixture/factBodies";
import {
  afterCompactionOf,
  announceEnd,
  askWindDown,
  attemptsOf,
  compacted,
  endIt,
  historyOf,
  HOST,
  huntPath,
  input,
  intentOf,
  narrate,
  newWorld,
  onStore,
  pausedAttempt,
  pauseGoal,
  release,
  removeTestDirectories,
  resumedOk,
  seed,
  startsIn,
  SUMMARY,
  TARGET,
  taskOf,
  until,
  type World,
} from "./workerChainTestKit";

afterEach(removeTestDirectories);

/* ── A worker's facts (findings loop F2) ─────────────────────────────────────── */

/**
 * A worker's system prompt holds the facts of the revision its attempt is stamped with. A new
 * attempt takes the target's current set; one that carries another on — the same chain
 * worker resumed, in the reopened session or a fresh one — keeps that attempt's, whatever
 * was approved since. Nothing is ever refused because the revision moved.
 */
describe("a worker is told the facts its attempt started under (findings loop F2)", () => {
  const write = (world: World, body: string) =>
    onStore(world, (store) => store.writeFact(TARGET, body));
  // Fact ids read as `[id]` (surface tree ST4): the facts are written by their words.
  const promptOf = (world: World, sessionId: string) =>
    idsOut(world.fake.session(sessionId).systemPrompt ?? "");
  const stampsOf = async (world: World, intentId: string) =>
    (await attemptsOf(world, intentId)).map((row) => row.facts_revision);

  test("a new attempt gets the current set and its revision; with none approved it says so, at revision 0", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const bare = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      expect(promptOf(world, bare.harnessSessionId)).toContain(
        bodiesBlock([], 0),
      );
      expect(await stampsOf(world, intentId)).toEqual([0]);
      await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.stop(bare.attemptId, "Enough.")),
      );
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      await write(world, "FACT ONE.");
      await write(world, "FACT TWO.");
      // A new run of the intent, not a Resume: the current set.
      const next = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      expect(promptOf(world, next.harnessSessionId)).toContain(
        bodiesBlock(["FACT ONE.", "FACT TWO."], 0),
      );
      expect(await stampsOf(world, intentId)).toEqual([0, 2]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test.each([
    ["reopened in its own session (C4)", true],
    ["resumed in a fresh session", false],
  ] as const)(
    "a paused worker %s after an approval is told the set it started with, and stamped with that revision",
    async (_label, reopenable) => {
      const world = newWorld();
      try {
        world.fake.knobs.reopenable = reopenable;
        const intentId = await seed(world, 1);
        await write(world, "FACT ONE.");
        const paused = await pausedAttempt(world, intentId);
        expect(promptOf(world, paused.harnessSessionId)).toContain(
          bodiesBlock(["FACT ONE."], 0),
        );
        // Approved while it was held: the target moves on, the attempt's premises do not.
        await write(world, "FACT TWO.");
        const resumed = await resumedOk(world, intentId, paused.attemptId);
        expect(resumed.harnessSessionId === paused.harnessSessionId).toBe(
          reopenable,
        );
        const prompt = promptOf(world, resumed.harnessSessionId);
        expect(prompt).toContain(bodiesBlock(["FACT ONE."], 0));
        expect(prompt).not.toContain("FACT TWO.");
        expect(await stampsOf(world, intentId)).toEqual([1, 1]);
        expect(
          await onStore(world, (store) => store.factsRevision(TARGET)),
        ).toBe(2);
        // It writes as usual: nothing refuses it for a revision that moved, and what it
        // records carries the revision it was told.
        const row = (await attemptsOf(world, intentId))[1];
        const recorded = await onStore(world, (store) =>
          Effect.result(
            store.recordObservation(
              {
                _tag: "attempt",
                callerScope: `${TARGET}/${resumed.attemptId}`,
                targetId: TARGET,
                intentId,
                attemptId: resumed.attemptId,
                harnessSessionId: resumed.harnessSessionId,
                workerId: row?.worker_id ?? "",
                attemptFence: row?.write_fence ?? 0,
              },
              multiCaseInput({ operationId: "op-after-approval" }),
            ),
          ),
        );
        expect(recorded._tag).toBe("Success");
      } finally {
        await world.runtime.dispose();
      }
    },
  );

  test.each([
    ["reopened in its own session", true],
    ["resumed in a fresh session", false],
  ] as const)(
    "a worker paused before facts existed (no revision stamped), %s: only the fresh session is told the current set (F2 review 1, L3)",
    async (_label, reopenable) => {
      const world = newWorld();
      try {
        world.fake.knobs.reopenable = reopenable;
        const intentId = await seed(world, 1);
        const paused = await pausedAttempt(world, intentId);
        // As a database from before `0033` holds it: started with no facts, no stamp.
        const database = new Database(huntPath(world));
        database
          .query("UPDATE attempts SET facts_revision = NULL WHERE id = ?")
          .run(paused.attemptId);
        database.close();
        await write(world, "FACT ONE.");
        const resumed = await resumedOk(world, intentId, paused.attemptId);
        const prompt = promptOf(world, resumed.harnessSessionId);
        const row = (await attemptsOf(world, intentId))[1];
        // What it records copies its stamp.
        const recorded = await onStore(world, (store) =>
          store.recordObservation(
            {
              _tag: "attempt",
              callerScope: `${TARGET}/${resumed.attemptId}`,
              targetId: TARGET,
              intentId,
              attemptId: resumed.attemptId,
              harnessSessionId: resumed.harnessSessionId,
              workerId: row?.worker_id ?? "",
              attemptFence: row?.write_fence ?? 0,
            },
            multiCaseInput({ operationId: "op-after-upgrade" }),
          ),
        );
        const after = new Database(huntPath(world), { readonly: true });
        const copied = after
          .query("SELECT facts_revision FROM observations WHERE id = ?")
          .get(recorded.observationId) as { facts_revision: number | null };
        after.close();
        if (reopenable) {
          // Its own session, which was told none and keeps the prompt it was opened
          // with: no block, and no revision claimed for it or for what it records.
          expect(resumed.harnessSessionId).toBe(paused.harnessSessionId);
          expect(prompt).not.toContain(FACTS_HEADING);
          expect(await stampsOf(world, intentId)).toEqual([null, null]);
          expect(copied.facts_revision).toBeNull();
        } else {
          // A new session reads the prompt it is given: the current set, stamped.
          expect(prompt).toContain(bodiesBlock(["FACT ONE."], 0));
          expect(await stampsOf(world, intentId)).toEqual([null, 1]);
          expect(copied.facts_revision).toBe(1);
        }
      } finally {
        await world.runtime.dispose();
      }
    },
  );

  test("Resume in another worker is a new worker: it gets the current set", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 2);
      await write(world, "FACT ONE.");
      const paused = await pausedAttempt(world, intentId);
      await write(world, "FACT TWO.");
      const other = await resumedOk(world, intentId, paused.attemptId, {
        workerIndex: 1,
      });
      expect(promptOf(world, other.harnessSessionId)).toContain(
        bodiesBlock(["FACT ONE.", "FACT TWO."], 0),
      );
      expect(await stampsOf(world, intentId)).toEqual([1, 2]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an edit and a retire after it started change nothing it is told on resume", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 1);
      const one = await write(world, "FACT ONE.");
      const two = await write(world, "FACT TWO.");
      const paused = await pausedAttempt(world, intentId);
      await onStore(world, (store) =>
        Effect.andThen(
          store.editFact(TARGET, one.id, "FACT ONE, EDITED."),
          store.retireFact(TARGET, two.id),
        ),
      );
      const resumed = await resumedOk(world, intentId, paused.attemptId);
      expect(promptOf(world, resumed.harnessSessionId)).toContain(
        bodiesBlock(["FACT ONE.", "FACT TWO."], 0),
      );
      expect(await stampsOf(world, intentId)).toEqual([2, 2]);
    } finally {
      await world.runtime.dispose();
    }
  });
});

describe("a worker is told when a fact that reaches it changes, and when a check contradicts one (surface tree ST4)", () => {
  const changedOf = (world: World, sessionId: string) =>
    world.fake
      .session(sessionId)
      .prompts.filter((prompt) => prompt.text.includes('kind="facts-changed"'));
  const tell = (
    world: World,
    change: Parameters<RunSupervisor["Service"]["tellFactChange"]>[1],
  ) =>
    world.run(
      Effect.flatMap(RunSupervisor, (s) => s.tellFactChange(TARGET, change)),
    );

  test("a fact written, edited and retired while it runs is one preemptive message each, saying what now holds", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const one = await onStore(world, (store) =>
        store.writeFact(TARGET, "FACT ONE."),
      );
      expect(one.notices).toEqual([
        { attemptId: started.attemptId, intentId, what: "applies" },
      ]);
      expect(await tell(world, one)).toBe(1);
      const edited = await onStore(world, (store) =>
        store.editFact(TARGET, one.id, "FACT ONE, EDITED."),
      );
      expect(await tell(world, edited)).toBe(1);
      const retired = await onStore(world, (store) =>
        store.retireFact(TARGET, one.id),
      );
      expect(await tell(world, retired)).toBe(1);
      const sent = changedOf(world, started.harnessSessionId);
      expect(sent).toHaveLength(3);
      expect(sent[0]?.text).toContain(
        `Now applies to you:\nOn the whole target:\n- [${one.id}] FACT ONE.`,
      );
      expect(sent[1]?.text).toContain(
        `Changed, and now reads:\nOn the whole target:\n- [${one.id}] FACT ONE, EDITED.`,
      );
      expect(sent[2]?.text).toContain(
        `No longer applies to you:\n- [${one.id}] FACT ONE, EDITED.`,
      );
      expect(sent[0]?.delivery).toMatchObject({
        _tag: "steer",
        urgency: "preemptive",
      });
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a change its start already covered is not told again: the worker began with that revision (ST4 fix 1, RV-L4: the review's mutant r4)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      // Written before the attempt starts: its instructions carry it.
      const one = await onStore(world, (store) =>
        store.writeFact(TARGET, "FACT ONE."),
      );
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      // The same change arriving late, as if its notice had raced the start.
      expect(
        await tell(world, {
          ...one,
          notices: [
            { attemptId: started.attemptId, intentId, what: "applies" },
          ],
        }),
      ).toBe(0);
      expect(changedOf(world, started.harnessSessionId)).toHaveLength(0);
      // A later change is told.
      const edited = await onStore(world, (store) =>
        store.editFact(TARGET, one.id, "FACT ONE, EDITED."),
      );
      expect(await tell(world, edited)).toBe(1);
      expect(changedOf(world, started.harnessSessionId)).toHaveLength(1);
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a fact check that ends disagreeing marks the fact it names, and a running worker the fact reaches is told the mark once the end is announced", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const fact = await onStore(world, (store) =>
        store.writeFact(TARGET, "Users are numbered."),
      );
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      // A fact check of the same goal, run elsewhere: its attempt is not this world's.
      await onStore(world, (store) =>
        store.seedAttempt({
          targetId: TARGET,
          goalId: "goal-1",
          goal: "Coupons are single use.",
          intentId: "int-check",
          question: "Are users numbered?",
          attemptId: "att-check",
          workerId: "worker-check",
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt",
          modelOptions: null,
          harnessSessionId: "ses_check",
        }),
      );
      const database = new Database(huntPath(world));
      database
        .query(
          "UPDATE intents SET kind = 'fact_check', statement = 'Users are numbered.', fact_id = ? WHERE id = 'int-check'",
        )
        .run(fact.id);
      database.close();
      const ended = await onStore(world, (store) =>
        Effect.result(
          store.recordAttemptEnd(
            {
              _tag: "attempt",
              callerScope: callerScopeOf({
                _tag: "attempt",
                targetId: TARGET,
                attemptId: "att-check",
              }),
              targetId: TARGET,
              intentId: "int-check",
              attemptId: "att-check",
              harnessSessionId: "ses_check",
              workerId: "worker-check",
              attemptFence: 0,
            },
            {
              operationId: "end-att-check",
              verdict: "negative",
              factCheckResult: "not_confirmed",
              reason: "User 7 is named by a UUID.",
              handoffSummary: "Read three users.",
            },
          ),
        ),
      );
      expect(ended._tag).toBe("Success");
      // Nothing is told before the end is announced, after its commit.
      expect(changedOf(world, started.harnessSessionId)).toHaveLength(0);
      await announceEnd(world, "att-check");
      const told = await until(
        async () => changedOf(world, started.harnessSessionId),
        (sent) => sent.length === 1,
      );
      expect(told[0]?.text).toContain(
        `Changed, and now reads:\nOn the whole target:\n- [${fact.id}] Users are numbered.\n  Contradicted by a check (attempt att-check): User 7 is named by a UUID.`,
      );
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });
});

/* ── The kind section reaches every brief a worker can be given ────────────── */

/**
 * F5 review 1, L4 and L6. `intentKindSection` was tested as a function; that the supervisor
 * puts it in a worker's brief was not — four mutants that dropped it from a fresh, a
 * handoff and a resumed brief, and one that dropped the re-run note, all survived.
 */
describe("a finding intent's worker is told its kind in every brief it can be given (F5 review 1, L4 and L6)", () => {
  const P1 = "alice's token returns an invoice whose account is B's";
  const SECTION = "THIS IS A FINDING INTENT (int-finding).";
  const RERUN = findingRerunNote(1);

  const findingIntent = async (world: World, extra: number) => {
    const lead = await seed(world, 0);
    await onStore(world, (store) =>
      Effect.gen(function* () {
        yield* store.addIntent(HOST, {
          operationId: "op-int-finding",
          goalId: "goal-1",
          intentId: "int-finding",
          question: "GET /api/v2/invoices/{id} returns any invoice.",
          anchorObservationIds: [],
          addressesDimension: null,
          kind: "finding",
          markers: [
            { kind: "present", text: P1 },
            { kind: "absent", text: "the response is 403 with no invoice" },
            { kind: "negative_control", text: "alice reads her own invoice" },
          ],
          linkedIntentIds: [lead],
        });
        for (let index = 0; index < extra; index += 1)
          yield* store.suggestWorker(HOST, "int-finding", {
            definitionId: "worker",
            pill: { harness: null, model: "model-2", thinking: null },
            from: "operator",
            stage: null,
          });
      }),
    );
    return "int-finding";
  };

  /** `end_attempt` as a worker that found the markers absent over a control that held. */
  const endAbsent = (world: World, attemptId: string, summary: string) =>
    onStore(world, (store) =>
      Effect.gen(function* () {
        const row = yield* store.loadAttempt(attemptId, TARGET);
        if (row === undefined) throw new Error(`no attempt ${attemptId}`);
        const caller = {
          _tag: "attempt" as const,
          callerScope: callerScopeOf({
            _tag: "attempt",
            targetId: TARGET,
            attemptId,
          }),
          targetId: TARGET,
          intentId: row.intent_id,
          attemptId,
          harnessSessionId: row.harness_session_id ?? "",
          workerId: row.worker_id,
          attemptFence: row.write_fence,
        };
        // Markers absent rests on a stored request (F5 review 1, L7).
        yield* store.recordObservation(
          caller,
          multiCaseInput({
            operationId: `obs-${attemptId}`,
            outcome: "negative",
            requests: [{ caidoId: "5031", kind: "sent" }],
          }),
        );
        return yield* store.recordAttemptEnd(caller, {
          operationId: `end-${attemptId}`,
          verdict: "negative",
          findingResult: "markers_absent",
          markerResults: [
            { marker: "P1", result: "not_observed" },
            { marker: "A1", result: "observed" },
            { marker: "N1", result: "observed" },
          ],
          reason: "The markers are absent; the control held.",
          handoffSummary: summary,
        });
      }),
    );

  test("the first worker's brief: the claim, then its kind's section with the markers verbatim; nothing about an earlier 'no'", async () => {
    const world = newWorld();
    try {
      const intentId = await findingIntent(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const brief = await until(
        () => world.briefing(started.attemptId, started.harnessSessionId),
        (text) => text.includes("GET /api/v2/invoices/{id}"),
      );
      expect(brief).toContain(
        `GET /api/v2/invoices/{id} returns any invoice.\n\n${SECTION}`,
      );
      expect(brief).toContain(`- P1 (present): ${P1}`);
      expect(brief).toContain("- N1 (negative control): alice reads her own");
      expect(brief).toContain("- int-goal-1");
      expect(brief).not.toContain("reported these markers absent");
      // Its observations reached nothing, so nothing is said of it.
      expect(brief).not.toContain("reached through an in-scope endpoint");
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a finding whose observations reached a service behind the endpoint: the brief lists it as every agent reads it and says where it belongs; after a compaction as it stands then (round contexts3)", async () => {
    const world = newWorld();
    try {
      const intentId = await findingIntent(world, 0);
      const REACHED =
        "What the observations behind this claim reached through an in-scope endpoint, as they alone show it now:";
      const connected = (
        operationId: string,
        name: string,
        shows: "reached" | "impact",
        context = "new",
        path = "previews",
      ) =>
        multiCaseInput({
          operationId,
          outcome: "positive",
          testedClaim: `It answers from ${name}.`,
          assets: [
            {
              url: `http://lab.test/api/${path}`,
              method: "POST",
              relation: "tested",
            },
          ],
          connections: [
            {
              via: `POST lab.test:80/api/${path}`,
              context,
              kind: "internal_service",
              name,
              shows,
            },
          ],
        });
      // One from the exploration intent it builds on, one from an intent it does not.
      // That one also shows harm on the first one's service, through another endpoint: neither
      // is this claim's.
      await onStore(world, (store) =>
        Effect.gen(function* () {
          let room = "";
          for (const [n, on, name] of [
            [1, "int-goal-1", "print room"],
            [2, "int-elsewhere", "mail relay"],
          ] as const) {
            yield* store.seedAttempt({
              targetId: TARGET,
              goalId: "goal-1",
              goal: "g",
              intentId: on,
              question: "Does the preview fetch what it is told to?",
              attemptId: `att-before-${String(n)}`,
              workerId: "w",
              harnessInstanceId: "pi",
              providerId: "openai",
              modelId: "gpt",
              modelOptions: null,
              harnessSessionId: null,
            });
            const caller = {
              _tag: "attempt" as const,
              callerScope: `${TARGET}/att-before-${String(n)}`,
              targetId: TARGET,
              intentId: on,
              attemptId: `att-before-${String(n)}`,
              harnessSessionId: `ses-before-${String(n)}`,
              workerId: "w",
              attemptFence: 0,
            };
            const made = yield* store.recordObservation(
              caller,
              connected(`before-${String(n)}`, name, "reached"),
            );
            if (n === 1) room = made.connections?.[0]?.context ?? "";
            else
              yield* store.recordObservation(
                caller,
                connected("before-3", "print room", "impact", room, "labels"),
              );
          }
        }),
      );
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const brief = await until(
        () => world.briefing(started.attemptId, started.harnessSessionId),
        (text) => text.includes(REACHED),
      );
      expect(brief).toMatch(
        /as they alone show it now:\n- ctx_\w+ · internal_service "print room" · address unknown · observed · impact unknown · agents may: report_only \(the target's option\) · through POST lab\.test:80\/api\/previews · obs_\S+ \(reached\)\nThe finding stays on the in-scope endpoint/u,
      );
      // The section ends where the text on its end starts; the other intent's is not in it.
      const section = brief.slice(
        brief.indexOf(REACHED),
        brief.indexOf(FINDING_REACHED_GUIDANCE),
      );
      expect(section).not.toContain("mail relay");

      // Its own positive reaches another one, and then its session is compacted.
      await onStore(world, (store) =>
        Effect.gen(function* () {
          const row = yield* store.loadAttempt(started.attemptId, TARGET);
          yield* store.recordObservation(
            {
              _tag: "attempt",
              callerScope: callerScopeOf({
                _tag: "attempt",
                targetId: TARGET,
                attemptId: started.attemptId,
              }),
              targetId: TARGET,
              intentId,
              attemptId: started.attemptId,
              harnessSessionId: started.harnessSessionId,
              workerId: row?.worker_id ?? "",
              attemptFence: row?.write_fence ?? 0,
            },
            connected("own-1", "app files", "reached"),
          );
        }),
      );
      await Bun.sleep(30);
      await narrate(world, started.harnessSessionId, {
        _tag: "marker",
        marker: "compacted",
        text: "A summary that says nothing of it.",
        compaction: { id: "cmp-1", trigger: "auto" },
      });
      const sent = await until(
        async () =>
          world.fake
            .session(started.harnessSessionId)
            .prompts.find((prompt) =>
              prompt.text.includes('kind="after-compaction"'),
            )?.text ?? "",
        (text) => text !== "",
      );
      expect(sent).toContain(REACHED);
      expect(sent).toContain('internal_service "print room"');
      expect(sent).toContain('internal_service "app files"');
      expect(sent).toContain(FINDING_REACHED_GUIDANCE);
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("the next worker after markers absent: its handoff carries the section and, inside the claim's own text, the note to re-run the markers; the summary is handed on untouched", async () => {
    const world = newWorld();
    try {
      const intentId = await findingIntent(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await endAbsent(world, started.attemptId, "P1 not seen on 12 ids.");
      await release(world, started.harnessSessionId);
      const attempts = await until(
        () => attemptsOf(world, intentId),
        (rows) => rows.length === 2,
      );
      const second = attempts.find((row) => row.id !== started.attemptId);
      const session = await until(
        async () => second?.harness_session_id ?? "",
        (sessionId) => world.fake.created.includes(sessionId),
      );
      const brief = await until(
        () => world.briefing(second?.id ?? "", session),
        (text) => text.includes("You are the next"),
      );
      expect(brief).toContain(SECTION);
      expect(brief).toContain(`- P1 (present): ${P1}`);
      // The note sits in the intent's text, between its markers and how it ends.
      expect(brief).toContain(RERUN);
      expect(brief.indexOf("The intent:")).toBeLessThan(brief.indexOf(RERUN));
      expect(brief.indexOf(RERUN)).toBeLessThan(
        brief.indexOf("Its conditions:"),
      );
      // The summary is the worker's own words, nothing appended to it.
      expect(brief).toContain(
        "What the last worker tried and saw:\nP1 not seen on 12 ids.\n\nIts last requests:",
      );
      // And the stock text no longer says the opposite below it.
      expect(brief).toContain(
        "Don't repeat what it tried, except where the\nintent above asks you to re-run something yourself.",
      );
      await release(world, session);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("the opening's What changed block words a finding intent and a fact check as their own sections of the brief do — never 'Completed · Negative' (F5 review 1, L5)", async () => {
    const world = newWorld();
    try {
      const intentId = await findingIntent(world, 0);
      // A fact check of the same goal, by its statement.
      await onStore(world, (store) =>
        store.addIntent(HOST, {
          operationId: "op-int-fact",
          goalId: "goal-1",
          intentId: "int-fact",
          question: "Send 40 requests in a minute and read the answers.",
          anchorObservationIds: [],
          addressesDimension: null,
          kind: "fact_check",
          statement: "The limit is 30 requests a minute, and enforced.",
        }),
      );
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await endAbsent(world, started.attemptId, "P1 not seen on 12 ids.");
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "completed_negative",
      );
      const fact = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, "int-fact"))),
      );
      await onStore(world, (store) =>
        Effect.gen(function* () {
          const row = yield* store.loadAttempt(fact.attemptId, TARGET);
          if (row === undefined) throw new Error("no attempt");
          yield* store.recordAttemptEnd(
            {
              _tag: "attempt",
              callerScope: callerScopeOf({
                _tag: "attempt",
                targetId: TARGET,
                attemptId: fact.attemptId,
              }),
              targetId: TARGET,
              intentId: "int-fact",
              attemptId: fact.attemptId,
              harnessSessionId: row.harness_session_id ?? "",
              workerId: row.worker_id,
              attemptFence: row.write_fence,
            },
            {
              operationId: "end-fact",
              verdict: "negative",
              factCheckResult: "not_confirmed",
              reason: "145 requests, no throttle.",
              handoffSummary: "Sent 145 requests in a minute; all 200.",
            },
          );
        }),
      );
      await release(world, fact.harnessSessionId);
      await until(
        () => intentOf(world, "int-fact"),
        (intent) => intent?.status === "completed_negative",
      );
      const rendered = renderWhatChanged(
        whatChangedOf(
          await onStore(world, (store) => store.whatChangedSince("goal-1")),
          [],
        ),
      );
      expect(rendered).toContain(
        "- int-finding · Finding · not confirmed · markers absent · 1 worker — GET /api/v2/invoices/{id} returns any invoice.",
      );
      // A fact check is named by its statement, in its own words.
      expect(rendered).toContain(
        "- int-fact · Fact check · checked: not confirmed · 1 worker — The limit is 30 requests a minute, and enforced.",
      );
      expect(rendered).not.toContain("Completed · Negative");
      // The brief's own sections say the same of each.
      const briefing = await onStore(world, (store) =>
        buildGoalBriefing("goal-1").pipe(
          Effect.provideService(ObservationStore, store),
        ),
      );
      expect(briefing.rendered).toContain(
        "- int-finding · not confirmed · markers absent · 1 worker — ",
      );
      expect(briefing.rendered).toContain(
        "- int-fact · checked: not confirmed · 1 worker — ",
      );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a worker resumed into its own session, and one resumed after a pause in a new session, both read the section", async () => {
    for (const reopenable of [true, false]) {
      const world = newWorld();
      try {
        world.fake.knobs.reopenable = reopenable;
        const intentId = await findingIntent(world, 0);
        const paused = await pausedAttempt(world, intentId);
        const resumed = await resumedOk(world, intentId, paused.attemptId);
        // The reopened session keeps its id; a fresh one does not.
        expect(resumed.harnessSessionId === paused.harnessSessionId).toBe(
          reopenable,
        );
        const brief = await until(
          () => taskOf(world, resumed.attemptId),
          (text) => text.includes("GET /api/v2/invoices/{id}"),
        );
        expect(brief).toContain(SECTION);
        expect(brief).toContain(`- P1 (present): ${P1}`);
        await release(world, resumed.harnessSessionId);
      } finally {
        await world.runtime.dispose();
      }
    }
  });
});

/* ── A contested observation is told to the next worker ────────────────────── */

describe("the contested lines of an attempt and of its session (F5 review 2, L4 and L5)", () => {
  // Attempt 1 was paused; attempt 2 reopened its session; attempt 3 is the chain's next
  // worker, a session of its own.
  const attempts = [
    { id: "att-1", continues_attempt_id: null },
    { id: "att-2", continues_attempt_id: "att-1" },
    { id: "att-3", continues_attempt_id: null },
  ];
  const observation = (
    id: string,
    attemptId: string,
    contested?: { readonly byAttemptId?: string },
  ) =>
    ({
      observationId: id,
      testedClaim: `What ${id} claims.`,
      provenance: { attemptId },
      ...(contested === undefined
        ? { triage: { status: "valid" } }
        : {
            triage: {
              status: "valid",
              contested: {
                triageId: "tri-9",
                reason: "185 shows part of it.",
                decidedBy: "triager",
                ...contested,
              },
            },
          }),
    }) as never;
  const observations = [
    observation("obs-1", "att-1", { byAttemptId: "att-2" }),
    observation("obs-2", "att-2", {}),
    observation("obs-3", "att-2"),
    observation("obs-4", "att-3", {}),
  ];

  test("a session is the attempt, those it continued and those that continued it — never the chain's next worker", () => {
    expect([...sessionAttemptIds("att-2", attempts)].sort()).toEqual([
      "att-1",
      "att-2",
    ]);
    expect([...sessionAttemptIds("att-1", attempts)].sort()).toEqual([
      "att-1",
      "att-2",
    ]);
    expect([...sessionAttemptIds("att-3", attempts)]).toEqual(["att-3"]);
  });

  test("a session reopened twice is one session from any of its three attempts, whatever order the rows come in (F5 review 3, L3)", () => {
    // Attempt 1 was paused, attempt 2 reopened its session and was paused too, attempt 3
    // reopened it again; attempt 4 is the chain's next worker.
    const twice = [
      { id: "att-3", continues_attempt_id: "att-2" },
      { id: "att-4", continues_attempt_id: null },
      { id: "att-1", continues_attempt_id: null },
      { id: "att-2", continues_attempt_id: "att-1" },
    ];
    for (const from of ["att-1", "att-2", "att-3"])
      expect([...sessionAttemptIds(from, twice)].sort()).toEqual([
        "att-1",
        "att-2",
        "att-3",
      ]);
    expect([...sessionAttemptIds("att-4", twice)]).toEqual(["att-4"]);
    // The handoff of the third attempt tells the first attempt's observation, contested
    // by the third's result check: two reopens away.
    expect(
      contestedLines({
        attemptId: "att-3",
        intentAttempts: [
          { id: "att-1", continues_attempt_id: null },
          { id: "att-2", continues_attempt_id: "att-1" },
          { id: "att-3", continues_attempt_id: "att-2" },
          { id: "att-4", continues_attempt_id: null },
        ],
        observations: [
          observation("obs-1", "att-1", { byAttemptId: "att-3" }),
          observation("obs-4", "att-4", {}),
        ],
        scope: "session",
        self: "attempt 3",
      }),
    ).toEqual([
      'An observation attempt 1 recorded (obs-1: "What obs-1 claims.") is contested by its attempt\'s result check: the triager dismissed the result attempt 3 ended with, in the same worker session, over a request it cites — 185 shows part of it. It still stands as an observation; check it yourself before you build on it.',
    ]);
  });

  test("a worker started with no handoff is told every earlier attempt's contested observations, whichever session recorded them (F5 review 3, L2)", () => {
    // Attempt 4 starts the intent again from its first worker: nothing is its own yet.
    expect(
      contestedLines({
        attemptId: "att-4",
        intentAttempts: [...attempts, { id: "att-4" }],
        observations,
        scope: "intent",
        self: "this attempt",
      }),
    ).toEqual([
      'An observation attempt 1 recorded (obs-1: "What obs-1 claims.") is contested by its attempt\'s result check: the triager dismissed the result attempt 2 ended with, in the same worker session, over a request it cites — 185 shows part of it. It still stands as an observation; check it yourself before you build on it.',
      'An observation attempt 2 recorded (obs-2: "What obs-2 claims.") is contested by its attempt\'s result check: the triager dismissed the result attempt 2 ended with over a request it cites — 185 shows part of it. It still stands as an observation; check it yourself before you build on it.',
      'An observation attempt 3 recorded (obs-4: "What obs-4 claims.") is contested by its attempt\'s result check: the triager dismissed the result attempt 3 ended with over a request it cites — 185 shows part of it. It still stands as an observation; check it yourself before you build on it.',
    ]);
  });

  test("a handoff tells its attempt's whole session: the earlier attempt's observation too, naming whose result it was", () => {
    expect(
      contestedLines({
        attemptId: "att-2",
        intentAttempts: attempts,
        observations,
        scope: "session",
        self: "attempt 2",
      }),
    ).toEqual([
      'An observation attempt 1 recorded (obs-1: "What obs-1 claims.") is contested by its attempt\'s result check: the triager dismissed the result attempt 2 ended with, in the same worker session, over a request it cites — 185 shows part of it. It still stands as an observation; check it yourself before you build on it.',
      'An observation attempt 2 recorded (obs-2: "What obs-2 claims.") is contested by its attempt\'s result check: the triager dismissed the result attempt 2 ended with over a request it cites — 185 shows part of it. It still stands as an observation; check it yourself before you build on it.',
    ]);
    // Another session's contested observation is not this handoff's to tell.
    expect(
      contestedLines({
        attemptId: "att-3",
        intentAttempts: attempts,
        observations,
        scope: "session",
        self: "attempt 3",
      }),
    ).toEqual([
      'An observation attempt 3 recorded (obs-4: "What obs-4 claims.") is contested by its attempt\'s result check: the triager dismissed the result attempt 3 ended with over a request it cites — 185 shows part of it. It still stands as an observation; check it yourself before you build on it.',
    ]);
  });

  test("an attempt's own row in list_attempts tells its own observations only", () => {
    expect(
      contestedLines({
        attemptId: "att-1",
        intentAttempts: attempts,
        observations,
        scope: "attempt",
        self: "this attempt",
      }),
    ).toEqual([
      'An observation this attempt recorded (obs-1: "What obs-1 claims.") is contested by its attempt\'s result check: the triager dismissed the result attempt 2 ended with, in the same worker session, over a request it cites — 185 shows part of it. It still stands as an observation; check it yourself before you build on it.',
    ]);
    expect(
      contestedLines({
        attemptId: "att-2",
        intentAttempts: attempts,
        observations,
        scope: "attempt",
        self: "this attempt",
      }),
    ).toEqual([
      'An observation this attempt recorded (obs-2: "What obs-2 claims.") is contested by its attempt\'s result check: the triager dismissed the result the attempt ended with over a request it cites — 185 shows part of it. It still stands as an observation; check it yourself before you build on it.',
    ]);
  });
});

describe("the next worker is told which observations the attempt's own result check contests (F5 review 1, L8 / M3)", () => {
  test("the handoff names the observation, who dismissed the result over a request it cites, and why — it is not dismissed, and still counts", async () => {
    const world = newWorld();
    try {
      await seed(world, 0);
      const intentId = "int-fact-contested";
      await onStore(world, (store) =>
        Effect.gen(function* () {
          yield* store.addIntent(HOST, {
            operationId: `op-${intentId}`,
            goalId: "goal-1",
            intentId,
            question: "Read the limits route, then send 40 requests.",
            anchorObservationIds: [],
            addressesDimension: null,
            kind: "fact_check",
            statement: "The route documents 30 a minute, and enforces it.",
          });
          yield* store.suggestWorker(HOST, intentId, {
            definitionId: "worker",
            pill: { harness: null, model: "model-2", thinking: null },
            from: "operator",
            stage: null,
          });
        }),
      );
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const REASON =
        "185 shows the limit documented; no cited request shows it enforced.";
      const observationId = await onStore(world, (store) =>
        Effect.gen(function* () {
          const row = yield* store.loadAttempt(started.attemptId, TARGET);
          if (row === undefined) throw new Error("no attempt");
          const caller = {
            _tag: "attempt" as const,
            callerScope: callerScopeOf({
              _tag: "attempt",
              targetId: TARGET,
              attemptId: started.attemptId,
            }),
            targetId: TARGET,
            intentId,
            attemptId: started.attemptId,
            harnessSessionId: row.harness_session_id ?? "",
            workerId: row.worker_id,
            attemptFence: row.write_fence,
          };
          // The observation's own triage calls it valid.
          const claim = yield* store.beginTriage(
            caller,
            multiCaseInput({
              operationId: "obs-contested",
              outcome: "positive",
              testedClaim: "The limits route documents 30 a minute.",
              requests: [{ caidoId: "185", kind: "sent" }],
            }),
          );
          if (claim._tag !== "started") throw new Error(claim._tag);
          const recorded = yield* store.settleTriage(claim.triageId, {
            status: "valid",
            reason: "185 shows it.",
          });
          if (recorded._tag !== "recorded") throw new Error(recorded._tag);
          // The attempt's result over the same request is dismissed in its call.
          const end = yield* store.beginAttemptEnd(caller, {
            operationId: "end-confirmed",
            verdict: "positive",
            factCheckResult: "confirmed",
            reason: "185 shows it.",
          });
          if (end._tag !== "started") throw new Error(end._tag);
          yield* store.settleTriage(end.triageId, {
            status: "dismissed",
            reason: REASON,
          });
          // So the worker ends not confirmed, and the chain hands on.
          yield* store.recordAttemptEnd(caller, {
            operationId: "end-not-confirmed",
            verdict: "negative",
            factCheckResult: "not_confirmed",
            reason: "Enforcement was not shown.",
            handoffSummary: "Read the route; did not send the 40 requests.",
          });
          return recorded.result.observationId;
        }),
      );
      await release(world, started.harnessSessionId);
      const attempts = await until(
        () => attemptsOf(world, intentId),
        (rows) => rows.length === 2,
      );
      const second = attempts.find((row) => row.id !== started.attemptId);
      const session = await until(
        async () => second?.harness_session_id ?? "",
        (sessionId) => world.fake.created.includes(sessionId),
      );
      const brief = await until(
        () => world.briefing(second?.id ?? "", session),
        (text) => text.includes("You are the next"),
      );
      const line = `- An observation attempt 1 recorded (${observationId}: "The limits route documents 30 a minute.") is contested by its attempt's result check: the triager dismissed the result attempt 1 ended with over a request it cites — ${REASON} It still stands as an observation; check it yourself before you build on it.`;
      // Inside the intent's text, after its kind's section — the one part of a handoff no
      // brief file can leave out — and not in the summary, which a file can (F5 review 2,
      // L4).
      expect(brief).toContain(
        `an observation is knowledge, and the result goes in end_attempt.\n\n${CONTESTED_HEADING}\n${line}\n\nIts conditions:`,
      );
      expect(brief).toContain(
        "What the last worker tried and saw:\nRead the route; did not send the 40 requests.\n\nIts last requests:",
      );
      // Not dismissed: it is still an observation of the intent, with its own triage.
      const standing = await onStore(world, (store) =>
        store.observationsForIntent(intentId),
      );
      expect(standing.map((each) => each.observationId)).toEqual([
        observationId,
      ]);
      expect(standing[0]?.triage?.status).toBe("valid");
      await release(world, session);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an attempt that reopened a session hands on the whole session's contested observations: the paused attempt's too, naming whose result it was (F5 review 2, L4 and L5)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      await seed(world, 0);
      const intentId = "int-fact-session";
      await onStore(world, (store) =>
        Effect.gen(function* () {
          yield* store.addIntent(HOST, {
            operationId: `op-${intentId}`,
            goalId: "goal-1",
            intentId,
            question: "Read the limits route, then send 40 requests.",
            anchorObservationIds: [],
            addressesDimension: null,
            kind: "fact_check",
            statement: "The route documents 30 a minute, and enforces it.",
          });
          yield* store.suggestWorker(HOST, intentId, {
            definitionId: "worker",
            pill: { harness: null, model: "model-2", thinking: null },
            from: "operator",
            stage: null,
          });
        }),
      );
      const REASON =
        "185 shows the limit documented; no cited request shows it enforced.";
      const callerOf = (attemptId: string) =>
        onStore(world, (store) =>
          Effect.gen(function* () {
            const row = yield* store.loadAttempt(attemptId, TARGET);
            if (row === undefined) throw new Error("no attempt");
            return {
              _tag: "attempt" as const,
              callerScope: callerScopeOf({
                _tag: "attempt",
                targetId: TARGET,
                attemptId,
              }),
              targetId: TARGET,
              intentId,
              attemptId,
              harnessSessionId: row.harness_session_id ?? "",
              workerId: row.worker_id,
              attemptFence: row.write_fence,
            };
          }),
        );
      /** A positive over request 185 that its own triage calls valid. */
      const validPositive = async (attemptId: string, claim: string) => {
        const caller = await callerOf(attemptId);
        return onStore(world, (store) =>
          Effect.gen(function* () {
            const begun = yield* store.beginTriage(
              caller,
              multiCaseInput({
                operationId: `obs-${attemptId}`,
                outcome: "positive",
                testedClaim: claim,
                requests: [{ caidoId: "185", kind: "sent" }],
              }),
            );
            if (begun._tag !== "started") throw new Error(begun._tag);
            const recorded = yield* store.settleTriage(begun.triageId, {
              status: "valid",
              reason: "185 shows it.",
            });
            if (recorded._tag !== "recorded") throw new Error(recorded._tag);
            return recorded.result.observationId;
          }),
        );
      };

      // Attempt 1 records a valid positive over request 185, and its goal is paused.
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const before = await validPositive(
        started.attemptId,
        "The limits route documents 30 a minute.",
      );
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      await pauseGoal(world, false);

      // Attempt 2 reopens its session, cites the same request again and ends "confirmed",
      // which the triager dismisses; so it ends not confirmed and the chain hands on.
      const resumed = await resumedOk(world, intentId, started.attemptId);
      expect(resumed.harnessSessionId).toBe(started.harnessSessionId);
      const after = await validPositive(
        resumed.attemptId,
        "The limits route documents 30 a minute (read again).",
      );
      const caller = await callerOf(resumed.attemptId);
      await onStore(world, (store) =>
        Effect.gen(function* () {
          const end = yield* store.beginAttemptEnd(caller, {
            operationId: "end-confirmed",
            verdict: "positive",
            factCheckResult: "confirmed",
            reason: "185 shows it.",
          });
          if (end._tag !== "started") throw new Error(end._tag);
          yield* store.settleTriage(end.triageId, {
            status: "dismissed",
            reason: REASON,
          });
          yield* store.recordAttemptEnd(caller, {
            operationId: "end-not-confirmed",
            verdict: "negative",
            factCheckResult: "not_confirmed",
            reason: "Enforcement was not shown.",
            handoffSummary: "Read the route; did not send the 40 requests.",
          });
        }),
      );
      await release(world, resumed.harnessSessionId);
      const attempts = await until(
        () => attemptsOf(world, intentId),
        (rows) => rows.length === 3,
      );
      const third = attempts[2];
      const session = await until(
        async () => third?.harness_session_id ?? "",
        (sessionId) => world.fake.created.includes(sessionId),
      );
      const brief = await until(
        () => world.briefing(third?.id ?? "", session),
        (text) => text.includes("You are the next"),
      );
      expect(brief).toContain(
        [
          CONTESTED_HEADING,
          `- An observation attempt 1 recorded (${before}: "The limits route documents 30 a minute.") is contested by its attempt's result check: the triager dismissed the result attempt 2 ended with, in the same worker session, over a request it cites — ${REASON} It still stands as an observation; check it yourself before you build on it.`,
          `- An observation attempt 2 recorded (${after}: "The limits route documents 30 a minute (read again).") is contested by its attempt's result check: the triager dismissed the result attempt 2 ended with over a request it cites — ${REASON} It still stands as an observation; check it yourself before you build on it.`,
          "",
          "Its conditions:",
        ].join("\n"),
      );
      await release(world, session);
    } finally {
      await world.runtime.dispose();
    }
  });
});

describe("a worker that starts without a handoff from the worker before it is told the contested observations too (F5 review 3, L2 and L3)", () => {
  const REASON =
    "185 shows the limit documented; no cited request shows it enforced.";
  const CLAIM = "The limits route documents 30 a minute.";

  /** A fact check with one worker, as an operator's own intent has. */
  const factCheck = async (world: World, intentId: string) => {
    await seed(world, 0);
    await onStore(world, (store) =>
      store.addIntent(HOST, {
        operationId: `op-${intentId}`,
        goalId: "goal-1",
        intentId,
        question: "Read the limits route, then send 40 requests.",
        anchorObservationIds: [],
        addressesDimension: null,
        kind: "fact_check",
        statement: "The route documents 30 a minute, and enforces it.",
      }),
    );
  };

  /**
   * The attempt records a positive over request 185 that its own triage calls valid, then
   * ends "confirmed" over the same request, which the triager dismisses: the observation
   * is contested, and the attempt has not ended.
   */
  const contest = (world: World, intentId: string, attemptId: string) =>
    onStore(world, (store) =>
      Effect.gen(function* () {
        const row = yield* store.loadAttempt(attemptId, TARGET);
        if (row === undefined) throw new Error("no attempt");
        const caller = {
          _tag: "attempt" as const,
          callerScope: callerScopeOf({
            _tag: "attempt",
            targetId: TARGET,
            attemptId,
          }),
          targetId: TARGET,
          intentId,
          attemptId,
          harnessSessionId: row.harness_session_id ?? "",
          workerId: row.worker_id,
          attemptFence: row.write_fence,
        };
        const claim = yield* store.beginTriage(
          caller,
          multiCaseInput({
            operationId: `obs-${attemptId}`,
            outcome: "positive",
            testedClaim: CLAIM,
            requests: [{ caidoId: "185", kind: "sent" }],
          }),
        );
        if (claim._tag !== "started") throw new Error(claim._tag);
        const recorded = yield* store.settleTriage(claim.triageId, {
          status: "valid",
          reason: "185 shows it.",
        });
        if (recorded._tag !== "recorded") throw new Error(recorded._tag);
        const end = yield* store.beginAttemptEnd(caller, {
          operationId: `end-${attemptId}`,
          verdict: "positive",
          factCheckResult: "confirmed",
          reason: "185 shows it.",
        });
        if (end._tag !== "started") throw new Error(end._tag);
        yield* store.settleTriage(end.triageId, {
          status: "dismissed",
          reason: REASON,
        });
        return recorded.result.observationId;
      }),
    );

  const line = (observationId: string) =>
    `- An observation attempt 1 recorded (${observationId}: "${CLAIM}") is contested by its attempt's result check: the triager dismissed the result attempt 1 ended with over a request it cites — ${REASON} It still stands as an observation; check it yourself before you build on it.`;

  test("a resume after a pause in a new session: the Resume after pause brief carries the paused attempt's contested observation inside the intent's text (L3)", async () => {
    const world = newWorld();
    try {
      // Not reopenable: the resume is a new session, briefed with "Resume after pause".
      world.fake.knobs.reopenable = false;
      const intentId = "int-fact-paused";
      await factCheck(world, intentId);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const observationId = await contest(world, intentId, started.attemptId);
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      await pauseGoal(world, false);
      const resumed = await resumedOk(world, intentId, started.attemptId);
      expect(resumed.harnessSessionId).not.toBe(started.harnessSessionId);
      const brief = await until(
        () => world.briefing(resumed.attemptId, resumed.harnessSessionId),
        (text) => text.includes("has now resumed it"),
      );
      expect(brief).toContain(
        `The operator paused this goal, and has now resumed it. Attempt 1 (${started.attemptId}) on this\nintent was asked to wind down when the operator paused this goal, and stopped.`,
      );
      expect(brief).toContain(
        `an observation is knowledge, and the result goes in end_attempt.\n\n${CONTESTED_HEADING}\n${line(observationId)}\n\nIts conditions:`,
      );
      // Once: the note is the intent's text's, not repeated beside the summary.
      expect(brief.split("CONTESTED OBSERVATIONS").length).toBe(2);
      await release(world, resumed.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an open intent run again from its first worker: its Worker attempt brief ends with the earlier attempt's contested observation, under its own heading (L2)", async () => {
    const world = newWorld();
    try {
      const intentId = "int-fact-again";
      await factCheck(world, intentId);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      // Nothing contested yet: the first worker's brief says nothing of it.
      expect(
        await world.briefing(started.attemptId, started.harnessSessionId),
      ).not.toContain("CONTESTED OBSERVATIONS");
      const observationId = await contest(world, intentId, started.attemptId);
      // Its session ends with no result on record: the chain ends, and the intent is open.
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      const again = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const brief = await until(
        () => world.briefing(again.attemptId, again.harnessSessionId),
        (text) => text.includes("This intent has 1 earlier attempt"),
      );
      expect(brief).not.toContain("You are the next");
      expect(
        brief
          .trimEnd()
          .endsWith(
            `an observation is knowledge, and the result goes in end_attempt.\n\n${CONTESTED_EARLIER_HEADING}\n${line(observationId)}`,
          ),
      ).toBe(true);
      expect(brief).not.toContain(CONTESTED_HEADING);
      await release(world, again.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a reopened session's Worker attempt brief, read again through bit_read_task, carries it too (L2)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = "int-fact-reopened";
      await factCheck(world, intentId);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const observationId = await contest(world, intentId, started.attemptId);
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      await pauseGoal(world, false);
      const resumed = await resumedOk(world, intentId, started.attemptId);
      expect(resumed.harnessSessionId).toBe(started.harnessSessionId);
      const task = await until(
        () => taskOf(world, resumed.attemptId),
        (text) => text.includes("Read the limits route"),
      );
      expect(task).toContain(
        `${CONTESTED_EARLIER_HEADING}\n${line(observationId)}`,
      );
      await release(world, resumed.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a compaction of its session re-sends the contested note, as it stands then (findings loop PC)", async () => {
    const world = newWorld();
    try {
      const intentId = "int-fact-compacted";
      await factCheck(world, intentId);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      // Contested after its brief was written: the brief never said so.
      const observationId = await contest(world, intentId, started.attemptId);
      await Bun.sleep(30);
      await narrate(world, started.harnessSessionId, {
        _tag: "marker",
        marker: "compacted",
        text: "A summary that says nothing of any contest.",
        compaction: { id: "cmp-1", trigger: "auto" },
      });
      const sent = await until(
        async () =>
          world.fake
            .session(started.harnessSessionId)
            .prompts.find((prompt) =>
              prompt.text.includes('kind="after-compaction"'),
            ),
        (prompt) => prompt !== undefined,
      );
      expect(sent?.text).toContain(
        `${CONTESTED_NOW_HEADING}\n- An observation this attempt recorded (${observationId}: "${CLAIM}") is contested by its attempt's result check: the triager dismissed the result the attempt ended with over a request it cites — ${REASON} It still stands as an observation; check it yourself before you build on it.`,
      );
      // And the statement it checks, word for word, with how a fact check ends.
      expect(sent?.text).toContain(
        "The route documents 30 a minute, and enforces it.",
      );
      expect(sent?.text).toContain("fact_check_result");
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });
});

/* ── Workers' observations: pushed only (Follow-ups E) ───────────────────────── */

/**
 * The goal setting *Workers' observations* (surface tree ST2) is gone with its *pulled* arm
 * (the operator's ruling of 2026-12-08, after ST5): every worker starts as a pushed one did —
 * its read tools are there, nothing tells it to read first — and a goal whose stored settings
 * still carry `pulled` changes nothing.
 */
describe("a worker is never told to read its nodes first (Follow-ups E: pushed only)", () => {
  const ORDERS = "GET shop.test:8080/api/orders/{id}";
  const promptOf = (world: World, sessionId: string) =>
    world.fake.session(sessionId).systemPrompt ?? "";
  /** The whole task a worker reads, as `bit_read_task` answers it. */
  const wholeTaskOf = (world: World, attemptId: string) =>
    world.runtime.runPromise(
      Effect.flatMap(SessionTasks, (tasks) =>
        tasks.read(`attempt:${attemptId}`),
      ),
    );
  /** The goal's stored settings as a goal saved while the setting existed holds them. */
  const storedPulled = (world: World) => {
    const database = new Database(huntPath(world));
    const row = database
      .query<{ settings: string }, []>(
        "SELECT settings FROM goals WHERE id = 'goal-1'",
      )
      .get();
    database.query("UPDATE goals SET settings = ? WHERE id = 'goal-1'").run(
      JSON.stringify({
        ...(JSON.parse(row?.settings ?? "{}") as object),
        workerObservations: "pulled",
      }),
    );
    database.close();
  };
  /** An intent of the seeded goal that names a node: an endpoint another goal's worker found. */
  const intentOnOrders = async (world: World) => {
    await seed(world, 0);
    await onStore(world, (store) =>
      Effect.gen(function* () {
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "goal-tree",
          goal: "Map the shop.",
          intentId: "int-tree",
          question: "What does the shop expose?",
          attemptId: "att-tree",
          workerId: "worker-tree",
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          modelOptions: null,
          harnessSessionId: "ses_tree",
        });
        yield* store.recordAsset(
          {
            _tag: "attempt",
            callerScope: `${TARGET}/att-tree`,
            targetId: TARGET,
            intentId: "int-tree",
            attemptId: "att-tree",
            harnessSessionId: "ses_tree",
            workerId: "worker-tree",
            attemptFence: 0,
          },
          {
            operationId: "op-tree-asset",
            kind: "endpoint",
            url: "http://shop.test:8080/api/orders/17",
            method: "GET",
            note: "found while mapping",
          },
        );
        yield* store.addIntent(
          { callerScope: `${TARGET}/operator`, targetId: TARGET },
          {
            operationId: "op-int-nodes",
            goalId: "goal-1",
            intentId: "int-nodes",
            question: "Can one buyer read another's order?",
            anchorObservationIds: [],
            addressesDimension: null,
            nodes: [ORDERS],
          },
        );
      }),
    );
    return "int-nodes";
  };

  test("its instructions, its task and what it is told after a compaction say nothing of reads to make first — also when its goal's stored settings still say pulled", async () => {
    const world = newWorld();
    try {
      const intentId = await intentOnOrders(world);
      storedPulled(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const prompt = promptOf(world, started.harnessSessionId);
      expect(prompt).toContain(WORKER_ASSET_LINKS_PROTOCOL);
      // The pulled arm's block and its pointer (ST2), by their words.
      expect(prompt).not.toContain("READ WHAT IS ALREADY RECORDED");
      expect(prompt).not.toContain("read_node_observations");
      const task = await wholeTaskOf(world, started.attemptId);
      expect(Object.keys(task.task)).toEqual([
        "role",
        "goal",
        "intent",
        "briefing",
        "graph",
      ]);
      await Bun.sleep(30);
      await compacted(world, started.harnessSessionId, "cmp-1");
      const sent = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (prompts) => prompts.length === 1,
      );
      expect(sent[0]?.text).toContain(TASK_UNCHANGED_LINE);
      expect(sent[0]?.text).not.toContain("Your earlier reads may be gone");
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });
});

/* ── Constraints reach a worker (surface tree ST3b-2) ───────────────────────── */

describe("a worker is given the constraints that reach its intent, and is told when one changes (surface tree ST3b-2)", () => {
  const promptOf = (world: World, sessionId: string) =>
    world.fake.session(sessionId).systemPrompt ?? "";
  const write = (world: World, rule: string) =>
    onStore(world, (store) =>
      store.writeConstraint(TARGET, {
        nodePath: null,
        kind: "policy",
        rule,
        why: null,
      }),
    );
  const changedOf = (world: World, sessionId: string) =>
    world.fake
      .session(sessionId)
      .prompts.filter((prompt) =>
        prompt.text.includes('kind="constraints-changed"'),
      );
  const tell = (
    world: World,
    change: Parameters<RunSupervisor["Service"]["tellConstraintChange"]>[1],
  ) =>
    world.run(
      Effect.flatMap(RunSupervisor, (s) =>
        s.tellConstraintChange(TARGET, change),
      ),
    );
  const givenTo = async (world: World, attemptId: string, intentId: string) =>
    (
      await onStore(world, (store) =>
        store.constraintsForAttempt(TARGET, attemptId, intentId),
      )
    ).prompt.map((each) => each.id);
  const A = "Never change another user's password.";
  const B = "Send no DELETE request.";

  test("its system prompt lists them and its attempt is stamped; an approval and a retirement while it runs are each one preemptive message, a deletion is none, and a compaction says what changed again", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const a = await write(world, A);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const system = promptOf(world, started.harnessSessionId);
      expect(system).toContain(
        `On the whole target:\n- [${a.id} · policy] ${A}`,
      );
      expect(system).toContain("PROPOSING A CONSTRAINT");
      expect(system).not.toContain("on nodes below yours");
      const row = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(row?.constraints_revision).toBe(a.revision);
      expect(await givenTo(world, started.attemptId, intentId)).toEqual([a.id]);
      expect(changedOf(world, started.harnessSessionId)).toHaveLength(0);

      // Approved while it runs: the store names the attempt, the supervisor tells it.
      const b = await write(world, B);
      expect(b.notices).toEqual([
        { attemptId: started.attemptId, intentId, what: "applies" },
      ]);
      expect(await tell(world, b)).toBe(1);
      const first = changedOf(world, started.harnessSessionId);
      expect(first).toHaveLength(1);
      expect(first[0]?.text).toContain(
        `Now applies to you:\nOn the whole target:\n- [${b.id} · policy] ${B}`,
      );
      expect(first[0]?.text).toContain("from bit, not from the operator");
      // On top of its current step, like a steer: a queued message waits for the attempt.
      expect(first[0]?.delivery).toMatchObject({
        _tag: "steer",
        urgency: "preemptive",
      });

      // Retired: the workers it reached are told it no longer applies.
      const retired = await onStore(world, (store) =>
        store.retireConstraint(TARGET, a.id),
      );
      expect(retired.notices.map((notice) => notice.what)).toEqual(["lifted"]);
      expect(await tell(world, retired)).toBe(1);
      const second = changedOf(world, started.harnessSessionId);
      expect(second).toHaveLength(2);
      expect(second[1]?.text).toContain(
        `No longer applies to you:\n- [${a.id} · policy] ${A}`,
      );
      // Two changes, two ids: a harness drops neither as a repeat of the other.
      expect(
        (first[0]?.delivery as { messageId?: string } | undefined)?.messageId,
      ).not.toBe(
        (second[1]?.delivery as { messageId?: string } | undefined)?.messageId,
      );

      // A compaction can drop both messages; the system prompt's list is untouched, so
      // what differs from it is said again.
      await Bun.sleep(30);
      await compacted(world, started.harnessSessionId, "cmp-con-1");
      const after = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (sent) => sent.length === 1,
      );
      expect(after[0]?.text).toContain(
        "Your constraints changed since your attempt started.",
      );
      expect(after[0]?.text).toContain(`- [${b.id} · policy] ${B}`);
      expect(after[0]?.text).toContain(
        `No longer applies to you:\n- [${a.id} · policy] ${A}`,
      );

      // Deleted: no agent is told, now or after the next compaction.
      const deleted = await onStore(world, (store) =>
        store.deleteConstraint(TARGET, b.id),
      );
      // A deletion answers no change: there is nothing to tell (ST3c, simplicity).
      expect("notices" in deleted).toBe(false);
      expect(changedOf(world, started.harnessSessionId)).toHaveLength(2);
      await compacted(world, started.harnessSessionId, "cmp-con-2");
      const later = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (sent) => sent.length === 2,
      );
      expect(later[1]?.text).not.toContain(b.id);
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a notice is its own bubble in the worker's live transcript, as a steer is, under the id it was sent with (ST3c, item 14)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const live = world.runtime.runPromise(
        Effect.flatMap(RunNarrations, (narrations) =>
          Stream.runHead(
            Stream.filter(
              narrations.subscribe({ attemptId: started.attemptId }),
              (item) => item.entry.detail._tag === "sent",
            ),
          ),
        ),
      );
      await Bun.sleep(20);
      const b = await write(world, B);
      expect(await tell(world, b)).toBe(1);
      const bubble = await live;
      const sent = changedOf(world, started.harnessSessionId)[0];
      expect(bubble._tag === "Some" && bubble.value.entry.detail).toEqual({
        _tag: "sent",
        sender: "constraints",
        text: `Constraints: Now applies to you:\nOn the whole target:\n- [${b.id} · policy] ${B}`,
        messageId:
          (sent?.delivery as { messageId: string } | undefined)?.messageId ??
          "none sent",
      });
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a change between its dispatch and its start is told once its opening is in, before the start answers, and not again (ST3c, L1)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const a = await write(world, A);
      const park = Deferred.makeUnsafe<void>();
      world.fake.knobs.createParked = Deferred.makeUnsafe<void>();
      world.fake.knobs.parkCreate = park;
      const starting = startsIn(world, intentId);
      await Effect.runPromise(Deferred.await(world.fake.knobs.createParked));
      // Approved while its session is being made: its prompt's list was read already, and
      // there is no running session to tell.
      const b = await write(world, B);
      expect(await tell(world, b)).toBe(0);
      await Effect.runPromise(Deferred.succeed(park, undefined));
      const started = await starting;
      if (started._tag !== "Success") throw new Error("the start failed");
      const sessionId = started.success.harnessSessionId;
      expect(promptOf(world, sessionId)).not.toContain(b.id);
      const changed = changedOf(world, sessionId);
      expect(changed).toHaveLength(1);
      expect(changed[0]?.text).toContain(
        `Now applies to you:\nOn the whole target:\n- [${b.id} · policy] ${B}`,
      );
      expect(changed[0]?.text).not.toContain(a.id);
      expect(changed[0]?.delivery).toMatchObject({
        _tag: "steer",
        urgency: "preemptive",
      });
      // The store's notice for it, told late, is not told a second time…
      expect(await tell(world, b)).toBe(0);
      expect(changedOf(world, sessionId)).toHaveLength(1);
      // …and a change after the start is told as before.
      const retired = await onStore(world, (store) =>
        store.retireConstraint(TARGET, a.id),
      );
      expect(await tell(world, retired)).toBe(1);
      expect(changedOf(world, sessionId)).toHaveLength(2);
      await release(world, sessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a worker that ends inconclusive because a constraint prohibits the way on ends its chain: no later worker runs, and the history says why (ST3c, item 13)", async () => {
    const world = newWorld();
    try {
      // A chain of two workers.
      const intentId = await seed(world, 1);
      const a = await write(world, A);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const ended = await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        inconclusiveReason: "constraint_prohibited",
        constraintId: a.id,
        handoffSummary: SUMMARY,
      });
      expect(ended._tag).toBe("Success");
      // Its answer says the chain ends, not that a next worker continues.
      if (ended._tag === "Success") {
        expect(ended.success.next).toContain(
          "No later worker on this intent runs while it stands",
        );
        expect(ended.success.next).not.toContain("continues from your summary");
      }
      await release(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "completed_inconclusive",
      );
      expect(done?.status).toBe("completed_inconclusive");
      expect(await attemptsOf(world, intentId)).toHaveLength(1);
      const history = (await historyOf(world, intentId)).join("\n");
      expect(history).toContain(
        `the chain ended early: its worker ended inconclusive because constraint ${a.id} prohibits the only way on, and every later worker would meet the same rule (1 of 2 workers ran)`,
      );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a worker winding down for its goal that ends constraint_prohibited ends its chain too: no later worker is held for, and the history says why (ST3c fix 1, RV-T1: R5)", async () => {
    const world = newWorld();
    try {
      // A chain of two workers, its goal paused while worker 1 runs.
      const intentId = await seed(world, 1);
      const a = await write(world, A);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        inconclusiveReason: "constraint_prohibited",
        constraintId: a.id,
        handoffSummary: SUMMARY,
      });
      await release(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "completed_inconclusive",
      );
      // Concluded, not put back to open for worker 2 to take when the goal resumes.
      expect(done?.status).toBe("completed_inconclusive");
      expect(await attemptsOf(world, intentId)).toHaveLength(1);
      expect((await historyOf(world, intentId)).join("\n")).toContain(
        `the chain ended early: its worker ended inconclusive because constraint ${a.id} prohibits the only way on`,
      );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an inconclusive end for another reason still hands on to the next worker (ST3c, item 13)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        inconclusiveReason: "out_of_time",
        handoffSummary: SUMMARY,
      });
      await release(world, started.harnessSessionId);
      const rows = await until(
        () => attemptsOf(world, intentId),
        (each) => each.length === 2,
      );
      expect(rows).toHaveLength(2);
      await release(world, rows[1]?.harness_session_id ?? "");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an attempt that is not running here is told nothing, and the count says so", async () => {
    const world = newWorld();
    try {
      await seed(world, 0);
      const a = await write(world, A);
      expect(
        await tell(world, {
          ...a,
          notices: [
            { attemptId: "att-not-here", intentId: "int-x", what: "applies" },
          ],
        }),
      ).toBe(0);
    } finally {
      await world.runtime.dispose();
    }
  });

  test.each([
    [
      "reopened in its own session keeps its prompt's list and is told what changed with its first message",
      true,
    ],
    [
      "resumed in a fresh session gets the list as it stands now and no message",
      false,
    ],
  ] as const)(
    "a worker paused under one constraint, which is then retired and another approved, %s",
    async (_label, reopenable) => {
      const world = newWorld();
      try {
        world.fake.knobs.reopenable = reopenable;
        const intentId = await seed(world, 1);
        const a = await write(world, A);
        const paused = await pausedAttempt(world, intentId);
        await onStore(world, (store) => store.retireConstraint(TARGET, a.id));
        const b = await write(world, B);
        const resumed = await resumedOk(world, intentId, paused.attemptId);
        expect(resumed.harnessSessionId === paused.harnessSessionId).toBe(
          reopenable,
        );
        const changed = changedOf(world, resumed.harnessSessionId);
        if (reopenable) {
          // One message: the resume's own, then what changed, each in its own tag.
          expect(changed).toHaveLength(1);
          expect(changed[0]?.text).toContain('kind="worker-session-resume"');
          expect(changed[0]?.text).toContain(
            `Now applies to you:\nOn the whole target:\n- [${b.id} · policy] ${B}`,
          );
          expect(changed[0]?.text).toContain(
            `No longer applies to you:\n- [${a.id} · policy] ${A}`,
          );
          // Stamped with what its session's system prompt holds, not today's list.
          expect(await givenTo(world, resumed.attemptId, intentId)).toEqual([
            a.id,
          ]);
        } else {
          expect(changed).toHaveLength(0);
          const system = promptOf(world, resumed.harnessSessionId);
          expect(system).toContain(`- [${b.id} · policy] ${B}`);
          expect(system).not.toContain(a.id);
          expect(await givenTo(world, resumed.attemptId, intentId)).toEqual([
            b.id,
          ]);
        }
        const row = await onStore(world, (store) =>
          store.loadAttempt(resumed.attemptId, TARGET),
        );
        expect(row?.constraints_revision).toBe(b.revision);
        await release(world, resumed.harnessSessionId);
      } finally {
        await world.runtime.dispose();
      }
    },
  );
});

/* ── What it may do with a reached service (round contexts4) ─────────────────── */

describe("a worker is told what it may do with a service reached through a host, and when that changes (round contexts4)", () => {
  /** The whole of what a worker was given: its instructions, its task and its messages. */
  const givenTo = async (world: World, attemptId: string, sessionId: string) =>
    JSON.stringify([
      world.fake.session(sessionId).systemPrompt,
      await world.runtime.runPromise(
        Effect.flatMap(SessionTasks, (tasks) =>
          tasks.read(`attempt:${attemptId}`),
        ),
      ),
    ]);
  const changedOf = (world: World, sessionId: string) =>
    world.fake
      .session(sessionId)
      .prompts.filter((prompt) =>
        prompt.text.includes('kind="permissions-changed"'),
      );
  const start = (world: World, intentId: string) =>
    world.run(
      Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
    );
  const set = (
    world: World,
    contextId: string | null,
    option: ServiceOption | null,
  ) =>
    onStore(world, (store) =>
      store.setServicePermission(TARGET, {
        contextId,
        option,
        by: { by: "operator" },
      }),
    );
  const tell = (
    world: World,
    change: Parameters<RunSupervisor["Service"]["tellPermissionChange"]>[1],
  ) =>
    world.run(
      Effect.flatMap(RunSupervisor, (s) =>
        s.tellPermissionChange(TARGET, change),
      ),
    );
  /** The worker reaches a print room through a host, and records it. */
  const reach = (world: World, attemptId: string) =>
    onStore(world, (store) =>
      Effect.gen(function* () {
        const row = yield* store.loadAttempt(attemptId, TARGET);
        const recorded = yield* store.recordObservation(
          {
            _tag: "attempt",
            callerScope: `${TARGET}/${attemptId}`,
            targetId: TARGET,
            intentId: row?.intent_id ?? "",
            attemptId,
            harnessSessionId: row?.harness_session_id ?? "",
            workerId: row?.worker_id ?? "",
            attemptFence: row?.write_fence ?? 0,
          },
          multiCaseInput({
            operationId: `reach-${attemptId}`,
            assets: [
              {
                url: "http://shop.test/api/previews",
                method: "POST",
                relation: "tested",
              },
            ],
            connections: [
              {
                via: "POST shop.test:80/api/previews",
                kind: "internal_service",
                name: "print room",
                address: "http://127.0.0.1:4310",
                shows: "reached",
                resource: "GET /tags/{id}",
              },
            ],
          }),
        );
        return recorded.connections?.[0]?.context ?? "";
      }),
    );

  test("set while it runs: one preemptive message with what was set and the whole part as it now reads; the same one again is not told; a compaction says it again only while it differs from its task", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await start(world, intentId);
      const service = await reach(world, started.attemptId);
      expect(
        await givenTo(world, started.attemptId, started.harnessSessionId),
      ).not.toContain("What you reach only through an in-scope asset");

      const read = await set(world, service, "full_access");
      expect(read.attemptIds).toEqual([started.attemptId]);
      expect(await tell(world, read)).toBe(1);
      const [message] = changedOf(world, started.harnessSessionId);
      expect(message?.text).toContain(
        `The operator set:\n- ${service} "print room": full_access (set for it by the operator)`,
      );
      expect(message?.text).toContain(
        `full_access, for this service only:\n  - ${service} "print room"`,
      );
      expect(message?.text).toContain("report_only, for all of it");
      expect(message?.delivery).toMatchObject({
        _tag: "steer",
        urgency: "preemptive",
      });
      // Arriving twice, and an older change arriving after a newer one: neither is told.
      expect(await tell(world, read)).toBe(0);
      const out = await set(world, null, "excluded");
      expect(await tell(world, out)).toBe(1);
      expect(await tell(world, read)).toBe(0);
      expect(changedOf(world, started.harnessSessionId)).toHaveLength(2);

      await Bun.sleep(30);
      await compacted(world, started.harnessSessionId, "cmp-opt-1");
      const after = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (sent) => sent.length === 1,
      );
      expect(after[0]?.text).toContain(
        "One part of your task's scope block was changed since the task was written.",
      );
      expect(after[0]?.text).toContain("excluded, for all of it");

      // Back to what its task says: told, and nothing to say after the next compaction.
      await tell(world, await set(world, null, "report_only"));
      await tell(world, await set(world, service, null));
      expect(changedOf(world, started.harnessSessionId)).toHaveLength(4);
      await compacted(world, started.harnessSessionId, "cmp-opt-2");
      const later = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (sent) => sent.length === 2,
      );
      expect(later[1]?.text).not.toContain("scope block was changed");
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("set before it starts: its scope block says so and it is sent nothing, also when the change arrives late; set between its task and its start: told once", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const before = await set(world, null, "full_access");
      const park = Deferred.makeUnsafe<void>();
      world.fake.knobs.createParked = Deferred.makeUnsafe<void>();
      world.fake.knobs.parkCreate = park;
      const starting = start(world, intentId);
      await world.run(Deferred.await(world.fake.knobs.createParked));
      // Nobody runs yet, so the write names nobody the supervisor could tell.
      const between = await set(world, null, "excluded");
      await tell(world, between);
      await world.run(Deferred.succeed(park, undefined));
      const started = await starting;
      expect(
        await givenTo(world, started.attemptId, started.harnessSessionId),
      ).toContain("What you reach through an in-scope host counts as in scope");
      const told = await until(
        async () => changedOf(world, started.harnessSessionId),
        (sent) => sent.length > 0,
      );
      expect(
        told.map((prompt) => prompt.text.includes("excluded, for")),
      ).toEqual([true]);
      for (const late of [before, between])
        expect(
          await tell(world, { ...late, attemptIds: [started.attemptId] }),
        ).toBe(0);
      expect(changedOf(world, started.harnessSessionId)).toHaveLength(1);
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test.each([
    ["reopened in its own session", true],
    ["resumed in a fresh session", false],
  ] as const)(
    "a paused worker %s reads what holds then in its task, and is sent no message about it",
    async (_label, reopenable) => {
      const world = newWorld();
      try {
        world.fake.knobs.reopenable = reopenable;
        const intentId = await seed(world, 1);
        const paused = await pausedAttempt(world, intentId);
        const change = await set(world, null, "excluded");
        expect(change.attemptIds).toEqual([]);
        const resumed = await resumedOk(world, intentId, paused.attemptId);
        expect(
          await givenTo(world, resumed.attemptId, resumed.harnessSessionId),
        ).toContain("excluded, for all of it");
        await Bun.sleep(30);
        expect(changedOf(world, resumed.harnessSessionId)).toHaveLength(0);
      } finally {
        await world.runtime.dispose();
      }
    },
  );
});
