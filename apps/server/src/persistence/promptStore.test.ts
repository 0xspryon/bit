/**
 * A target's edits of bit's definitions and briefs, against a real SQLite file.
 *
 * - **Rows store edits only**: an unedited built-in has no row and reads as bit's text.
 * - **Every send reads the current text**: what `definitionText` / `briefText` answer moves
 *   with each save and reset, with no version pinned anywhere.
 * - **The concurrency token** refuses a stale save or reset, says who saved and when, and
 *   keeps counting through a reset so an old token can never match again.
 * - **State** is built-in, edited, or changed once bit's revision moves (the salt seam).
 * - **The checks** refuse a missing required variable and an empty prompt, and a draft
 *   that is bit's text exactly is not an edit.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  GOAL_AGENT_DEFINITION_ID,
  MAIN_AGENT_DEFINITION_ID,
  WORKER_DEFINITION_ID,
  builtInGoalSettings,
  type AgentDefinitionDraft,
  type PromptTemplate,
} from "@bit/contracts";
import {
  IMPORTER_OPENING,
  WORKER_BRIEF,
  builtInBrief,
  builtInDefinition,
  builtInMoments,
  definitionRevision,
  type BriefSpec,
  type DefinitionSpec,
} from "@bit/prompts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import {
  agentDefinitionsFor,
  briefText,
  checkBriefDraft,
  checkDefinitionDraft,
  definitionDetail,
  definitionText,
  promptsIndex,
} from "../agent/promptTexts";
import { PromptEditConflict } from "./promptStore";
import { sqliteLayer } from "./sql";
import { ObservationStore } from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-prompt-edits-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const withStore = <A, E>(
  path: string,
  use: (store: Store) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(ObservationStore, use).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(path)),
          ),
        ),
      ),
    ),
  );

const TARGET = "shop";
const importer = builtInDefinition("importer") as DefinitionSpec;
const workerBrief = builtInBrief("worker-attempt") as BriefSpec;
const edited: PromptTemplate = [
  {
    kind: "text",
    text: "Read {{ V.pages }} for {{ V.target_name }}, carefully.",
  },
  { kind: "block", block: "data_rule" },
];
const editMoments = { ...builtInMoments(importer), opening: edited };

const save = (store: Store, version: number, moments = editMoments) =>
  store.saveDefinitionEdit(
    TARGET,
    "importer",
    {
      role: "importer",
      description: "Reads scope pages.",
      moments,
      basedOnRevision: definitionRevision(importer),
    },
    version,
  );

describe("rows store edits only, and every send reads the text as last saved", () => {
  test("an unedited target has no rows and sends bit's text", async () => {
    await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        expect(yield* store.definitionEdits(TARGET)).toEqual([]);
        expect(yield* store.briefEdits(TARGET)).toEqual([]);
        expect(
          yield* definitionText(store, TARGET, "importer", "opening"),
        ).toEqual(IMPORTER_OPENING);
        expect(yield* briefText(store, TARGET, "worker-attempt")).toEqual(
          WORKER_BRIEF,
        );
      }),
    );
  });

  test("a save is what the next send reads; a reset puts bit's back and keeps counting", async () => {
    await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        const first = yield* save(store, 0);
        expect(first.version).toBe(1);
        expect(first.editedBy).toBe("operator");
        expect(
          yield* definitionText(store, TARGET, "importer", "opening"),
        ).toEqual(edited);
        // The other moments are as saved: bit's, here.
        expect(
          yield* definitionText(store, TARGET, "importer", "resume"),
        ).toEqual(builtInMoments(importer).resume ?? []);

        const reset = yield* store.resetDefinitionEdit(
          TARGET,
          "importer",
          "importer",
          1,
        );
        expect(reset.version).toBe(2);
        expect(reset.moments).toBeNull();
        expect(reset.description).toBeNull();
        expect(
          yield* definitionText(store, TARGET, "importer", "opening"),
        ).toEqual(IMPORTER_OPENING);

        // Brief edits, the same way.
        const brief: PromptTemplate = [
          { kind: "block", block: "scope" },
          { kind: "block", block: "data_rule" },
          { kind: "block", block: "continuation" },
          { kind: "text", text: "Test exactly this: {{ V.intent_question }}" },
        ];
        yield* store.saveBriefEdit(
          TARGET,
          "worker-attempt",
          { text: brief, basedOnRevision: "r" },
          0,
        );
        expect(yield* briefText(store, TARGET, "worker-attempt")).toEqual(
          brief,
        );
        yield* store.resetBriefEdit(TARGET, "worker-attempt", 1);
        expect(yield* briefText(store, TARGET, "worker-attempt")).toEqual(
          WORKER_BRIEF,
        );
      }),
    );
  });
});

describe("the concurrency token (A10 T7)", () => {
  test("a save over a later version is refused, naming who saved and when", async () => {
    await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        const saved = yield* save(store, 0);
        const refused = yield* Effect.flip(save(store, 0));
        expect(refused).toBeInstanceOf(PromptEditConflict);
        expect(refused).toMatchObject({
          record: "importer",
          expected: 0,
          current: 1,
          savedAt: saved.editedAt,
          savedBy: "operator",
        });
        // Nothing changed.
        expect((yield* store.definitionEdit(TARGET, "importer"))?.version).toBe(
          1,
        );
      }),
    );
  });

  test("an old token never matches again after a reset and a new edit", async () => {
    // Tab A opens the edit at version 1; tab B resets (2) and edits again (3). Had the
    // reset deleted the row, B's new edit would be version 1 again and A's save would
    // silently overwrite it.
    await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* save(store, 0);
        yield* store.resetDefinitionEdit(TARGET, "importer", "importer", 1);
        yield* save(store, 2);
        const stale = yield* Effect.flip(save(store, 1));
        expect(stale).toMatchObject({ expected: 1, current: 3 });
      }),
    );
  });

  test("a reset over a later version is refused too", async () => {
    await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* save(store, 0);
        const refused = yield* Effect.flip(
          store.resetDefinitionEdit(TARGET, "importer", "importer", 0),
        );
        expect(refused).toMatchObject({
          _tag: "PromptEditConflict",
          current: 1,
        });
      }),
    );
  });
});

describe("where a text comes from (A10 T2)", () => {
  test("built-in, edited, and changed once bit's revision moves", async () => {
    await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        const before = yield* promptsIndex(store, TARGET, "");
        expect(before.definitions.map((row) => [row.id, row.state])).toEqual([
          ["importer", "built_in"],
          [GOAL_AGENT_DEFINITION_ID, "built_in"],
          [MAIN_AGENT_DEFINITION_ID, "built_in"],
          ["challenger", "built_in"],
          [WORKER_DEFINITION_ID, "built_in"],
        ]);
        expect(before.briefs.map((row) => row.id)).toEqual([
          "planner-round",
          "worker-attempt",
        ]);

        yield* save(store, 0);
        const after = yield* promptsIndex(store, TARGET, "");
        const row = after.definitions.find((each) => each.id === "importer");
        expect(row?.state).toBe("edited");
        expect(row?.description).toBe("Reads scope pages.");
        expect(row?.usedBy).toBe("Target import");
        expect(row?.editedBy).toBe("operator");

        // The seam: bit's text "changed" since the edit.
        const changed = yield* promptsIndex(store, TARGET, "seam");
        expect(
          changed.definitions.find((each) => each.id === "importer")?.state,
        ).toBe("changed");
        const detail = definitionDetail(
          TARGET,
          importer,
          yield* store.definitionEdit(TARGET, "importer"),
          "seam",
        );
        expect(detail.state).toBe("changed");
        expect(detail.basedOnRevision).toBe(definitionRevision(importer));
        expect(detail.builtInRevision).toBe(
          definitionRevision(importer, "seam"),
        );
        expect(detail.moments.opening).toEqual(edited);
        expect(detail.builtIn.opening).toEqual(IMPORTER_OPENING);

        // After a reset the row is there but the state is bit's again.
        yield* store.resetDefinitionEdit(TARGET, "importer", "importer", 1);
        const reset = yield* promptsIndex(store, TARGET, "seam");
        expect(
          reset.definitions.find((each) => each.id === "importer"),
        ).toMatchObject({
          state: "built_in",
          editedAt: null,
          description: importer.description,
        });
      }),
    );
  });

  test("used by counts this target's defaults and running goals", async () => {
    await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* store.openGoal(
          { callerScope: "host/shop", targetId: TARGET },
          {
            operationId: "op-g1",
            goalId: "g1",
            title: "A coupon is single use.",
          },
        );
        expect(
          yield* store.definitionUse(TARGET, WORKER_DEFINITION_ID),
        ).toEqual({
          defaults: false,
          goals: 1,
        });
        yield* store.saveGoalDefaults(TARGET, builtInGoalSettings(), 0);
        expect(
          yield* store.definitionUse(TARGET, MAIN_AGENT_DEFINITION_ID),
        ).toEqual({
          defaults: true,
          goals: 1,
        });
        expect(yield* store.definitionUse(TARGET, "challenger")).toEqual({
          defaults: false,
          goals: 0,
        });
        const index = yield* promptsIndex(store, TARGET, "");
        expect(
          index.definitions.find((row) => row.id === "main-agent")?.usedBy,
        ).toBe("Goal defaults · 1 goal");
        expect(
          index.definitions.find((row) => row.id === "challenger")?.usedBy,
        ).toBe("Not used");
      }),
    );
  });

  test("goal settings are checked against this target's definitions, with its descriptions", async () => {
    await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        const worker = builtInDefinition(
          WORKER_DEFINITION_ID,
        ) as DefinitionSpec;
        yield* store.saveDefinitionEdit(
          TARGET,
          WORKER_DEFINITION_ID,
          {
            role: "worker",
            description: "Our worker.",
            moments: {},
            basedOnRevision: definitionRevision(worker),
          },
          0,
        );
        const definitions = yield* agentDefinitionsFor(store, TARGET);
        expect(definitions.map((each) => each.id)).toEqual([
          "challenger",
          MAIN_AGENT_DEFINITION_ID,
          WORKER_DEFINITION_ID,
          GOAL_AGENT_DEFINITION_ID,
        ]);
        expect(
          definitions.find((each) => each.id === WORKER_DEFINITION_ID)
            ?.description,
        ).toBe("Our worker.");
      }),
    );
  });
});

describe("the checks a save must pass (A10 T7)", () => {
  const draft = (opening: PromptTemplate): AgentDefinitionDraft => ({
    version: 0,
    description: importer.description,
    moments: { ...builtInMoments(importer), opening },
  });

  test("a missing required variable and an empty prompt refuse the save, each named", () => {
    const missing = checkDefinitionDraft(
      importer,
      draft([
        { kind: "text", text: "Read {{ V.pagez }}." },
        { kind: "block", block: "data_rule" },
      ]),
    );
    expect(missing._tag).toBe("invalid");
    if (missing._tag === "invalid")
      expect(
        missing.problems.map((problem) => [problem.kind, problem.name]),
      ).toEqual([["missing_variable", "pages"]]);

    const empty = checkDefinitionDraft(
      importer,
      draft([
        { kind: "text", text: " \n" },
        { kind: "block", block: "data_rule" },
      ]),
    );
    expect(
      empty._tag === "invalid" && empty.problems.map((problem) => problem.kind),
    ).toEqual(["empty", "missing_variable"]);

    const blockless = checkDefinitionDraft(
      importer,
      draft([{ kind: "text", text: "{{ V.pages }}" }]),
    );
    expect(
      blockless._tag === "invalid" &&
        blockless.problems.map((problem) => problem.kind),
    ).toEqual(["missing_block"]);
  });

  test("bit's own text is not an edit; a follow-up may be empty", () => {
    const same = checkDefinitionDraft(importer, draft(IMPORTER_OPENING));
    expect(same).toMatchObject({ _tag: "ok", isBuiltIn: true });
    expect(same._tag === "ok" && same.moments.followUp).toEqual([]);
    const brief = checkBriefDraft(workerBrief, {
      version: 0,
      text: WORKER_BRIEF,
    });
    expect(brief).toMatchObject({ _tag: "ok", isBuiltIn: true });
  });

  test("a description is one line", () => {
    const multi = checkDefinitionDraft(importer, {
      ...draft(IMPORTER_OPENING),
      description: "one\ntwo",
    });
    expect(multi._tag === "invalid" && multi.problems[0]?.kind).toBe(
      "description",
    );
  });
});
