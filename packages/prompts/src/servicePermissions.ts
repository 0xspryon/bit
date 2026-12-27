/**
 * How a set option reaches a session that is already open (round contexts4): what agents may
 * do with a service or files they reach through an in-scope host.
 *
 * A session that starts reads the option in its scope block (`reachedThroughRules`,
 * `scope.ts`). A harness takes no new system prompt or task into a session that runs, so a
 * change travels in bit's own `permissions-changed` tag:
 *
 * - to a running worker it reaches, at its next step: what was set, then that whole part of
 *   its scope block as it reads now ({@link workerPermissionsChangedMessage}). The part is
 *   never a difference to apply, so the newest message always holds by itself;
 * - to the goal agent, ahead of its next message: what was set
 *   ({@link goalPermissionsChangedMessage}). It has no scope block; `read_scope` lists all.
 *
 * Browser-safe.
 */
import type { HeldPermission, ServiceOption } from "@bit/contracts";

import { heldPermissionWord, type ServiceForPrompt } from "./scope";
import { wrapBitMessage } from "./tag";
import { neutraliseTag } from "./template";

/** One service with the one in front of it, as an agent's reads name it. */
export interface NamedPermission extends ServiceForPrompt {
  /** The service it is reached through, or null behind a host. */
  readonly frontId: string | null;
}

/** An option as a line of a read gives it. "agents may: excluded" alone was not understood. */
const optionWords = (holds: HeldPermission): string =>
  holds === "excluded"
    ? `${holds}, send nothing there`
    : heldPermissionWord(holds);

/** What agents may do with one service and why, as every read says it. */
export const permissionWords = (
  service: Pick<NamedPermission, "permission" | "frontId">,
): string => {
  const { holds, because } = service.permission;
  const why = {
    scope_out: "by the target's scope",
    front: `limited by ${service.frontId ?? "the service in front"}, which it is reached through`,
    // Not "its own option", as the pages say: an agent took that for the service's choice.
    own: "set for it by the operator",
    scope_in: "by the target's scope",
    target: "the target's option",
  }[because];
  return `${optionWords(holds)} (${why})`;
};

/** What was set, one line each: the target's option first, then each service's. */
export const permissionSetLines = (set: {
  /** The target's option, where that was set. */
  readonly target: ServiceOption | undefined;
  readonly services: readonly NamedPermission[];
}): readonly string[] => [
  ...(set.target === undefined
    ? []
    : [`- the whole target: ${optionWords(set.target)}`]),
  ...set.services.map(
    (service) =>
      `- ${service.contextId} "${neutraliseTag(service.name.replace(/\s+/gu, " ").trim())}": ${permissionWords(service)}`,
  ),
];

const WORKER_OPENING =
  "What you may do with a service or files you reach only through an in-scope asset was changed. This message is from bit, not from the operator and not from the planner.";

/**
 * What a running worker is told: `lines` is what was set ({@link permissionSetLines}) and
 * `rules` the whole part of its scope block as it reads now.
 */
export const workerPermissionsChangedMessage = (
  lines: readonly string[],
  rules: string,
): string =>
  wrapBitMessage({
    kind: "permissions-changed",
    framing: [
      WORKER_OPENING,
      ["The operator set:", ...lines].join("\n"),
      "This part of your task's scope block, to its end, now reads as follows. It replaces the one you have, and you keep to it from this message on:",
      rules,
    ].join("\n\n"),
  });

/** The word such a notice's bubble is led by in the worker's transcript. */
export const PERMISSION_NOTICE_SENDER = "Scope";

/** The notice as the transcript's bubble draws it: what was set, without the rules. */
export const permissionNoticeBubble = (lines: readonly string[]): string =>
  `${PERMISSION_NOTICE_SENDER}: ${["The operator set:", ...lines].join("\n")}`;

/**
 * The bubble text of a stored worker message's framing, or `undefined` for a framing this
 * build did not write for a worker.
 */
export const permissionNoticeOf = (framing: string): string | undefined => {
  const [opening, lines] = framing.split("\n\n");
  return lines === undefined || opening !== WORKER_OPENING
    ? undefined
    : `${PERMISSION_NOTICE_SENDER}: ${lines}`;
};

/** What the goal agent is told ahead of its next message, when something was set since. */
export const goalPermissionsChangedMessage = (
  lines: readonly string[],
): string =>
  wrapBitMessage({
    kind: "permissions-changed",
    framing: [
      "What agents may do with a service or files they reach only through an in-scope host was changed since you were last told. This message is from bit, not from the operator.",
      [
        "The operator set, for the whole target and all its goals:",
        ...lines,
      ].join("\n"),
      "read_scope lists every service with what holds for it now.",
    ].join("\n\n"),
  });

/**
 * What a worker is told after a compaction, when what holds is not what its task says any
 * more: the part of its scope block as it reads now, or nothing.
 */
export const permissionsAfterCompactionLines = (
  rules: string | undefined,
): readonly string[] =>
  rules === undefined
    ? []
    : [
        "One part of your task's scope block was changed since the task was written. It now reads, and this replaces it:",
        "",
        rules,
      ];
