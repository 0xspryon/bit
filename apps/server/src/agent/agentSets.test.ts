/**
 * A target's agent definitions as records (A10 T2–T7, bug-forge D): the scan over real temp
 * folders and a real target file — seeding an `agents/` with no `.md` file, the new/changed
 * marks, default/edited, file missing, a name claimed twice, an unreadable folder, the old
 * top-level layout, a folder two targets share — and the startup step that writes the
 * retired editor's edits out as files once (goal port slice F).
 *
 * The edits are put straight into `retired_prompt_edits` here, as migration `0016` leaves
 * them (that copy is `migrations.test.ts`'s); `agentSets.p8.test.ts` runs the whole path on
 * a copy of a real P8 database.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AGENT_SEEDED_COMMENT, SEEDED_COMMENT } from "@bit/contracts";
import {
  BUILT_IN_AGENTS,
  agentFileText,
  agentTextHash,
  defaultAgentRevision,
  seededAgentText,
} from "@bit/prompts";
import { Effect, Layer, Logger, ManagedRuntime } from "effect";

import { startRecorder } from "../errors/recorder";
import { initErrorReporting, reportingLogger } from "../errors/reporting";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { readAgentFolder } from "./agentFiles";
import {
  agentDeletePlan,
  agentDetail,
  agentFolderView,
  deleteAgent,
  initialiseAgents,
  refreshAgents,
  scanEveryTargetsAgents,
  setAgentFolder,
} from "./agentSets";
import { agentDefinitionsFor, loadedAgents } from "./promptTexts";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) {
    // A test that took a folder's permissions away gives them back first.
    try {
      chmodSync(join(dir, "shared", "agents"), 0o755);
    } catch {
      /* not every root has one */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const world = async (workspace: boolean, targets = ["acme"]) => {
  const root = mkdtempSync(join(tmpdir(), "bit-agent-sets-"));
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
      for (const targetId of targets) {
        const own = join(root, "ws", targetId);
        mkdirSync(own, { recursive: true });
        yield* registry.register({
          targetId,
          name: targetId,
          scopeNote: "",
          ...(workspace
            ? { workspacePath: targets.length === 1 ? work : own }
            : {}),
        });
      }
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
  const refresh = (targetId = "acme") =>
    run((fleet, stores) => refreshAgents(fleet, stores, targetId));
  const stored = (targetId = "acme") =>
    run((_fleet, stores) =>
      withTargetStore(stores, targetId, (store) => store.agentSet(targetId)),
    );
  return { root, work, paths, run, attempt, refresh, stored, runtime };
};

const template = (text: string) => JSON.stringify([{ kind: "text", text }]);

/** A definition file's text. */
const file = (
  name: string,
  role: string,
  body: string,
  description = `${name} does things.`,
) =>
  `---\nname: ${name}\nrole: ${role}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;

/** One row's display fields, as a string a failing assertion prints whole. */
const row = (agent: {
  name: string;
  label: string;
  mark: string | null;
  state: string;
}) => `${agent.name}:${agent.label}:${agent.mark ?? "-"}:${agent.state}`;

describe("seeding", () => {
  test("a new target's folder is filled in, its empty agents/ seeded with bit's ten defaults, and scanned: each new, each default, each revision recorded", async () => {
    const w = await world(true);
    const view = await w.run((fleet, stores) =>
      Effect.andThen(
        initialiseAgents(fleet, stores, "acme"),
        agentFolderView(fleet, stores, "acme"),
      ),
    );
    const folder = join(w.work, "agent_definitions");
    expect(view.folder).toBe(folder);
    expect(view.agentsFolder).toBe(join(folder, "agents"));
    expect(readdirSync(join(folder, "agents")).sort()).toEqual([
      "butler.md",
      "challenger.md",
      "goal-agent.md",
      "importer.md",
      "main-agent-evaluator.md",
      "main-agent.md",
      "report-reviewer.md",
      "triager.md",
      "worker-evaluator.md",
      "worker.md",
    ]);
    expect(readFileSync(join(folder, "agents", "worker.md"), "utf8")).toContain(
      `# ${AGENT_SEEDED_COMMENT}`,
    );
    expect(view.seeded).toEqual({ count: 10, at: view.loadedAt ?? -1 });
    expect(view.summary).toEqual({
      new: 10,
      changed: 0,
      fileMissing: 0,
      claimedTwice: 0,
      notOffered: 0,
    });
    expect(view.agents.map(row).sort()).toEqual([
      "butler:default:new:loaded",
      "challenger:default:new:loaded",
      "goal-agent:default:new:loaded",
      "importer:default:new:loaded",
      "main-agent-evaluator:default:new:loaded",
      "main-agent:default:new:loaded",
      "report-reviewer:default:new:loaded",
      "triager:default:new:loaded",
      "worker-evaluator:default:new:loaded",
      "worker:default:new:loaded",
    ]);
    const set = await w.stored();
    expect(
      set?.agents.map((agent) => `${agent.name}:${agent.seededRevision ?? ""}`),
    ).toEqual(
      [
        "butler",
        "challenger",
        "goal-agent",
        "importer",
        "main-agent",
        "main-agent-evaluator",
        "report-reviewer",
        "triager",
        "worker",
        "worker-evaluator",
      ].map((name) => `${name}:${defaultAgentRevision(name) ?? "?"}`),
    );
    // The next scan writes nothing, and the marks and the seeded line clear.
    const again = await w.refresh();
    expect(readdirSync(join(folder, "agents"))).toHaveLength(10);
    expect(again.seeded).toBeNull();
    expect(again.agents.map(row).sort()).toEqual([
      "butler:default:-:loaded",
      "challenger:default:-:loaded",
      "goal-agent:default:-:loaded",
      "importer:default:-:loaded",
      "main-agent-evaluator:default:-:loaded",
      "main-agent:default:-:loaded",
      "report-reviewer:default:-:loaded",
      "triager:default:-:loaded",
      "worker-evaluator:default:-:loaded",
      "worker:default:-:loaded",
    ]);
    await w.runtime.dispose();
  });

  test("any scan seeds an agents/ left with no .md file — the records whose files went are kept, marked file missing, until the seed brings them back", async () => {
    const w = await world(true);
    await w.refresh();
    const agents = join(w.work, "agent_definitions", "agents");
    for (const name of readdirSync(agents)) rmSync(join(agents, name));
    writeFileSync(join(agents, "notes.txt"), "not a definition");
    const view = await w.refresh();
    expect(readdirSync(agents).sort()).toEqual([
      "butler.md",
      "challenger.md",
      "goal-agent.md",
      "importer.md",
      "main-agent-evaluator.md",
      "main-agent.md",
      "notes.txt",
      "report-reviewer.md",
      "triager.md",
      "worker-evaluator.md",
      "worker.md",
    ]);
    expect(view.seeded?.count).toBe(10);
    expect(view.summary.fileMissing).toBe(0);
    await w.runtime.dispose();
  });

  test("a folder holding one .md file is not seeded with bit's defaults: its agent is held, and only the triager, the butler, the report reviewer and the two evaluators — defaults added after folders existed — are written beside it, once (findings loop F4, surface tree ST3b-1, F6b, fallback1, workerfb1)", async () => {
    const w = await world(true);
    const agents = join(w.work, "agent_definitions", "agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "solo.md"), file("solo", "worker", "SOLO."));
    const view = await w.refresh();
    expect(readdirSync(agents).sort()).toEqual([
      "butler.md",
      "main-agent-evaluator.md",
      "report-reviewer.md",
      "solo.md",
      "triager.md",
      "worker-evaluator.md",
    ]);
    expect(view.seeded).toEqual({ count: 5, at: view.loadedAt ?? -1 });
    expect(view.agents.map(row).sort()).toEqual([
      "butler:default:new:loaded",
      "main-agent-evaluator:default:new:loaded",
      "report-reviewer:default:new:loaded",
      "solo:custom:new:loaded",
      "triager:default:new:loaded",
      "worker-evaluator:default:new:loaded",
    ]);
    // Removed on purpose: its record is kept (file missing), so it is not written again.
    rmSync(join(agents, "triager.md"));
    rmSync(join(agents, "butler.md"));
    rmSync(join(agents, "report-reviewer.md"));
    rmSync(join(agents, "main-agent-evaluator.md"));
    rmSync(join(agents, "worker-evaluator.md"));
    const after = await w.refresh();
    expect(readdirSync(agents)).toEqual(["solo.md"]);
    expect(after.seeded).toBeNull();
    expect(after.agents.find((agent) => agent.name === "triager")?.state).toBe(
      "file_missing",
    );
    expect(after.agents.find((agent) => agent.name === "butler")?.state).toBe(
      "file_missing",
    );
    await w.runtime.dispose();
  });

  test("an operator's own triager, butler, report reviewer and evaluators' files are never written over, and a folder that has them is given none", async () => {
    const w = await world(true);
    const agents = join(w.work, "agent_definitions", "agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "solo.md"), file("solo", "worker", "SOLO."));
    writeFileSync(
      join(agents, "triager.md"),
      file("triager", "triager", "MY OWN TRIAGER."),
    );
    writeFileSync(
      join(agents, "butler.md"),
      file("butler", "butler", "MY OWN BUTLER."),
    );
    writeFileSync(
      join(agents, "report-reviewer.md"),
      file("report-reviewer", "report_reviewer", "MY OWN REVIEWER."),
    );
    writeFileSync(
      join(agents, "main-agent-evaluator.md"),
      file("main-agent-evaluator", "main_evaluator", "MY OWN EVALUATOR."),
    );
    writeFileSync(
      join(agents, "worker-evaluator.md"),
      file("worker-evaluator", "worker_evaluator", "MY OWN SECOND EVALUATOR."),
    );
    const view = await w.refresh();
    expect(readdirSync(agents).sort()).toEqual([
      "butler.md",
      "main-agent-evaluator.md",
      "report-reviewer.md",
      "solo.md",
      "triager.md",
      "worker-evaluator.md",
    ]);
    expect(
      readFileSync(join(agents, "main-agent-evaluator.md"), "utf8"),
    ).toContain("MY OWN EVALUATOR.");
    expect(readFileSync(join(agents, "report-reviewer.md"), "utf8")).toContain(
      "MY OWN REVIEWER.",
    );
    expect(readFileSync(join(agents, "triager.md"), "utf8")).toContain(
      "MY OWN TRIAGER.",
    );
    expect(readFileSync(join(agents, "butler.md"), "utf8")).toContain(
      "MY OWN BUTLER.",
    );
    expect(view.seeded).toBeNull();
    await w.runtime.dispose();
  });

  test("the old top-level layout is not migrated: agents/ is seeded beside it and the top-level files are ignored", async () => {
    const w = await world(true);
    const folder = join(w.work, "agent_definitions");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "worker-old.md"),
      file("worker-old", "worker", "OLD."),
    );
    const view = await w.refresh();
    expect(existsSync(join(folder, "worker-old.md"))).toBe(true);
    expect(readdirSync(join(folder, "agents"))).toHaveLength(10);
    expect(view.agents.map((agent) => agent.name)).not.toContain("worker-old");
    expect(view.problems).toEqual([]);
    await w.runtime.dispose();
  });

  test("a target with no workspace has its folder in its data folder", async () => {
    const w = await world(false);
    await w.run((fleet, stores) => initialiseAgents(fleet, stores, "acme"));
    const folder = join(w.paths.targetDirectory("acme"), "agent_definitions");
    expect(existsSync(join(folder, "agents", "worker.md"))).toBe(true);
    const view = await w.run((fleet, stores) =>
      agentFolderView(fleet, stores, "acme"),
    );
    expect(view.defaultFolder).toBe(folder);
    expect(view.agents).toHaveLength(10);
    await w.runtime.dispose();
  });
});

describe("a scan", () => {
  test("a changed file updates the stored copy at Refresh and is marked changed once; a default file edited is edited, and the seed line alone does not make it so", async () => {
    const w = await world(true);
    await w.refresh();
    const agents = join(w.work, "agent_definitions", "agents");
    const worker = join(agents, "worker.md");
    const seeded = readFileSync(worker, "utf8");
    // Only the seed comment removed: still bit's default text.
    writeFileSync(worker, seeded.replace(`# ${SEEDED_COMMENT}\n`, ""));
    const quiet = await w.refresh();
    expect(
      quiet.agents.filter((agent) => agent.name === "worker").map(row),
    ).toEqual(["worker:default:-:loaded"]);
    // Nothing runs from the file until the next scan.
    writeFileSync(worker, `${seeded}\nOn bit_demo, never touch payments.\n`);
    const before = await w.run((_fleet, stores) =>
      withTargetStore(stores, "acme", (store) => loadedAgents(store, "acme")),
    );
    expect(
      before.find((agent) => agent.name === "worker")?.persona,
    ).not.toContain("never touch payments");
    const changed = await w.refresh();
    expect(
      changed.agents.filter((agent) => agent.name === "worker").map(row),
    ).toEqual(["worker:edited:changed:loaded"]);
    expect(changed.summary.changed).toBe(1);
    const after = await w.run((_fleet, stores) =>
      withTargetStore(stores, "acme", (store) => loadedAgents(store, "acme")),
    );
    expect(after.find((agent) => agent.name === "worker")?.persona).toContain(
      "never touch payments",
    );
    const next = await w.refresh();
    expect(
      next.agents.filter((agent) => agent.name === "worker").map(row),
    ).toEqual(["worker:edited:-:loaded"]);
    await w.runtime.dispose();
  });

  test("a file that disappears leaves its agent, marked file missing, running on its stored text; it comes back under any file name and is relinked", async () => {
    const w = await world(true);
    await w.refresh();
    const agents = join(w.work, "agent_definitions", "agents");
    writeFileSync(
      join(agents, "boundary.md"),
      file("boundary", "challenger", "BOUNDARY text."),
    );
    await w.refresh();
    renameSync(join(agents, "boundary.md"), join(w.root, "boundary.md"));
    const gone = await w.refresh();
    const boundary = gone.agents.find((agent) => agent.name === "boundary");
    expect(boundary === undefined ? "none" : row(boundary)).toBe(
      "boundary:custom:-:file_missing",
    );
    expect(gone.summary.fileMissing).toBe(1);
    // Still a challenger sessions can run as; still listed for settings that name it.
    const persona = await w.run((_fleet, stores) =>
      withTargetStore(stores, "acme", (store) => loadedAgents(store, "acme")),
    );
    expect(persona.find((agent) => agent.name === "boundary")?.persona).toBe(
      "BOUNDARY text.",
    );
    const offered = await w.run((_fleet, stores) =>
      withTargetStore(stores, "acme", (store) =>
        agentDefinitionsFor(store, "acme"),
      ),
    );
    expect(
      offered
        .filter((each) => each.id === "boundary")
        .map((each) => `${each.id}:${each.state ?? ""}`),
    ).toEqual(["boundary:file_missing"]);
    // Back under another name: relinked, loaded, no longer missing.
    renameSync(join(w.root, "boundary.md"), join(agents, "edges.md"));
    const back = await w.refresh();
    const again = back.agents.find((agent) => agent.name === "boundary");
    expect(again === undefined ? "none" : `${row(again)}:${again.file}`).toBe(
      "boundary:custom:-:loaded:edges.md",
    );
    await w.runtime.dispose();
  });

  test("a duplicate of a name in use keeps the agent on its last loaded text, marked claimed twice; both files are not offered", async () => {
    const w = await world(true);
    await w.refresh();
    const agents = join(w.work, "agent_definitions", "agents");
    writeFileSync(
      join(agents, "logic-bugs.md"),
      file("logic-bugs", "challenger", "FIRST."),
    );
    await w.refresh();
    writeFileSync(
      join(agents, "logic-bugs copy.md"),
      file("logic-bugs", "challenger", "SECOND."),
    );
    writeFileSync(join(agents, "twin-a.md"), file("twin", "worker", "A."));
    writeFileSync(join(agents, "twin-b.md"), file("twin", "worker", "B."));
    const view = await w.refresh();
    const logic = view.agents.find((agent) => agent.name === "logic-bugs");
    expect(
      logic === undefined
        ? "none"
        : `${row(logic)}:${logic.claimedBy.join("|")}`,
    ).toBe(
      "logic-bugs:custom:-:claimed_twice:logic-bugs copy.md|logic-bugs.md",
    );
    // A duplicate nobody held before is only listed as not offered.
    expect(view.agents.map((agent) => agent.name)).not.toContain("twin");
    expect(view.problems.map((problem) => problem.file)).toEqual([
      "logic-bugs copy.md",
      "logic-bugs.md",
      "twin-a.md",
      "twin-b.md",
    ]);
    expect(view.summary).toMatchObject({ claimedTwice: 1, notOffered: 4 });
    const persona = await w.run((_fleet, stores) =>
      withTargetStore(stores, "acme", (store) => loadedAgents(store, "acme")),
    );
    expect(persona.find((agent) => agent.name === "logic-bugs")?.persona).toBe(
      "FIRST.",
    );
    await w.runtime.dispose();
  });

  test("an unreadable folder keeps its last list and says so; nothing is marked", async () => {
    const w = await world(true);
    const shared = join(w.root, "shared");
    mkdirSync(shared);
    await w.run((fleet, stores) =>
      setAgentFolder(fleet, stores, "acme", shared),
    );
    chmodSync(join(shared, "agents"), 0o000);
    const view = await w.refresh();
    chmodSync(join(shared, "agents"), 0o755);
    expect(view.error).toContain("could not be read");
    expect(view.agents.map(row).sort()).toEqual([
      "butler:default:new:loaded",
      "challenger:default:new:loaded",
      "goal-agent:default:new:loaded",
      "importer:default:new:loaded",
      "main-agent-evaluator:default:new:loaded",
      "main-agent:default:new:loaded",
      "report-reviewer:default:new:loaded",
      "triager:default:new:loaded",
      "worker-evaluator:default:new:loaded",
      "worker:default:new:loaded",
    ]);
    await w.runtime.dispose();
  });

  test("a typed path must be absolute and its folder or the folder it goes in must exist; a missing folder is made and seeded", async () => {
    const w = await world(true);
    const refused = await w.attempt((fleet, stores) =>
      setAgentFolder(fleet, stores, "acme", "relative/agents"),
    );
    expect(refused._tag === "Failure" && refused.failure._tag).toBe(
      "AgentFolderInvalid",
    );
    const deep = await w.attempt((fleet, stores) =>
      setAgentFolder(fleet, stores, "acme", join(w.root, "no", "such", "dir")),
    );
    expect(deep._tag === "Failure" && String(deep.failure.message)).toContain(
      "neither does the folder it would go in",
    );
    const made = join(w.root, "fresh-defs");
    const view = await w.run((fleet, stores) =>
      setAgentFolder(fleet, stores, "acme", `${made}/`),
    );
    expect(view.folder).toBe(made);
    expect(readdirSync(join(made, "agents"))).toHaveLength(10);
    await w.runtime.dispose();
  });

  test("a folder two targets share: the second never seeds it, adopts the seeded revision, and a delete on one touches neither the file nor the other", async () => {
    const w = await world(true, ["acme", "beta"]);
    const shared = join(w.root, "shared");
    mkdirSync(shared);
    await w.run((fleet, stores) =>
      setAgentFolder(fleet, stores, "acme", shared),
    );
    const agents = join(shared, "agents");
    writeFileSync(join(agents, "race.md"), file("race", "worker", "RACE."));
    await w.refresh("acme");
    await w.run((fleet, stores) =>
      setAgentFolder(fleet, stores, "beta", shared),
    );
    expect(readdirSync(agents)).toHaveLength(11);
    const beta = await w.stored("beta");
    expect(
      beta?.agents.find((agent) => agent.name === "worker")?.seededRevision,
    ).toBe(defaultAgentRevision("worker"));
    // acme scans while race.md is away; it comes back before beta's scan.
    renameSync(join(agents, "race.md"), join(w.root, "race.md"));
    await w.refresh("acme");
    renameSync(join(w.root, "race.md"), join(agents, "race.md"));
    await w.refresh("beta");
    // acme's record is file missing (its last scan), so Delete is offered there; the dialog
    // names beta, which reads the same folder (A10 T7b).
    const plan = await w.run((fleet, stores) =>
      agentDeletePlan(fleet, stores, "acme", "race"),
    );
    expect(`${String(plan.deletable)}:${plan.otherTargets.join(",")}`).toBe(
      "true:beta",
    );
    // An archived target reading the same folder is not named (D review 2 N-3): it scans
    // nothing and shows nothing.
    await w.run((fleet) => fleet.archive("beta"));
    const archived = await w.run((fleet, stores) =>
      agentDeletePlan(fleet, stores, "acme", "race"),
    );
    expect(archived.otherTargets).toEqual([]);
    const control = new Database(w.paths.controlFile);
    control.run("UPDATE targets SET archived_at = NULL WHERE id = 'beta'");
    control.close();
    const deleted = await w.run((fleet, stores) =>
      deleteAgent(fleet, stores, "acme", "race"),
    );
    expect(deleted.agents.map((agent) => agent.name)).not.toContain("race");
    // …and the file is untouched, beta still holds it.
    expect(readFileSync(join(agents, "race.md"), "utf8")).toContain("RACE.");
    const betaView = await w.run((fleet, stores) =>
      agentFolderView(fleet, stores, "beta"),
    );
    expect(
      betaView.agents.filter((agent) => agent.name === "race").map(row),
    ).toEqual(["race:custom:-:loaded"]);
    // acme's next scan finds the file again.
    const again = await w.refresh("acme");
    expect(
      again.agents.filter((agent) => agent.name === "race").map(row),
    ).toEqual(["race:custom:new:loaded"]);
    await w.runtime.dispose();
  });

  test("Delete is refused while the file is in the folder; the read-only view shows the file, its comment, and bit's newer default only when bit's default moved", async () => {
    const w = await world(true);
    await w.refresh();
    const refused = await w.attempt((fleet, stores) =>
      deleteAgent(fleet, stores, "acme", "worker"),
    );
    expect(refused._tag === "Failure" && refused.failure._tag).toBe(
      "AgentDeleteRefused",
    );
    expect(
      refused._tag === "Failure" ? String(refused.failure.message) : "",
    ).toContain("bit never deletes a file");
    const detail = await w.run((fleet, stores) =>
      agentDetail(fleet, stores, "acme", "worker"),
    );
    expect(detail.path).toBe(
      join(w.work, "agent_definitions", "agents", "worker.md"),
    );
    expect(detail.comments).toEqual([AGENT_SEEDED_COMMENT]);
    expect(detail.newerDefault).toBeNull();
    // As if an older bit seeded it: the file is an older default, edited since.
    const db = new Database(w.paths.huntFile("acme"));
    db.query(
      "UPDATE agent_records SET seeded_revision = 'older', text_hash = 'edited' WHERE name = 'worker'",
    ).run();
    db.close();
    const older = await w.run((fleet, stores) =>
      agentDetail(fleet, stores, "acme", "worker"),
    );
    expect(older.newerDefault).toBe(
      BUILT_IN_AGENTS.find((agent) => agent.name === "worker")?.persona ?? "",
    );
    await w.runtime.dispose();
  });
});

describe("a file still in the folder is never missing (fix 1, M1)", () => {
  test("a YAML typo: listed under not offered with its reason, the agent keeps running on its stored text, Delete is refused; fixed, it is loaded again with no mark", async () => {
    const w = await world(true);
    await w.refresh();
    const agents = join(w.work, "agent_definitions", "agents");
    const path = join(agents, "challenger.md");
    const good = readFileSync(path, "utf8");
    writeFileSync(path, good.replace("role: challenger", "role: [challenger"));
    const broken = await w.refresh();
    const challenger = broken.agents.find(
      (agent) => agent.name === "challenger",
    );
    expect(
      challenger === undefined
        ? "none"
        : `${row(challenger)}:${challenger.file}`,
    ).toBe("challenger:default:-:file_not_offered:challenger.md");
    expect(broken.summary).toMatchObject({ fileMissing: 0, notOffered: 1 });
    expect(
      broken.problems.map((problem) => `${problem.file}: ${problem.problem}`),
    ).toEqual([
      expect.stringContaining(
        "challenger.md: the front matter is not valid YAML",
      ),
    ]);
    // Still runs on its stored text where it is chosen; not offered for a new pick.
    const persona = await w.run((_fleet, stores) =>
      withTargetStore(stores, "acme", (store) => loadedAgents(store, "acme")),
    );
    expect(persona.find((agent) => agent.name === "challenger")?.persona).toBe(
      BUILT_IN_AGENTS.find((agent) => agent.name === "challenger")?.persona,
    );
    const offered = await w.run((_fleet, stores) =>
      withTargetStore(stores, "acme", (store) =>
        agentDefinitionsFor(store, "acme"),
      ),
    );
    expect(
      offered
        .filter((each) => each.id === "challenger")
        .map((each) => `${each.id}:${each.state ?? ""}`),
    ).toEqual(["challenger:file_not_offered"]);
    // Not missing, so not deletable: the plan says so and Delete is refused.
    const plan = await w.run((fleet, stores) =>
      agentDeletePlan(fleet, stores, "acme", "challenger"),
    );
    expect(`${plan.state}:${String(plan.deletable)}`).toBe(
      "file_not_offered:false",
    );
    const refused = await w.attempt((fleet, stores) =>
      deleteAgent(fleet, stores, "acme", "challenger"),
    );
    expect(
      refused._tag === "Failure" ? String(refused.failure.message) : "deleted",
    ).toContain(
      "Remove the file from the folder first. Delete is offered once bit sees the file missing.",
    );
    // Fixed: loaded again from the same file, and nothing marks it.
    writeFileSync(path, good);
    const fixed = await w.refresh();
    expect(
      fixed.agents.filter((agent) => agent.name === "challenger").map(row),
    ).toEqual(["challenger:default:-:loaded"]);
    expect(fixed.summary).toMatchObject({ fileMissing: 0, notOffered: 0 });
    await w.runtime.dispose();
  });

  test("a file renamed onto a name another file has: the name it held is missing, not 'not offered' (bug-forge C3, D review 2 N-1)", async () => {
    const w = await world(true);
    await w.refresh();
    const agents = join(w.work, "agent_definitions", "agents");
    writeFileSync(
      join(agents, "racer.md"),
      "---\nname: racer\nrole: worker\ndescription: Races.\n---\n\nRACE.\n",
    );
    await w.refresh();
    // racer.md now names `worker`, which worker.md defines too: a duplicate.
    writeFileSync(
      join(agents, "racer.md"),
      "---\nname: worker\nrole: worker\ndescription: Races.\n---\n\nRACE.\n",
    );
    const view = await w.refresh();
    expect(
      view.agents
        .filter((agent) => agent.name === "racer" || agent.name === "worker")
        .map(row),
    ).toEqual([
      "racer:custom:-:file_missing",
      "worker:default:-:claimed_twice",
    ]);
    await w.runtime.dispose();
  });

  test("a file bit cannot read: not offered (EACCES), never missing, not deletable", async () => {
    const w = await world(true);
    await w.refresh();
    const path = join(w.work, "agent_definitions", "agents", "worker.md");
    chmodSync(path, 0o000);
    try {
      const view = await w.refresh();
      expect(
        view.agents.filter((agent) => agent.name === "worker").map(row),
      ).toEqual(["worker:default:-:file_not_offered"]);
      expect(
        view.problems.map((problem) => `${problem.file}: ${problem.problem}`),
      ).toEqual(["worker.md: could not be read (EACCES)"]);
      expect(view.summary.fileMissing).toBe(0);
      const plan = await w.run((fleet, stores) =>
        agentDeletePlan(fleet, stores, "acme", "worker"),
      );
      expect(plan.deletable).toBe(false);
    } finally {
      chmodSync(path, 0o644);
    }
    await w.runtime.dispose();
  });

  test("a file that now names another agent no longer defines this one: that one is missing, the new name is new", async () => {
    const w = await world(true);
    await w.refresh();
    const path = join(w.work, "agent_definitions", "agents", "challenger.md");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace("name: challenger", "name: edges"),
    );
    const view = await w.refresh();
    expect(
      view.agents
        .filter(
          (agent) => agent.name === "challenger" || agent.name === "edges",
        )
        .map(row)
        .sort(),
    ).toEqual(["challenger:default:-:file_missing", "edges:custom:new:loaded"]);
    await w.runtime.dispose();
  });
});

describe("labels, the newer default, and the folder (fix 1, L3 and the nits)", () => {
  test("a default name whose file is the text bit seeded — an older default — is default, not edited (R01)", async () => {
    const w = await world(true);
    await w.refresh();
    const path = join(w.work, "agent_definitions", "agents", "worker.md");
    writeFileSync(
      path,
      `${readFileSync(path, "utf8")}\nAn older bit's last line.\n`,
    );
    const edited = await w.refresh();
    expect(
      edited.agents.filter((agent) => agent.name === "worker").map(row),
    ).toEqual(["worker:edited:changed:loaded"]);
    // As if an older bit had seeded exactly this text: its revision is the file's hash.
    const db = new Database(w.paths.huntFile("acme"));
    db.query(
      "UPDATE agent_records SET seeded_revision = text_hash WHERE name = 'worker'",
    ).run();
    db.close();
    const view = await w.run((fleet, stores) =>
      agentFolderView(fleet, stores, "acme"),
    );
    expect(
      view.agents.filter((agent) => agent.name === "worker").map(row),
    ).toEqual(["worker:default:changed:loaded"]);
    await w.runtime.dispose();
  });

  test("bit's newer default is not offered for a file that already holds bit's current default text (R06)", async () => {
    const w = await world(true);
    await w.refresh();
    // Seeded by an older bit, but the file is today's default text.
    const db = new Database(w.paths.huntFile("acme"));
    db.query(
      "UPDATE agent_records SET seeded_revision = 'older' WHERE name = 'worker'",
    ).run();
    db.close();
    const detail = await w.run((fleet, stores) =>
      agentDetail(fleet, stores, "acme", "worker"),
    );
    expect(`${detail.agent.label}:${String(detail.newerDefault)}`).toBe(
      "default:null",
    );
    await w.runtime.dispose();
  });

  test("the old layout's top-level .md files are listed as ignored, and a typed path is stored normalised (N3)", async () => {
    const w = await world(true);
    const folder = join(w.work, "agent_definitions");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "worker-old.md"),
      file("worker-old", "worker", "OLD."),
    );
    writeFileSync(join(folder, "notes.txt"), "not markdown");
    const view = await w.refresh();
    expect(view.ignoredFiles).toEqual(["worker-old.md"]);
    const set = await w.run((fleet, stores) =>
      setAgentFolder(
        fleet,
        stores,
        "acme",
        `  ${w.work}/./x/../agent_definitions//  `,
      ),
    );
    expect(set.folder).toBe(folder);
    expect((await w.stored())?.folder).toBe(folder);
    await w.runtime.dispose();
  });
});

describe("a seeded default left as bit seeded it follows bit's newer default (Follow-ups L, fui R1-n2)", () => {
  const spec = (name: string) => {
    const agent = BUILT_IN_AGENTS.find((each) => each.name === name);
    if (agent === undefined) throw new Error(`no built-in ${name}`);
    return agent;
  };
  /** What an older bit seeded: an older persona, under the line agent files carried then. */
  const olderSeed = (name: string, persona: string) =>
    agentFileText({ ...spec(name), persona }, [SEEDED_COMMENT]);
  /** As if an older bit had seeded each text into its name's file: the files, and their records. */
  const seededByOlderBit = async (
    w: Awaited<ReturnType<typeof world>>,
    texts: Readonly<Record<string, string>>,
    targetId = "acme",
    agents = join(w.work, "agent_definitions", "agents"),
  ) => {
    for (const [name, text] of Object.entries(texts))
      writeFileSync(join(agents, `${name}.md`), text);
    await w.refresh(targetId);
    const db = new Database(w.paths.huntFile(targetId));
    for (const [name, text] of Object.entries(texts))
      db.query(
        "UPDATE agent_records SET seeded_revision = ? WHERE name = ?",
      ).run(agentTextHash(text), name);
    db.close();
  };

  test("the new line moves no default's revision: a file under either line hashes alike", () => {
    const triager = spec("triager");
    const today = seededAgentText(triager);
    expect(today).toContain(`# ${AGENT_SEEDED_COMMENT}`);
    expect(
      agentTextHash(
        today.replace(`# ${AGENT_SEEDED_COMMENT}`, `# ${SEEDED_COMMENT}`),
      ),
    ).toBe(defaultAgentRevision("triager") ?? "");
  });

  test("an unedited older triager is brought up to date at the next scan; an edited older worker is left alone and keeps bit's newer default in its view", async () => {
    const w = await world(true);
    await w.refresh();
    const agents = join(w.work, "agent_definitions", "agents");
    const oldTriager = olderSeed(
      "triager",
      "You check a worker's positive. Between dismissed and couldn't check, choose couldn't check.",
    );
    const oldWorker = olderSeed("worker", "You are an older worker.");
    await seededByOlderBit(w, { triager: oldTriager, worker: oldWorker });
    // …and then the operator edited the worker.
    const editedWorker = `${oldWorker}\nMy own last line.\n`;
    writeFileSync(join(agents, "worker.md"), editedWorker);
    const before = await w.run((fleet, stores) =>
      agentFolderView(fleet, stores, "acme"),
    );
    expect(
      before.agents
        .filter((agent) => ["triager", "worker"].includes(agent.name))
        .map(row),
    ).toEqual([
      "triager:default:changed:loaded",
      "worker:default:changed:loaded",
    ]);

    const view = await w.refresh();
    expect(readFileSync(join(agents, "triager.md"), "utf8")).toBe(
      seededAgentText(spec("triager")),
    );
    expect(readFileSync(join(agents, "worker.md"), "utf8")).toBe(editedWorker);
    expect(readdirSync(agents).filter((name) => name.startsWith("."))).toEqual(
      [],
    );
    expect(
      view.agents
        .filter((agent) => ["triager", "worker"].includes(agent.name))
        .map(row),
    ).toEqual([
      "triager:default:changed:loaded",
      "worker:edited:changed:loaded",
    ]);
    const records = await w.stored();
    expect(
      records?.agents.find((agent) => agent.name === "triager")?.seededRevision,
    ).toBe(defaultAgentRevision("triager"));
    // What runs is the new persona.
    expect(
      records?.agents.find((agent) => agent.name === "triager")?.persona.trim(),
    ).toBe(spec("triager").persona.trim());
    const triager = await w.run((fleet, stores) =>
      agentDetail(fleet, stores, "acme", "triager"),
    );
    expect(triager.newerDefault).toBeNull();
    expect(triager.comments).toEqual([AGENT_SEEDED_COMMENT]);
    const worker = await w.run((fleet, stores) =>
      agentDetail(fleet, stores, "acme", "worker"),
    );
    expect(worker.newerDefault).toBe(spec("worker").persona);

    // Once: the next scan writes nothing and marks nothing.
    const again = await w.refresh();
    expect(
      again.agents
        .filter((agent) => ["triager", "worker"].includes(agent.name))
        .map(row),
    ).toEqual(["triager:default:-:loaded", "worker:edited:-:loaded"]);
    expect(readFileSync(join(agents, "worker.md"), "utf8")).toBe(editedWorker);
    await w.runtime.dispose();
  });

  test("an older default bit cannot read is skipped and left as it was; the rest of the scan goes on, a new custom file included (Follow-ups M, ful R1-L3)", async () => {
    const w = await world(true);
    await w.refresh();
    const agents = join(w.work, "agent_definitions", "agents");
    const oldTriager = olderSeed("triager", "An older triager persona.");
    await seededByOlderBit(w, { triager: oldTriager });
    const path = join(agents, "triager.md");
    writeFileSync(join(agents, "extra.md"), file("extra", "worker", "EXTRA."));
    chmodSync(path, 0o000);
    try {
      const view = await w.refresh();
      expect(
        view.agents
          .filter((agent) => ["triager", "extra"].includes(agent.name))
          .map(row)
          .sort(),
      ).toEqual([
        "extra:custom:new:loaded",
        "triager:default:-:file_not_offered",
      ]);
      expect(
        readdirSync(agents).filter((name) => name.startsWith(".")),
      ).toEqual([]);
    } finally {
      chmodSync(path, 0o644);
    }
    expect(readFileSync(path, "utf8")).toBe(oldTriager);
    await w.runtime.dispose();
  });

  test("a folder two targets share: one brings the file up to date, and the other then records today's revision", async () => {
    const w = await world(true, ["acme", "beta"]);
    const shared = join(w.root, "shared");
    mkdirSync(shared);
    for (const target of ["acme", "beta"])
      await w.run((fleet, stores) =>
        setAgentFolder(fleet, stores, target, shared),
      );
    const agents = join(shared, "agents");
    const oldTriager = olderSeed("triager", "An older triager persona.");
    await seededByOlderBit(w, { triager: oldTriager }, "acme", agents);
    await seededByOlderBit(w, { triager: oldTriager }, "beta", agents);
    await w.refresh("acme");
    await w.refresh("beta");
    expect(readFileSync(join(agents, "triager.md"), "utf8")).toBe(
      seededAgentText(spec("triager")),
    );
    const beta = await w.stored("beta");
    expect(
      beta?.agents.find((agent) => agent.name === "triager")?.seededRevision,
    ).toBe(defaultAgentRevision("triager"));
    await w.runtime.dispose();
  });
});

describe("the retired editor's edits", () => {
  test("the first scan writes them into agents/ once, seeding an edited built-in with the target's edit", async () => {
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
    const folder = join(w.work, "agent_definitions", "agents");
    expect(readdirSync(folder).sort()).toEqual([
      "butler.md",
      "challenger-skeptic.md",
      "challenger.md",
      "goal-agent.md",
      "importer.md",
      "main-agent-evaluator.md",
      "main-agent.md",
      "report-reviewer.md",
      "retired-prompt-edits.txt",
      "triager.md",
      "worker-evaluator.md",
      "worker.md",
    ]);
    const read = readAgentFolder(folder);
    expect(read._tag === "read" && read.problems).toEqual([]);
    const agents = read._tag === "read" ? read.agents : [];
    expect(agents.find((agent) => agent.name === "worker")?.persona).toBe(
      "HOUSE persona.",
    );
    expect(
      agents.find((agent) => agent.name === "worker-recon"),
    ).toBeUndefined();
    const rest = readFileSync(join(folder, "retired-prompt-edits.txt"), "utf8");
    expect(rest).toContain("EDITED BRIEF");
    expect(rest).toContain("FOLLOW-UP edit");
    expect(rest).toContain("name: worker-recon\nrole: worker");

    const view = await w.run((fleet, stores) =>
      agentFolderView(fleet, stores, "acme"),
    );
    // The edited built-in is bit's name with other text: edited, never "default".
    expect(
      view.agents.filter((agent) => agent.name === "worker").map(row),
    ).toEqual(["worker:edited:new:loaded"]);
    await w.refresh();
    expect(readdirSync(folder)).toHaveLength(12);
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
});

describe("the launch scan and a target that is not ready (er fix 1, M2)", () => {
  /** Runs one launch scan on `fleetRoot` with `fleetOf` over the real fleet; levels and events back. */
  const scanOnce = async (
    fleetRoot: string,
    fleetOf: (fleet: FleetStore["Service"]) => FleetStore["Service"] = (
      fleet,
    ) => fleet,
  ) => {
    const fleet = FleetStore.layer(fleetRootsAt(fleetRoot));
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(fleet, TargetStores.layer.pipe(Layer.provide(fleet))),
    );
    const recorder = await startRecorder();
    const reporter = await initErrorReporting({
      dsn: recorder.dsn,
      release: "bit@0.0.0-test",
      environment: "test",
      processHandlers: false,
    });
    if (reporter === undefined) throw new Error("reporting did not start");
    const levels: string[] = [];
    const capture = Logger.make((options) => {
      levels.push(options.logLevel);
    });
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const registry = yield* FleetStore;
          yield* registry.migrateFleet();
          yield* scanEveryTargetsAgents(fleetOf(registry), yield* TargetStores);
        }).pipe(
          Effect.orDie,
          Effect.provide(Logger.layer([capture, reportingLogger(reporter)])),
        ),
      );
      await reporter.flush(2_000);
      return {
        loud: levels.filter((level) => level === "Error" || level === "Warn"),
        events: recorder.envelopes().length,
      };
    } finally {
      await reporter.close(2_000);
      await recorder.stop();
      await runtime.dispose();
    }
  };

  test("a target whose folder went away is passed by: no ERROR, nothing reported, the other target scanned", async () => {
    const w = await world(true, ["acme", "beta"]);
    const directory = w.paths.targetDirectory("beta");
    await w.runtime.dispose();
    // The disk beta lived on is unplugged while the server is stopped.
    renameSync(directory, `${directory}.unplugged`);
    const fleetRoot = join(w.root, "fleet");
    const scanned = await scanOnce(fleetRoot);
    expect(scanned).toEqual({ loud: [], events: 0 });
    // acme was scanned all the same: its default folder is seeded.
    expect(
      readdirSync(join(w.root, "ws", "acme", "agent_definitions", "agents"))
        .length,
    ).toBeGreaterThan(0);
  });

  test("a new failure in the scan of a ready target still logs at Error and reports", async () => {
    const w = await world(true, ["acme"]);
    await w.runtime.dispose();
    const scanned = await scanOnce(join(w.root, "fleet"), (fleet) => ({
      ...fleet,
      target: () => Effect.die(new Error("the control database broke")),
    }));
    expect(scanned.loud).toEqual(["Error"]);
    expect(scanned.events).toBe(1);
  });
});
