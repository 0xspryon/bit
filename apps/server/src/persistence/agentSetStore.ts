/**
 * A target's loaded agent set (`agent_sets`, migration `0016`) and the edits the retired
 * in-app editor left (`retired_prompt_edits`), as the store reads and writes them (goal port
 * slice F).
 *
 * Spread into {@link ObservationStore} like the other record stores, so every caller reaches
 * them through the one connection the target's file has.
 *
 * **One row per target, replaced whole.** A Refresh writes the folder, the agents it read and
 * the files it refused in one statement, so a session never starts from half a set. A load
 * that read nothing keeps the agents and problems of the last good one and records only its
 * error.
 */
import { AgentFileProblem, PromptRole } from "@bit/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { DatabaseError, asDatabaseError } from "./sql";

/** One agent as the row stores it: its fields, its persona and its file. */
export const StoredAgent = Schema.Struct({
  name: Schema.String,
  role: PromptRole,
  description: Schema.String,
  persona: Schema.String,
  file: Schema.String,
});
export type StoredAgent = typeof StoredAgent.Type;

/** A target's agent set, as the row holds it. */
export interface StoredAgentSet {
  readonly targetId: string;
  readonly folder: string;
  readonly loadedAt: number | undefined;
  readonly agents: readonly StoredAgent[];
  readonly problems: readonly AgentFileProblem[];
  readonly error: string | undefined;
}

/** One edit the retired editor left, not yet written out as a file. */
export interface RetiredPromptEdit {
  readonly targetId: string;
  readonly kind: "definition" | "brief";
  readonly recordId: string;
  readonly role: string | undefined;
  readonly description: string | undefined;
  /** The stored template JSON of each moment, or of the brief. */
  readonly opening: string | undefined;
  readonly followUp: string | undefined;
  readonly resume: string | undefined;
  readonly text: string | undefined;
  readonly archived: boolean;
}

const AgentsJson = Schema.fromJsonString(Schema.Array(StoredAgent));
const ProblemsJson = Schema.fromJsonString(Schema.Array(AgentFileProblem));
const decodeAgents = Schema.decodeUnknownResult(AgentsJson);
const decodeProblems = Schema.decodeUnknownResult(ProblemsJson);
const encodeAgents = Schema.encodeSync(AgentsJson);
const encodeProblems = Schema.encodeSync(ProblemsJson);

const SetRow = Schema.Struct({
  target_id: Schema.String,
  folder: Schema.String,
  loaded_at: Schema.NullOr(Schema.Number),
  agents: Schema.String,
  problems: Schema.String,
  error: Schema.NullOr(Schema.String),
});

const RetiredRow = Schema.Struct({
  target_id: Schema.String,
  kind: Schema.Literals(["definition", "brief"]),
  record_id: Schema.String,
  role: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  opening: Schema.NullOr(Schema.String),
  follow_up: Schema.NullOr(Schema.String),
  resume: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  archived: Schema.Number,
});

export const makeAgentSetOperations = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  /** A statement's failure as the store's: a row that will not decode is a query failure too. */
  const query = <A>(effect: Effect.Effect<A, unknown>) =>
    effect.pipe(
      Effect.mapError((error) =>
        error instanceof DatabaseError
          ? error
          : asDatabaseError("query")(error as never),
      ),
    );

  const selectSet = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: SetRow,
    execute: (targetId) =>
      sql`SELECT target_id, folder, loaded_at, agents, problems, error
          FROM agent_sets WHERE target_id = ${targetId}`,
  });

  const selectRetired = SqlSchema.findAll({
    Request: Schema.Void,
    Result: RetiredRow,
    execute: () =>
      sql`SELECT target_id, kind, record_id, role, description, opening, follow_up,
                 resume, text, archived
          FROM retired_prompt_edits WHERE written_at IS NULL
          ORDER BY target_id, kind, record_id`,
  });

  /**
   * The target's set, or `undefined` before its first load. A stored list this build cannot
   * read is read as empty with the reason as the error, never as a set it is not.
   */
  const agentSet = Effect.fn("AgentSetStore.agentSet")(function* (
    targetId: string,
  ) {
    const found = yield* query(selectSet(targetId));
    if (Option.isNone(found)) return undefined;
    const row = found.value;
    const agents = decodeAgents(row.agents);
    const problems = decodeProblems(row.problems);
    const unreadable =
      agents._tag === "Failure" || problems._tag === "Failure"
        ? "the stored agent set could not be read by this build; press Refresh to load the folder again"
        : undefined;
    return {
      targetId: row.target_id,
      folder: row.folder,
      loadedAt: row.loaded_at ?? undefined,
      agents: agents._tag === "Success" ? agents.success : [],
      problems: problems._tag === "Success" ? problems.success : [],
      error: unreadable ?? row.error ?? undefined,
    } satisfies StoredAgentSet;
  });

  /** Replaces the target's row whole: what a load found (see this module's header). */
  const saveAgentSet = Effect.fn("AgentSetStore.saveAgentSet")(function* (
    set: StoredAgentSet,
  ) {
    yield* sql`INSERT INTO agent_sets (target_id, folder, loaded_at, agents, problems, error)
               VALUES (${set.targetId}, ${set.folder}, ${set.loadedAt ?? null},
                       ${encodeAgents(set.agents)}, ${encodeProblems(set.problems)},
                       ${set.error ?? null})
               ON CONFLICT (target_id) DO UPDATE SET
                 folder = excluded.folder, loaded_at = excluded.loaded_at,
                 agents = excluded.agents, problems = excluded.problems,
                 error = excluded.error`.pipe(query);
  });

  /** Every retired edit not yet written out, for the startup's export. */
  const retiredPromptEdits = Effect.fn("AgentSetStore.retiredPromptEdits")(
    function* () {
      const rows = yield* query(selectRetired(undefined));
      return rows.map((row): RetiredPromptEdit => ({
        targetId: row.target_id,
        kind: row.kind,
        recordId: row.record_id,
        role: row.role ?? undefined,
        description: row.description ?? undefined,
        opening: row.opening ?? undefined,
        followUp: row.follow_up ?? undefined,
        resume: row.resume ?? undefined,
        text: row.text ?? undefined,
        archived: row.archived === 1,
      }));
    },
  );

  /** Stamps a target's retired edits written: they are files now, and are not written again. */
  const markRetiredWritten = Effect.fn("AgentSetStore.markRetiredWritten")(
    function* (targetId: string, at: number) {
      yield* sql`UPDATE retired_prompt_edits SET written_at = ${at}
                 WHERE target_id = ${targetId} AND written_at IS NULL`.pipe(
        query,
      );
    },
  );

  return { agentSet, saveAgentSet, retiredPromptEdits, markRetiredWritten };
});

export type AgentSetOperations = Effect.Success<
  ReturnType<typeof makeAgentSetOperations>
>;

export type { DatabaseError };
