/**
 * What agents may do with what they reach through a target's in-scope hosts
 * (`context_permissions`, migration `0065`; round contexts4): the option of the target, and
 * of one service where that has its own.
 *
 * Append-only: the newest row of the target, or of a service, holds, and the rest is the
 * history. What holds for a service is never stored. {@link PermissionOperations.targetPermissions}
 * works it out for every reader with the contract's `servicePermissionsOf`, from the rows, the
 * operator's scope and the chain each service is reached through.
 *
 * The operator sets one on a page and the goal agent on the operator's word. Both go through
 * {@link PermissionOperations.setServicePermission}, which writes the row and its event in one
 * transaction and answers which running workers it reaches; telling them is the caller's, after
 * the commit.
 */
import {
  DEFAULT_SERVICE_OPTION,
  RecordedOption,
  SERVICE_OPTION_LABELS,
  isBeyond,
  servicePermissionsOf,
  type ExecutionContextKind,
  type OptionSetView,
  type OptionSetter,
  type ServiceOption,
  type ServicePermission,
  type ServiceScope,
} from "@bit/contracts";
import { Clock, Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import type { ContextOperations, StoredContext } from "./contextStore";
import {
  reachOf,
  reaches,
  runningAttemptsOf,
  selectRunningAttemptRows,
} from "./reach";
import { DatabaseError, asDatabaseError } from "./sql";
import type { SurfaceOperations } from "./surfaceStore";

/** An option that was not set, in one sentence for the operator or the goal agent. */
export class OptionRefused extends Schema.TaggedError<OptionRefused>()(
  "OptionRefused",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** One service with what agents may do with it. */
export interface PermittedContext {
  readonly contextId: string;
  readonly kind: ExecutionContextKind;
  /** An agent's words. */
  readonly name: string;
  readonly address: string | null;
  /** The host node its chain starts at; null only for a broken chain. */
  readonly hostNodeId: string | null;
  /** The service it is reached through, or null behind a host. */
  readonly frontId: string | null;
  readonly own: ServiceOption | null;
  readonly permission: ServicePermission;
  /** Newest first. */
  readonly history: readonly OptionSetView[];
}

/** A target's option and what holds for each of its services, oldest service first. */
export interface TargetPermissions {
  /** The newest row's id; 0 while nothing was ever set. Rises with every change. */
  readonly revision: number;
  readonly target: ServiceOption;
  readonly targetLastSet: OptionSetView | null;
  /** Whether an option is set now, on the target or on a service. */
  readonly anySet: boolean;
  readonly services: readonly PermittedContext[];
}

/** An option as it was set, and the running attempts that have to hear of it. */
export interface PermissionChange {
  /** False when it was set to this already: nothing was written. */
  readonly changed: boolean;
  readonly revision: number;
  /** The service it is of, as it stands now; null for the target. */
  readonly service: PermittedContext | null;
  readonly now: TargetPermissions;
  readonly attemptIds: readonly string[];
}

type AppendEvent = (input: {
  readonly kind: string;
  readonly targetId: string;
  readonly callerScope: string | null;
  readonly intentId: string | null;
  readonly attemptId: string | null;
  readonly operation: string;
  readonly operationId: string | null;
  readonly subjectId: string;
  readonly payload: unknown;
  readonly recordedAt: number;
}) => Effect.Effect<unknown, unknown>;

const PermissionRow = Schema.Struct({
  id: Schema.Int,
  context_id: Schema.NullOr(Schema.String),
  decision: Schema.NullOr(RecordedOption),
  set_by: Schema.Literals(["operator", "goal_agent"]),
  goal_id: Schema.NullOr(Schema.String),
  goal_session_id: Schema.NullOr(Schema.String),
  operator_words: Schema.NullOr(Schema.String),
  set_at: Schema.Finite,
});

/** The option a row holds; `0066` left no newest row that says `read_only`. */
const heldBy = (option: RecordedOption): ServiceOption =>
  option === "read_only" ? "report_only" : option;

const setViewOf = (row: typeof PermissionRow.Type): OptionSetView => ({
  option: row.decision,
  setBy:
    row.set_by === "operator"
      ? { by: "operator" }
      : {
          by: "goal_agent",
          goalId: row.goal_id ?? "",
          goalSessionId: row.goal_session_id ?? "",
          words: row.operator_words ?? "",
        },
  setAt: row.set_at,
});

const dbFailure =
  (operation: "query" | "transaction") =>
  (error: unknown): DatabaseError =>
    error instanceof DatabaseError
      ? error
      : (error as { _tag?: string })._tag === "SqlError"
        ? asDatabaseError(operation)(error as never)
        : new DatabaseError({
            operation,
            reason:
              "what agents may do with a target's services could not be read or written",
            cause: error,
          });

export const makePermissionOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
  readonly targetContexts: ContextOperations["targetContexts"];
  readonly surface: Pick<SurfaceOperations, "surfaceNodeOrder">;
  /** The operator's scope: its entries and host labels. */
  readonly targetScope: (
    targetId: string,
  ) => Effect.Effect<ServiceScope, unknown>;
}) {
  const sql = yield* SqlClient.SqlClient;

  const selectPermissions = SqlSchema.findAll({
    Request: Schema.String,
    Result: PermissionRow,
    execute: (targetId) =>
      sql`SELECT id, context_id, decision, set_by, goal_id, goal_session_id,
                 operator_words, set_at
            FROM context_permissions
           WHERE target_id = ${targetId}
           ORDER BY id DESC`,
  });

  const read = Effect.fnUntraced(function* (targetId: string) {
    const rows = yield* selectPermissions(targetId);
    const contexts = yield* deps.targetContexts(targetId);
    const targetLast = rows.find((row) => row.context_id === null);
    const target = heldBy(targetLast?.decision ?? DEFAULT_SERVICE_OPTION);
    const byId = new Map(contexts.map((each) => [each.contextId, each]));
    const hostOf = (context: StoredContext): string | null => {
      let at = context.vantage;
      for (let hops = 0; hops <= byId.size && "contextId" in at; hops += 1) {
        const next = byId.get(at.contextId);
        if (next === undefined) return null;
        at = next.vantage;
      }
      return "nodeId" in at ? at.nodeId : null;
    };
    const services = contexts.map((context) => {
      const history = rows
        .filter((row) => row.context_id === context.contextId)
        .map(setViewOf);
      const own = history[0]?.option ?? null;
      return {
        contextId: context.contextId,
        kind: context.kind,
        name: context.name,
        address: context.address,
        hostNodeId: hostOf(context),
        frontId:
          "contextId" in context.vantage ? context.vantage.contextId : null,
        own: own === null ? null : heldBy(own),
        history,
      };
    });
    const permissions = servicePermissionsOf(
      services.map((each) => ({ ...each, id: each.contextId })),
      target,
      services.length === 0
        ? { entries: [], hostLabels: [] }
        : yield* deps.targetScope(targetId),
    );
    return {
      revision: rows[0]?.id ?? 0,
      target,
      targetLastSet: targetLast === undefined ? null : setViewOf(targetLast),
      anySet:
        targetLast !== undefined || services.some((each) => each.own !== null),
      services: services.map((each): PermittedContext => ({
        ...each,
        permission: permissions.get(each.contextId) ?? {
          holds: target,
          because: "target",
        },
      })),
    } satisfies TargetPermissions;
  });

  /** What agents may do with each of a target's services, as it stands. */
  const targetPermissions = Effect.fn("PermissionStore.targetPermissions")(
    read,
    Effect.mapError(dbFailure("query")),
  );

  /**
   * The running attempts a change of these reaches: every one of the target for its own
   * option, and for a service those whose intent is on the host its chain starts at, as a
   * fact on that host reaches them.
   */
  const reached = Effect.fnUntraced(function* (
    targetId: string,
    changed: readonly (PermittedContext | null)[],
  ) {
    const running = runningAttemptsOf(
      yield* selectRunningAttemptRows(sql, targetId),
    );
    if (running.length === 0 || changed.includes(null)) return running;
    const tree = reachOf(yield* deps.surface.surfaceNodeOrder(targetId));
    return running.filter((attempt) =>
      changed.some(
        (service) =>
          service !== null &&
          service.hostNodeId !== null &&
          reaches(tree, service.hostNodeId, attempt.nodes),
      ),
    );
  });

  const setSince = Effect.fnUntraced(function* (
    targetId: string,
    revision: number,
  ) {
    const now = yield* read(targetId);
    const ids = new Set(
      (yield* selectPermissions(targetId))
        .filter((row) => row.id > revision)
        .map((row) => row.context_id),
    );
    return {
      now,
      /** Whether the target's own option was set since. */
      target: ids.has(null),
      services: now.services.filter((each) => ids.has(each.contextId)),
    };
  });

  /** What was set after `revision`, as it stands now: what a goal agent is told. */
  const permissionsSetSince = Effect.fn("PermissionStore.permissionsSetSince")(
    setSince,
    Effect.mapError(dbFailure("query")),
  );

  /**
   * Whether anything set since `revision` reaches one running attempt: what its start, and
   * the message after a compaction, ask before they tell it what holds now.
   */
  const permissionsReachedSince = Effect.fn(
    "PermissionStore.permissionsReachedSince",
  )(
    function* (targetId: string, attemptId: string, revision: number) {
      const since = yield* setSince(targetId, revision);
      const changed = [...(since.target ? [null] : []), ...since.services];
      return changed.length === 0
        ? false
        : (yield* reached(targetId, changed)).some(
            (each) => each.attemptId === attemptId,
          );
    },
    Effect.mapError(dbFailure("query")),
  );

  /**
   * Sets an option, for the target (`contextId` null) or for one service of it. A null
   * option lets the service follow the target again.
   *
   * Setting what is set already writes nothing. Refused, with a sentence: a service this
   * target does not have, one the operator's scope excludes, and an option that allows more
   * than the service in front is allowed.
   */
  const setServicePermission = Effect.fn(
    "PermissionStore.setServicePermission",
  )(function* (
    targetId: string,
    choice: {
      readonly contextId: string | null;
      readonly option: ServiceOption | null;
      readonly by: OptionSetter;
    },
  ) {
    const refuse = (detail: string) => new OptionRefused({ detail });
    const { contextId, option, by } = choice;
    const at = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const before = yield* read(targetId);
          const serviceIn = (from: TargetPermissions) =>
            from.services.find((each) => each.contextId === contextId) ?? null;
          const service = serviceIn(before);
          if (contextId === null) {
            if (option === null)
              return yield* refuse(
                "Not set: the target itself always has an option. Only a service can follow it.",
              );
          } else if (service === null)
            return yield* refuse(
              `Not set: '${contextId}' is no service of this target.`,
            );
          else if (service.permission.because === "scope_out")
            return yield* refuse(
              `Not set: “${service.name}” is excluded by the target's scope, and that is changed there.`,
            );
          else if (option !== null) {
            const front = before.services.find(
              (each) => each.contextId === service.frontId,
            );
            if (front !== undefined && isBeyond(option, front.permission.holds))
              return yield* refuse(
                `Not set: “${service.name}” is reached through “${front.name}”, which is ${labelOf(front.permission.holds)}. It can't be allowed more than that.`,
              );
          }
          const set = contextId === null ? before.target : service?.own;
          if (set === option)
            return {
              changed: false,
              revision: before.revision,
              service,
              now: before,
              attemptIds: [],
            } satisfies PermissionChange;
          yield* sql`INSERT INTO context_permissions (target_id, context_id, decision,
                set_by, goal_id, goal_session_id, operator_words, set_at)
              VALUES (${targetId}, ${contextId}, ${option}, ${by.by},
                ${by.by === "operator" ? null : by.goalId},
                ${by.by === "operator" ? null : by.goalSessionId},
                ${by.by === "operator" ? null : by.words}, ${at})`;
          yield* deps.appendEvent({
            kind: "permission.set",
            targetId,
            callerScope:
              by.by === "operator"
                ? `${targetId}/operator`
                : `${targetId}/goal/${by.goalId}/${by.goalSessionId}`,
            intentId: null,
            attemptId: null,
            operation: "set_service_permission",
            operationId: null,
            subjectId: contextId ?? targetId,
            payload: {
              service: service?.name ?? null,
              serviceId: contextId,
              option,
              setBy: by,
            },
            recordedAt: at,
          });
          const now = yield* read(targetId);
          // The session that set it knows; an older change it was not told of still comes.
          if (by.by === "goal_agent")
            yield* sql`UPDATE goal_sessions SET permissions_told = ${now.revision}
                WHERE id = ${by.goalSessionId}
                  AND COALESCE(permissions_told, 0) >= ${before.revision}`;
          // Nobody is told of a change that leaves what holds as it was.
          const same =
            now.target === before.target &&
            now.services.every(
              (each, index) =>
                each.permission.holds ===
                before.services[index]?.permission.holds,
            );
          return {
            changed: true,
            revision: now.revision,
            service: serviceIn(now),
            now,
            attemptIds: same
              ? []
              : (yield* reached(targetId, [serviceIn(now)])).map(
                  (each) => each.attemptId,
                ),
          } satisfies PermissionChange;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          (error as { _tag?: string })._tag === "OptionRefused"
            ? (error as OptionRefused)
            : dbFailure("transaction")(error),
        ),
      );
  });

  return {
    targetPermissions,
    permissionsSetSince,
    permissionsReachedSince,
    setServicePermission,
  };
});

const labelOf = (holds: ServicePermission["holds"]): string =>
  holds === "in_scope" ? "in scope" : SERVICE_OPTION_LABELS[holds];

/** What {@link makePermissionOperations} yields. */
export type PermissionOperations = Effect.Success<
  ReturnType<typeof makePermissionOperations>
>;
