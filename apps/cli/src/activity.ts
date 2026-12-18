/**
 * What a stop would interrupt: how many goals are running and how many agent processes bit
 * holds. `bit stop` and `bit upgrade` say so and ask before stopping when either is not
 * zero (release design §3).
 *
 * Read-only, and from the files rather than the server: a server that does not answer is
 * the case where an operator most needs to know what a stop would end. Goals are the rows
 * with status `running` in each target's database (`goals.status`, migration `0005`);
 * agents are the owned-process records the server keeps for every harness process it
 * starts (`apps/server/src/harness/ownedProcesses.ts`).
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import type { FleetRoots } from "@bit/server/backups";
import { readOnlySqliteLayer } from "@bit/server/sql";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/** `ownedProcessDirectory`'s layout, under the config folder. */
const OWNED_PROCESSES = join("harness", "owned-processes");

const runningGoals = (file: string): Effect.Effect<number> =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'goals'`;
      if (tables.length === 0) return 0;
      const rows = yield* sql<{ readonly running: number }>`
        SELECT count(*) AS running FROM goals WHERE status = 'running'`;
      return rows[0]?.running ?? 0;
    }).pipe(Effect.provide(readOnlySqliteLayer(file))),
  ).pipe(
    // A file that cannot be read is not counted: the question is what a stop interrupts,
    // and the server reports an unreadable target itself.
    Effect.orElseSucceed(() => 0),
  );

export const runningActivity = (
  roots: FleetRoots,
): Promise<{ readonly goals: number; readonly agents: number }> =>
  Effect.runPromise(
    Effect.gen(function* () {
      let goals = 0;
      if (existsSync(roots.huntRoot)) {
        for (const entry of readdirSync(roots.huntRoot, {
          withFileTypes: true,
        })) {
          if (!entry.isDirectory()) continue;
          const file = join(roots.huntRoot, entry.name, "hunt.sqlite");
          if (existsSync(file)) goals += yield* runningGoals(file);
        }
      }
      const records = join(roots.configDir, OWNED_PROCESSES);
      const agents = existsSync(records)
        ? readdirSync(records, { withFileTypes: true }).filter(
            (entry) => entry.isFile() && entry.name.endsWith(".json"),
          ).length
        : 0;
      return { goals, agents };
    }),
  );
