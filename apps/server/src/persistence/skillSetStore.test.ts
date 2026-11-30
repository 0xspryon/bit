/**
 * A target's skill records, against a real SQLite file (findings loop F3): every statement
 * of `skillSetStore.ts` — the read, the scan's replace-in-one-transaction, the error-only
 * write — and the columns' own rules.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import type { StoredSkill } from "./skillSetStore";
import { ObservationStore } from "./store";

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-skill-store-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const onStore = <A, E>(
  path: string,
  use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.flatMap(ObservationStore, use).pipe(
      Effect.scoped,
      Effect.provide(ObservationStore.layer(path)),
      Effect.orDie,
    ),
  );

const skill = (
  role: "planner" | "worker",
  folder: string,
  over: Partial<StoredSkill> = {},
): StoredSkill => ({
  role,
  folder,
  name: folder,
  description: `When to open ${folder}.`,
  body: `# ${folder}`,
  fileText: `---\nname: ${folder}\n---\n# ${folder}`,
  problem: null,
  mark: "new",
  loadedAt: 10,
  ...over,
});

describe("a target's skill records", () => {
  test("before any scan a target holds none", async () => {
    const path = newDatabasePath();
    expect(await onStore(path, (store) => store.skillSet("acme"))).toEqual({
      folder: "",
      loadedAt: undefined,
      gone: 0,
      error: undefined,
      skills: [],
    });
  });

  test("a scan's records are read back whole, planner skills first, each by folder; another target's are its own", async () => {
    const path = newDatabasePath();
    const written = [
      skill("worker", "race-window"),
      skill("worker", "broken", {
        name: null,
        description: null,
        body: "",
        fileText: "no front matter",
        problem: "no front matter",
      }),
      skill("planner", "pick-a-thesis", { mark: null }),
      // One name in both roles is two records.
      skill("planner", "race-window", { mark: "changed" }),
    ];
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* store.writeSkillScan(
          { targetId: "acme", folder: "/defs", loadedAt: 20, gone: 3 },
          written,
        );
        yield* store.writeSkillScan(
          { targetId: "globex", folder: "/other", loadedAt: 21, gone: 0 },
          [skill("worker", "only-globex")],
        );
        return {
          acme: yield* store.skillSet("acme"),
          globex: yield* store.skillSet("globex"),
        };
      }),
    );
    expect(read.acme).toEqual({
      folder: "/defs",
      loadedAt: 20,
      gone: 3,
      error: undefined,
      skills: [written[2]!, written[3]!, written[1]!, written[0]!],
    });
    expect(read.globex.skills.map((each) => each.folder)).toEqual([
      "only-globex",
    ]);
  });

  test("the next scan replaces the records: a skill it did not read has no row, and an earlier error is cleared", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* store.writeSkillScan(
          { targetId: "acme", folder: "/defs", loadedAt: 20, gone: 0 },
          [skill("worker", "stays"), skill("worker", "goes")],
        );
        yield* store.keepSkillScan(
          "acme",
          "/defs",
          "could not be read (EACCES)",
        );
        const blocked = yield* store.skillSet("acme");
        yield* store.writeSkillScan(
          { targetId: "acme", folder: "/defs", loadedAt: 30, gone: 1 },
          [skill("worker", "stays", { mark: null })],
        );
        return { blocked, after: yield* store.skillSet("acme") };
      }),
    );
    // A scan that could not read the folder says why, and keeps the records and their time.
    expect(read.blocked.error).toBe("could not be read (EACCES)");
    expect(read.blocked.loadedAt).toBe(20);
    expect(read.blocked.skills.map((each) => each.folder)).toEqual([
      "goes",
      "stays",
    ]);
    expect(read.after).toEqual({
      folder: "/defs",
      loadedAt: 30,
      gone: 1,
      error: undefined,
      skills: [skill("worker", "stays", { mark: null })],
    });
  });

  test("an error before the first scan is kept on its own: no records, never read", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.andThen(
        store.keepSkillScan("acme", "/defs", "'/defs' is not a folder"),
        store.skillSet("acme"),
      ),
    );
    expect(read).toEqual({
      folder: "/defs",
      loadedAt: undefined,
      gone: 0,
      error: "'/defs' is not a folder",
      skills: [],
    });
  });

  test("a scan that fails part-way writes nothing: the records before it stay", async () => {
    const path = newDatabasePath();
    const outcome = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* store.writeSkillScan(
          { targetId: "acme", folder: "/defs", loadedAt: 20, gone: 0 },
          [skill("worker", "kept")],
        );
        // Two records of one folder break the key on the second insert.
        const failed = yield* Effect.result(
          store.writeSkillScan(
            { targetId: "acme", folder: "/defs", loadedAt: 30, gone: 1 },
            [skill("worker", "new-one"), skill("worker", "new-one")],
          ),
        );
        return { failed: failed._tag, after: yield* store.skillSet("acme") };
      }),
    );
    expect(outcome.failed).toBe("Failure");
    expect(outcome.after.loadedAt).toBe(20);
    expect(outcome.after.skills.map((each) => each.folder)).toEqual(["kept"]);
  });

  test("the columns hold their own rules: a role, a folder, a mark, and a problem that is a sentence or absent", async () => {
    const path = newDatabasePath();
    await onStore(path, (store) => store.skillSet("acme"));
    const database = new Database(path);
    const insert = (over: Record<string, string | number | null>): string => {
      const row: Record<string, string | number | null> = {
        $target_id: "acme",
        $role: "worker",
        $folder: "f",
        $problem: null,
        $mark: null,
        $loaded_at: 1,
        ...over,
      };
      try {
        database
          .query(
            "INSERT INTO skill_records (target_id, role, folder, problem, mark, loaded_at) VALUES ($target_id, $role, $folder, $problem, $mark, $loaded_at)",
          )
          .run(row);
        return "written";
      } catch {
        return "refused";
      }
    };
    expect([
      insert({}),
      insert({}),
      insert({ $role: "planner" }),
      insert({ $role: "challenger", $folder: "g" }),
      insert({ $folder: "" }),
      insert({ $folder: "h", $problem: "" }),
      insert({ $folder: "i", $problem: "no name" }),
      insert({ $folder: "j", $mark: "gone" }),
      insert({ $folder: "k", $mark: "changed" }),
    ]).toEqual([
      "written",
      "refused",
      "written",
      "refused",
      "refused",
      "refused",
      "written",
      "refused",
      "written",
    ]);
    database.close();
  });
});
