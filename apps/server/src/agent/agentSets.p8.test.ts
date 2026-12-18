/**
 * The migration path on a copy of a real P8 database (goal port slice F): a fleet made by
 * the P8 build, with custom workers and a custom challenger made in the in-app editor, an
 * edited built-in worker and an edited brief, goal defaults naming the customs and an
 * intent with a suggested custom worker.
 *
 * Runs only when `BIT_P8_FIXTURE` names that fleet's folder (the evidence of slice F holds
 * one); it is copied, never written in place. What it checks: `0016` applies, the launch
 * scan (bug-forge D) writes every custom out as a file of its role into the target's own folder — an
 * archived one into `retired-prompt-edits.txt` instead, so it is not offered again (fix 1,
 * F review L1) — and the other edits there too, and the settings that named the customs by
 * id now name loaded agents — the names are the ids.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  cpSync,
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

import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { agentDefinitionsFor } from "./promptTexts";
import { scanEveryTargetsAgents } from "./agentSets";

const FIXTURE = process.env["BIT_P8_FIXTURE"];
const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(FIXTURE === undefined || !existsSync(FIXTURE ?? ""))(
  "a P8 database's custom definitions become files (goal port slice F)",
  () => {
    test("0016 applies, every custom is written once into its target's folder, and the goal settings name loaded agents", async () => {
      const root = mkdtempSync(join(tmpdir(), "bit-p8-fixture-"));
      roots.push(root);
      const fleetRoot = join(root, "fleet");
      cpSync(FIXTURE ?? "", fleetRoot, { recursive: true });
      // The fixture's workspaces were temporary folders: point them at fresh ones.
      const control = new Database(join(fleetRoot, "control.sqlite"));
      for (const id of ["acme", "beta"]) {
        mkdirSync(join(root, "ws", id), { recursive: true });
        control
          .query("UPDATE targets SET workspace_path = ? WHERE id = ?")
          .run(join(root, "ws", id), id);
      }
      control.close();

      const fleet = FleetStore.layer(fleetRootsAt(fleetRoot));
      const runtime = ManagedRuntime.make(
        Layer.mergeAll(fleet, TargetStores.layer.pipe(Layer.provide(fleet))),
      );
      const outcome = await runtime.runPromise(
        Effect.gen(function* () {
          const registry = yield* FleetStore;
          const stores = yield* TargetStores;
          const swept = yield* registry.migrateFleet();
          yield* scanEveryTargetsAgents(registry, stores);
          // Twice, as two launch scans would: nothing is written twice.
          yield* scanEveryTargetsAgents(registry, stores);
          const acme = yield* withTargetStore(stores, "acme", (store) =>
            Effect.all({
              definitions: agentDefinitionsFor(store, "acme"),
              defaults: store.goalDefaults("acme"),
            }),
          );
          return { swept, acme };
        }).pipe(Effect.orDie),
      );
      await runtime.dispose();

      expect(outcome.swept.map((each) => each.state)).toEqual([
        "ready",
        "ready",
      ]);
      // bug-forge D: the definitions are in the folder's `agents/` half.
      const acme = join(root, "ws", "acme", "agent_definitions", "agents");
      expect(readdirSync(acme).sort()).toEqual([
        "challenger-skeptic.md",
        "challenger.md",
        "goal-agent.md",
        "importer.md",
        "main-agent.md",
        "retired-prompt-edits.txt",
        "worker-recon.md",
        "worker.md",
      ]);
      expect(readFileSync(join(acme, "worker-recon.md"), "utf8")).toContain(
        "You are RECON, a careful mapper.",
      );
      expect(readFileSync(join(acme, "worker.md"), "utf8")).toContain(
        "You are the HOUSE worker. Be terse.",
      );
      // Archived in the editor: kept as text, not a file the folder offers (fix 1, L1).
      const retired = readFileSync(
        join(acme, "retired-prompt-edits.txt"),
        "utf8",
      );
      expect(retired).toContain("EDITED BRIEF");
      expect(retired).toContain(
        "## 'worker-racer' (worker, archived in the editor)",
      );
      expect(retired).toContain("name: worker-racer");
      expect(
        readdirSync(join(root, "ws", "beta", "agent_definitions", "agents")),
      ).toHaveLength(6);

      const names = outcome.acme.definitions.map(
        (each) => `${each.role}:${each.id}`,
      );
      expect(names).toContain("challenger:challenger-skeptic");
      expect(names).toContain("worker:worker-recon");
      expect(names).not.toContain("worker:worker-racer");
      // The defaults made before files named the customs by id: those ids are loaded names.
      const chain = outcome.acme.defaults?.settings.plannerChain.map(
        (agent) => agent.definitionId,
      );
      expect(chain).toEqual(["challenger-skeptic", "main-agent"]);
      expect(outcome.acme.defaults?.settings.defaultWorker.definitionId).toBe(
        "worker-recon",
      );
    });
  },
);
