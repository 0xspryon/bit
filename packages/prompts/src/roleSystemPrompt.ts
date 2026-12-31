/**
 * The system prompt of a session, by role (bug-forge D fix 1, L3): the definition file's
 * body, then what bit adds for its role, then the `bit_read_task` pointer for a role whose
 * task bit holds.
 *
 * **One builder for the server and the preview.** The worker's supervisor, the planner's
 * stages, the goal chat and the importer open their sessions with {@link roleSystemPrompt},
 * and Target settings' "What bit sends" (`agentPreview.ts`) renders part 1 with the same
 * {@link roleProtocolText} — so the preview cannot drift from what a session is sent.
 *
 * Browser-safe.
 */
import type { PromptTemplate } from "@bit/contracts";

import { systemPromptText } from "./agents";
import {
  workerConstraintsBlock,
  type WorkerConstraintsInput,
} from "./constraints";
import { factsBlock, type FactsBlockInput } from "./facts";
import { goalProtocolText } from "./catalogue";
import type { GoalOpeningInput } from "./goalAgent";
import { MAIN_EVALUATOR_PROTOCOL } from "./mainEvaluator";
import { WORKER_EVALUATOR_PROTOCOL } from "./workerEvaluator";
import { REPORT_REVIEWER_PROTOCOL } from "./reportReview";
import { ROLE_PERMISSIONS } from "./roles";
import { taskProtocol } from "./task";
import { TRIAGER_PROTOCOL } from "./triager";
import {
  WORKER_ASSET_LINKS_PROTOCOL,
  WORKER_NOTICED_PROTOCOL,
  WORKER_CITATIONS_PROTOCOL,
  WORKER_END_PROTOCOL,
} from "./worker";
import { FALLBACK_YOLO_RULE, YOLO_RULES } from "./yolo";

/** What a role's protocol is rendered from. */
export type RoleProtocolInput =
  | {
      readonly role: "worker";
      /**
       * The approved facts that reach its intent's nodes at the revision the attempt is
       * stamped with (findings loop F2; by node, surface tree ST4), and how many sit below
       * them. A planner stage's and the goal agent's facts are in their openings' `facts`
       * block. `null`: no block at all — a session opened before facts existed and reopened
       * since, which was never told any (F2 review 1, L3).
       */
      readonly facts: FactsBlockInput | null;
      /**
       * The approved constraints that reach its intent's nodes when its prompt is built,
       * and how many sit below them (surface tree ST3b-2).
       * Absent reads as none.
       */
      readonly constraints?: WorkerConstraintsInput | undefined;
      /** Its goal is in YOLO mode as the attempt starts (round yolo1). */
      readonly yolo?: true | undefined;
    }
  | {
      readonly role: "main" | "challenger" | "butler";
      /** The stage's opening, rendered (`stageMessage`'s `opening`). */
      readonly opening: string;
      /** The round opened in YOLO mode (round yolo1). */
      readonly yolo?: true | undefined;
      /** The stage is the round's fallback main agent. */
      readonly fallback?: true | undefined;
    }
  | {
      readonly role: "goal";
      /** The target's goal opening template, and the goal it is rendered for. */
      readonly opening: PromptTemplate;
      readonly goal: GoalOpeningInput;
    }
  | { readonly role: "importer" }
  /** The triager (findings loop F4): bit's fixed protocol, no task, no facts. */
  | { readonly role: "triager" }
  /** The report reviewer (findings loop F6b): the same, with its own protocol. */
  | { readonly role: "report_reviewer" }
  /** The main agent evaluator (round fallback1): the same, with its own protocol. */
  | { readonly role: "main_evaluator" }
  /** The worker evaluator (round workerfb1): the same, with its own protocol. */
  | { readonly role: "worker_evaluator" };

/** Parts joined as `systemPromptText` joins its own: empty ones dropped, a blank line between. */
const joined = (parts: readonly string[]): string =>
  parts.filter((part) => part.trim() !== "").join("\n\n");

/**
 * What bit adds after the body for a role: a worker's task protocol, what its
 * observations link, how it ends its attempt and the target's facts; a planner stage's
 * opening and the task protocol; the goal agent's
 * rendered opening and the task protocol; nothing for the importer, whose pages come in its
 * opening message.
 */
export const roleProtocolText = (input: RoleProtocolInput): string => {
  // A shell and file tools are named only to a role that has them on every harness.
  const task = (role: "worker" | "main" | "challenger" | "butler" | "goal") =>
    taskProtocol(
      Object.values(ROLE_PERMISSIONS).every((row) => row[role] === "full"),
    );
  switch (input.role) {
    case "worker":
      return joined([
        task(input.role),
        WORKER_ASSET_LINKS_PROTOCOL,
        WORKER_NOTICED_PROTOCOL,
        WORKER_CITATIONS_PROTOCOL,
        WORKER_END_PROTOCOL,
        workerConstraintsBlock(input.constraints),
        input.facts === null ? "" : factsBlock(input.facts),
        input.yolo === true ? YOLO_RULES.worker : "",
      ]);
    case "main":
    case "challenger":
    case "butler":
      return joined([
        input.opening,
        task(input.role),
        input.yolo === true
          ? `${YOLO_RULES[input.role]}${input.fallback === true ? FALLBACK_YOLO_RULE : ""}`
          : "",
      ]);
    case "goal":
      return joined([
        goalProtocolText(input.opening, input.goal),
        task(input.role),
      ]);
    case "importer":
      return "";
    case "triager":
      return TRIAGER_PROTOCOL;
    case "report_reviewer":
      return REPORT_REVIEWER_PROTOCOL;
    case "main_evaluator":
      return MAIN_EVALUATOR_PROTOCOL;
    case "worker_evaluator":
      return WORKER_EVALUATOR_PROTOCOL;
  }
};

/**
 * Whether a role reads its task with `bit_read_task`: every role but the importer, whose
 * pages come in its opening message, and the checks, whose one claim, report or run does.
 */
export const roleReadsTask = (role: RoleProtocolInput["role"]): boolean =>
  role !== "importer" &&
  role !== "triager" &&
  role !== "report_reviewer" &&
  role !== "main_evaluator" &&
  role !== "worker_evaluator";

/** A session's whole system prompt: `persona` (the file's body), the role's protocol, the pointer. */
export const roleSystemPrompt = (
  persona: string,
  input: RoleProtocolInput,
): string =>
  systemPromptText({
    persona,
    protocol: roleProtocolText(input),
    readsTask: roleReadsTask(input.role),
  });
