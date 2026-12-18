/**
 * Deleting an agent whose file is missing (A10 T7b, bug-forge D), on a real target file: the
 * plan the dialog shows, and the one transaction that removes the agent from everywhere it
 * is used — challenger rows dropped, intent worker-list entries dropped (an emptied intent on
 * its goal's default worker), a required role falling back to bit's default-named agent of
 * that role, or the whole delete refused, naming the settings, when there is none.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  builtInGoalSettings,
  type GoalSettings,
  type IntentWorker,
} from "@bit/contracts";
import { Effect, Layer, ManagedRuntime } from "effect";

import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import {
  agentDeletePlan,
  agentFolderView,
  deleteAgent,
  refreshAgents,
} from "./agentSets";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const pill = { harness: null, model: null, thinking: null };

const settings = (input: {
  readonly challengers?: readonly string[];
  readonly main?: string;
  readonly worker?: string;
}): GoalSettings => ({
  ...builtInGoalSettings(),
  plannerChain: [
    ...(input.challengers ?? []).map((definitionId) => ({
      definitionId,
      brief: `brief for ${definitionId}`,
      pill,
    })),
    { definitionId: input.main ?? "main-agent", brief: "", pill },
  ],
  defaultWorker: { definitionId: input.worker ?? "worker", pill },
});

const worker = (definitionId: string, stage: number | null): IntentWorker => ({
  definitionId,
  pill,
  from: stage === null ? "default" : "stage",
  stage,
});

const file = (name: string, role: string, body: string) =>
  `---\nname: ${name}\nrole: ${role}\ndescription: "${name} does things."\n---\n\n${body}\n`;

/** A target with bit's five defaults and `extra` files, scanned. */
const world = async (extra: readonly (readonly [string, string])[]) => {
  const root = mkdtempSync(join(tmpdir(), "bit-agent-delete-"));
  roots.push(root);
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  const fleet = FleetStore.layer(fleetRootsAt(join(root, "fleet")));
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(fleet, TargetStores.layer.pipe(Layer.provide(fleet))),
  );
  const paths = await runtime.runPromise(
    Effect.gen(function* () {
      const registry = yield* FleetStore;
      yield* registry.register({
        targetId: "acme",
        name: "acme",
        scopeNote: "",
        workspacePath: work,
      });
      yield* registry.migrateFleet();
      return registry.paths;
    }).pipe(Effect.orDie),
  );
  const run = <A, E>(
    use: (
      fleet: FleetStore["Service"],
      stores: TargetStores["Service"],
    ) => Effect.Effect<A, E>,
  ) =>
    runtime.runPromise(
      Effect.gen(function* () {
        return yield* use(yield* FleetStore, yield* TargetStores);
      }).pipe(Effect.orDie),
    );
  const attempt = <A, E>(
    use: (
      fleet: FleetStore["Service"],
      stores: TargetStores["Service"],
    ) => Effect.Effect<A, E>,
  ) =>
    runtime.runPromise(
      Effect.gen(function* () {
        return yield* use(yield* FleetStore, yield* TargetStores);
      }).pipe(Effect.result),
    );
  await run((fleet, stores) => refreshAgents(fleet, stores, "acme"));
  const agents = join(work, "agent_definitions", "agents");
  for (const [name, text] of extra)
    writeFileSync(join(agents, `${name}.md`), text);
  await run((fleet, stores) => refreshAgents(fleet, stores, "acme"));
  /** Moves `name`'s file out of the folder and scans: its record is file missing. */
  const lose = async (name: string) => {
    renameSync(join(agents, `${name}.md`), join(root, `${name}.md`));
    await run((fleet, stores) => refreshAgents(fleet, stores, "acme"));
  };
  const db = () => new Database(paths.huntFile("acme"));
  return { root, agents, run, attempt, lose, db, runtime };
};

/** Seeds goal defaults, goals, intents and import sessions straight into the target file. */
const seed = (
  db: Database,
  input: {
    readonly defaults?: GoalSettings;
    readonly goals?: readonly {
      id: string;
      title: string;
      status?: string;
      settings: GoalSettings;
    }[];
    readonly intents?: readonly {
      id: string;
      goal: string;
      question: string;
      workers: readonly IntentWorker[];
      suggested?: readonly IntentWorker[];
      chainNext?: number | null;
    }[];
    readonly imports?: readonly {
      id: string;
      agent: string;
      ended?: boolean;
    }[];
  },
) => {
  if (input.defaults !== undefined)
    db.query(
      "INSERT INTO goal_defaults (target_id, settings, version, updated_at, updated_by) VALUES ('acme', ?, 3, 1, 'operator')",
    ).run(JSON.stringify(input.defaults));
  for (const goal of input.goals ?? [])
    db.query(
      "INSERT INTO goals (id, target_id, title, created_at, status, settings, settings_version) VALUES (?, 'acme', ?, 1, ?, ?, 2)",
    ).run(
      goal.id,
      goal.title,
      goal.status ?? "running",
      JSON.stringify(goal.settings),
    );
  for (const intent of input.intents ?? [])
    db.query(
      "INSERT INTO intents (id, goal_id, target_id, question, created_at, workers, suggested_workers, chain_next) VALUES (?, ?, 'acme', ?, 1, ?, ?, ?)",
    ).run(
      intent.id,
      intent.goal,
      intent.question,
      JSON.stringify(intent.workers),
      JSON.stringify(intent.suggested ?? []),
      intent.chainNext ?? null,
    );
  for (const session of input.imports ?? [])
    db.query(
      "INSERT INTO import_sessions (import_id, target_id, harness_session_id, model, caller_scope, opened_at, agent_id, ended_at) VALUES (?, 'acme', ?, 'm', 'importer', 1, ?, ?)",
    ).run(
      session.id,
      `h-${session.id}`,
      session.agent,
      session.ended === true ? 2 : null,
    );
};

const chainOf = (json: string) =>
  (JSON.parse(json) as GoalSettings).plannerChain
    .map((agent) => agent.definitionId)
    .join(",");

describe("deleting a file-missing agent", () => {
  test("a custom challenger: its rows are dropped from the defaults and every open goal, the record goes, and nothing on disk changes", async () => {
    const w = await world([
      ["boundary", file("boundary", "challenger", "EDGES.")],
    ]);
    const db = w.db();
    seed(db, {
      defaults: settings({ challengers: ["boundary", "challenger"] }),
      goals: [
        {
          id: "g1",
          title: "Coupon goal",
          settings: settings({ challengers: ["boundary"] }),
        },
        {
          id: "g2",
          title: "Account switcher goal",
          settings: settings({ challengers: ["challenger", "boundary"] }),
        },
        {
          id: "g3",
          title: "Ended goal",
          status: "ended",
          settings: settings({ challengers: ["boundary"] }),
        },
      ],
    });
    db.close();
    await w.lose("boundary");
    const plan = await w.run((fleet, stores) =>
      agentDeletePlan(fleet, stores, "acme", "boundary"),
    );
    expect(plan.deletable).toBe(true);
    expect(plan.refusal).toBeNull();
    expect(
      plan.places.map((place) => `${place.where} | ${place.what}`),
    ).toEqual([
      "Goal defaults · Planner chain | The Challenger 1 row is dropped. New goals start without it.",
      "2 goals · Planner chain | Coupon goal · Challenger 1 and Account switcher goal · Challenger 2: both rows are dropped and the stages after them move up.",
    ]);
    const before = readdirSync(w.agents).sort();
    const view = await w.run((fleet, stores) =>
      deleteAgent(fleet, stores, "acme", "boundary"),
    );
    expect(view.agents.map((agent) => agent.name)).not.toContain("boundary");
    expect(readdirSync(w.agents).sort()).toEqual(before);
    const after = w.db();
    const defaults = after
      .query("SELECT settings, version FROM goal_defaults")
      .get() as { settings: string; version: number };
    expect(`${chainOf(defaults.settings)} v${String(defaults.version)}`).toBe(
      "challenger,main-agent v4",
    );
    const goals = after
      .query(
        "SELECT id, settings, settings_version AS v FROM goals ORDER BY id",
      )
      .all() as { id: string; settings: string; v: number }[];
    expect(
      goals.map(
        (goal) => `${goal.id}:${chainOf(goal.settings)}:v${String(goal.v)}`,
      ),
    ).toEqual([
      "g1:main-agent:v3",
      "g2:challenger,main-agent:v3",
      // An ended goal keeps the settings it ended with.
      "g3:boundary,main-agent:v2",
    ]);
    const events = after
      .query("SELECT kind, subject_id FROM events WHERE kind = 'agent.deleted'")
      .all();
    expect(events).toEqual([{ kind: "agent.deleted", subject_id: "boundary" }]);
    after.close();
    await w.runtime.dispose();
  });

  test("a custom worker: a default worker falls back to bit's worker, intent entries are dropped, an emptied intent uses its goal's default worker and a running chain's next index moves up", async () => {
    const w = await world([
      ["race-conditions", file("race-conditions", "worker", "RACE.")],
    ]);
    const db = w.db();
    seed(db, {
      goals: [
        {
          id: "g1",
          title: "Account switcher goal",
          settings: settings({ worker: "race-conditions" }),
        },
      ],
      intents: [
        {
          id: "i1",
          goal: "g1",
          question: "Which account wins when both switch at once?",
          workers: [worker("race-conditions", 1)],
        },
        {
          id: "i2",
          goal: "g1",
          question: "Does a second session see the first one's cart?",
          workers: [worker("race-conditions", 1), worker("worker", 2)],
          suggested: [worker("worker", null)],
          chainNext: 2,
        },
      ],
    });
    db.close();
    await w.lose("race-conditions");
    const plan = await w.run((fleet, stores) =>
      agentDeletePlan(fleet, stores, "acme", "race-conditions"),
    );
    expect(
      plan.places.map((place) => `${place.where} | ${place.what}`),
    ).toEqual([
      "Account switcher goal · Default worker | Falls back to worker, bit's default worker.",
      "2 intents · worker lists | Its entries are dropped. Which account wins when both switch at once? is left with none and uses its goal's default worker.",
    ]);
    await w.run((fleet, stores) =>
      deleteAgent(fleet, stores, "acme", "race-conditions"),
    );
    const after = w.db();
    const goal = after
      .query("SELECT settings FROM goals WHERE id = 'g1'")
      .get() as { settings: string };
    expect(
      (JSON.parse(goal.settings) as GoalSettings).defaultWorker.definitionId,
    ).toBe("worker");
    const intents = after
      .query(
        "SELECT id, workers, suggested_workers AS s, chain_next AS n FROM intents ORDER BY id",
      )
      .all() as { id: string; workers: string; s: string; n: number | null }[];
    expect(
      intents.map((intent) => {
        const names = (json: string) =>
          (JSON.parse(json) as IntentWorker[])
            .map((each) => each.definitionId)
            .join("+");
        return `${intent.id}:[${names(intent.workers)}][${names(intent.s)}]:${String(intent.n)}`;
      }),
      // i2's chain ran race-conditions, then worker: the next (the suggested worker) moves
      // up with it, from 2 to 1.
    ).toEqual(["i1:[][]:null", "i2:[worker][worker]:1"]);
    // The defaults (built-in) never named it, so none was saved.
    expect(
      after.query("SELECT count(*) AS n FROM goal_defaults").get(),
    ).toEqual({ n: 0 });
    after.close();
    await w.runtime.dispose();
  });

  test("bit's only main agent, still in use: refused, naming the defaults and every goal; nothing changes", async () => {
    const w = await world([]);
    const db = w.db();
    seed(db, {
      goals: [
        { id: "g1", title: "Coupon goal", settings: settings({}) },
        { id: "g2", title: "Account switcher goal", settings: settings({}) },
        { id: "g3", title: "Admin pages goal", settings: settings({}) },
      ],
    });
    db.close();
    await w.lose("main-agent");
    const plan = await w.run((fleet, stores) =>
      agentDeletePlan(fleet, stores, "acme", "main-agent"),
    );
    expect(plan.refusal?.reason).toBe(
      // No other main-role definition: the picker would be empty, so it says to add one
      // first (bug-forge C3, D review 2 N-2).
      "Deleting it would leave these settings with no main agent: bit falls back to its default-named main agent, and that is main-agent itself. Add another definition with role main to the folder, Refresh and pick it as the main agent in each, then delete. Or put main-agent.md back in the folder and Refresh to keep main-agent. Nothing on disk changes either way.",
    );
    expect(
      plan.refusal?.places.map((place) => `${place.where} | ${place.what}`),
    ).toEqual([
      "Goal defaults · Main agent | Uses main-agent.",
      "3 goals · Main agent | Coupon goal, Account switcher goal and Admin pages goal.",
    ]);
    const refused = await w.attempt((fleet, stores) =>
      deleteAgent(fleet, stores, "acme", "main-agent"),
    );
    expect(refused._tag === "Failure" && refused.failure._tag).toBe(
      "AgentDeleteRefused",
    );
    const view = await w.run((fleet, stores) =>
      agentFolderView(fleet, stores, "acme"),
    );
    expect(
      view.agents
        .filter((agent) => agent.name === "main-agent")
        .map((agent) => agent.state),
    ).toEqual(["file_missing"]);
    const after = w.db();
    expect(
      after
        .query("SELECT count(*) AS n FROM events WHERE kind = 'agent.deleted'")
        .get(),
    ).toEqual({ n: 0 });
    after.close();
    await w.runtime.dispose();
  });

  test("a custom main agent falls back to main-agent; the only goal agent with open goals is refused; an importer's open sessions move to importer", async () => {
    const w = await world([
      ["planner-x", file("planner-x", "main", "PLAN X.")],
      ["scope-reader", file("scope-reader", "importer", "READ.")],
    ]);
    const db = w.db();
    seed(db, {
      defaults: settings({ main: "planner-x" }),
      goals: [
        {
          id: "g1",
          title: "Coupon goal",
          settings: settings({ main: "planner-x" }),
        },
      ],
      imports: [
        { id: "imp1", agent: "scope-reader" },
        { id: "imp2", agent: "scope-reader", ended: true },
        { id: "imp3", agent: "scope-reader" },
      ],
    });
    db.close();
    await w.lose("planner-x");
    await w.lose("scope-reader");
    await w.lose("goal-agent");
    await w.run((fleet, stores) =>
      deleteAgent(fleet, stores, "acme", "planner-x"),
    );
    // imp1 is live in this process; imp2 ended; imp3 was left open by a crash.
    const holds = (importId: string) => Effect.succeed(importId === "imp1");
    const importPlan = await w.run((fleet, stores) =>
      agentDeletePlan(fleet, stores, "acme", "scope-reader", holds),
    );
    expect(
      importPlan.places.map((place) => `${place.where} | ${place.what}`),
    ).toEqual([
      "1 import session · Importer | Continue as importer, bit's default importer.",
    ]);
    await w.run((fleet, stores) =>
      deleteAgent(fleet, stores, "acme", "scope-reader", holds),
    );
    const goalPlan = await w.run((fleet, stores) =>
      agentDeletePlan(fleet, stores, "acme", "goal-agent"),
    );
    expect(goalPlan.refusal?.places.map((place) => place.where)).toEqual([
      "1 goal · Goal chat",
    ]);
    // No per-goal picker exists for the goal agent (L2): the advice is the definition that
    // would then be chosen, or the file put back.
    expect(goalPlan.refusal?.reason).toBe(
      "Deleting it would leave these goals' chats with no goal agent: bit chooses the only definition with role goal, or the one named goal-agent, and none would be left. Add another definition with role goal to the folder and Refresh, then delete: as the only goal agent it is chosen. Or put goal-agent.md back in the folder and Refresh to keep goal-agent. Nothing on disk changes either way.",
    );
    const after = w.db();
    const defaults = after
      .query("SELECT settings FROM goal_defaults")
      .get() as { settings: string };
    expect(chainOf(defaults.settings)).toBe("main-agent");
    expect(
      after
        .query(
          "SELECT import_id, agent_id FROM import_sessions ORDER BY import_id",
        )
        .all(),
    ).toEqual([
      // Only the session this process holds moves; history keeps its name (L1, L2).
      { import_id: "imp1", agent_id: "importer" },
      { import_id: "imp2", agent_id: "scope-reader" },
      { import_id: "imp3", agent_id: "scope-reader" },
    ]);
    after.close();
    await w.runtime.dispose();
  });

  test("each refusal's advice can be followed, and the delete then goes through (bug-forge C3, D review 2 L-B, N-2)", async () => {
    const w = await world([
      ["g2", file("g2", "goal", "G2.")],
      ["g3", file("g3", "goal", "G3.")],
    ]);
    const db = w.db();
    seed(db, {
      goals: [{ id: "g1", title: "Coupon goal", settings: settings({}) }],
      imports: [{ id: "imp-live", agent: "importer" }],
    });
    db.close();
    // The goal agent with two other goal-role definitions: none would be chosen.
    await w.lose("goal-agent");
    const refused = await w.run((fleet, stores) =>
      agentDeletePlan(fleet, stores, "acme", "goal-agent"),
    );
    expect(refused.refusal?.reason).toContain(
      "remove all but one of g2 and g3 from the folder, Refresh, and delete the records of the ones removed once they show file missing",
    );
    expect(refused.refusal?.reason).not.toContain("none would be left");
    // Followed: g3's file goes, then its missing record is deleted; then goal-agent deletes.
    await w.lose("g3");
    await w.run((fleet, stores) => deleteAgent(fleet, stores, "acme", "g3"));
    const followed = await w.run((fleet, stores) =>
      agentDeletePlan(fleet, stores, "acme", "goal-agent"),
    );
    expect(followed.refusal ?? null).toBeNull();
    await w.run((fleet, stores) =>
      deleteAgent(fleet, stores, "acme", "goal-agent"),
    );
    // The importer a held session runs as: refused while held; after a restart (nothing
    // held), the delete goes through, as its advice says.
    await w.lose("importer");
    const held = (importId: string) => Effect.succeed(importId === "imp-live");
    expect(
      (
        await w.run((fleet, stores) =>
          agentDeletePlan(fleet, stores, "acme", "importer", held),
        )
      ).refusal?.reason,
    ).toContain("after the server restarts it no longer does");
    const restarted = () => Effect.succeed(false);
    expect(
      (
        await w.run((fleet, stores) =>
          agentDeletePlan(fleet, stores, "acme", "importer", restarted),
        )
      ).refusal ?? null,
    ).toBeNull();
    // A main agent with another main-role definition to pick: "Pick another".
    await w.lose("main-agent");
    writeFileSync(join(w.agents, "boss.md"), file("boss", "main", "BOSS."));
    await w.run((fleet, stores) => refreshAgents(fleet, stores, "acme"));
    expect(
      (
        await w.run((fleet, stores) =>
          agentDeletePlan(fleet, stores, "acme", "main-agent"),
        )
      ).refusal?.reason,
    ).toContain("Pick another main agent in each");
    // Its file gone, boss is file missing: no picker offers it, so there is nothing to pick
    // (bug-forge C3 fix 1, N2).
    await w.lose("boss");
    const unpickable = (
      await w.run((fleet, stores) =>
        agentDeletePlan(fleet, stores, "acme", "main-agent"),
      )
    ).refusal?.reason;
    expect(unpickable).not.toContain("Pick another");
    expect(unpickable).toContain(
      "Add another definition with role main to the folder, Refresh and pick it",
    );
    await w.runtime.dispose();
  });

  test("the transaction is all or nothing: a write that fails leaves the record and every setting as they were", async () => {
    const w = await world([
      ["boundary", file("boundary", "challenger", "EDGES.")],
    ]);
    const db = w.db();
    seed(db, {
      defaults: settings({ challengers: ["boundary"] }),
      imports: [{ id: "imp1", agent: "scope" }],
    });
    db.close();
    await w.lose("boundary");
    const broken = await w.attempt((_fleet, stores) =>
      withTargetStore(stores, "acme", (store) =>
        store.deleteAgentRecord("acme", "boundary", () => ({
          _tag: "delete",
          defaults: settings({}),
          goals: [],
          intents: [],
          // Breaks import_sessions' CHECK after the defaults were written in the transaction.
          importSessions: [["imp1", ""]],
          payload: {},
        })),
      ),
    );
    expect(broken._tag).toBe("Failure");
    const after = w.db();
    expect(
      after
        .query(
          "SELECT count(*) AS n FROM agent_records WHERE name = 'boundary'",
        )
        .get(),
    ).toEqual({ n: 1 });
    const defaults = after
      .query("SELECT settings, version FROM goal_defaults")
      .get() as { settings: string; version: number };
    expect(`${chainOf(defaults.settings)} v${String(defaults.version)}`).toBe(
      "boundary,main-agent v3",
    );
    expect(after.query("SELECT agent_id FROM import_sessions").get()).toEqual({
      agent_id: "scope",
    });
    after.close();
    await w.runtime.dispose();
  });
  test("an import session this process does not hold — ended, or left open by a crash — neither blocks deleting its importer nor is re-pointed; a held one refuses it, saying to end the sessions (L2)", async () => {
    const w = await world([]);
    const db = w.db();
    seed(db, {
      imports: [
        { id: "imp-live", agent: "importer" },
        { id: "imp-crashed", agent: "importer" },
        { id: "imp-ended", agent: "importer", ended: true },
      ],
    });
    db.close();
    await w.lose("importer");
    const live = (importId: string) => Effect.succeed(importId === "imp-live");
    const refusedPlan = await w.run((fleet, stores) =>
      agentDeletePlan(fleet, stores, "acme", "importer", live),
    );
    expect(refusedPlan.refusal?.reason).toBe(
      // No control ends a held import session (bug-forge C3, D review 2 L-B): the advice is
      // what actually frees it.
      "Deleting it would leave these import sessions with no importer: bit falls back to its default-named importer, and that is importer itself. An import session's importer cannot be changed, and it counts while this server holds the session: after the server restarts it no longer does, and the delete goes through (a session whose importer is gone is not continued; a new one starts on another importer). Or put importer.md back in the folder and Refresh to keep importer. Nothing on disk changes either way.",
    );
    expect(
      refusedPlan.refusal?.places.map(
        (place) => `${place.where} | ${place.what}`,
      ),
    ).toEqual(["1 import session · Importer | Opened as importer."]);
    // Used by counts the held session only.
    const view = await w.run((fleet, stores) =>
      agentFolderView(fleet, stores, "acme", live),
    );
    expect(
      view.agents
        .filter((agent) => agent.name === "importer")
        .map((agent) => agent.usedByShort),
    ).toEqual(["1 import session"]);
    const refused = await w.attempt((fleet, stores) =>
      deleteAgent(fleet, stores, "acme", "importer", live),
    );
    expect(refused._tag === "Failure" && refused.failure._tag).toBe(
      "AgentDeleteRefused",
    );
    // Once that session is no longer held (it ended, or the server restarted), the delete goes.
    const plan = await w.run((fleet, stores) =>
      agentDeletePlan(fleet, stores, "acme", "importer"),
    );
    expect(
      `${plan.refusal === null ? "no refusal" : "refused"} ${String(plan.places.length)}`,
    ).toBe("no refusal 0");
    await w.run((fleet, stores) =>
      deleteAgent(fleet, stores, "acme", "importer"),
    );
    const after = w.db();
    expect(
      after
        .query(
          "SELECT import_id, agent_id FROM import_sessions ORDER BY import_id",
        )
        .all(),
    ).toEqual([
      { import_id: "imp-crashed", agent_id: "importer" },
      { import_id: "imp-ended", agent_id: "importer" },
      { import_id: "imp-live", agent_id: "importer" },
    ]);
    after.close();
    await w.runtime.dispose();
  });

  test("delete never rewrites history: an ended attempt and an ended stage keep the agent they ran as (L1)", async () => {
    const w = await world([
      ["racer", file("racer", "worker", "RACE.")],
      ["edges", file("edges", "challenger", "EDGES.")],
    ]);
    const db = w.db();
    seed(db, {
      goals: [
        {
          id: "g1",
          title: "Coupon goal",
          settings: settings({ challengers: ["edges"], worker: "racer" }),
        },
      ],
      intents: [
        {
          id: "i1",
          goal: "g1",
          question: "Can a coupon be redeemed twice?",
          workers: [worker("racer", null)],
        },
      ],
    });
    db.query(
      "INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id, model_id, status, started_at, ended_at, definition_id) VALUES ('a1', 'i1', 'acme', 'w1', 'p', 'm', 'succeeded', 1, 2, 'racer')",
    ).run();
    db.query(
      "INSERT INTO round_stages (round_id, stage, kind, definition_id, brief, status, started_at, ended_at) VALUES ('r1', 1, 'challenger', 'edges', 'b', 'done', 1, 2)",
    ).run();
    db.close();
    await w.lose("racer");
    await w.lose("edges");
    await w.run((fleet, stores) => deleteAgent(fleet, stores, "acme", "racer"));
    await w.run((fleet, stores) => deleteAgent(fleet, stores, "acme", "edges"));
    const after = w.db();
    expect(after.query("SELECT id, definition_id FROM attempts").all()).toEqual(
      [{ id: "a1", definition_id: "racer" }],
    );
    expect(
      after.query("SELECT round_id, definition_id FROM round_stages").all(),
    ).toEqual([{ round_id: "r1", definition_id: "edges" }]);
    // The settings that would start new work did move.
    const goal = after.query("SELECT settings FROM goals").get() as {
      settings: string;
    };
    expect(chainOf(goal.settings)).toBe("main-agent");
    after.close();
    await w.runtime.dispose();
  });
});
