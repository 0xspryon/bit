/**
 * What a session must not lose, written once (findings loop PC).
 *
 * A harness compacts a long conversation by itself: it replaces what came before with a
 * summary and carries on. A system prompt survives that; a **message** does not, and most of
 * what bit tells a session travels in messages — the brief a worker reads with
 * `bit_read_task`, a handoff, a wind-down request, the goal agent's changed facts. So what
 * a session is held to has to be sayable again, in the same words.
 *
 * ## One registry
 *
 * {@link SESSION_STATE_CONTRIBUTORS} is that list: small functions, each given the session
 * ({@link SessionState}: its role, attempt, intent and goal, as bit reads them now) and
 * returning zero or more lines. Two moments read it ({@link SessionStateMoment}):
 *
 * - **`brief`** — the state part of what a worker is started or resumed with: the intent's
 *   text inside every worker brief (Worker attempt, Next-worker handoff, Resume after
 *   pause). {@link withIntentKind} and {@link withContested} are this registry read at that
 *   moment, so a brief and a post-compaction message cannot say two things.
 * - **`after-compaction`** — the one message bit sends a session after its harness compacted
 *   it ({@link afterCompactionMessage}). No lines, no message.
 *
 * A contributor that speaks at both says the same words at both. One that speaks only after
 * a compaction says something a brief carries elsewhere (the skills line, the earlier
 * dismissals) or that only exists mid-run (a wind-down in progress, the goal agent's facts).
 *
 * Not here, on purpose: anything in a system prompt (a compaction does not touch it — the
 * worker's task and end protocol, its facts block), and an operator's messages (bit does not
 * store them).
 *
 * Browser-safe.
 */
import {
  FINDING_REACHED_GUIDANCE,
  markerLines,
  type IntentKind,
  type IntentMarker,
} from "@bit/contracts";

import { constraintsAfterCompactionLines } from "./constraints";
import { permissionsAfterCompactionLines } from "./servicePermissions";
import { factsAfterCompactionLines } from "./facts";
import { text, type TemplateSpec } from "./template";

/* ── The intent's kind, as its worker reads it (findings loop F5) ──────────── */

/** What {@link intentKindSection} is built from: the intent as stored. */
export interface IntentKindBrief {
  readonly intentId: string;
  readonly kind: IntentKind;
  /** A finding intent's declared markers, with their ids. */
  readonly markers?: readonly IntentMarker[] | undefined;
  /** The exploration intents a finding intent builds on. */
  readonly linkedIntentIds?: readonly string[] | undefined;
  /** What a fact-check intent checks. */
  readonly statement?: string | null | undefined;
  /**
   * How many earlier attempts of a finding intent ended *markers absent* (F5 review 1, L4).
   * Above zero, the section tells this worker to re-run the markers itself.
   */
  readonly reportedAbsent?: number | undefined;
  /**
   * What the observations behind a finding intent's claim reached through an in-scope asset
   * (round contexts3), a line each as every agent reads it. Empty or absent: nothing is said.
   */
  readonly reached?: readonly string[] | undefined;
}

/**
 * What a worker on a **finding** intent is told when an earlier worker of it ended *markers
 * absent* (findings loop F5): negatives are not triaged, so the guard is the chain — the
 * next worker checks, it does not take the "no" on trust.
 *
 * It names the one thing a handoff's own text may say otherwise: the stock handoff tells a
 * worker not to repeat what the one before it tried, and an operator's file may say the
 * same in its own words. For the markers of a finding intent that does not hold, and the
 * note says so in the place no file can drop ({@link intentKindSection}).
 */
export const findingRerunNote = (reportedAbsent: number): string =>
  `${reportedAbsent === 1 ? "A worker before you" : `${String(reportedAbsent)} workers before you`} reported these markers absent. That is a claim to check, not a result: re-run every marker and the negative control yourself, with your own requests, and report what you see — whether or not it agrees with ${reportedAbsent === 1 ? "its" : "their"} summary. This holds even where this brief tells you not to repeat what an earlier worker tried: on a finding intent the markers are re-run by every worker.`;

/**
 * What the kind asks of its worker: a finding intent's markers verbatim and the intents to
 * read first, a fact check's statement, what a verification re-runs. Nothing for an
 * exploration intent.
 */
const kindAsks = (intent: IntentKindBrief): readonly string[] => {
  if (intent.kind === "finding") {
    const linked = intent.linkedIntentIds ?? [];
    return [
      `THIS IS A FINDING INTENT (${intent.intentId}). The text above is a claim, not a question: you confirm it, or fail to confirm it, against markers the planner declared before you started. They are fixed. Check each one.`,
      "",
      "Markers:",
      ...markerLines(intent.markers ?? []).map((line) => `- ${line}`),
      "A present marker is what you see when the claim holds. An absent marker is what you see when it is false — not merely that the present marker is missing. The negative control proves your setup worked: run it in this attempt, whatever the answer.",
      ...((intent.reportedAbsent ?? 0) > 0
        ? ["", findingRerunNote(intent.reportedAbsent ?? 0)]
        : []),
      ...(linked.length === 0
        ? []
        : [
            "",
            "It builds on these exploration intents. Read each one first with read_intent(intent_id) — its question, its attempts and every observation in full. bit refuses what you record until you have read them all:",
            ...linked.map((id) => `- ${id}`),
          ]),
      ...(intent.reached === undefined || intent.reached.length === 0
        ? []
        : [
            "",
            "What the observations behind this claim reached through an in-scope endpoint, as they alone show it now:",
            ...intent.reached.map((line) => `- ${line}`),
            FINDING_REACHED_GUIDANCE,
          ]),
    ];
  }
  if (intent.kind === "fact_check")
    return [
      `THIS IS A FACT-CHECK INTENT (${intent.intentId}). Check one statement about the target, and nothing else:`,
      `  ${(intent.statement ?? "").trim()}`,
      "The check must be able to come out either way: do not assume the statement is true. The statement is fixed: you cannot change, narrow or rescope it, in your reason or anywhere else. If your requests show only part of it, it is not confirmed.",
    ];
  if (intent.kind === "verification")
    return [
      `THIS IS A VERIFICATION INTENT (${intent.intentId}). Re-run what the text above describes and report whether it reproduces. Never infer "fixed" from a failed reproduction: a request that no longer works may mean the session, the account or the route changed. Record anything new you notice as an observation; do not chase it.`,
    ];
  return [];
};

const RECORDING =
  "Record what you learn on the way with record_observation, as always: an observation is knowledge, and the result goes in end_attempt.";

/** How the kind's attempt ends: the exact shape its `end_attempt` takes. */
const kindEnds = (intent: IntentKindBrief): readonly string[] => {
  if (intent.kind === "finding")
    return [
      "How it ends, with end_attempt. A finding intent is confirmed only by a report bit's reviewer accepted:",
      `- You saw a present marker: ${FINDING_REPORT_FLOW}`,
      '- The markers are absent: verdict "negative", finding_result "markers_absent", and marker_results with one entry per marker ("observed", "not_observed" or "not_checked", and a note naming the request). bit accepts it only when every negative control is "observed": an absent result from a setup that did not work says nothing, and is refused. It also needs an observation of this attempt that cites a stored request: record what you saw of the markers and the control with record_observation first, outcome "negative", listing the requests.',
      '- You could not decide: verdict "inconclusive", finding_result "inconclusive", inconclusive_reason, and marker_results for what you did check.',
      RECORDING,
    ];
  if (intent.kind === "fact_check")
    return [
      "How it ends, with end_attempt:",
      '- The requests show it: record that with record_observation as a positive, citing them, then verdict "positive" with fact_check_result "confirmed". A triager checks the result against the requests you cited before your attempt ends; if it dismisses the result you are told why and your attempt carries on.',
      '- The requests show otherwise: verdict "negative" with fact_check_result "not_confirmed".',
      '- You could not tell: verdict "inconclusive" with fact_check_result "not_confirmed" and inconclusive_reason.',
      RECORDING,
    ];
  if (intent.kind === "verification")
    return [
      "How it ends, with end_attempt:",
      '- It reproduces: record that with record_observation as a positive, citing the requests, then verdict "positive" with verification_result "reproduced". A triager checks the result against the requests you cited before your attempt ends. What you were asked to reproduce is fixed: reproduced only in part, it is not reproduced.',
      '- It does not: verdict "negative" with verification_result "not_reproduced".',
      '- You could not tell: verdict "inconclusive" with verification_result "inconclusive" and inconclusive_reason.',
      RECORDING,
    ];
  return [];
};

/**
 * How a worker on a finding intent gets it confirmed (findings loop F6b): its proofs, its
 * report, the wait for the verdict, and the end. bit's own words, in the kind's section, so
 * no brief file can drop them; a worker definition's file says nothing of it.
 */
export const FINDING_REPORT_FLOW =
  'record it with record_observation as a positive, citing the request. Export your proofs — the requests and responses, screenshots or scripts that show it — as files into proofs/ in your attempt folder (your working folder). Then call submit_report: your claim, its impact and its limitations in a sentence or two each, marker_results (one entry per marker, with the request ids that show it), cited_requests, report_body, and proof_paths (files inside proofs/). It answers at once with a report_id. Call await_report_verdict(report_id) once: it holds up to five minutes. still_reviewing: end your turn now — call no more tools and do not call end_attempt — and bit wakes this session with the verdict. accepted: end with verdict "positive" — finding_result "confirmed", or left out — and marker_results as your report gave them. returned: fix what the reviewer lists and submit again under a new operation_id. dismissed: the triager found your cited requests do not show the marker results you gave; fix the evidence and submit again, and after the third dismissal end inconclusive with inconclusive_reason triage_dismissed. A positive end is refused until a report is accepted.';

/**
 * How an exploration intent ends, said only after a compaction: its brief says nothing of
 * its kind (it is what it always was), and its end protocol is in the system prompt, which
 * a compaction does not touch — so one line names the shape, and where the rest is.
 */
const EXPLORATION_ENDS =
  "How it ends: this is an exploration intent, which takes no result. End it with end_attempt as your instructions say (ENDING YOUR ATTEMPT): a verdict, your reason and, unless the verdict is positive, a handoff summary.";

/**
 * What a worker is told of its task after a compaction (PC review 1, PC-6): the task, its
 * scope and its rules are not said again — the brief's locked blocks stay where they are —
 * but the worker is told they still hold and where to read them. `bit_read_task` returns
 * the brief it was started with for as long as its session lives.
 */
export const TASK_UNCHANGED_LINE =
  "Your task, its scope and its rules are unchanged; read them again with bit_read_task.";

/* ── The contested note (F5 review 2, L4; review 3, L2) ────────────────────── */

/**
 * The line that opens the contested observations inside a handoff's intent text (F5 review
 * 2, L4). It sits after the intent's own words and its kind's section, so it says whose
 * words follow: bit's, about the worker before — not the planner's, and not the intent.
 */
export const CONTESTED_HEADING =
  "CONTESTED OBSERVATIONS. This is bit's note on the worker before you, not part of the intent:";

/**
 * The same, above the contested observations of an intent's earlier attempts, for a worker
 * that starts with no handoff (F5 review 3, L2).
 */
export const CONTESTED_EARLIER_HEADING =
  "CONTESTED OBSERVATIONS. This is bit's note on this intent's earlier attempts, not part of the intent:";

/**
 * The same after a compaction: the session's own observations may be among them, so it
 * names no "worker before you".
 */
export const CONTESTED_NOW_HEADING =
  "CONTESTED OBSERVATIONS. This is bit's note on this intent's observations, not part of the intent:";

/* ── The session, and the registry ─────────────────────────────────────────── */

/** Why a session is winding down, as bit recorded it. */
export type SessionWindDownWhy =
  "paused" | "ended" | "completed" | "compactions";

/** The moments the registry is read at. */
export type SessionStateMoment = "brief" | "after-compaction";

/**
 * One session as the contributors read it: who it is, and what bit holds for it right now.
 * Every field is optional — a contributor speaks only of what is there.
 */
export interface SessionState {
  /** Whose session: a worker's attempt, or a goal's goal agent. */
  readonly role: "worker" | "goal-agent";
  /** A worker's attempt. */
  readonly attemptId?: string | undefined;
  /** The intent's question, exactly as stored. */
  readonly question?: string | undefined;
  /** The intent's kind, with what its section is built from. */
  readonly kind?: IntentKindBrief | undefined;
  /**
   * The observations a result check contests, one line each, and the heading that says
   * whose they are. Absent or blank: none.
   */
  readonly contested?:
    | { readonly lines: string | undefined; readonly heading?: string }
    | undefined;
  /** What attempts of the intent claimed and triage dismissed afterwards, one line each. */
  readonly dismissed?: string | undefined;
  /** The skills chosen for the intent that the session can open, by name. */
  readonly skills?: readonly string[] | undefined;
  /** A wind-down in progress: the session was asked to wrap up, and has not ended. */
  readonly windDown?: { readonly why: SessionWindDownWhy } | undefined;
  /**
   * A report of the worker's that bit has not given it the verdict of (findings loop F6b):
   * still under review, or decided while it was not waiting. Absent: none.
   */
  readonly pendingReport?:
    { readonly reportId: string; readonly decided: boolean } | undefined;
  /** A goal agent's current facts block, whole ({@link factsBlock}). */
  readonly facts?: string | undefined;
  /**
   * What changed between the constraints a worker's system prompt holds and those that reach
   * its intent now (surface tree ST3b-2), as `constraintChangeLines` prints it. Empty or
   * absent: nothing did.
   */
  readonly constraintChanges?: readonly string[] | undefined;
  /**
   * What changed between the facts a worker's system prompt holds and those that reach its
   * intent now (surface tree ST4), as `factChangeLines` prints it. Empty or absent: nothing
   * did.
   */
  readonly factChanges?: readonly string[] | undefined;
  /**
   * A worker's rules on what it reaches through an in-scope host, as they read now, when
   * its task's scope block says something else (round contexts4). Absent: it says the same.
   */
  readonly permissionRules?: string | undefined;
}

/** One thing a session must not lose: when it is said, and its lines for a session. */
export interface SessionStateContributor {
  readonly id: string;
  /** The moments it speaks at. */
  readonly at: readonly SessionStateMoment[];
  /** Zero or more lines. None: the contributor says nothing of this session. */
  readonly lines: (
    session: SessionState,
    moment: SessionStateMoment,
  ) => readonly string[];
}

const blank = (value: string | undefined): boolean =>
  value === undefined || value.trim() === "";

/** The skills chosen for an intent, in one line: which are meant for it, and when to open one. */
export const intentSkillsLine = (skills: readonly string[]): string =>
  `Skills for this intent: ${skills.join(", ")}. Open one when you are about to do what it describes.`;

/** What a wind-down in progress asks of its session, said again after a compaction. */
const windDownLines = (why: SessionWindDownWhy): readonly string[] => [
  `A WIND-DOWN IS IN PROGRESS. ${
    why === "paused"
      ? "The operator paused this goal"
      : why === "ended"
        ? "The operator ended this goal"
        : why === "completed"
          ? "This goal was completed"
          : "bit asked this attempt to hand off after its compactions"
  } before this compaction, and you were asked to wrap up; that still holds, and its clock did not restart.`,
  "Finish only the step you are in the middle of, record what you observed and have not recorded yet, then end your attempt with end_attempt — a verdict only if your evidence settles the intent — with your reason and a handoff summary. Start nothing new.",
];

/**
 * The registry: everything bit can say again to a session, in the order it is said.
 *
 * The first contributors (PC): a wind-down in progress; the intent's exact question; a
 * finding intent's markers, verbatim, with what its kind asks; how to end, with the result
 * shape the kind expects; the contested note; and the goal agent's current facts. Two more
 * are a worker's brief's own lines that F4 and F3 put there and a compaction can drop: what
 * attempts of the intent claimed that triage dismissed afterwards (nothing else tells a
 * running worker of a dismissal made after the fact), and the skills chosen for the intent.
 * A worker whose constraints changed since its attempt started is told what changed
 * (surface tree ST3b-2).
 * Last for a worker's attempt, one line on its task ({@link TASK_UNCHANGED_LINE}, PC-6).
 */
export const SESSION_STATE_CONTRIBUTORS: readonly SessionStateContributor[] = [
  {
    id: "wind-down",
    at: ["after-compaction"],
    lines: (session) =>
      session.windDown === undefined ? [] : windDownLines(session.windDown.why),
  },
  {
    id: "question",
    at: ["brief", "after-compaction"],
    lines: (session, moment) =>
      session.question === undefined
        ? []
        : moment === "brief"
          ? [session.question]
          : [
              `YOUR INTENT${session.kind === undefined ? "" : ` (${session.kind.intentId})`}${session.attemptId === undefined ? "" : `, which you are working as attempt ${session.attemptId}`}. Its question, word for word:`,
              session.question,
            ],
  },
  {
    id: "kind",
    at: ["brief", "after-compaction"],
    lines: (session) =>
      session.kind === undefined ? [] : kindAsks(session.kind),
  },
  {
    id: "ending",
    at: ["brief", "after-compaction"],
    lines: (session, moment) => {
      if (session.kind === undefined) return [];
      const ends = kindEnds(session.kind);
      return ends.length === 0 && moment === "after-compaction"
        ? [EXPLORATION_ENDS]
        : ends;
    },
  },
  {
    // The report a worker submitted and has not had the verdict of (findings loop F6b):
    // after a compaction the worker may not remember it is waiting, and a hand-off asked of
    // it must wait for the verdict first.
    id: "report",
    at: ["after-compaction"],
    lines: (session) =>
      session.pendingReport === undefined
        ? []
        : [pendingReportLine(session.pendingReport)],
  },
  {
    id: "contested",
    at: ["brief", "after-compaction"],
    lines: (session) =>
      blank(session.contested?.lines)
        ? []
        : [
            session.contested?.heading ?? CONTESTED_HEADING,
            session.contested?.lines ?? "",
          ],
  },
  {
    id: "dismissed",
    at: ["after-compaction"],
    lines: (session) =>
      blank(session.dismissed)
        ? []
        : [
            "What an attempt of this intent claimed and no longer stands, whatever a summary says:",
            session.dismissed ?? "",
          ],
  },
  {
    id: "skills",
    at: ["after-compaction"],
    lines: (session) =>
      (session.skills ?? []).length === 0
        ? []
        : [intentSkillsLine(session.skills ?? [])],
  },
  {
    // What an approval, an edit, a move or a retirement told the worker in a message, which
    // a compaction can drop (surface tree ST3b-2). Its system prompt's list is untouched.
    id: "constraints",
    at: ["after-compaction"],
    lines: (session) =>
      session.role === "worker"
        ? constraintsAfterCompactionLines(session.constraintChanges ?? [])
        : [],
  },
  {
    id: "task",
    at: ["after-compaction"],
    lines: (session) =>
      session.role === "worker" && session.attemptId !== undefined
        ? [TASK_UNCHANGED_LINE]
        : [],
  },
  {
    // After the line above, which it takes one part back from: a task's scope block is
    // fixed when it is written, and an option set since was told in a message (contexts4).
    id: "permissions",
    at: ["after-compaction"],
    lines: (session) =>
      session.role === "worker"
        ? permissionsAfterCompactionLines(session.permissionRules)
        : [],
  },
  {
    // A goal agent's whole current set; a worker's difference since its attempt started,
    // which it was told in a message a compaction can drop (surface tree ST4).
    id: "facts",
    at: ["after-compaction"],
    lines: (session) =>
      session.role === "worker"
        ? factsAfterCompactionLines(session.factChanges ?? [])
        : blank(session.facts)
          ? []
          : [
              "The operator's approved facts about this target, as they stand now. This list replaces every earlier one, the one in your system prompt included:",
              "",
              session.facts ?? "",
            ],
  },
];

/**
 * What the registry says of a session at a moment: one block per contributor that has
 * lines, in the registry's order.
 */
export const sessionStateBlocks = (
  session: SessionState,
  moment: SessionStateMoment,
): readonly string[] =>
  SESSION_STATE_CONTRIBUTORS.filter((each) => each.at.includes(moment))
    .map((each) => each.lines(session, moment))
    .filter((lines) => lines.length > 0)
    .map((lines) => lines.join("\n"));

/** The same as one text, a blank line between contributors; empty when none speaks. */
export const sessionStateText = (
  session: SessionState,
  moment: SessionStateMoment,
): string => sessionStateBlocks(session, moment).join("\n\n");

/**
 * What a worker is told about its intent's kind, after the intent's own words: what the
 * kind asks of it, a finding intent's markers verbatim and the intents to read first, and
 * the exact shape its `end_attempt` takes. Nothing for an exploration intent, whose brief
 * is what it always was.
 *
 * It travels **inside the intent's question** ({@link withIntentKind}), not as a variable or
 * block of its own. A target's own brief file can leave out any optional variable, but not
 * the question — a file without it is not offered, and bit sends its stored text instead —
 * so this reaches a worker whatever file the operator wrote. The alternative, a locked
 * block of its own, would have put every brief file already on disk out of use until its
 * owner edited it (F5 review 1, M5).
 *
 * So does the **re-run note** after a worker reported the markers absent
 * ({@link findingRerunNote}, F5 review 1, L4): it used to ride in the handoff's optional
 * summary, where a file that leaves the summary out dropped it.
 *
 * The registry's `kind` and `ending` contributors, read at the `brief` moment.
 */
export const intentKindSection = (intent: IntentKindBrief): string =>
  sessionStateText({ role: "worker", kind: intent }, "brief");

/** An intent's question as its worker's brief carries it: with its kind's section after it. */
export const withIntentKind = (
  question: string,
  intent: IntentKindBrief,
): string =>
  sessionStateText({ role: "worker", question, kind: intent }, "brief");

/**
 * An intent's text as a handoff carries it: the intent's own words (and its kind's
 * section), then the contested observations the worker before left, when it left any
 * (F5 review 2, L4). Nothing is added for a handoff with none. The Worker attempt brief
 * carries its own the same way, under {@link CONTESTED_EARLIER_HEADING}.
 */
export const withContested = (
  thesis: string,
  contested: string | undefined,
  heading: string = CONTESTED_HEADING,
): string =>
  sessionStateText(
    {
      role: "worker",
      question: thesis,
      contested: { lines: contested, heading },
    },
    "brief",
  );

/* ── The message after a compaction ────────────────────────────────────────── */

/**
 * The "After a compaction" brief (findings loop PC): the text round what the registry says.
 * A target's own file may reword it; it cannot drop {@link SessionState}'s lines, which are
 * its one required variable.
 *
 * **Safe to receive several times.** It is sent once per compaction, and a long session
 * compacts more than once: it asks for no answer, starts no task and says nothing that the
 * one before it did not — the latest one holds.
 *
 * bit's first line ({@link afterCompactionHeader}) is not part of the brief: bit writes it
 * before the file's text, whatever a file says, so a transcript can label the message and
 * nothing mistakes it for the line that starts an attempt's part of a session.
 */
export const AFTER_COMPACTION_SPEC: TemplateSpec = {
  variables: [
    {
      name: "session_state",
      required: true,
      description:
        "What bit holds for this session, in its exact words: a worker's intent (its question, a finding intent's markers, how it ends), the contested observations, a wind-down in progress; a goal agent's current facts",
      mock: "YOUR INTENT (int-8), which you are working as attempt att-31. Its question, word for word:\nCan SAVE10 be redeemed twice by sending both redeem requests at once?\n\nHow it ends: this is an exploration intent, which takes no result. End it with end_attempt as your instructions say (ENDING YOUR ATTEMPT): a verdict, your reason and, unless the verdict is positive, a handoff summary.\n\nYour task, its scope and its rules are unchanged; read them again with bit_read_task.",
    },
  ],
  blocks: [],
};

export const AFTER_COMPACTION_BRIEF = [
  text(`Your harness has just compacted this conversation: everything before this point was
replaced by a summary, and a summary can reword or drop what bit told you. What follows is
what still holds, in bit's exact words. Where the summary says otherwise, this is right.

This is not a new task, and nothing has changed: do not answer this message, and carry on
from where you were. You may get it again after a later compaction; the latest one holds.

{{ V.session_state }}`),
];

/**
 * The first line of every message bit sends after a compaction: bit's own, never a brief
 * file's. `count` is the attempt's compaction this one is, for a worker's session.
 */
export const afterCompactionHeader = (count?: number): string =>
  count === undefined
    ? "bit: your harness compacted this conversation."
    : `bit: your harness compacted this conversation (compaction ${String(count)} of this attempt).`;

const AFTER_COMPACTION_HEADER =
  /^bit: your harness compacted this conversation(?: \(compaction (\d+) of this attempt\))?\./;

/** Whether a framing is bit's message after a compaction, by its first line. */
export const isAfterCompaction = (framing: string): boolean =>
  AFTER_COMPACTION_HEADER.test(framing.trimStart());

/** The compaction of its attempt a post-compaction message was sent for, when it says. */
export const afterCompactionCountOf = (framing: string): number | undefined => {
  const count = AFTER_COMPACTION_HEADER.exec(framing.trimStart())?.[1];
  return count === undefined ? undefined : Number(count);
};

/**
 * What a worker is told of a report it is waiting on (findings loop F6b), after a compaction
 * and in a reopened session's first message: its id, and to get its verdict before it ends.
 */
export const pendingReportLine = (report: {
  readonly reportId: string;
  readonly decided: boolean;
}): string =>
  report.decided
    ? `YOUR REPORT ${report.reportId} HAS A VERDICT you have not read: call await_report_verdict with report_id ${report.reportId} before anything else, and act on what it answers.`
    : `YOUR REPORT ${report.reportId} IS UNDER REVIEW. Call await_report_verdict with report_id ${report.reportId} and act on its verdict. If it answers still_reviewing, end your turn without calling end_attempt: bit wakes this session with the verdict. Do not submit it again meanwhile.`;

/** The line that opens the hand-off request, so a transcript and a test can find it. */
export const HAND_OFF_HEADING = "HAND OFF NOW.";

/** The result an inconclusive end of each kind carries beside its verdict. */
const inconclusiveShape = (kind: IntentKind | undefined): string =>
  kind === "finding"
    ? ', finding_result "inconclusive" and marker_results for what you did check'
    : kind === "fact_check"
      ? ' and fact_check_result "not_confirmed"'
      : kind === "verification"
        ? ' and verification_result "inconclusive"'
        : "";

/**
 * What bit tells a worker whose attempt reached its goal's *Hand off after … compactions*
 * (PC): end now, with a handoff summary, so the next worker starts in a fresh conversation.
 * bit's own words, never a brief file's — it is a rule about an attempt's length, sent
 * whether or not the goal re-sends state, and with that off it is the only thing sent.
 */
export const handOffRequest = (input: {
  /** The attempt's compactions so far. */
  readonly count: number;
  /**
   * The number its goal hands an attempt off after. The count itself when left out; lower
   * than it when an earlier request never reached the session and this one asks again (PC
   * fix 1, n1).
   */
  readonly handOffAfter?: number | undefined;
  readonly kind?: IntentKind | undefined;
  /**
   * A report of the attempt still under review (findings loop F6b; plan PC): the worker
   * waits for its verdict before it hands off, and ends Positive if it is accepted.
   */
  readonly pendingReportId?: string | undefined;
}): string =>
  `${HAND_OFF_HEADING} ${
    input.pendingReportId === undefined
      ? ""
      : `First wait for the verdict on your report ${input.pendingReportId}: call await_report_verdict with report_id ${input.pendingReportId}. still_reviewing: end your turn now without calling end_attempt — bit wakes this session with the verdict, and you hand off then. Accepted: end with verdict "positive", and nothing below applies. Returned or dismissed: end as follows, and say the verdict in your handoff_summary. `
  }This was compaction ${String(input.count)} of this attempt, and its goal hands an attempt off after ${String(input.handOffAfter ?? input.count)}: a conversation compacted this often has lost too much of its own work. End this attempt now, so the next worker starts in a fresh conversation. Finish only the step you are in the middle of, record what you observed and have not recorded yet, then call end_attempt with verdict "inconclusive", inconclusive_reason "out_of_time"${inconclusiveShape(input.kind)}, your reason, and a handoff_summary: what you tried, naming the requests and the endpoints; what you saw, with the observation ids you recorded; what you could not tell; and what you would try next. If your evidence already settles the intent, end with that verdict instead. Start nothing new. If this attempt is still running at its next compaction, bit winds it down.`;
