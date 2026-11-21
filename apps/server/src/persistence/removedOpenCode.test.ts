/**
 * What a database written while bit still drove OpenCode reads as now (goal port C1).
 *
 * The OpenCode driver was removed, and rows that name its `opencode` instance stay in every
 * database that ran on it: attempts, goal and importer conversations, pills. They are kept
 * as they are — no migration rewrites them — because an instance id was always an open
 * string and the removed instance is simply one this server does not configure (D3):
 * history reads back unchanged, a pill naming it is kept with a warning while nobody changes
 * it, and a run on it is refused by name (`harness/resolver.ts`, `configured: false`).
 *
 * The rows are written the way an old database holds them: through the write paths where
 * those still take an instance id, and as raw SQL where only an old process wrote it (an
 * importer conversation on OpenCode). Then they are read through the store, on a real file.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  builtInGoalSettings,
  goalSettingsCheck,
  type GoalSettings,
  type SettingsCatalogue,
} from "@bit/contracts";
import { Effect } from "effect";

import { BUILT_IN_GOAL_AGENT_DEFINITIONS } from "../agent/registry";
import { ObservationStore } from "./store";

type Store = ObservationStore["Service"];

const REMOVED = "opencode";
const TARGET = "acme";

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const databaseFile = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "bit-removed-opencode-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const withStore = <A, E>(
  path: string,
  use: (store: Store) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(ObservationStore, use).pipe(
        Effect.provide(ObservationStore.layer(path)),
      ),
    ),
  );

describe("rows recorded on the removed OpenCode instance", () => {
  test("a worker attempt, a goal conversation and an importer conversation read back naming it", async () => {
    const path = databaseFile();
    await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "goal-oc",
          goal: "Redeem a coupon twice",
          intentId: "intent-oc",
          question: "Can SAVE10 be redeemed twice?",
          attemptId: "attempt-oc",
          workerId: "worker",
          harnessInstanceId: REMOVED,
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          modelOptions: null,
          harnessSessionId: "ses_0c1d2e3f4a5b6c7d8e9f",
        });
        yield* store.recordGoalSession({
          goalId: "goal-oc",
          goalSessionId: "goal-oc",
          targetId: TARGET,
          harnessSessionId: "ses_goalagent0000000001",
          harnessInstanceId: REMOVED,
          model: "openai/gpt-5.6-sol",
        });
      }),
    );
    // An importer conversation, as an OpenCode-era process left it: ended at its shutdown.
    const raw = new Database(path);
    raw.run(
      `INSERT INTO import_sessions (import_id, target_id, harness_session_id,
         harness_instance_id, model, caller_scope, opened_at, session_created_at, ended_at,
         ended_reason, agent_id)
       VALUES ('imp_oc', ?, 'ses_importer000000000001', ?, 'opencode/glm-5.3-flash-free',
         'acme/import/imp_oc', 1000, 1500, 9000, 'shutdown', 'importer')`,
      [TARGET, REMOVED],
    );
    raw.close();

    const read = await withStore(path, (store) =>
      Effect.all({
        goals: store.goalSessionsForTarget(TARGET),
        workers: store.workerSessionsForTarget(TARGET, 10),
        imports: store.importSessions(TARGET),
      }),
    );
    expect(read.goals.map((row) => row.harnessInstanceId)).toEqual([REMOVED]);
    expect(read.workers.sessions.map((row) => row.harnessInstanceId)).toEqual([
      REMOVED,
    ]);
    expect(read.workers.sessions[0]?.harnessSessionId).toBe(
      "ses_0c1d2e3f4a5b6c7d8e9f",
    );
    expect(read.imports.map((row) => row.harnessInstanceId)).toEqual([REMOVED]);
    expect(read.imports[0]?.endedReason).toBe("shutdown");
    expect(read.imports[0]?.model).toBe("opencode/glm-5.3-flash-free");
  });
});

describe("a stored pill naming the removed OpenCode instance (D3)", () => {
  /** What this server configures after C1: Claude Code and Pi, nothing named `opencode`. */
  const catalogue: SettingsCatalogue = {
    definitions: BUILT_IN_GOAL_AGENT_DEFINITIONS,
    instances: [
      {
        instanceId: "claude-code",
        displayName: "Claude Code",
        isDefault: true,
        ready: true,
        catalogueKnown: true,
        defaultModel: "claude-haiku-4-5",
        models: [{ id: "claude-haiku-4-5" }],
      },
      {
        instanceId: "pi",
        displayName: "Pi",
        isDefault: false,
        ready: true,
        catalogueKnown: true,
        defaultModel: "openai/gpt-5.6-luna",
        models: [{ id: "openai/gpt-5.6-luna" }],
      },
    ],
  };
  const stored: GoalSettings = {
    ...builtInGoalSettings(),
    goalAgent: {
      harness: REMOVED,
      model: "openai/gpt-5.6-sol",
      thinking: "high",
    },
  };

  test("is kept with a warning while unchanged: the goal's page still loads and saves", () => {
    const found = goalSettingsCheck(
      { ...stored, intentsPerRound: 3 },
      catalogue,
      { previous: stored },
    );
    expect(found.problems).toEqual([]);
    expect(found.warnings.map((warning) => warning.message)).toEqual([
      "The goal agent names the harness 'opencode', which this server no longer configures; this choice is kept, and a run on it is refused until it is configured again or the pill is changed.",
    ]);
  });

  test("is refused by name once it is changed, or saved with no stored record to compare", () => {
    for (const [settings, previous] of [
      [
        {
          ...stored,
          goalAgent: { ...stored.goalAgent, thinking: "low" },
        },
        stored,
      ],
      [stored, undefined],
    ] as const) {
      expect(
        goalSettingsCheck(settings, catalogue, { previous }).problems.map(
          (problem) => problem.message,
        ),
      ).toEqual([
        "The goal agent names the harness 'opencode', which this server does not configure.",
      ]);
    }
  });
});
