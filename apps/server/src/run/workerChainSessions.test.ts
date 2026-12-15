/**
 * The worker chain, driven through the real run supervisor and a real target store against
 * a scripted harness (see `workerChain.test.ts`): a worker's harness session: Resume
 * reopens the paused attempt's session, and a session that compacts.
 *
 * Split from `workerChain.test.ts` by what it tests (Follow-ups K); the shared world and
 * harness are in `workerChainTestKit.ts`.
 */
import { seedTestAgents, testWorker } from "../agent/testAgents";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect } from "effect";
import { type PromptDelivery } from "../harness/agentHarness";
import { intentViewsOf } from "../http/intentViews";
import { attemptReads, attemptWire } from "../mcp/attemptReads";
import { McpInvocation } from "../mcp/invocation";
import { HarnessResolver } from "../harness/resolver";
import { STUB_INSTANCE } from "../harness/stubHarness";
import { McpCredentials } from "../mcp/credentials";
import { type AttemptRow } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { attemptNarration } from "./attemptNarration";
import {
  RunSupervisor,
  resumedStoryOf,
  sessionHeldByAnother,
  sessionLineage,
  sessionResumable,
} from "./supervisor";
import { renderTranscript } from "./workerChain";
import { HAND_OFF_HEADING, TASK_UNCHANGED_LINE } from "@bit/prompts";
import {
  afterCompactionOf,
  announceEnd,
  askWindDown,
  attemptsOf,
  compacted,
  directories,
  endIt,
  eventsOf,
  historyOf,
  HOST,
  huntPath,
  input,
  intentOf,
  lastPrompt,
  narrate,
  newWorld,
  observe,
  onStore,
  pausedAttempt,
  pauseGoal,
  pendingPositive,
  release,
  removeTestDirectories,
  resumeAt,
  resumedOk,
  seed,
  splitKind,
  stillHeld,
  SUMMARY,
  TARGET,
  taskOf,
  until,
  type World,
} from "./workerChainTestKit";

afterEach(removeTestDirectories);

const intentViewOf = async (world: World, intentId: string) => {
  const views = await onStore(world, (store) =>
    Effect.flatMap(store.intent(intentId), (intent) =>
      intentViewsOf(store, intent === undefined ? [] : [intent]),
    ),
  );
  const view = views[0];
  if (view === undefined) throw new Error(`no intent ${intentId}`);
  return view;
};

/* ── A worker's session compacts (findings loop PC) ──────────────────────────── */

/** Saves the goal's two compaction settings. */
const compactionSettings = (
  world: World,
  compaction: { readonly resendState: boolean; readonly handOffAfter: number },
) =>
  onStore(world, (store) =>
    Effect.gen(function* () {
      const stored = yield* store.goalSettings("goal-1");
      yield* store.saveGoalSettings(
        "goal-1",
        { ...stored.settings, compaction },
        stored.version,
      );
    }),
  );

const compactionsOf = async (world: World, attemptId: string) =>
  (
    await onStore(world, (store) => store.compactionsOfAttempts([attemptId]))
  ).get(attemptId);

/** The harness says the session took that message: folded into the turn in flight. */
const took = (
  world: World,
  sessionId: string,
  prompt: { readonly delivery: PromptDelivery | undefined } | undefined,
) =>
  narrate(world, sessionId, {
    _tag: "taken",
    messageIds: [
      prompt?.delivery?._tag === "steer" ? prompt.delivery.messageId : "",
    ],
  });

const compactionViewOf = async (world: World, intentId: string) =>
  (
    await onStore(world, (store) =>
      Effect.flatMap(store.intent(intentId), (intent) =>
        intentViewsOf(store, intent === undefined ? [] : [intent]),
      ),
    )
  )[0]?.attemptList[0]?.compaction;

describe("Resume reopens the paused attempt's harness session (bug-forge C4)", () => {
  test("a Paused attempt resumed on the same worker and instance reopens its session in its folder: a new attempt, its own credential, the resume brief first", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 1);
      const paused = await pausedAttempt(world, intentId);
      const resumed = await resumedOk(world, intentId, paused.attemptId);
      // The same conversation, a new attempt.
      expect(resumed.attemptId).not.toBe(paused.attemptId);
      expect(resumed.harnessSessionId).toBe(paused.harnessSessionId);
      const [first, second] = await attemptsOf(world, intentId);
      expect(second?.continues_attempt_id).toBe(paused.attemptId);
      expect(second?.reopen_refused).toBeNull();
      expect(second?.harness_session_id).toBe(first?.harness_session_id);
      // Its folder is the paused attempt's, and the harness was opened there with `resume`.
      expect(second?.folder).toBe(first?.folder ?? "none");
      const fake = world.fake.session(paused.harnessSessionId);
      expect(fake.reopens.map((open) => open.directory)).toEqual([
        first?.folder ?? "none",
      ]);
      // Its first message is the resume brief for a resumed session, naming the new attempt.
      const opening = lastPrompt(world, paused.harnessSessionId);
      expect(splitKind(opening)).toBe("worker-session-resume");
      expect(opening).toContain(
        `This session now works as attempt ${resumed.attemptId}, after attempt ${paused.attemptId}.`,
      );
      expect(opening).toContain(
        `Until now you worked as attempt 1 (${paused.attemptId}); the operator paused this goal and you wound down`,
      );
      for (const point of [
        "The target may have changed while you were paused",
        "Re-read your task with bit_read_task",
        "Re-check any state you depend on",
        "may or may not have landed",
        "end with end_attempt",
      ])
        expect(opening).toContain(point);
      // Its task is the worker brief, read afresh — not the handoff from its own summary.
      const task = await taskOf(world, resumed.attemptId);
      expect(task).toContain("Can SAVE10 be redeemed twice?");
      expect(task).not.toContain("Wound down");
      // Its own credential: a second bearer, and the paused attempt's is refused.
      expect(world.fake.bearers).toHaveLength(2);
      expect(world.fake.bearers[1]).not.toBe(world.fake.bearers[0]);
      const grants = await world.run(
        Effect.flatMap(McpCredentials, (credentials) =>
          Effect.forEach(world.fake.bearers, (token) =>
            credentials.resolve(token),
          ),
        ),
      );
      expect(grants[0]).toBeUndefined();
      expect(grants[1]).toMatchObject({
        _tag: "attempt",
        attemptId: resumed.attemptId,
        harnessSessionId: paused.harnessSessionId,
      });
      // The views: "Continues attempt 1", "Resumed as attempt 2".
      const view = (await intentViewOf(world, intentId)).attemptList;
      expect(view[0]?.resumedAs).toEqual({
        attemptId: resumed.attemptId,
        number: 2,
      });
      expect(view[1]?.continuesAttempt).toEqual({
        attemptId: paused.attemptId,
        number: 1,
      });
      const rows = await attemptsOf(world, intentId);
      expect(
        attemptWire(rows[1]!, 2, [], rows).continues_attempt,
      ).toMatchObject({ attempt_id: paused.attemptId, number: 1 });
      await release(world, resumed.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("it is handed its intent's skills again, by the same names with the text the target holds now; one deleted meanwhile is skipped (findings loop F3)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 0);
      const skill = (name: string, body: string) => ({
        role: "worker" as const,
        folder: name,
        name,
        description: `When to open ${name}.`,
        body,
        fileText: body,
        problem: null,
        mark: null,
        loadedAt: 1,
      });
      const scanned = (skills: ReturnType<typeof skill>[]) =>
        onStore(world, (store) =>
          store.writeSkillScan(
            { targetId: TARGET, folder: "/defs", loadedAt: 1, gone: 0 },
            skills,
          ),
        );
      await scanned([
        skill("race-window", "Send both requests at once."),
        skill("idor-two-accounts", "Use two accounts."),
        skill("not-chosen", "Never handed to this intent."),
      ]);
      // The names chosen when the intent was created, in order.
      const database = new Database(huntPath(world));
      for (const [position, name] of [
        "race-window",
        "idor-two-accounts",
      ].entries())
        database
          .query(
            "INSERT INTO intent_skills (intent_id, position, skill_name) VALUES (?, ?, ?)",
          )
          .run(intentId, position, name);
      database.close();

      // Started by hand rather than through `pausedAttempt`: its task is read while it runs.
      const paused = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(paused.harnessSessionId);
      // bit's own worker skill first (encv D6): every worker holds it.
      expect(fake.skills[0]?.map((each) => each.name)).toEqual([
        "decode-encoded-value",
        "race-window",
        "idor-two-accounts",
      ]);
      expect(fake.skills[0]?.[1]?.text).toContain(
        "Send both requests at once.",
      );
      expect(await taskOf(world, paused.attemptId)).toContain(
        "Skills for this intent: race-window, idor-two-accounts. Open one when you are about to do what it describes.",
      );
      await pauseGoal(world);
      await askWindDown(world, paused.attemptId);
      await release(world, paused.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      await pauseGoal(world, false);

      // While it is paused the operator edits one skill and deletes the other; a scan
      // reads both changes.
      await scanned([
        skill("race-window", "Send both requests within 5 ms."),
        skill("not-chosen", "Never handed to this intent."),
      ]);
      const resumed = await resumedOk(world, intentId, paused.attemptId);
      expect(fake.reopens).toHaveLength(1);
      // The same names: the one still offered, with its text as it is now.
      expect(fake.skills[1]?.map((each) => each.name)).toEqual([
        "decode-encoded-value",
        "race-window",
      ]);
      expect(fake.skills[1]?.[1]?.text).toContain(
        "Send both requests within 5 ms.",
      );
      expect(fake.skills[1]?.[1]?.text).not.toContain("at once");
      // Its brief names only what it can still open.
      const task = await taskOf(world, resumed.attemptId);
      expect(task).toContain(
        "Skills for this intent: race-window. Open one when you are about to do what it describes.",
      );
      expect(task).not.toContain("idor-two-accounts");
      // The intent keeps both names: the deleted skill is skipped, not forgotten.
      expect((await intentOf(world, intentId))?.workerSkills).toEqual([
        "race-window",
        "idor-two-accounts",
      ]);
      await release(world, resumed.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("its tool calls write to the new attempt: an observation recorded through it is the new attempt's", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 0);
      const paused = await pausedAttempt(world, intentId);
      const resumed = await resumedOk(world, intentId, paused.attemptId);
      await observe(world, resumed.attemptId, "negative");
      const observations = await onStore(world, (store) =>
        store.observationsForIntent(intentId),
      );
      expect(
        observations.map((observation) => observation.provenance.attemptId),
      ).toEqual([resumed.attemptId]);
      await release(world, resumed.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("the model may change on the same instance: the reopened session runs on the worker's pill as it is now", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 0);
      const paused = await pausedAttempt(world, intentId);
      await onStore(world, (store) =>
        Effect.gen(function* () {
          const stored = yield* store.goalSettings("goal-1");
          yield* store.saveGoalSettings(
            "goal-1",
            {
              ...stored.settings,
              defaultWorker: {
                ...stored.settings.defaultWorker,
                pill: {
                  ...stored.settings.defaultWorker.pill,
                  model: "model-after-pause",
                },
              },
            },
            stored.version,
          );
        }),
      );
      const resumed = await resumedOk(world, intentId, paused.attemptId);
      expect(resumed.harnessSessionId).toBe(paused.harnessSessionId);
      const fake = world.fake.session(paused.harnessSessionId);
      expect(fake.reopens.map((open) => open.model)).toEqual([
        "model-after-pause",
      ]);
      expect((await attemptsOf(world, intentId))[1]?.model_id).toBe(
        "model-after-pause",
      );
      await release(world, resumed.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("another worker, another definition or another instance starts fresh from the handoff, as before — without a started-fresh note", async () => {
    for (const how of ["worker", "definition", "instance"] as const) {
      const world = newWorld();
      try {
        world.fake.knobs.reopenable = true;
        const intentId = await seed(world, 1);
        if (how === "definition")
          await onStore(world, (store) =>
            seedTestAgents(store, TARGET, [
              testWorker("worker-idor", "IDOR WORKER: swap every id."),
            ]),
          );
        const paused = await pausedAttempt(world, intentId);
        if (how === "instance") {
          // As if it had run on another instance of this server.
          const db = new Database(huntPath(world));
          db.run("UPDATE attempts SET harness_instance_id = ? WHERE id = ?", [
            "another-instance",
            paused.attemptId,
          ]);
          db.close();
        }
        const resumed = await resumedOk(
          world,
          intentId,
          paused.attemptId,
          how === "worker"
            ? { workerIndex: 1 }
            : how === "definition"
              ? { definitionId: "worker-idor" }
              : {},
        );
        expect(resumed.harnessSessionId).not.toBe(paused.harnessSessionId);
        const second = (await attemptsOf(world, intentId))[1];
        expect(second?.continues_attempt_id).toBeNull();
        expect(second?.reopen_refused).toBeNull();
        expect(world.fake.session(paused.harnessSessionId).reopens).toEqual([]);
        expect(splitKind(lastPrompt(world, resumed.harnessSessionId))).toBe(
          "worker-resume",
        );
        await release(world, resumed.harnessSessionId);
      } finally {
        await world.runtime.dispose();
      }
    }
  });

  test("a session the harness no longer holds, or holds in a folder that is not the attempt's, falls back to fresh from the summary and says why", async () => {
    for (const how of ["gone", "foreign"] as const) {
      const world = newWorld();
      try {
        world.fake.knobs.reopenable = true;
        const intentId = await seed(world, 0);
        const paused = await pausedAttempt(world, intentId);
        if (how === "gone")
          world.fake.knobs.forgotten.add(paused.harnessSessionId);
        else world.fake.knobs.reportDirectory = join(world.base, "elsewhere");
        const resumed = await resumedOk(world, intentId, paused.attemptId);
        expect(resumed.harnessSessionId).not.toBe(paused.harnessSessionId);
        const second = (await attemptsOf(world, intentId))[1];
        expect(second?.continues_attempt_id).toBeNull();
        expect(second?.reopen_refused).toContain(
          how === "gone"
            ? "its file is gone"
            : "which is not one of this target's own attempt folders",
        );
        // Fresh: its own folder, and the Resume after pause brief with the summary.
        expect(second?.folder).not.toBe(
          (await attemptsOf(world, intentId))[0]?.folder,
        );
        const brief = `${lastPrompt(world, resumed.harnessSessionId)}\n${await taskOf(world, resumed.attemptId)}`;
        expect(brief).toContain('kind="worker-resume"');
        expect(brief).toContain(`Wound down ${paused.harnessSessionId}`);
        const view = (await intentViewOf(world, intentId)).attemptList;
        expect(view[1]?.reopenRefused).toBe(second?.reopen_refused ?? "none");
        expect(view[0]?.resumedAs ?? null).toBeNull();
        const history = (await intentViewOf(world, intentId)).history.map(
          (line) => line.text,
        );
        expect(history.join("\n")).toContain(
          "in a fresh session: the paused session could not be reopened",
        );
        // A refusal in brackets loses its own full stop (n3): never ".)".
        expect(history.join("\n")).not.toContain(".)");
        if (second === undefined) throw new Error("no second attempt");
        const wire = attemptWire(second, 2, []);
        expect(wire.started_fresh).toContain("could not be reopened (");
        expect(wire.started_fresh).not.toContain(".)");
        await release(world, resumed.harnessSessionId);
      } finally {
        await world.runtime.dispose();
      }
    }
  });

  test("only an attempt cut off without a verdict is reopened: a Stop, a verdict, a failure or a finished turn starts fresh", async () => {
    for (const how of ["stop", "verdict", "failed", "succeeded"] as const) {
      const world = newWorld();
      try {
        world.fake.knobs.reopenable = true;
        const intentId = await seed(world, 0);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
        );
        const fake = world.fake.session(started.harnessSessionId);
        if (how === "stop") {
          await world.run(
            Effect.flatMap(RunSupervisor, (s) => s.stop(started.attemptId)),
          );
        } else if (how === "verdict") {
          // A verdict given while it wound down (C3): its result, never resumable.
          await pauseGoal(world);
          await askWindDown(world, started.attemptId);
          await endIt(world, started.attemptId, {
            verdict: "negative",
            handoffSummary: SUMMARY,
          });
          await release(world, started.harnessSessionId);
          await pauseGoal(world, false);
        } else {
          fake.outcome = how;
          await release(world, started.harnessSessionId);
        }
        await until(
          () => intentOf(world, intentId),
          (intent) => intent?.status !== "claimed",
        );
        // A one-worker chain's last outcome reopens nothing, whatever: reopen it to resume.
        const intent = await intentOf(world, intentId);
        if (intent?.status !== "open")
          await onStore(world, (store) => store.reopenIntent(HOST, intentId));
        const resumed = await resumeAt(world, intentId, started.attemptId);
        if (resumed._tag === "Success") {
          expect(resumed.success.harnessSessionId).not.toBe(
            started.harnessSessionId,
          );
          await release(world, resumed.success.harnessSessionId);
        }
        expect(fake.reopens).toEqual([]);
        for (const row of await attemptsOf(world, intentId))
          expect(row.continues_attempt_id).toBeNull();
      } finally {
        await world.runtime.dispose();
      }
    }
  });

  test("a server stop cuts a running attempt off: after the restart, Resume reopens its session", async () => {
    const base = mkdtempSync(join(tmpdir(), "bit-chain-"));
    directories.push(base);
    const first = newWorld(base);
    const intentId = await seed(first, 0);
    const started = await first.run(
      Effect.flatMap(RunSupervisor, (s) => s.start(input(first, intentId))),
    );
    const folder = (await attemptsOf(first, intentId))[0]?.folder ?? "none";
    await first.runtime.dispose();
    const second = newWorld(base);
    try {
      // The harness's own store outlives the server: the session is still there.
      second.fake.knobs.reopenable = true;
      second.fake.session(started.harnessSessionId).directory = folder;
      await second.run(
        Effect.flatMap(RunSupervisor, (s) =>
          s.resumeChains([
            {
              targetId: TARGET,
              workspace: second.workspace,
              title: "bit: shop",
            },
          ]),
        ),
      );
      const row = (await attemptsOf(second, intentId))[0];
      expect(row?.status).toBe("interrupted");
      expect((await intentOf(second, intentId))?.status).toBe("open");
      const resumed = await resumedOk(second, intentId, started.attemptId);
      expect(resumed.harnessSessionId).toBe(started.harnessSessionId);
      const opening = lastPrompt(second, started.harnessSessionId);
      expect(opening).toContain(
        "bit's server stopped while you worked, and has started again",
      );
      await release(second, resumed.harnessSessionId);
    } finally {
      await second.runtime.dispose();
    }
  });

  test("a resumed attempt Paused again is reopened again: one session, three attempts, each with its own part of it", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 0);
      const a = await pausedAttempt(world, intentId);
      const b = await resumedOk(world, intentId, a.attemptId);
      await pauseGoal(world);
      await askWindDown(world, b.attemptId);
      await release(world, b.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      await pauseGoal(world, false);
      const c = await resumedOk(world, intentId, b.attemptId);
      expect(new Set([a, b, c].map((run) => run.harnessSessionId)).size).toBe(
        1,
      );
      const rows = await attemptsOf(world, intentId);
      expect(rows.map((row) => row.continues_attempt_id)).toEqual([
        null,
        a.attemptId,
        b.attemptId,
      ]);
      // Each attempt's page shows its own part of the one conversation.
      const resolver = HarnessResolver.fromEntries([
        { instance: STUB_INSTANCE, harness: world.fake.harness },
      ]);
      const part = async (attemptId: string, continues: boolean) =>
        (
          await Effect.runPromise(
            attemptNarration({
              resolver,
              attemptId,
              harnessSessionId: a.harnessSessionId,
              harnessInstanceId: STUB_INSTANCE.instanceId,
              running: false,
              continues,
            }),
          )
        ).items
          .map((item) => item.body)
          .join("\n");
      const partA = await part(a.attemptId, false);
      const partB = await part(b.attemptId, true);
      const partC = await part(c.attemptId, true);
      expect(partA).toContain("I tried what I could.");
      expect(partA).toContain(`Wound down ${a.harnessSessionId}`);
      expect(partA).not.toContain("This session now works as attempt");
      expect(partB).toContain(
        `This session now works as attempt ${b.attemptId}, after attempt ${a.attemptId}.`,
      );
      expect(partB).not.toContain(c.attemptId);
      expect(partB).not.toContain("I tried what I could.");
      expect(partC).toContain(
        `This session now works as attempt ${c.attemptId}, after attempt ${b.attemptId}.`,
      );
      expect(partC).not.toContain(`works as attempt ${b.attemptId}`);
      // read_attempt on the third says which attempt it continues.
      expect(
        attemptWire(rows[2]!, 3, [], rows).continues_attempt?.note,
      ).toContain("continues attempt 2 in the same harness session");
      await release(world, c.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  /** read_attempt as the goal agent of goal-1 asks it (C4 fix 1, L1). */
  const readAttempt = (world: World, attemptId: string) =>
    world.run(
      Effect.flatMap(TargetStores, (stores) =>
        attemptReads(
          stores,
          HarnessResolver.fromEntries([
            { instance: STUB_INSTANCE, harness: world.fake.harness },
          ]),
        )
          .read_attempt({ attempt_id: attemptId })
          .pipe(
            Effect.provideService(McpInvocation, {
              _tag: "goal",
              callerScope: `${TARGET}/goal/goal-1`,
              targetId: TARGET,
              goalId: "goal-1",
              goalSessionId: "gs_1",
            }),
          ),
      ),
    );

  test("read_attempt and the chain's own reads of a reopened attempt hold only its own part (C4 fix 1, L1)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 1);
      const a = await pausedAttempt(world, intentId);
      world.fake.session(a.harnessSessionId).toolCalls.push("GET /only-in-a");
      const b = await resumedOk(world, intentId, a.attemptId);
      await pauseGoal(world);
      await askWindDown(world, b.attemptId);
      await release(world, b.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      await pauseGoal(world, false);
      // read_attempt, as the planner and the goal agent read it.
      world.fake.wholeReads.length = 0;
      const readB = await readAttempt(world, b.attemptId);
      // The whole session, so a compaction cannot drop where its part begins (M1).
      expect(world.fake.wholeReads).toEqual([true]);
      expect(readB.transcript).toContain(`Wound down ${a.harnessSessionId}`);
      expect(readB.transcript).not.toContain("I tried what I could.");
      expect(readB.transcript).not.toContain("/only-in-a");
      expect(readB.transcript_note).toBeNull();
      const readA = await readAttempt(world, a.attemptId);
      expect(readA.transcript).toContain("I tried what I could.");
      expect(readA.transcript).toContain("/only-in-a");
      // The chain's own read: the next worker's handoff from B names B's last requests —
      // none — never A's.
      world.fake.wholeReads.length = 0;
      const c = await resumedOk(world, intentId, b.attemptId, {
        workerIndex: 1,
      });
      expect(world.fake.wholeReads.length).toBeGreaterThan(0);
      expect(world.fake.wholeReads.every(Boolean)).toBe(true);
      expect(c.harnessSessionId).not.toBe(a.harnessSessionId);
      const handoff = await taskOf(world, c.attemptId);
      expect(handoff).toContain("none read from its transcript");
      expect(handoff).not.toContain("/only-in-a");
      await release(world, c.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("read_attempt on a read a compaction cut splits by the rows' times and says what is partial or gone (bug-forge E, C4 review 2 L3)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 1);
      const a = await pausedAttempt(world, intentId);
      const b = await resumedOk(world, intentId, a.attemptId);
      // Compacted while B runs; the whole read fails, so the read opens at the summary.
      world.fake.session(a.harnessSessionId).cutAt = Date.now();
      const readB = await readAttempt(world, b.attemptId);
      expect(readB.transcript).toContain("AFTER-THE-COMPACTION");
      expect(readB.transcript.split("\n")[0]).toContain(
        "[harness compacted the conversation;",
      );
      expect(readB.transcript_note).toContain(
        "history before its last compaction could not be read",
      );
      const readA = await readAttempt(world, a.attemptId);
      expect(readA.transcript).toBe("");
      expect(readA.transcript_note).toContain(
        "the harness compacted the session after its part",
      );
      world.fake.session(a.harnessSessionId).cutAt = undefined;
      await release(world, b.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a reopened attempt that fails takes its failure line from its own part, never the earlier attempt's error (C4 fix 1, L1)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 0);
      const a = await pausedAttempt(world, intentId);
      const fake = world.fake.session(a.harnessSessionId);
      fake.firstError = "A-ONLY: the provider refused the first turn";
      const b = await resumedOk(world, intentId, a.attemptId);
      fake.outcome = "failed";
      await release(world, b.harnessSessionId);
      await until(
        async () => (await attemptsOf(world, intentId))[1],
        (row) => row?.status === "failed",
      );
      const row = (await attemptsOf(world, intentId))[1];
      expect(row?.failure ?? "").not.toContain("A-ONLY");
      expect(row?.failure ?? "").toContain(
        "the harness reported the attempt failed",
      );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a cut-off attempt's session is ended before its intent is open to a Resume: a reopen never meets its old process still ending (C4 fix 1, L1)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const endPark = Deferred.makeUnsafe<void>();
      world.fake.knobs.parkEnd = endPark;
      // The harness says the turn was interrupted: cut off, resumable.
      world.fake.session(started.harnessSessionId).outcome = "interrupted";
      await release(world, started.harnessSessionId);
      await Effect.runPromise(Deferred.await(world.fake.knobs.endParked));
      // Its session is still being ended: the intent is not open, so no Resume gets in.
      expect((await intentOf(world, intentId))?.status).toBe("claimed");
      const early = await resumeAt(world, intentId, started.attemptId);
      expect(early._tag === "Failure" ? early.failure.reason : "none").toBe(
        "intent_not_open",
      );
      await Effect.runPromise(Deferred.succeed(endPark, undefined));
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      expect(world.fake.ended).toContain(started.harnessSessionId);
      const resumed = await resumedOk(world, intentId, started.attemptId);
      expect(resumed.harnessSessionId).toBe(started.harnessSessionId);
      await release(world, resumed.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a later start refused before it ran does not hold the session: the paused attempt is still reopened (C4 fix 1, L1)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 0);
      const a = await pausedAttempt(world, intentId);
      // The reopen's start is refused after its row is written: it never ran.
      world.fake.knobs.failRegister = true;
      const refused = await resumeAt(world, intentId, a.attemptId);
      expect(refused._tag).toBe("Failure");
      world.fake.knobs.failRegister = false;
      const rows = await attemptsOf(world, intentId);
      expect(rows[1]?.harness_session_id).toBe(a.harnessSessionId);
      expect(rows[1]?.start_refusal).not.toBeNull();
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      const resumed = await resumedOk(world, intentId, a.attemptId);
      expect(resumed.harnessSessionId).toBe(a.harnessSessionId);
      expect((await attemptsOf(world, intentId))[2]?.continues_attempt_id).toBe(
        a.attemptId,
      );
      await release(world, resumed.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("what a reopened session is told of how it was cut off: an uncertain attempt the supervisor watched end lost only its own session, one a restart found is bit's server stopping; a parked attempt has its own two stories (bug-forge C4; F6c fix 1, n1)", () => {
    const row = {
      status: "uncertain",
      wind_down_at: null,
      force_stopped_at: null,
      parked_at: null,
    } as unknown as AttemptRow;
    // Who settled it says why nobody learned its end.
    expect(resumedStoryOf(row, "supervisor")).toBe("session_lost");
    expect(resumedStoryOf(row, "recovery")).toBe("outcome_unknown");
    expect(resumedStoryOf(row)).toBe("outcome_unknown");
    const parked = { ...row, parked_at: 5 };
    expect(resumedStoryOf(parked, "supervisor")).toBe("parked_session_lost");
    expect(resumedStoryOf(parked, "recovery")).toBe("outcome_unknown");
    // A turn that ended to wait, and one the server's stop cut off.
    expect(
      resumedStoryOf({ ...parked, status: "succeeded" }, "supervisor"),
    ).toBe("parked");
    expect(
      resumedStoryOf({ ...parked, status: "interrupted" }, "supervisor"),
    ).toBe("server_stopped");
    expect(resumedStoryOf({ ...row, status: "interrupted" })).toBe(
      "server_stopped",
    );
  });

  test("only a run that started and was cut off without a verdict or a stop is resumable", () => {
    const row = {
      status: "interrupted",
      end_verdict: null,
      stopped_at: null,
      start_refusal: null,
      harness_session_id: "ses_1",
    } as unknown as AttemptRow;
    expect(sessionResumable(row)).toBe(true);
    expect(sessionResumable({ ...row, status: "uncertain" })).toBe(true);
    // A start that never ran: its row was written, its session never had a turn.
    expect(
      sessionResumable({ ...row, start_refusal: "stopped while it started" }),
    ).toBe(false);
    expect(sessionResumable({ ...row, end_verdict: "negative" })).toBe(false);
    expect(sessionResumable({ ...row, stopped_at: 1 })).toBe(false);
    expect(sessionResumable({ ...row, status: "failed" })).toBe(false);
    expect(sessionResumable({ ...row, status: "succeeded" })).toBe(false);
    expect(sessionResumable({ ...row, harness_session_id: null })).toBe(false);
  });

  test("a session another attempt holds — by a ref or a run — is never ended for the paused one", () => {
    const own = { attemptId: "att_a", sessionId: "ses_1" };
    const other = { attemptId: "att_b", sessionId: "ses_1" };
    expect(sessionHeldByAnother("att_a", "ses_1", [other], [])).toBe(true);
    expect(sessionHeldByAnother("att_a", "ses_1", [], [other])).toBe(true);
    expect(sessionHeldByAnother("att_a", "ses_1", [own], [own])).toBe(false);
    expect(
      sessionHeldByAnother(
        "att_a",
        "ses_1",
        [{ attemptId: "att_b", sessionId: "ses_2" }],
        [],
      ),
    ).toBe(false);
  });

  test("a reopened attempt whose message never reached the session is never named to the worker: the next resume names the last attempt that had a turn there (bug-forge C4 fix 1, L2)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 0);
      const windDown = async (attemptId: string, sessionId: string) => {
        await pauseGoal(world);
        await askWindDown(world, attemptId);
        await release(world, sessionId);
        await until(
          () => intentOf(world, intentId),
          (intent) => intent?.status === "open",
        );
        await pauseGoal(world, false);
      };
      const a = await pausedAttempt(world, intentId);
      const b = await resumedOk(world, intentId, a.attemptId);
      await windDown(b.attemptId, b.harnessSessionId);
      const c = await resumedOk(world, intentId, b.attemptId);
      await windDown(c.attemptId, c.harnessSessionId);
      /*
       * A crash between C's row and its session (live: SIGKILL 185 ms after the row): its
       * message never reached the conversation, and the startup sweep settled it uncertain.
       */
      const fake = world.fake.session(a.harnessSessionId);
      const cMark = fake.prompts.findIndex((prompt) =>
        prompt.text.includes(
          `This session now works as attempt ${c.attemptId}, after attempt ${b.attemptId}.`,
        ),
      );
      expect(cMark).toBeGreaterThan(0);
      fake.prompts.splice(cMark);
      const db = new Database(huntPath(world));
      db.run(
        "UPDATE attempts SET status = 'uncertain', wind_down_at = NULL, wind_down_end = NULL, force_stopped_at = NULL WHERE id = ?",
        [c.attemptId],
      );
      db.close();
      const d = await resumedOk(world, intentId, c.attemptId);
      expect(d.harnessSessionId).toBe(a.harnessSessionId);
      const opening = lastPrompt(world, a.harnessSessionId);
      expect(opening).toContain(
        `This session now works as attempt ${d.attemptId}, after attempt ${b.attemptId}.`,
      );
      // B is the last attempt the worker was: its number, id and story, never C's.
      expect(opening).toContain(
        `Until now you worked as attempt 2 (${b.attemptId}); the operator paused this goal and you wound down`,
      );
      expect(opening).not.toContain(c.attemptId);
      expect(opening).not.toContain(
        "without learning how your last turn ended",
      );
      // The row still says which attempt it reopened: C's, whose session it is.
      expect((await attemptsOf(world, intentId))[3]?.continues_attempt_id).toBe(
        c.attemptId,
      );
      await release(world, d.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a lineage runs back through each reopen to the attempt that opened the session, numbered among the intent's attempts", () => {
    const row = (id: string, continues: string | null) =>
      ({ id, continues_attempt_id: continues }) as AttemptRow;
    const attempts = [
      row("att_a", null),
      row("att_x", null),
      row("att_b", "att_a"),
      row("att_c", "att_b"),
    ];
    expect(
      sessionLineage(attempts[3]!, attempts).map(
        (each) => `${each.row.id}#${String(each.number)}`,
      ),
    ).toEqual(["att_c#4", "att_b#3", "att_a#1"]);
    expect(
      sessionLineage(attempts[0]!, attempts).map((each) => each.row.id),
    ).toEqual(["att_a"]);
  });

  test("once a later attempt reopened a session, resuming the earlier attempt again starts fresh: the session is the later one's", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 0);
      const a = await pausedAttempt(world, intentId);
      const b = await resumedOk(world, intentId, a.attemptId);
      await pauseGoal(world);
      await askWindDown(world, b.attemptId);
      await release(world, b.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      await pauseGoal(world, false);
      // Resumed from the first attempt, not the latest: never its session again.
      const c = await resumedOk(world, intentId, a.attemptId);
      expect(c.harnessSessionId).not.toBe(a.harnessSessionId);
      expect(
        (await attemptsOf(world, intentId))[2]?.continues_attempt_id,
      ).toBeNull();
      expect(world.fake.session(a.harnessSessionId).reopens).toHaveLength(1);
      await release(world, c.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("two Resumes racing: one reopens the session, the other is refused, and only one attempt runs on it", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 0);
      const paused = await pausedAttempt(world, intentId);
      const [one, two] = await Promise.all([
        resumeAt(world, intentId, paused.attemptId),
        resumeAt(world, intentId, paused.attemptId),
      ]);
      const won = [one, two].filter((result) => result._tag === "Success");
      expect(won).toHaveLength(1);
      const lost = [one, two].find((result) => result._tag === "Failure");
      expect(lost?._tag === "Failure" ? lost.failure.reason : "none").toBe(
        "intent_not_open",
      );
      const running = (await attemptsOf(world, intentId)).filter(
        (row) => row.status === "running",
      );
      expect(running).toHaveLength(1);
      expect(world.fake.session(paused.harnessSessionId).reopens).toHaveLength(
        1,
      );
      await release(world, paused.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a reopen counts toward Run at most: refused while the target is full, and starts once there is room", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 0);
      const other = await seed(world, 0, "goal-2");
      const paused = await pausedAttempt(world, intentId);
      const busy = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, other))),
      );
      const refused = await resumeAt(world, intentId, paused.attemptId);
      expect(refused._tag === "Failure" ? refused.failure.reason : "none").toBe(
        "target_at_capacity",
      );
      // Refused before anything was opened: the session is still the paused attempt's.
      expect(world.fake.session(paused.harnessSessionId).reopens).toEqual([]);
      expect((await intentOf(world, intentId))?.status).toBe("open");
      await observe(world, busy.attemptId, "negative");
      await endIt(world, busy.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      await release(world, busy.harnessSessionId);
      await until(
        () => stillHeld(world, busy.attemptId),
        (still) => !still,
      );
      const resumed = await resumedOk(world, intentId, paused.attemptId);
      expect(resumed.harnessSessionId).toBe(paused.harnessSessionId);
      await release(world, resumed.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a grace left from the paused attempt's end never reaches the reopened session (C3 review 3, L1)", async () => {
    const world = newWorld(undefined, undefined, "1500 millis");
    try {
      world.fake.knobs.reopenable = true;
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      // It answers the wind-down with end_attempt and no verdict: Paused. Its grace starts.
      await endIt(world, started.attemptId, {
        verdict: null,
        handoffSummary: SUMMARY,
      });
      await announceEnd(world, started.attemptId);
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      await pauseGoal(world, false);
      const fake = world.fake.session(started.harnessSessionId);
      const before = fake.interrupts.length;
      const resumed = await resumedOk(world, intentId, started.attemptId);
      expect(resumed.harnessSessionId).toBe(started.harnessSessionId);
      // Well past the paused attempt's grace: nothing interrupted the reopened turn.
      await Bun.sleep(1_800);
      expect(fake.interrupts).toHaveLength(before);
      expect((await attemptsOf(world, intentId))[1]?.status).toBe("running");
      await release(world, resumed.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });
});

describe("a worker's session compacts (findings loop PC)", () => {
  test("one record and one message per compaction: the question word for word, how the attempt ends and its number; the same compaction seen again sends nothing", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      // Stamped at its start from the goal's settings: on, and five.
      const row = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(row?.compaction_resend).toBe(1);
      expect(row?.compaction_handoff_after).toBe(5);
      await Bun.sleep(30);
      await compacted(world, started.harnessSessionId, "cmp-1");
      const first = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (sent) => sent.length === 1,
      );
      const message = first[0]?.text ?? "";
      // bit's own first line, outside the file's text.
      expect(message).toContain(
        "bit: your harness compacted this conversation (compaction 1 of this attempt).",
      );
      expect(message).toContain(
        `YOUR INTENT (${intentId}), which you are working as attempt ${started.attemptId}. Its question, word for word:`,
      );
      expect(message).toContain("Can SAVE10 be redeemed twice?");
      expect(message).toContain("end_attempt");
      expect(message).not.toContain(HAND_OFF_HEADING);
      // Into the turn in flight at its next step: a queued message would wait for the whole
      // attempt, a Send now would cut it (measured live on Claude Code).
      expect(first[0]?.delivery).toMatchObject({
        _tag: "steer",
        urgency: "next_step",
      });
      expect(await compactionsOf(world, started.attemptId)).toMatchObject({
        count: 1,
      });

      // The same compaction again — a resumed stream, a replay: no record, no message.
      await compacted(world, started.harnessSessionId, "cmp-1");
      await Bun.sleep(150);
      expect(afterCompactionOf(world, started.harnessSessionId)).toHaveLength(
        1,
      );
      expect((await compactionsOf(world, started.attemptId))?.count).toBe(1);

      // The next one is its own: a second record, a second message, numbered.
      await compacted(world, started.harnessSessionId, "cmp-2");
      const second = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (sent) => sent.length === 2,
      );
      expect(second[1]?.text).toContain("(compaction 2 of this attempt)");
      // Two deliveries, two ids: a harness drops neither as a repeat of the other.
      expect(
        (first[0]?.delivery as { messageId?: string } | undefined)?.messageId,
      ).not.toBe(
        (second[1]?.delivery as { messageId?: string } | undefined)?.messageId,
      );

      // The attempt's page and read_attempt say what happened and under which settings.
      const views = await onStore(world, (store) =>
        Effect.flatMap(store.intent(intentId), (intent) =>
          intentViewsOf(store, intent === undefined ? [] : [intent]),
        ),
      );
      expect(views[0]?.attemptList[0]?.compaction).toEqual({
        count: 2,
        resendState: true,
        handOffAfter: 5,
        handOffAskedAt: null,
      });
      const rows = await attemptsOf(world, intentId);
      expect(
        attemptWire(
          rows[0]!,
          1,
          [],
          rows,
          [],
          "exploration",
          await compactionsOf(world, started.attemptId),
        ).compaction,
      ).toEqual({ count: 2, state_resent: true, hand_off_after: 5 });
      // bit's message is named, never quoted, to the next reader of the transcript.
      expect(
        renderTranscript([{ type: "user", text: message, parts: [] } as never]),
      ).toContain(
        "[bit sent: that worker's intent and state again, after its harness compacted the conversation]",
      );
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Re-send state off: no message, and the compaction is still counted", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await compactionSettings(world, { resendState: false, handOffAfter: 5 });
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await Bun.sleep(30);
      await compacted(world, started.harnessSessionId, "cmp-1");
      await until(
        () => compactionsOf(world, started.attemptId),
        (found) => found?.count === 1,
      );
      await Bun.sleep(150);
      expect(afterCompactionOf(world, started.harnessSessionId)).toHaveLength(
        0,
      );
      const views = await onStore(world, (store) =>
        Effect.flatMap(store.intent(intentId), (intent) =>
          intentViewsOf(store, intent === undefined ? [] : [intent]),
        ),
      );
      expect(views[0]?.attemptList[0]?.compaction).toMatchObject({
        count: 1,
        resendState: false,
      });
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an attempt keeps the settings it started with: flipping the goal's toggle mid-attempt changes nothing for it", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await compactionSettings(world, { resendState: false, handOffAfter: 1 });
      await Bun.sleep(30);
      await compacted(world, started.harnessSessionId, "cmp-1");
      const sent = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (prompts) => prompts.length === 1,
      );
      // Still re-sent, and no hand-off at one: it started under on and five.
      expect(sent[0]?.text).toContain("Can SAVE10 be redeemed twice?");
      expect(sent[0]?.text).not.toContain(HAND_OFF_HEADING);
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Hand off after 1 with re-sending off: the request to hand off is the only thing sent", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await compactionSettings(world, { resendState: false, handOffAfter: 1 });
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await Bun.sleep(30);
      await compacted(world, started.harnessSessionId, "cmp-1");
      const sent = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (prompts) => prompts.length === 1,
      );
      const message = sent[0]?.text ?? "";
      expect(message).toContain(HAND_OFF_HEADING);
      expect(message).toContain('inconclusive_reason "out_of_time"');
      expect(message).toContain("handoff_summary");
      // None of the state: not the question, not the intent's heading.
      expect(message).not.toContain("Can SAVE10 be redeemed twice?");
      expect(message).not.toContain("YOUR INTENT");
      const views = await onStore(world, (store) =>
        Effect.flatMap(store.intent(intentId), (intent) =>
          intentViewsOf(store, intent === undefined ? [] : [intent]),
        ),
      );
      const shown = views[0]?.attemptList[0]?.compaction;
      expect(shown).toMatchObject({
        count: 1,
        resendState: false,
        handOffAfter: 1,
      });
      // Sent, and not taken yet: nothing says it was asked (PC fix 1, n1). The count
      // reaching the number is not the request reaching the session.
      expect(shown?.handOffAskedAt).toBeNull();
      const rows = await attemptsOf(world, intentId);
      const wire = async () =>
        attemptWire(
          rows[0]!,
          1,
          [],
          rows,
          [],
          "exploration",
          await compactionsOf(world, started.attemptId),
        ).compaction;
      expect(await wire()).toEqual({
        count: 1,
        state_resent: false,
        hand_off_after: 1,
      });
      // The message fills the session's one after-compaction slot (PC-2).
      expect(sent[0]?.delivery).toMatchObject({
        _tag: "steer",
        urgency: "next_step",
        slot: "after-compaction",
      });
      // Its session takes it: asked, at that compaction's time.
      await took(world, started.harnessSessionId, sent[0]);
      const asked = await until(
        () => compactionViewOf(world, intentId),
        (view) => view?.handOffAskedAt != null,
      );
      const at = (await compactionsOf(world, started.attemptId))?.at[0];
      expect(asked?.handOffAskedAt).toBe(at ?? -1);
      expect((await wire()).hand_off_asked_at).toBe(
        new Date(at ?? 0).toISOString(),
      );
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("the message after the Nth compaction asks for the hand-off; one still running at its next compaction is wound down, and its answer hands on to the next worker", async () => {
    const world = newWorld();
    try {
      // Two workers: the wound-down worker 1 hands over to worker 2.
      const intentId = await seed(world, 1);
      await compactionSettings(world, { resendState: true, handOffAfter: 1 });
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await Bun.sleep(30);
      await compacted(world, started.harnessSessionId, "cmp-1");
      const asked = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (prompts) => prompts.length === 1,
      );
      // State and the request, in one message.
      expect(asked[0]?.text).toContain("Can SAVE10 be redeemed twice?");
      expect(asked[0]?.text).toContain(HAND_OFF_HEADING);
      // Its session takes the request.
      await took(world, started.harnessSessionId, asked[0]);
      await until(
        () => compactionViewOf(world, intentId),
        (view) => view?.handOffAskedAt != null,
      );

      // It carries on, and compacts again: the existing wind-down path, for its compactions.
      await compacted(world, started.harnessSessionId, "cmp-2");
      const request = await until(
        async () =>
          world.fake
            .session(started.harnessSessionId)
            .prompts.find((prompt) =>
              prompt.text.includes('kind="wind-down-request"'),
            ),
        (prompt) => prompt !== undefined,
      );
      expect(request?.text).toContain("has compacted again");
      expect(request?.delivery).toMatchObject({
        _tag: "steer",
        urgency: "preemptive",
      });
      // No second after-compaction message: the wind-down request is what it gets.
      expect(afterCompactionOf(world, started.harnessSessionId)).toHaveLength(
        1,
      );
      const winding = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(winding?.wind_down_why).toBe("compactions");
      // A third compaction while it winds down asks nothing more.
      await compacted(world, started.harnessSessionId, "cmp-3");
      await Bun.sleep(150);
      expect(
        world.fake
          .session(started.harnessSessionId)
          .prompts.filter((prompt) =>
            prompt.text.includes('kind="wind-down-request"'),
          ),
      ).toHaveLength(1);

      // The worker answers and its turn ends: worker 2 starts, from that answer.
      await release(world, started.harnessSessionId);
      const rows = await until(
        () => attemptsOf(world, intentId),
        (found) => found.length === 2,
      );
      expect(rows[0]?.status).toBe("interrupted");
      expect(rows[0]?.handoff_state).toBe("stored");
      expect(rows[0]?.handoff_summary).toBe(
        `Wound down ${started.harnessSessionId}: recorded obs-1; next, try GET /b.`,
      );
      expect(rows[1]?.chain_index).toBe(1);
      // A fresh session, not the one that was too long.
      expect(rows[1]?.harness_session_id).not.toBe(started.harnessSessionId);
      expect(rows[1]?.continues_attempt_id).toBeNull();
      const brief = await until(
        () => world.briefing(rows[1]!.id, rows[1]!.harness_session_id ?? ""),
        (text) => text.includes("Wound down"),
      );
      expect(brief).toContain(
        "when bit ended it after its session had compacted too often",
      );
      const events = await eventsOf(world, intentId);
      expect(
        events.find(
          (event) =>
            event.kind === "intent.handoff" &&
            (event.payload as { from?: string }).from === "compactions",
        )?.payload,
      ).toMatchObject({
        attemptId: started.attemptId,
        state: "stored",
        forceStopped: false,
      });
      // Not a paused-stop: nothing holds the intent in place for a Resume.
      expect(events.map((event) => event.kind)).not.toContain(
        "intent.chain.wound_down",
      );
      expect(await historyOf(world, intentId)).toContain(
        "Worker 1 wound down: its session had compacted again after bit asked it to hand off. Its answer is its handoff summary; the next worker continues from it in a fresh session.",
      );
      const views = await onStore(world, (store) =>
        Effect.flatMap(store.intent(intentId), (intent) =>
          intentViewsOf(store, intent === undefined ? [] : [intent]),
        ),
      );
      expect(views[0]?.attemptList[0]?.windDown?.why).toBe("compactions");
      // read_attempt and read_graph name who ended it and why (PC fix 1, PC-4): bit, for
      // its compactions — where an operator's or a planner's stop names its reason.
      const ended = attemptWire(rows[0]!, 1, [], rows);
      expect(ended.stopped_by).toBe("bit");
      expect(ended.stop_reason).toBe("compactions");
      expect(ended.stopped_by_operator).toBe(false);
      // The next worker, which nobody stopped, names neither.
      const next = attemptWire(rows[1]!, 2, [], rows);
      expect(next.stopped_by).toBeNull();
      expect(next.stop_reason).toBeNull();
      await release(world, rows[1]!.harness_session_id ?? "");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a hand-off request its session never took is asked again at the next compaction, never answered with a wind-down; the wind-down comes only after one was taken (PC fix 1, PC-2 and n1)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      await compactionSettings(world, { resendState: true, handOffAfter: 1 });
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await Bun.sleep(30);
      const windDowns = () =>
        world.fake
          .session(started.harnessSessionId)
          .prompts.filter((prompt) =>
            prompt.text.includes('kind="wind-down-request"'),
          );
      // Compactions close together: the first request still waits in the harness's queue
      // (Pi hands a session one steer per step) when the second compaction comes.
      await compacted(world, started.harnessSessionId, "cmp-1");
      await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (prompts) => prompts.length === 1,
      );
      await compacted(world, started.harnessSessionId, "cmp-2");
      const again = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (prompts) => prompts.length === 2,
      );
      // The request again, built for this compaction, into the same slot — so the driver
      // puts it in the first one's place.
      expect(again[1]?.text).toContain(HAND_OFF_HEADING);
      expect(again[1]?.text).toContain("(compaction 2 of this attempt)");
      // It names the goal's number, not this compaction's, as the one it hands off after.
      expect(again[1]?.text).toContain(
        "This was compaction 2 of this attempt, and its goal hands an attempt off after 1:",
      );
      expect(again.map((prompt) => prompt.delivery)).toMatchObject([
        { _tag: "steer", slot: "after-compaction" },
        { _tag: "steer", slot: "after-compaction" },
      ]);
      await Bun.sleep(150);
      expect(windDowns()).toHaveLength(0);
      expect(
        (
          await onStore(world, (store) =>
            store.loadAttempt(started.attemptId, TARGET),
          )
        )?.wind_down_at,
      ).toBeNull();
      // Two compactions past the number and still not asked: neither request was taken.
      expect(await compactionViewOf(world, intentId)).toMatchObject({
        count: 2,
        handOffAskedAt: null,
      });
      // Each compaction owes the request while its session has taken none.
      expect((await compactionsOf(world, started.attemptId))?.owed).toEqual([
        true,
        true,
      ]);
      // The session takes the second (the first was replaced, and is never reported).
      await took(world, started.harnessSessionId, again[1]);
      const asked = await until(
        () => compactionViewOf(world, intentId),
        (view) => view?.handOffAskedAt != null,
      );
      // It has a request now, so neither compaction owes one — the replaced one's row
      // included (PC fix 2, R2-9) — and it reads asked since bit first asked.
      const rows2 = await compactionsOf(world, started.attemptId);
      expect(rows2?.owed).toEqual([false, false]);
      expect(asked?.handOffAskedAt).toBe(rows2?.at[0] ?? -1);
      // Only now does the next compaction wind it down.
      await compacted(world, started.harnessSessionId, "cmp-3");
      await until(
        async () => windDowns(),
        (found) => found.length === 1,
      );
      expect(afterCompactionOf(world, started.harnessSessionId)).toHaveLength(
        2,
      );
      await release(world, started.harnessSessionId);
      const rows = await until(
        () => attemptsOf(world, intentId),
        (found) => found.length === 2,
      );
      await release(world, rows[1]!.harness_session_id ?? "");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("the hand-off has an upper bound: asked at its number and the next two compactions, and wound down at the third whether or not its session took a request (PC fix 2, R2-2)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      await compactionSettings(world, { resendState: true, handOffAfter: 1 });
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await Bun.sleep(30);
      const windDowns = () =>
        world.fake
          .session(started.harnessSessionId)
          .prompts.filter((prompt) =>
            prompt.text.includes('kind="wind-down-request"'),
          );
      // Three compactions, each answered with the request; the session takes none (its
      // harness holds them behind other messages, as Pi does).
      for (const [at, id] of ["cmp-1", "cmp-2", "cmp-3"].entries()) {
        await compacted(world, started.harnessSessionId, id);
        const sent = await until(
          async () => afterCompactionOf(world, started.harnessSessionId),
          (prompts) => prompts.length === at + 1,
        );
        expect(sent[at]?.text).toContain(HAND_OFF_HEADING);
      }
      await Bun.sleep(150);
      expect(windDowns()).toHaveLength(0);
      // The fourth is the number plus three: the wind-down, with no request taken.
      await compacted(world, started.harnessSessionId, "cmp-4");
      const request = await until(
        async () => windDowns(),
        (found) => found.length === 1,
      );
      expect(request[0]?.text).toContain("has compacted again");
      // No fourth request went with it.
      expect(afterCompactionOf(world, started.harnessSessionId)).toHaveLength(
        3,
      );
      const winding = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(winding?.wind_down_why).toBe("compactions");
      // Its session never took a request, and the page does not say it did.
      expect(await compactionViewOf(world, intentId)).toMatchObject({
        count: 4,
        handOffAskedAt: null,
      });
      // A request that arrives late changes nothing: its id was dropped with the wind-down.
      const before = await compactionsOf(world, started.attemptId);
      await took(
        world,
        started.harnessSessionId,
        afterCompactionOf(world, started.harnessSessionId)[2],
      );
      await Bun.sleep(100);
      expect((await compactionsOf(world, started.attemptId))?.owed).toEqual(
        before?.owed,
      );
      // The chain goes on as after any compaction wind-down: the next worker, fresh.
      await release(world, started.harnessSessionId);
      const rows = await until(
        () => attemptsOf(world, intentId),
        (found) => found.length === 2,
      );
      expect(rows[1]?.harness_session_id).not.toBe(started.harnessSessionId);
      expect(attemptWire(rows[0]!, 1, [], rows).stop_reason).toBe(
        "compactions",
      );
      await release(world, rows[1]!.harness_session_id ?? "");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a message its harness held back after a Stop was not sent: nothing reads as asked, and the request is asked at the next compaction (PC fix 2, R2-3)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      await compactionSettings(world, { resendState: true, handOffAfter: 1 });
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await Bun.sleep(30);
      world.fake.knobs.holdSlots = true;
      await compacted(world, started.harnessSessionId, "cmp-1");
      await until(
        () => compactionViewOf(world, intentId),
        (view) => view?.count === 1,
      );
      await Bun.sleep(150);
      expect(afterCompactionOf(world, started.harnessSessionId)).toHaveLength(
        0,
      );
      expect(await compactionViewOf(world, intentId)).toMatchObject({
        count: 1,
        handOffAskedAt: null,
      });
      // Its harness takes bit's messages again: the request, still owed, goes with this one.
      world.fake.knobs.holdSlots = false;
      await compacted(world, started.harnessSessionId, "cmp-2");
      const sent = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (prompts) => prompts.length === 1,
      );
      expect(sent[0]?.text).toContain(HAND_OFF_HEADING);
      await took(world, started.harnessSessionId, sent[0]);
      await until(
        () => compactionViewOf(world, intentId),
        (view) => view?.handOffAskedAt != null,
      );
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an end without a verdict in that wind-down is told what is true: bit ended the attempt for its compactions, the goal is not winding down, and the next worker starts now (PC fix 1, PC-4)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      await compactionSettings(world, { resendState: true, handOffAfter: 1 });
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await Bun.sleep(30);
      await compacted(world, started.harnessSessionId, "cmp-1");
      const asked = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (prompts) => prompts.length === 1,
      );
      await took(world, started.harnessSessionId, asked[0]);
      await until(
        () => compactionViewOf(world, intentId),
        (view) => view?.handOffAskedAt != null,
      );
      await compacted(world, started.harnessSessionId, "cmp-2");
      await until(
        () =>
          onStore(world, (store) =>
            store.loadAttempt(started.attemptId, TARGET),
          ),
        (row) => row?.wind_down_why === "compactions",
      );
      const ended = await endIt(world, started.attemptId, {
        verdict: null,
        handoffSummary: SUMMARY,
      });
      const next = ended._tag === "Success" ? ended.success.next : "";
      expect(next).toContain(
        "bit ended it because your session compacted again after bit asked you to hand off",
      );
      expect(next).toContain("The goal is not winding down");
      expect(next).toContain("starts now in a fresh session");
      // Nothing of the goal's wind-down: it does not end Paused, and nobody resumes it.
      expect(next).not.toContain("while the goal winds down");
      expect(next).not.toContain("Paused");
      expect(await historyOf(world, intentId)).toContain(
        "Worker 1 ended its attempt without a verdict, with a handoff summary: bit ended the attempt for its compactions, not the goal. The next worker, if the chain has one, starts now.",
      );
      await announceEnd(world, started.attemptId);
      await release(world, started.harnessSessionId);
      // And it is true: worker 2 starts, in a fresh session.
      const rows = await until(
        () => attemptsOf(world, intentId),
        (found) => found.length === 2,
      );
      expect(rows[1]?.chain_index).toBe(1);
      expect(rows[1]?.continues_attempt_id).toBeNull();
      const wire = attemptWire(rows[0]!, 1, [], rows);
      expect(wire.stopped_by).toBe("bit");
      expect(wire.stop_reason).toBe("compactions");
      await release(world, rows[1]!.harness_session_id ?? "");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("the message carries what bit holds for the attempt at that moment: a wind-down in progress, what triage dismissed afterwards, the intent's skills, and where its task is (PC review 1, PC-7 and PC-6)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      // The intent's skills, as the target holds them and the intent chose them.
      const skill = (name: string) => ({
        role: "worker" as const,
        folder: name,
        name,
        description: `When to open ${name}.`,
        body: `How to do ${name}.`,
        fileText: `How to do ${name}.`,
        problem: null,
        mark: null,
        loadedAt: 1,
      });
      await onStore(world, (store) =>
        store.writeSkillScan(
          { targetId: TARGET, folder: "/defs", loadedAt: 1, gone: 0 },
          [skill("race-window"), skill("idor-two-accounts"), skill("unchosen")],
        ),
      );
      const database = new Database(huntPath(world));
      for (const [position, name] of [
        "race-window",
        "idor-two-accounts",
      ].entries())
        database
          .query(
            "INSERT INTO intent_skills (intent_id, position, skill_name) VALUES (?, ?, ?)",
          )
          .run(intentId, position, name);
      database.close();
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await Bun.sleep(30);

      // Nothing dismissed, no wind-down: neither line, and the skills and the task line.
      await compacted(world, started.harnessSessionId, "cmp-1");
      const plain = (
        await until(
          async () => afterCompactionOf(world, started.harnessSessionId),
          (prompts) => prompts.length === 1,
        )
      )[0]?.text;
      expect(plain).not.toContain("A WIND-DOWN IS IN PROGRESS");
      expect(plain).not.toContain("no longer stands");
      expect(plain).toContain(
        "Skills for this intent: race-window, idor-two-accounts. Open one when you are about to do what it describes.",
      );
      // Where its task is, and none of the task itself (PC-6): no locked block is copied.
      expect(plain).toContain(TASK_UNCHANGED_LINE);
      expect(plain).not.toContain("unchosen");

      // A positive of this attempt is dismissed after it was recorded, and the goal is
      // paused: the attempt is asked to wind down.
      const triageId = await pendingPositive(world, started.attemptId);
      await onStore(world, (store) =>
        store.resolvePendingTriage(triageId, {
          status: "dismissed",
          decidedBy: "operator",
          reason: "5010 is the owner's own cart, not another account's.",
        }),
      );
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await compacted(world, started.harnessSessionId, "cmp-2");
      const held = (
        await until(
          async () => afterCompactionOf(world, started.harnessSessionId),
          (prompts) => prompts.length === 2,
        )
      )[1]?.text;
      // The wind-down first (mutant P10), with whose it is and that its clock holds.
      expect(held).toContain(
        "A WIND-DOWN IS IN PROGRESS. The operator paused this goal before this compaction, and you were asked to wrap up; that still holds, and its clock did not restart.",
      );
      // What was dismissed afterwards, with who and why (mutant P13).
      expect(held).toContain(
        "What an attempt of this intent claimed and no longer stands, whatever a summary says:\n- ",
      );
      expect(held).toContain(
        "was dismissed afterwards by the operator, so it does not count: 5010 is the owner's own cart, not another account's.",
      );
      expect(held).toContain("this attempt");
      // The skills again (mutant P17), and the task line.
      expect(held).toContain(
        "Skills for this intent: race-window, idor-two-accounts. Open one when you are about to do what it describes.",
      );
      expect(held).toContain(TASK_UNCHANGED_LINE);
      // In the registry's order.
      const order = [
        "A WIND-DOWN IS IN PROGRESS",
        "Can SAVE10 be redeemed twice?",
        "no longer stands",
        "Skills for this intent",
        TASK_UNCHANGED_LINE,
      ].map((piece) => (held ?? "").indexOf(piece));
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(order[0]).toBeGreaterThan(0);
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a worker that ignores that wind-down is force-stopped when its window runs out, and the last worker's intent reaches its outcome", async () => {
    // A 300 ms window for the supervisor's own clock.
    const world = newWorld(undefined, undefined, undefined, 300);
    try {
      const intentId = await seed(world, 0);
      await compactionSettings(world, { resendState: true, handOffAfter: 1 });
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      world.fake.session(started.harnessSessionId).windDownSilent = true;
      await Bun.sleep(30);
      await compacted(world, started.harnessSessionId, "cmp-1");
      const asked = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (prompts) => prompts.length === 1,
      );
      await took(world, started.harnessSessionId, asked[0]);
      await until(
        () => compactionViewOf(world, intentId),
        (view) => view?.handOffAskedAt != null,
      );
      await compacted(world, started.harnessSessionId, "cmp-2");
      // Nobody releases its turn: the window runs out and bit stops it by force.
      const row = await until(
        () =>
          onStore(world, (store) =>
            store.loadAttempt(started.attemptId, TARGET),
          ),
        (found) => found?.force_stopped_at != null && found.ended_at !== null,
      );
      expect(row?.wind_down_why).toBe("compactions");
      expect(row?.status).toBe("interrupted");
      expect(row?.stopped_at).toBeNull();
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      // Its last worker: the chain ends under the usual rules, not held for a Resume.
      const events = await eventsOf(world, intentId);
      expect(events.map((event) => event.kind)).not.toContain(
        "intent.chain.wound_down",
      );
      expect(
        events.find(
          (event) =>
            event.kind === "intent.handoff" &&
            (event.payload as { from?: string }).from === "compactions",
        )?.payload,
      ).toMatchObject({ state: "missing", forceStopped: true });
      expect(done?.status).not.toBe("claimed");
      expect(world.fake.ended).toContain(started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a compaction after its worker ended the attempt sends nothing, and one with no turn running goes in as a queued message", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await Bun.sleep(30);
      // No turn running (Pi compacts after a turn's end): still answered, queued.
      await compacted(world, started.harnessSessionId, "cmp-idle", {
        idle: true,
      });
      const sent = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (prompts) => prompts.length === 1,
      );
      expect(sent[0]?.delivery).toMatchObject({
        _tag: "steer",
        urgency: "queued",
      });
      // Its worker ends the attempt; a compaction after that is counted and not answered.
      const ended = await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: "Tried the replay; the second redemption was refused.",
      });
      expect(ended._tag).toBe("Success");
      await announceEnd(world, started.attemptId);
      await compacted(world, started.harnessSessionId, "cmp-late");
      await until(
        () => compactionsOf(world, started.attemptId),
        (found) => found?.count === 2,
      );
      await Bun.sleep(150);
      expect(afterCompactionOf(world, started.harnessSessionId)).toHaveLength(
        1,
      );
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });
});
