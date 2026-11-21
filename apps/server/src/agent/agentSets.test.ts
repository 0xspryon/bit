/**
 * A target's agent set (goal port slice F): seeding the folder bit makes, the startup step
 * that writes the retired editor's edits out as files once, and Refresh.
 *
 * The edits are put straight into `retired_prompt_edits` here, as migration `0016` leaves
 * them (that copy is `migrations.test.ts`'s); `agentSets.p8.test.ts` runs the whole path on
 * a copy of a real P8 database.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer, ManagedRuntime } from "effect";

import { FleetStore } from "../persistence/fleet";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { readAgentFolder } from "./agentFiles";
import { agentFolderView, initialiseAgents, refreshAgents } from "./agentSets";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const world = async (workspace: boolean) => {
  const root = mkdtempSync(join(tmpdir(), "bit-agent-sets-"));
  roots.push(root);
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  const fleet = FleetStore.layer(join(root, "fleet"));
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
        ...(workspace ? { workspacePath: work } : {}),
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
  return { root, work, paths, run, runtime };
};

const template = (text: string) => JSON.stringify([{ kind: "text", text }]);

describe("a target's first load", () => {
  test("bit makes the workspace's folder, seeds its agents, writes the retired edits out once, and loads them", async () => {
    const w = await world(true);
    // What 0016 left of the editor: a custom worker (archived), a custom challenger with
    // placeholders, an edit of the built-in worker, a follow-up edit and a brief edit.
    const db = new Database(w.paths.huntFile("acme"));
    const insert = db.prepare(
      `INSERT INTO retired_prompt_edits
         (target_id, kind, record_id, role, description, opening, follow_up, text, archived)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "acme",
      "definition",
      "worker-recon",
      "worker",
      "Maps first.",
      template("RECON persona."),
      null,
      null,
      1,
    );
    insert.run(
      "acme",
      "definition",
      "challenger-skeptic",
      "challenger",
      "Doubts.",
      template("SKEPTIC on {{ V.goal_id }}."),
      null,
      null,
      0,
    );
    insert.run(
      "acme",
      "definition",
      "worker",
      "worker",
      "Our house worker.",
      template("HOUSE persona."),
      null,
      null,
      0,
    );
    insert.run(
      "acme",
      "definition",
      "importer",
      "importer",
      null,
      null,
      template("FOLLOW-UP edit"),
      null,
      0,
    );
    insert.run(
      "acme",
      "brief",
      "worker-attempt",
      null,
      null,
      null,
      null,
      template("EDITED BRIEF"),
      0,
    );
    db.close();

    await w.run((fleet, stores) => initialiseAgents(fleet, stores, "acme"));
    const folder = join(w.work, "agent_definitions");
    expect(readdirSync(folder).sort()).toEqual([
      "challenger-skeptic.md",
      "challenger.md",
      "goal-agent.md",
      "importer.md",
      "main-agent.md",
      "retired-prompt-edits.txt",
      "worker-recon.md",
      "worker.md",
    ]);
    // The edited built-in is seeded with the target's edit; the customs are files of their
    // role with their own text; the rest is kept, as text nothing sends.
    const read = readAgentFolder(folder);
    expect(read._tag === "read" && read.problems).toEqual([]);
    const agents = read._tag === "read" ? read.agents : [];
    expect(agents.find((agent) => agent.name === "worker")?.persona).toBe(
      "HOUSE persona.",
    );
    expect(agents.find((agent) => agent.name === "worker")?.description).toBe(
      "Our house worker.",
    );
    expect(agents.find((agent) => agent.name === "worker-recon")).toMatchObject(
      {
        role: "worker",
        description: "Maps first.",
        persona: "RECON persona.",
      },
    );
    const skeptic = readFileSync(join(folder, "challenger-skeptic.md"), "utf8");
    expect(skeptic).toContain(
      "# Placeholders like {{ V.name }} are no longer filled",
    );
    expect(readFileSync(join(folder, "worker-recon.md"), "utf8")).toContain(
      "# It was archived in the editor",
    );
    const rest = readFileSync(join(folder, "retired-prompt-edits.txt"), "utf8");
    expect(rest).toContain("EDITED BRIEF");
    expect(rest).toContain("FOLLOW-UP edit");

    // Loaded, and the edits stamped written: a second start writes nothing more.
    const view = await w.run((fleet, stores) =>
      agentFolderView(fleet, stores, "acme"),
    );
    expect(view.folder).toBe(folder);
    expect(view.agents.map((agent) => agent.name).sort()).toEqual([
      "challenger",
      "challenger-skeptic",
      "goal-agent",
      "importer",
      "main-agent",
      "worker",
      "worker-recon",
    ]);
    await w.run((fleet, stores) => initialiseAgents(fleet, stores, "acme"));
    expect(readdirSync(folder)).toHaveLength(8);
    const written = new Database(w.paths.huntFile("acme"));
    expect(
      written
        .query(
          "SELECT count(*) AS n FROM retired_prompt_edits WHERE written_at IS NULL",
        )
        .get(),
    ).toEqual({ n: 0 });
    written.close();
    await w.runtime.dispose();
  });

  test("a target with no workspace has its folder in its data folder", async () => {
    const w = await world(false);
    await w.run((fleet, stores) => initialiseAgents(fleet, stores, "acme"));
    const folder = join(w.paths.targetDirectory("acme"), "agent_definitions");
    expect(existsSync(join(folder, "worker.md"))).toBe(true);
    const view = await w.run((fleet, stores) =>
      agentFolderView(fleet, stores, "acme"),
    );
    expect(view.defaultFolder).toBe(folder);
    expect(view.agents).toHaveLength(5);
    await w.runtime.dispose();
  });

  test("Refresh reads the folder again; without one, the view reads none and holds no agents", async () => {
    const w = await world(true);
    const before = await w.run((fleet, stores) =>
      agentFolderView(fleet, stores, "acme"),
    );
    expect(before.loadedAt).toBeNull();
    expect(before.agents).toEqual([]);
    await w.run((fleet, stores) => initialiseAgents(fleet, stores, "acme"));
    rmSync(join(w.work, "agent_definitions", "challenger.md"));
    const unchanged = await w.run((fleet, stores) =>
      withTargetStore(stores, "acme", (store) => store.agentSet("acme")),
    );
    expect(unchanged?.agents.map((agent) => agent.name)).toContain(
      "challenger",
    );
    const refreshed = await w.run((fleet, stores) =>
      refreshAgents(fleet, stores, "acme"),
    );
    expect(refreshed.agents.map((agent) => agent.name)).not.toContain(
      "challenger",
    );
    await w.runtime.dispose();
  });
});
