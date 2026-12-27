/**
 * The agent-harness seam: everything the rest of this server may assume about the thing
 * that actually runs a worker.
 *
 * This file is the whole of what another harness has to provide, and it is deliberately
 * the *consumer's* shape rather than any implementation's. It was extracted from the first
 * harness's client when a second harness arrived, and the extraction is what proved which
 * parts of that client were the application's vocabulary and which were the harness's own:
 * none of the latter survived. Claude Code (`claudeCodeClient.ts`) and Pi (`piClient.ts`)
 * implement it today.
 *
 * ## What this demands
 *
 * `run/supervisor.ts` is the only consumer that matters — what it calls *is* this
 * interface. In the order a run uses them (step 1, `installGate`, was the pre-execution
 * policy gate, removed on 2026-11-06 at the operator's request; the numbers are kept):
 *
 * 2. {@link AgentHarness.newSessionId} — mint a session id *we* choose, in the harness's
 *    own format, so the attempt row can name the session before the session exists.
 * 3. {@link AgentHarness.modelProvenance} — split a model name into the provider and model
 *    an attempt row records. Needed before the session is created, which is why it is a
 *    pure function here rather than something `createSession` returns.
 * 4. {@link AgentHarness.createSession} — open a session, in a directory, on a model,
 *    under the id from (2).
 * 5. {@link AgentHarness.registerMcpServer} — make our MCP endpoint reachable from that
 *    session, carrying that attempt's credential and no other's.
 * 6. {@link AgentHarness.sessionEvents} — narration, subscribed *before* prompting.
 * 7. {@link AgentHarness.prompt} — give the session its task.
 * 8. {@link AgentHarness.waitForIdle} — block until the session is no longer running.
 * 9. {@link AgentHarness.sessionStatus}, {@link AgentHarness.interruptSession},
 *    {@link AgentHarness.messages} — settle, stop, read back. And
 *    {@link AgentHarness.sessionContinuation} beside them, which asks the one thing a
 *    conversation needs and a run does not: whether a session this process no longer holds
 *    can be talked to again. {@link AgentHarness.sessionTitle} is the third question of that
 *    kind, and the only one a screen asks rather than a run: what the harness calls it.
 * 10. {@link AgentHarness.unregisterMcpServer} — take the registration away again when
 *    the credential it carried is revoked.
 * 11. {@link AgentHarness.endSession} — end a conversation's session, so nothing of it
 *    runs after this process has let go of it.
 *
 * And one a run never calls and a conversation does: {@link AgentHarness.switchModel},
 * which moves a session onto another model of the same harness, mid-turn or between turns.
 *
 * Plus {@link AgentHarness.instance}: which configured harness this is, so an attempt can
 * be pinned to it.
 *
 * ## What this deliberately does not demand
 *
 * - **A process.** Pi runs one `pi --mode rpc` child per session; the Claude Agent SDK
 *   spawns and owns its CLI itself. Nothing above mentions either, and nothing above lets a
 *   consumer find out.
 * - **A session the harness can be asked about later.** {@link AgentHarness.messages} is
 *   here because both harnesses happen to offer a read-back, and it is *not* built on in
 *   this slice: the two retain transcripts very differently and choosing a transcript
 *   format is a later slice's decision. What this interface promises is that asking is
 *   possible, not that the answer is durable. {@link AgentHarness.sessionContinuation} is
 *   the same promise about *continuing* rather than reading, and it answers "no" as a value
 *   rather than as a failure, because "the harness swept it" is the ordinary end state of
 *   anything old enough.
 * - **A separate "create" and "prompt".** Nothing here says those are two round trips.
 *   Claude Code's `query()` is one call that does session, prompt and stream together, and its implementation closes that gap by holding the session's
 *   configuration until the prompt arrives. The interface keeps the two apart because the
 *   *supervisor* needs them apart — a credential is minted between them — not because any
 *   harness does.
 * - **A shared session-id format.** Claude Code's must be a UUID, and Pi takes the one bit
 *   gives it. Hence (2): the format belongs to the harness and the decision to mint one
 *   belongs to us.
 * - **An outcome it can always produce.** Every answer here is allowed to be absent.
 *   `undefined` on {@link SessionStatus.outcome} and on {@link HarnessNarration.outcome}
 *   are not holes to be filled in; they are the difference between "the harness says it
 *   failed" and "nobody could tell us", which the supervisor settles differently
 *   (DECISIONS.md §15).
 *
 * ## The policy gate was part of the seam, and is gone
 *
 * `installGate` sat here, because the gate was the one thing that had to be harness-shaped
 * and must not be harness-specific at the call site: a Claude Code `PreToolUse` command
 * hook in `.claude/settings.local.json`, and a harness's own equivalent elsewhere. It was removed on 2026-11-06 at the operator's request, to
 * be redone; the plan's "Policy gate removed" entry names the last commit that had it.
 * V2(chat): a redone gate belongs back on this seam, for the same reason.
 */
import type {
  ContextBreakdown,
  ContextReading,
  ModelOptionSelection,
  QuestionAnswers,
  QuestionField,
  QuestionSettlement,
  SubagentView,
} from "@bit/contracts";
import type { SessionPermissions } from "@bit/prompts";
import {
  Context,
  type Effect,
  type Redacted,
  Schema,
  type Stream,
} from "effect";

import type { MessageAttachment, ReplayedAttachment } from "./attachments";
import type {
  HarnessDecodeError,
  HarnessTransportError,
  QuestionNotPending,
} from "./errors";
import type { InstalledSkill } from "../skills/skillStore";
import type { HarnessInstance, ModelProvenance } from "./identity";
import type { OperatorMcpServers } from "./operatorMcp";

/** Anything an operation on this seam can fail with as an expected condition. */
export type HarnessFailure = HarnessTransportError | HarnessDecodeError;

/**
 * The tag a harness puts on "no such session", so one reconciler covers every harness.
 *
 * It is the vocabulary of the first harness client this seam was extracted from, surfaced
 * through `HarnessTransportError.tag`, named here and reused by every driver deliberately. `recovery/harnessStatus.ts` has to tell "the harness has never heard of
 * this session" — which maps to `missing`, and after a restart is the *expected* answer —
 * from "we could not ask", which maps to `unreachable`. A second harness inventing a
 * second spelling would have meant a second branch there, and a missed one would have
 * silently reported a forgotten session as an unreachable harness.
 *
 * A harness that cannot distinguish the two simply never sets it, and everything it
 * cannot answer is `unreachable` — which is the honest degradation.
 */
export const SESSION_NOT_FOUND_TAG = "SessionNotFoundError";

/**
 * The tag on a {@link AgentHarness.waitForIdle} failure that means **the process holding the
 * session is gone** (harness-instances slice 3 fix): a Pi process that exited on its own, a
 * Claude Code stream that ended in failure, after which the driver closes the session. The
 * turn's outcome is still uncertain, as any wait failure's is; what this adds is that a
 * message the driver accepted and the harness had not yet taken **will never run**: it lived
 * in that process's queue. A conversation marks such a message not delivered rather than
 * leave it drawn as sent. A harness whose queue outlives a broken wait would never set it.
 */
export const SESSION_PROCESS_GONE_TAG = "SessionProcessGone";

/**
 * The three outcomes a harness may state about a session.
 *
 * `uncertain` is deliberately absent: it is *our* conclusion when nobody stated one, and a
 * harness is never the source of it.
 */
export const TerminalOutcome = Schema.Literals([
  "succeeded",
  "failed",
  "interrupted",
]);
export type TerminalOutcome = typeof TerminalOutcome.Type;

/**
 * Whether a turn is in flight on a session, in the process that would be running it.
 *
 * **This is the field that stops "no outcome" being read as "still running", and that
 * mistake is why it exists.** The pump's `outcome` on Claude Code, like a terminal outcome
 * on any harness, is written only when a turn reaches a terminal event, so an absent
 * outcome covers two states that could not be more different: a turn that is running, and
 * a turn whose process died without ever writing one. `recovery/harnessStatus.ts` used to
 * collapse them into `running`, which left the attempt row `running`, the write fence
 * unmoved and the round untouched — exactly the pile of stuck `running` rows recovery
 * exists to prevent.
 *
 * So the two questions are asked separately. This one is "is a turn in flight", answered
 * by whichever process holds the execution; {@link SessionStatus.outcome} is "how did the
 * last completed turn end". A caller may only believe the outcome while this says `idle`.
 *
 * - `running` — a turn is in flight. The outcome, if any, belongs to an *earlier* turn and
 *   must not be read; both drivers suppress it for that reason.
 * - `idle` — no turn is in flight. An outcome here is the last turn's and is current; no
 *   outcome here means no turn ever recorded one, which is **not** a terminal answer.
 *
 * **There is no third member for "cannot tell", deliberately.** A harness that cannot tell
 * answers `idle`, which reaches `uncertain` through `harnessStatus.ts` — not `running`.
 * Failing towards "we do not know" is recoverable; failing towards "still going" is the
 * defect above.
 */
export type SessionActivity = "running" | "idle";

/** What {@link AgentHarness.contextUsage} is asked for (A6 U9). */
export interface ContextRead {
  /**
   * The model the session is on now, by the caller's record — which a model switch
   * updates. A harness that reads its window from the catalogue (Pi) reads this model's
   * entry; Claude Code's comes from the live session and this is not read.
   */
  readonly model: string;
  /**
   * Whether to ask for the categories too. On Claude Code they cost a token count per
   * category (about a second, measured 2026-11-05), so only a screen showing them asks.
   */
  readonly breakdown: boolean;
}

/**
 * One session's context window, as its harness answered (A6 U9): the shape of
 * `ConversationContext` without the identity the caller adds.
 *
 * `used` is **the last model call's** tokens sent plus generated, never a spend total
 * (DECISIONS.md §24.4), and `null` unless `reading` is `measured`.
 */
export interface HarnessContextUsage {
  readonly used: number | null;
  /**
   * The model whose call measured {@link used}, as the harness spells it, or `null` with
   * no figure or where the harness did not say. See `ConversationContext.usedModel`.
   */
  readonly usedModel: string | null;
  /**
   * The model {@link window} is, where the harness said which it answered for (Claude
   * Code's `getContextUsage().model`); absent where the caller's {@link ContextRead.model}
   * is the one.
   */
  readonly model?: string;
  readonly window: number | null;
  readonly reading: ContextReading;
  readonly breakdown: ContextBreakdown;
}

/**
 * What the harness currently says about one session.
 *
 * `activity` is **required** and the other three are optional, and that split is the
 * point: cost, tokens and the outcome are each something a harness may simply not know,
 * while "is a turn in flight" is the one thing the process holding the execution always
 * knows and a reader can never infer. A third harness that forgets it does not compile,
 * which is the only guard that would have caught {@link SessionActivity}'s defect.
 *
 * `outcome` absent means "no turn has recorded one" — never "failed", and never "still
 * running" either: that is `activity`'s to say. An `outcome` reported alongside
 * `activity: "running"` is a *stale* outcome from an earlier turn and callers ignore it.
 */
export interface SessionStatus {
  readonly activity: SessionActivity;
  readonly outcome?: TerminalOutcome | undefined;
  readonly cost?: number | undefined;
  readonly tokens?: Record<string, unknown> | undefined;
  /**
   * Whether work the agent started in the background — a background subagent or shell,
   * which a turn's end does not wait for — is still running (A6 F5's fifth review).
   *
   * **Beside {@link activity}, not part of it**: a turn is what `waitForIdle` and a run's
   * settlement wait for, and a background task can outlive every turn, so folding it in
   * would leave a conversation never idle. A screen that offers Stop reads both. Absent
   * from a harness that does not report background work.
   */
  readonly background?: boolean | undefined;
  /**
   * Whether the session, with no turn and no {@link background} task, still has something
   * that ends with its process: a command its agent left running (`nohup … &`), or a
   * wake-up it set for itself (Claude Code's `CronCreate`).
   *
   * Read by the idle close alone (`LiveSessionRole.idle`), which would end it unasked. Not
   * {@link background}: that one offers a Stop, and a Stop does not end these.
   */
  readonly outstanding?: boolean | undefined;
  /**
   * Set when no process of this server runs the session any more: it ended on its own, or
   * the session was never opened here. What tells a dead session from one between turns.
   */
  readonly gone?: boolean | undefined;
}

/**
 * What {@link AgentHarness.createSession} answers: the session's id, and — by the object's
 * identity — the one opening it stands for.
 *
 * **Keep the object; it is the handle {@link AgentHarness.endSession} takes.** A resume
 * opens a session under an id that is already in use, so two opens can share one id while
 * only one of them is current, and ending "the session with this id" would end whichever
 * opened last. Ending the object this call returned ends the opening it stands for and no
 * other (A6 F5 review). Nothing is added to the shape for it: a harness recognises its own
 * answers by identity, so a ref rebuilt from the id is one it did not hand out.
 */
export interface SessionRef {
  readonly id: string;
}

/**
 * Whether a session **this process does not hold** can be carried on, and where.
 *
 * Asked because the two drivers keep a conversation after the process that opened it is
 * gone, and neither keeps it unconditionally. S2.5's research settled what each one does;
 * this is the seam that makes the answer a value instead of an assumption, so a composer is
 * never offered for a message that would fail.
 *
 * `_tag: "resumable"` means the harness will continue this conversation if asked —
 * {@link AgentHarness.createSession}'s `resume`. It is **not** a claim that the session is
 * running: it is not, on either driver, and nothing here says otherwise.
 *
 * `directory` is where the harness itself will resolve the session's work, and the caller
 * has to care about it for two reasons rather than one. Claude Code finds a transcript
 * under the project its `cwd` hashes to, and Pi keeps its sessions per working directory. And that directory is the
 * one the role-directory check is asked about, so a resume into a directory we did not make
 * is an unchecked agent. A caller that cannot match this against the directory it is about
 * to check must open a fresh session instead of resuming.
 *
 * `undefined` is "the harness did not say", which is not permission to guess.
 */
export type SessionContinuation =
  | {
      readonly _tag: "resumable";
      readonly directory: string | undefined;
      /** The harness's own sentence about what it still holds. */
      readonly detail: string;
    }
  | {
      readonly _tag: "unresumable";
      /** The harness's own sentence about why not: swept, never saved, unknown. */
      readonly detail: string;
    };

/**
 * What a harness calls one session, asked of the harness (S9).
 *
 * **Three answers, because they are three facts and a screen draws each differently.**
 * `forgotten` is the harness no longer holding the session at all — Claude Code sweeps
 * transcripts on `cleanupPeriodDays`, and for anything old enough that is the ordinary
 * answer. `untitled` is a harness that still holds it and has no name for it *yet*: both
 * harnesses title a conversation after its first turn, so this is a session that has said
 * little or nothing, and it may have a title on the next read. `titled` is the name. A fourth
 * fact — "we could not ask" — is the failure channel, as on every other operation here: a
 * harness that did not answer has said nothing about the session.
 *
 * Collapsing `untitled` and `forgotten` into an empty string would lose exactly the
 * distinction the replay keeps between `none` and `forgotten` (`import/importerHistory.ts`):
 * one is a session that is there and quiet, the other is one whose words are gone.
 *
 * **A title is the harness's or a person's name for the session, never a prompt the harness
 * fell back to.** That is the half each implementation has to make true rather than inherit:
 * the Claude Agent SDK's `summary` falls back to the session's prompts when nothing better
 * exists, and those prompts are this server's framing. See `claudeCodeHarness.sessionTitle`.
 *
 * `title` is the harness's text verbatim — not trimmed beyond "is it blank", not capped.
 * Uncapped on purpose: a caller that recognises its own words in a title needs the whole
 * string to do it, and a cut made here could remove the very marker it would look for. The
 * caller caps with {@link capSessionTitle} before the text reaches any screen.
 */
export type SessionTitle =
  | { readonly _tag: "titled"; readonly title: string }
  | { readonly _tag: "untitled" }
  | {
      readonly _tag: "forgotten";
      /** The harness's own sentence about why it has nothing for this id. */
      readonly detail: string;
    };

/**
 * The most characters a session title carries to a screen.
 *
 * **A label, not a field of a transcript, so it is capped on different terms from
 * {@link NARRATION_FIELD_MAX}.** That cap is 4 000 characters and marks its cut with
 * {@link NARRATION_TRUNCATED_MARK}, a new line and a sentence, because a narration field is
 * read in a scrolling transcript where an operator must not mistake a shortened tool argument
 * for the whole one. A title sits on one line of chrome — a crumb, a picker row — where a
 * new line would break the line it sits on and a sentence would be longer than most titles.
 * So this is 120 characters, whitespace collapsed to single spaces, and a single `…` where it
 * cut.
 *
 * 120 is above what a harness writes on its own: the Claude Code `ai-title`s observed on
 * this machine's importer transcripts are four to six words. So it bites on a
 * name nobody's generator wrote — a rename, or a third harness — which is the agent- or
 * person-authored text the cap is for.
 */
export const SESSION_TITLE_MAX = 120;

/**
 * One title as a single line of at most {@link SESSION_TITLE_MAX} characters, or
 * `undefined` when nothing but whitespace was there.
 *
 * Applied by the caller *after* it has recognised any of its own words in the title; see
 * {@link SessionTitle} on why the seam hands it over uncapped.
 */
export const capSessionTitle = (value: string): string | undefined => {
  const line = value.replace(/\s+/g, " ").trim();
  if (line === "") return undefined;
  return line.length <= SESSION_TITLE_MAX
    ? line
    : `${line.slice(0, SESSION_TITLE_MAX - 1).trimEnd()}…`;
};

/**
 * One block of a stored message, in the vocabulary the live stream narrates it in (A6 F10).
 *
 * The same five {@link NarrationDetail} cases a driver produces from its event stream, so a
 * replay is projected into `LiveItem`s by the **same** function as live narration
 * (`run/liveTranscript.ts`, `projectDetail`) and a reloaded conversation renders as the
 * watched one did. A `blockId` is set where the driver can name the block as its stream
 * did; a `toolCall`'s `tool` is the harness's own name, as live.
 */
export type MessagePart = Extract<
  NarrationDetail,
  {
    readonly _tag:
      "reply" | "thinking" | "toolCall" | "toolResult" | "subagent";
  }
>;

/** One entry of a session's message log, reduced to what this application reads. */
export interface MessageEntry {
  /** The harness's own word for the entry — `user`, `assistant` … */
  readonly type: string;
  /**
   * The entry's plain text: a `user` entry's words, an assistant's text blocks joined. What
   * the callers that only need words read (`lastAssistantText`, a worker's transcript, the
   * framing trims); {@link parts} is what a replay renders from.
   */
  readonly text: string;
  readonly error: string | undefined;
  /** The words of the safety filter that stopped this entry, as {@link HarnessNarration.safetyStop}. */
  readonly safetyStop?: string;
  /**
   * The entry's blocks, in order, as the live stream narrates them (A6 F10). Empty for a
   * `user` entry that is only words — those are {@link text} — and for an entry with no
   * blocks a renderer could show.
   */
  readonly parts: readonly MessagePart[];
  /**
   * The model that produced an assistant entry, as the harness names it — Claude Code's
   * `message.model`, Pi's `provider/model` — or `undefined` where it did not say.
   */
  readonly model: string | undefined;
  /** When the harness recorded the entry, in epoch milliseconds, or `undefined`. */
  readonly at: number | undefined;
  /**
   * When the harness **finished** the entry, for a harness that keeps one time per message
   * rather than per block (A6 U4 review), or absent where {@link at} already is the block's
   * own time.
   *
   * A harness that stores a message's parts with the message's start time would draw a turn
   * that took 3 s as one that took 0 s; its completion time is when the last part was
   * done, which is what a live item's time approximates. `null` is a message the harness
   * never marked completed: its parts' end is unknown, and the replay says so on them
   * (`LiveItem.endUnknown`) rather than give a time that is not one. Claude Code stores one
   * entry per block with its own `timestamp`, and leaves this absent.
   */
  readonly endedAt?: number | null;
  /**
   * Set on the entry a driver splices in for its **process exiting** (`withExits`), never on
   * one the harness stored: {@link error} is then the exit's sentence, and `duringTurn` says
   * whether a turn was running (follow-ups B, item 1). Absent on every other entry.
   */
  readonly processExit?: { readonly duringTurn: boolean };
  /**
   * On an `assistant` entry, the tools declared to the model when it was produced, by name
   * (Follow-ups M, item 5): Pi records its loadout in the session file, and this is the
   * loadout in force at that entry. Absent where the harness keeps none (Claude Code) or
   * before the first one; the triage guard then cannot tell what the session was offered.
   */
  readonly offered?: readonly string[];
  /**
   * Set on a `user` entry the **harness wrote itself** rather than one anybody sent, by what
   * it marks; absent on everything else (A6 F10 review).
   *
   * Claude Code stores its own notes in the user's role. After a Stop that cut a tool call
   * the CLI writes `[Request interrupted by user for tool use]` as a `user` entry, and a
   * replay that read every `user` entry as the operator's words drew it as a message the
   * operator sent. It is `interrupted`. A `<task-notification>` — a background task done, or
   * a foreground `Bash` a Stop killed — is another, and is `task`; a compaction's summary
   * of the conversation before it is `compacted`. Set from the harness's own flags (`origin`,
   * `isCompactSummary`, `is_meta`) where it has them; the interrupt note has none, so it is
   * told by its own fixed text — a single text block opening `[Request interrupted by user`
   * — the same test live narration uses. Never from the content's shape alone (string or
   * list), so an operator's message whose content is a list is not mistaken for one.
   * {@link text} still holds the harness's words.
   */
  readonly marker?: string;
  /**
   * On a `user` entry whose message carried files (A6 F9), the files, read from the
   * harness's own record of it: the prompt's `[Attached …]` lines naming files in the folder
   * the caller gave ({@link MessageRead.uploadsFolder}), which are taken out of {@link text},
   * typed by the stored name, and `missing` when no longer
   * stored. Absent when the message carried none, or the caller named no folder.
   */
  readonly attachments?: readonly ReplayedAttachment[];
  /**
   * On a `user` entry that holds steers this application delivered, the application's ids
   * for them (`PromptDelivery.messageId`), oldest first — the same ids the deliveries'
   * answers and their `taken` narration carry — and absent on every other entry (A6 U4
   * review 2). Several when the harness took several steers as one and stored them as one
   * entry (review 3): Claude Code does, under the last one's uuid alone.
   *
   * Read back from the id the harness **stored the entry under**, which each driver derived
   * from ours when it delivered it (`harness/messageId.ts`): Claude Code's UUID is matched
   * against the ids the session was delivered — that mapping is one-way, so a session this process no longer holds
   * (a restart) names none of its Claude Code steers. A caller joins a message it holds to
   * the transcript by this and never by its words or its time.
   */
  readonly messageIds?: readonly string[];
}

/** What a caller tells {@link AgentHarness.messages} about the session it reads. */
export interface MessageRead {
  /**
   * The session's own `uploads/` folder, absolute, as the caller knows it — never as the
   * transcript says it. See `harness/attachments.ts`'s `attachmentReader`.
   */
  readonly uploadsFolder?: string | undefined;
  /**
   * The session's whole stored conversation, compactions included (bug-forge C4 fix 1, M1):
   * what one attempt's part of a session several attempts worked in is cut from
   * (`run/sessionSlices.ts`). Claude Code's own read starts at its last compaction's
   * summary, which drops every attempt's mark before it; with this it reads every segment
   * (`claudeWholeSession.ts`). Pi's read is always its whole branch.
   */
  readonly wholeSession?: boolean | undefined;
  /**
   * For another agent that reads the session as a record (round fallback1): no field is cut
   * at the narration caps, and where the harness's own file holds the system prompt bit
   * added, that part comes as an entry of type `system` where it was set. Pi's file does
   * (`sections.addendum`); Claude Code's leaves an appended system prompt out, so its read
   * has no such entry. Never asked for a replay: a browser is sent the capped parts.
   */
  readonly uncut?: boolean | undefined;
}

/*
 * The caps on one narration field, and the mark a cut leaves, live in the contracts
 * (`narrationCaps.ts`, A6 U8 review 5) so the browser can recognise an operator message the
 * server shortened. They are applied here, where a harness's payload is *read*: a tool input
 * can be a whole file and a tool result a directory listing, and both travel over a browser
 * connection that is holding the screen for a live run, so an oversized argument is cut
 * once, here, rather than growing a queue, a PubSub buffer and an SSE frame on the way out.
 * {@link truncateNarration} marks what it cut, in the value itself, because a silently
 * shortened tool argument is a tool argument a reader would misread. A finished reply has
 * its own, larger cap ({@link REPLY_FIELD_MAX}); every partial stays at the field cap, since
 * a partial is resent every ~50 ms with the whole text so far.
 */
export {
  NARRATION_FIELD_MAX,
  NARRATION_TRUNCATED_MARK,
  REPLY_FIELD_MAX,
  truncateNarration,
  truncateReply,
} from "@bit/contracts";

/**
 * What one narrated moment *is*, in this application's vocabulary.
 *
 * This field used to be absent, and the reason it was absent is worth keeping: a
 * transcript needs the text of a reply, the arguments of a tool call and a shape to render
 * them in, and until something had to render them, any shape invented here would have been
 * the format a later slice inherited without having decided it. The live transcript is
 * that slice, so this is the decision — six cases, chosen because they are the six both
 * harnesses can actually produce — and A6 F6 added two for streaming, eight in all:
 * `delta`, a piece of a block while it is being written ({@link BlockDelta}, produced by a
 * driver), and `partial`, a block's whole text so far ({@link BlockPartial}, produced only
 * by `run/streamingCoalescer.ts` from the deltas, never by a driver).
 *
 * `opaque` is the honest default and most entries are it: a step boundary, a *cumulative*
 * usage total. A token delta was one of them until a driver streams it as a `delta`. A
 * reader that can render nothing useful from an entry gets `opaque` rather than an empty
 * `reply`, so "the harness said something we do not display" never reads as "the agent
 * replied with nothing".
 *
 * Two of the first six arrived later than the others, and the comment they replace is worth
 * keeping: this list used to name "a usage update" among the things that are honestly
 * `opaque`, and that was true of the update both drivers publish most readily. It is not
 * true of the per-call figure underneath it. DECISIONS.md §24.4 measured which event
 * carries which, and `usage` is the one that survived; the cumulative ones are still
 * `opaque`.
 *
 * **`toolResult.output` is the tool's own output, not a verdict about it.** `failed` is set
 * when the harness says the call failed; it says nothing about whether the action was
 * *allowed*, which is the harness's own permission answer (a refusal reads as a failed
 * call).
 */
export type NarrationDetail =
  | {
      readonly _tag: "reply";
      /**
       * One complete block of assistant text, never a token delta. Capped by
       * {@link REPLY_FIELD_MAX}, not {@link NARRATION_FIELD_MAX}.
       */
      readonly text: string;
      /** The model that wrote the block, when the harness said. See `LiveItem.model`. */
      readonly model?: string | undefined;
      /**
       * The harness's id for this block, when it streamed the block as {@link BlockDelta}s
       * first. The finished block **ends** that block's partial updates and replaces them on
       * a screen (`run/streamingCoalescer.ts`). Absent on a block nothing streamed; a driver
       * that streams may also put it on a block that happened to get no deltas, since
       * ending a block never opened is harmless.
       */
      readonly blockId?: string | undefined;
      /** The model call that wrote the block, wherever {@link blockId} is ({@link BlockDelta.call}). */
      readonly call?: string | undefined;
    }
  | BlockDelta
  | BlockPartial
  | {
      readonly _tag: "toolCall";
      /** The harness's own id for this call, so a result can be matched to it. */
      readonly callId: string;
      /**
       * The tool being called, when the harness has named it by now.
       *
       * `undefined` is reachable for the same reason it is on `toolResult`: a harness that
       * names a tool on one event and sends the call's arguments on a later one leaves a
       * stream joined between the two with an id and no name. Borrowing a name
       * from somewhere would be the one mistake worth refusing here.
       */
      readonly tool: string | undefined;
      /** The arguments, serialised as JSON, capped by {@link NARRATION_FIELD_MAX}. */
      readonly input: string;
      /** The model that made the call, when the harness said. See `LiveItem.model`. */
      readonly model?: string | undefined;
    }
  | {
      readonly _tag: "toolResult";
      readonly callId: string;
      /**
       * The tool this result is for, when the harness still remembers.
       *
       * `undefined` is reachable: a harness may name a tool on the call and not on its
       * success or failure, so a result that arrives for a call whose name was never seen — a reconnected stream, a dropped entry — has no name to carry
       * and must not borrow one.
       */
      readonly tool: string | undefined;
      /** The output, capped by {@link NARRATION_FIELD_MAX}. */
      readonly output: string;
      /** The harness said this call failed. Not a policy decision; see above. */
      readonly failed: boolean;
    }
  | SubagentState
  | {
      /**
       * What the agent considered, as one complete block.
       *
       * Claude Code's `thinking` content blocks and Pi's thinking blocks, each carried whole
       * as a reply's text is — so this is one entry per block on both drivers, never a
       * delta.
       *
       * **It is a record of what was considered, not of what happened**, and it is
       * streamed and never stored: no durable field, no evidence, no transcript artefact.
       * It lasts as long as the harness's own retention, like the rest of the narration.
       */
      readonly _tag: "thinking";
      /** The block's text, capped by {@link NARRATION_FIELD_MAX}. May be empty. */
      readonly text: string;
      /** As on `reply`: the streamed block this finishes, if it was streamed. */
      readonly blockId?: string | undefined;
      /** As on `reply`. */
      readonly call?: string | undefined;
      /** As on `reply`. */
      readonly model?: string | undefined;
    }
  | {
      /**
       * How big the context was on one model call.
       *
       * **The numerator is per call and never a running total**, which is the whole of
       * DECISIONS.md §24.4: the figures a driver publishes most readily — `result.usage`,
       * `modelUsage` and `total_cost_usd` on Claude Code, and {@link SessionStatus.tokens}
       * — are **spend totals**, because the cached prefix is re-counted on every call.
       * Measured: 90 784 against a real context of 23 179 on Claude Code. A meter fed from one of them reads four to five
       * times high, which is worse than no meter.
       *
       * What is per call, and what this is built from, is Claude Code's `assistant` frames,
       * topped up for the output count from the turn's `result.usage.iterations[0]`, and
       * Pi's assistant `message_end` usage.
       *
       * Cache read, cache write and reasoning are deliberately **not** fields. They cannot
       * be filled on every driver with the same meaning, and the seam's rule is that a case
       * exists only where each can fill it honestly.
       */
      readonly _tag: "usage";
      /**
       * One model call: Claude Code's `message.id`, or the driver's own id for the call.
       *
       * The de-duplication key, and it is needed: Claude Code delivers one API call as
       * several `assistant` frames, one per content block, each repeating this id and the
       * same usage. `narrate` is stateless, so it emits one entry per frame and **a reader
       * keeps the latest per id rather than summing** — naive counting multiplies one call
       * by two or three.
       */
      readonly callId: string;
      /** Tokens sent on this call: uncached input + cache read + cache write. */
      readonly promptTokens: number;
      /**
       * Tokens generated on this call, thinking included, or `undefined` while unstated.
       *
       * `undefined` rather than a number on Claude Code's `assistant` frames, whose
       * `output_tokens` is the `message_start` snapshot and is stale — the call that
       * produced 16 tokens reported 1. A later entry with the same {@link callId} states
       * it from the turn's `result`. The field means "everything generated" on every driver.
       */
      readonly outputTokens: number | undefined;
      /**
       * The model's context window, when this driver has stated it by now.
       *
       * Set from the catalogue on Pi (`HarnessModelView.contextLimit`) and from
       * `getContextUsage().maxTokens` on Claude Code, which only exists once a session
       * does. `undefined` is reachable on both — an unreadable catalogue, a control request
       * that has not answered yet — and a consumer draws no percentage without it.
       */
      readonly contextLimit: number | undefined;
      /**
       * The model that made this call, as the harness spells it (Claude Code's
       * `message.model`, Pi's `provider/model`), or `undefined` where the stream
       * did not say. A call running when a switch lands finishes on the old model.
       */
      readonly model: string | undefined;
      /**
       * Where the **harness itself** will summarise this session, when it states a policy.
       *
       * Not a second limit and not a smaller one: {@link contextLimit} is what the provider
       * accepts, and this is the point at which the harness rewrites the conversation
       * without being asked. A harness that compacts well before the window is full would
       * otherwise have a consumer that drew only the window implying nothing happens until
       * it reads full.
       *
       * It is **derived from the driver's own source, not reported by it** —
       * `HarnessModelView.compactionAt` has the formula, the file and line it came from, and
       * the three things that can move it without moving this number. A consumer presents it
       * as where the harness says it will act, never as a measurement.
       *
       * `undefined` on Claude Code, which this build has measured no threshold for.
       */
      readonly compactionAt: number | undefined;
    }
  | {
      /**
       * The harness took a message this session was sent as a steer (A6 U4): it is now in
       * the conversation, where until now it was queued behind the work in flight.
       *
       * What lets a chat draw a follow-up sent mid-turn as **queued** until it is read, and
       * keep the rest of the running turn's work above it. Claude Code says so on the first
       * frame whose `user_message_uuids` names the message (the turn that consumed it, or
       * the running turn it was folded into); Pi when the message ends as a `user` message. One
       * entry per take, each message in at most one per session.
       */
      readonly _tag: "taken";
      /**
       * The application's ids for the messages taken, as `PromptDelivery.messageId` gave
       * them, oldest first and never empty. **Several when the harness took them as one**
       * (A6 U4 review 3): Claude Code dequeues every steer waiting behind a turn at once,
       * names them all on the same frame, and stores them as one transcript entry — so they
       * are one message to the agent, answered by one reply, and a chat draws them as one
       * turn.
       */
      readonly messageIds: readonly string[];
    }
  | {
      /**
       * The harness ended a turn with an error of its own (A6 U4): a provider refusing the
       * call ("Free usage limit reached"), a turn that ran out of turns. Not a tool's
       * failure, which is its `toolResult`, and not an interrupt this application asked
       * for. Claude Code's error `result`; Pi's last error at `agent_end`.
       *
       * `message` is the **harness's own sentence**, capped, and it is untrusted text: a
       * provider's error can quote anything.
       */
      readonly _tag: "error";
      readonly message: string;
      /**
       * Set when the error is the harness **process exiting** without this server ending it
       * (`processExit.ts`) rather than the harness reporting a turn's failure (follow-ups B,
       * item 1): `duringTurn` says whether a turn was running when it went. A process that
       * went between turns — Pi's scope stopped for memory with nothing running — stopped
       * no turn, and a screen must not say it did. Absent on every other error.
       */
      readonly processExit?: { readonly duringTurn: boolean };
    }
  | {
      /**
       * The harness ended a turn **before it wrote anything** and sent its message on with
       * the next one (A6 U6 review 2): the next turn reads both, and its reply, if it gets
       * one, answers both. A Stop can end that next turn before it replies (review 3).
       *
       * Claude Code, when a message sent with `priority: "now"` (a Send now) lands while the
       * turn that took an earlier message has produced nothing yet: the CLI aborts that
       * turn's request, ends it with an `error_during_execution` `result` whose only errors
       * are its own diagnostics, and asks the model again with both messages (measured, CLI
       * 2.1.310: two `user` entries, then one reply). Not a failure, and not "no reply".
       *
       * `messageIds` are the application's ids for the messages the ended turn held, as
       * `PromptDelivery.messageId` gave them; empty for a session's opening prompt, which
       * has none. A chat finds the turn by where the entry lands, after that turn's take.
       */
      readonly _tag: "carried";
      readonly messageIds: readonly string[];
    }
  | {
      /**
       * Words the harness wrote **in the user's place** to mark where something landed (A6
       * U6 review 3), as a replay reads them from the stored transcript
       * (`MessageEntry.marker` and its text), so a turn reads the same watched and reloaded.
       *
       * Claude Code's interrupt marker, `[Request interrupted by user]` (`… for tool use]`):
       * the CLI sends it live as a main-thread `user` frame where a Stop landed, before that
       * turn's `result`, and stores the same entry. Its `marker` is `interrupted`. Never the
       * operator's words, and never a message.
       *
       * A `compacted` marker is where the harness compacted the conversation, its text the
       * summary that replaced what came before. Live, it carries {@link compaction}: **the
       * one signal** bit's post-compaction base hangs off (findings loop PC). A replay's
       * marker has none — a stored transcript says a compaction happened, never that it is
       * happening — so nothing acts on a replay.
       */
      readonly _tag: "marker";
      readonly marker: string;
      readonly text: string;
      /**
       * Set only on a live `compacted` marker: the compaction's id within its session and
       * what set it off, in the harness's word.
       *
       * - Claude Code: `id` is the `compact_boundary` frame's `uuid` — the stored boundary
       *   entry's own — and `trigger` its `compact_metadata.trigger` (`auto`, `manual`).
       * - Pi: `compaction_end` has no id, so one is derived from what it does carry and a
       *   restart reads back the same: `<firstKeptEntryId>:<tokensBefore>`; `trigger` is its
       *   `reason` (`threshold`, `overflow`, `manual`).
       *
       * `idle` says the compaction landed after the session's run was over (Pi compacts
       * between `agent_end` and `agent_settled`; Claude Code after a manual `/compact`): there
       * is no turn left to take a message into, so a consumer must not start one.
       */
      readonly compaction?: {
        readonly id: string;
        readonly trigger: string;
        readonly idle?: boolean;
      };
    }
  | {
      /**
       * The surface publishing a session's narration stopped holding the session (A7-Q), as
       * the narration's last entry. Never a driver's: until goal port D1 a driver whose
       * narration came over a connection that could fail (OpenCode) also said
       * `reconnecting`, `restored` and `lost` here.
       */
      readonly _tag: "connection";
      readonly state: "closed";
      readonly reason: string;
    }
  | {
      /**
       * The agent asked the operator something and is waiting on the answer (A7-Q): Claude
       * Code's `AskUserQuestion`, caught before it runs; bit's `ask_user_question` on Pi.
       * One entry per request, when it is made. {@link AgentHarness.pendingQuestions} is
       * what a reader that joined later asks instead.
       */
      readonly _tag: "question";
      readonly question: HarnessQuestion;
    }
  | {
      /**
       * A question stopped waiting (A7-Q): answered or dismissed through this harness
       * ({@link AgentHarness.answerQuestion}, {@link AgentHarness.dismissQuestion}), or
       * `withdrawn` without either — a Stop, the session ending, the harness forgetting it.
       */
      readonly _tag: "questionSettled";
      readonly questionId: string;
      readonly settled: QuestionSettlement;
    }
  | {
      /**
       * The provider refused a model call and the harness will ask again after a delay:
       * Claude Code's `system/api_retry` (a 429, a 529, a connection that timed out). A
       * status about the session, not a row in it, and transient: the next thing the session
       * says, or its turn's end, makes it stale. Carries no provider text, because the CLI
       * sends none — `error` is its category (`rate_limit`, `server_error`, …).
       *
       * Measured against a provider answering 429 with z.ai's code 1113 (CLI 2.1.310): ten
       * of these, `attempt` 1–10, backing off over three minutes and more before the turn
       * fails; with `CLAUDE_CODE_MAX_RETRIES=1`, one, and the turn's `result` carries the
       * provider's message.
       */
      readonly _tag: "retry";
      readonly attempt: number;
      readonly maxRetries: number;
      readonly delayMs: number;
      /** The HTTP status, or `null` for a connection that never answered. */
      readonly status: number | null;
      readonly error: string;
    }
  | {
      /**
       * A message bit delivered into the session, published by bit itself the moment the
       * harness took it (bug-forge C3, A12 W2): what a watched worker transcript draws live as
       * a message bubble. Never a harness's own entry, and never stored by bit: the harness's
       * transcript holds the message, and a replay draws it from there.
       *
       * `sender` names who sent it — the operator, the goal chat, the planner, or bit's
       * constraint notice (ST3c, item 14) or fact notice (surface tree ST4) — and `text` is what
       * the bubble shows: the operator's words, or the sender's line (`Planner: …`,
       * `Constraints: …`, `Facts: …`).
       */
      readonly _tag: "sent";
      readonly sender:
        | "operator"
        | "goal_chat"
        | "planner"
        | "constraints"
        | "facts"
        | "scope";
      readonly text: string;
      readonly messageId: string;
    }
  | { readonly _tag: "opaque" };

/**
 * One request for the operator's answers, as a driver holds it (A7-Q).
 *
 * The harness-neutral half of the contract's `PendingQuestion`: what was asked, under the
 * harness's own id. Whose session it is and whether it can still be answered are the
 * caller's to add, because only the caller knows which import or goal holds the session.
 */
export interface HarnessQuestion {
  /** Claude Code's tool-use id; Pi's tool call id. */
  readonly questionId: string;
  readonly fields: readonly [QuestionField, ...QuestionField[]];
  /** When it was asked, on this server's clock, when known. */
  readonly askedAt: number | undefined;
  /** The tool call that asked it, when the harness said: what a replay finds it by. */
  readonly callId: string | undefined;
  /**
   * Set only on bit's own question, never a harness's (goal-loop slice 6a): a critical
   * action a goal-agent session asked the operator to approve, which the dock tags.
   */
  readonly tag?: "critical" | "yolo" | undefined;
}

/**
 * Where a sub-agent stands, as {@link SubagentState} says it: the contract's
 * `SubagentStatus`.
 *
 * `running` from the call until something ends it; `finished` when it handed back;
 * `failed` when the harness says the call or the task failed; `stopped` when it was stopped
 * or cancelled before it ended on its own.
 */
export type SubagentStatus = SubagentView["status"];

/**
 * A **sub-agent** the session's agent started, and where it stands — instead of its call,
 * its result and everything it said (A6 U14), and since A7-S with what its card draws
 * (E7): its task, timing, call count, last tool lines, what it is doing now, what it
 * returned and why it failed (`SubagentView`, the contract).
 *
 * A harness's sub-agent tool (Claude Code's `Agent`, formerly `Task`) starts another agent with its own context, and that agent's
 * reasoning, tool calls and replies are not the calling agent's. Narrated as the caller's
 * rows they read as if the caller wrote them, and on Claude Code they also vanished on a
 * reload, since its transcript keeps them elsewhere. So a driver narrates a sub-agent's
 * own frames as nothing **of the caller's**, and as states of this instead: one when the
 * call is made (`running`), one at each of its tool calls and results, and one when it
 * ends, all carrying the same {@link callId}, live and in a replay, so a reader keeps the
 * newest state per call and draws **one card** at the place of the first.
 *
 * V2(chat): a sub-agent's own thread is not shown — its card carries its last
 * `SUBAGENT_LINES_KEPT` tool lines and its result, not its whole transcript, and "Open its
 * thread" is disabled. Proper V2: replay its transcript (Claude Code's
 * `getSubagentMessages`) as a thread of its own, labelled as the
 * sub-agent's, and list sub-agents in Agent sessions (E7's note).
 */
export type SubagentState = {
  readonly _tag: "subagent";
  /** The model that made the call, when the harness said. See `LiveItem.model`. */
  readonly model?: string | undefined;
} & SubagentView;

/** The most characters a {@link SubagentState.description} carries. */
export const SUBAGENT_DESCRIPTION_MAX = 200;

/**
 * A sub-agent's description from what its call said: the `description` when there is one,
 * else the `prompt`, as one line, capped at {@link SUBAGENT_DESCRIPTION_MAX} with an
 * ellipsis when cut.
 */
export const subagentDescription = (
  description: unknown,
  prompt: unknown,
): string => {
  const pick =
    typeof description === "string" && description.trim() !== ""
      ? description
      : typeof prompt === "string"
        ? prompt
        : "";
  const line = pick.replace(/\s+/g, " ").trim();
  return line.length <= SUBAGENT_DESCRIPTION_MAX
    ? line
    : `${line.slice(0, SUBAGENT_DESCRIPTION_MAX - 1).trimEnd()}…`;
};

/**
 * One line of agent text, collapsed and capped at `max` characters with an ellipsis when
 * cut: a tool call's input or result, a task, an activity, as a card draws them (A7-S).
 */
export const oneLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
};

/** A text's first non-empty line, as {@link oneLine}; `""` when it has none. */
export const firstLine = (text: string, max: number): string =>
  oneLine(text.split("\n").find((line) => line.trim() !== "") ?? "", max);

/** Text capped at `max` characters with an ellipsis when cut, line breaks kept. */
export const capped = (text: string, max: number): string => {
  const trimmed = text.trim();
  return trimmed.length <= max
    ? trimmed
    : `${trimmed.slice(0, max - 1).trimEnd()}…`;
};

/**
 * A tool call's input as one line for a sub-agent's card: the field a person reads it by —
 * a shell's `command`, a file tool's path, a search's pattern or query, a fetch's url —
 * else its other strings joined, else its JSON. Agent text.
 */
export const toolInputLine = (input: unknown, max: number): string => {
  if (typeof input === "string") return oneLine(input, max);
  if (input === null || typeof input !== "object") return "";
  const fields = input as Record<string, unknown>;
  for (const key of [
    "command",
    "file_path",
    "filePath",
    "path",
    "pattern",
    "query",
    "url",
    "description",
  ]) {
    const value = fields[key];
    if (typeof value === "string" && value.trim() !== "") {
      return oneLine(value, max);
    }
  }
  const strings = Object.values(fields).filter(
    (value): value is string => typeof value === "string" && value !== "",
  );
  if (strings.length > 0) return oneLine(strings.join(" "), max);
  try {
    return oneLine(JSON.stringify(input) ?? "", max);
  } catch {
    return "";
  }
};

/**
 * A replay's entries with each sub-agent's **last** state replaced by `now(callId)` (A7-S),
 * when it answers one: what both drivers do once a sub-agent's own transcript has been read
 * into its call. Earlier states are left as the transcript had them.
 */
export const newestSubagents = (
  entries: readonly MessageEntry[],
  now: (callId: string) => SubagentState | undefined,
): MessageEntry[] => {
  const last = new Map<string, readonly [number, number]>();
  entries.forEach((entry, at) =>
    entry.parts.forEach((part, position) => {
      if (part._tag === "subagent") last.set(part.callId, [at, position]);
    }),
  );
  if (last.size === 0) return [...entries];
  const replaced = new Map<number, Map<number, SubagentState>>();
  for (const [callId, [at, position]] of last) {
    const state = now(callId);
    if (state === undefined) continue;
    const row = replaced.get(at) ?? new Map<number, SubagentState>();
    row.set(position, state);
    replaced.set(at, row);
  }
  return entries.map((entry, at) => {
    const row = replaced.get(at);
    return row === undefined
      ? entry
      : {
          ...entry,
          parts: entry.parts.map((part, position) => row.get(position) ?? part),
        };
  });
};

/** Which kind of block a streamed piece of text belongs to: a reply, or thinking. */
export type BlockChannel = "reply" | "thinking";

/**
 * A piece of a reply or thinking block **while it is being written** — a token delta.
 *
 * Produced by a driver that streams (A6 F7 and F8 make Claude Code's `text_delta` /
 * `thinking_delta` into these; Pi's `text_delta` / `thinking_delta` likewise). It is
 * never shown as it is: the importer and goal conversations hand it to
 * `run/streamingCoalescer.ts`, which turns a block's pieces into at most one
 * {@link BlockPartial} per ~50 ms carrying the block's whole text so far. Anywhere else —
 * a worker's attempt, a planner round — it is dropped before the narration bus
 * (`narratesOnSharedBus` in `run/narration.ts`), so hundreds of them cannot crowd a slow
 * subscriber's buffer.
 *
 * The block ends with the finished `reply` or `thinking` carrying the same
 * {@link blockId}. A delta after that is late and is dropped.
 */
export interface BlockDelta {
  readonly _tag: "delta";
  /**
   * The harness's own id for the block, stable from its first piece to the finished block:
   * a Claude Code call's message id with the block's stream index (`claudeCodeBlockId`), or
   * the driver's own equivalent.
   * Unique within one session.
   */
  readonly blockId: string;
  /**
   * The model call the block belongs to — Claude Code's `message.id`, or the driver's own
   * id for the call — the same on every block of one call (A6 U5 review). What the live
   * item's `blockCall` is made from, so a reader that needs "the same call" never has to
   * read it out of {@link blockId}. Optional only so a driver that cannot name the call
   * still streams.
   */
  readonly call?: string | undefined;
  readonly channel: BlockChannel;
  /** The new text only, appended to what the block already holds. */
  readonly text: string;
}

/**
 * A block's **whole text so far**, as the coalescer publishes it — never produced by a
 * harness driver.
 *
 * The full text rather than the piece, so a reader that missed an update (the bus is a
 * sliding buffer) loses nothing but an intermediate frame: the next one carries all of it.
 * Capped by {@link NARRATION_FIELD_MAX}, as the finished block will be. **Live only**:
 * published on the narration bus for the live stream, never written anywhere, and gone
 * once the finished block replaces it.
 */
export interface BlockPartial {
  readonly _tag: "partial";
  readonly blockId: string;
  /** The block's call, as its deltas named it ({@link BlockDelta.call}). */
  readonly call?: string | undefined;
  readonly channel: BlockChannel;
  readonly text: string;
}

/**
 * What one session's model takes, as the two numbers a context meter needs.
 *
 * One struct rather than two parameters threaded side by side, because they come from the
 * same catalogue entry at the same moment and a call site that had one and not the other
 * would be a meter drawn against a window with no idea what the harness will do to it.
 * Both are the *model's*, so neither can be read off a narration event: a driver joins
 * them to a session by the model it is on.
 */
export interface SessionWindow {
  /** What the provider accepts. `HarnessModelView.contextLimit`. */
  readonly contextLimit: number;
  /** Where the harness acts on its own. `HarnessModelView.compactionAt`. */
  readonly compactionAt: number | undefined;
}

/**
 * One narrated moment of a session, reduced to what this application reads.
 *
 * `type` is a plain `string` and carries the harness's own event name verbatim — Claude
 * Code's `assistant`, Pi's `message_end`. Which names exist is the harness's
 * business and the set grows with its releases; a union here would make an upgrade a
 * compile error in a module that only forwards the value, and would make the two harnesses
 * have to agree on a vocabulary neither of them owns.
 *
 * `detail` is this application's reading of the same moment, and the two are kept side by
 * side on purpose: a screen renders `detail`, and `type` is what an operator compares
 * against the harness's own log when the rendering looks wrong.
 *
 * `outcome` is the exception, and it is the whole reason this is not an opaque blob: a
 * harness stating a terminal outcome is a *definite answer* and must be told apart from
 * the stream merely ending. It is `undefined` on every other entry.
 */
export interface HarnessNarration {
  /** The harness's own event type, unmapped. */
  readonly type: string;
  /** The harness's cursor, where it has one, for resuming a log without replaying it. */
  readonly sequence: number | undefined;
  /** When the harness recorded it, in epoch milliseconds. */
  readonly at: number;
  /** Set only by an entry that states a terminal outcome. Never inferred. */
  readonly outcome: TerminalOutcome | undefined;
  /** What this moment is, as this application reads it. See {@link NarrationDetail}. */
  readonly detail: NarrationDetail;
  /**
   * Set when a provider's safety filter stopped an answer here (`safetyStop.ts`), with its
   * words: beside the detail, which says what it always did, since a harness can go on after
   * a stop (round fallback1).
   */
  readonly safetyStop?: string;
}

/**
 * Which of the two injection timings a second message asks for.
 *
 * **Both drivers offer exactly two, and the difference is not academic** (DECISIONS.md
 * §24.1). `preemptive` is Claude Code's `priority: "now"` (Pi's `steer`): the directive is
 * promoted at the next step boundary and, on Claude Code, the rest of the work in flight is
 * thrown away — in the probe that cost 59 of 60 lines. `queued` is Claude Code's
 * `priority: "later"` (Pi's `follow_up`): the work in flight finishes, then the directive
 * runs.
 *
 * `queued` is the default everywhere in this application, and the spec's ruling 5 says so:
 * a planner round part-way through writing intents should finish them, and `preemptive` is
 * reserved for an explicit redirect. T3 Code's own client default agrees
 * (`followUpBehavior: "queue"`).
 *
 * Named for what the caller wants rather than for either driver's word, because the two
 * drivers spell both of them differently and neither spelling is this application's.
 *
 */
export type SteerUrgency = "queued" | "preemptive";

/**
 * When a delivered message joins the session: the operator's two ({@link SteerUrgency}),
 * and a third that only bit's own messages use (findings loop PC).
 *
 * `next_step` is into the turn in flight at its next step boundary, *costing it no work*.
 * On Pi that is `steer` again — its steer never throws work away. On Claude Code it is
 * `priority: "next"`, which neither of the other two is: `later` waits for the whole turn
 * to end — measured live, three messages sent after three compactions of one long worker
 * turn all arrived together when the turn was over — and `now` cuts the turn. Measured on
 * SDK 0.3.310 / CLI 2.1.310 (2026-12-02, haiku, a turn of ten Bash calls, the message sent
 * 7.0 s in while a call ran): `command_lifecycle` `queued` at once, `started` 2.3 s later
 * as that call returned, the next assistant frame named it in `user_message_uuids` and
 * answered it, the turn went on to its tenth call and ended in **one** `result`. No
 * operator route offers it, and nothing stores it: the browser's contract and a round's
 * steer record keep their two.
 */
export type DeliveryTiming = SteerUrgency | "next_step";

/**
 * What kind of prompt this is, which decides what a harness does with it.
 *
 * **A tagged union rather than three optional parameters, because the two cases have
 * different recovery rules and the type is where that is checkable.** An `open` prompt is
 * the session's first and **is never resubmitted** on any path (DECISIONS.md §15): a
 * harness therefore refuses a second `open` on a session it has already prompted, which is
 * what stops "carrying work on" from quietly becoming a second attempt under one identity.
 * A `steer` is a message into a session that is already running, it may legitimately
 * arrive many times, and a *retry* of one must not deliver twice — so it carries an
 * application-chosen message id and the harness is required to drop a repeat of it.
 *
 * `messageId` is the application's own, derived deterministically by the caller from the
 * operation it belongs to (`plan/steerId.ts`), and it is **not** in a driver's format:
 * Claude Code wants a UUID, so each implementation maps this value into its own id space and the mapping has to be total and stable. The seam's
 * promise is the one the caller needs — *the same message id is delivered at most once* —
 * and it is kept by this layer rather than inherited from a driver.
 */
export type PromptDelivery =
  | {
      readonly _tag: "open";
    }
  | {
      readonly _tag: "steer";
      readonly urgency: DeliveryTiming;
      /** Deterministic, per steer. See above: never a driver's own format. */
      readonly messageId: string;
      /**
       * The slot this message fills (PC fix 1, PC-2): a session holds **at most one
       * untaken message per slot**. A message delivered under a slot takes the place of an
       * earlier one of the same slot that the harness is still holding in its queue; one
       * the harness has already taken, or is taking, arrives as it was. For a message that
       * restates a state — bit's message after a compaction, which says the latest one
       * holds — so that several of them never queue behind each other.
       *
       * What it is for is Pi, which takes **one steer per step boundary** (its
       * `steeringMode` default, `one-at-a-time`; measured on 1.6.1): three steers queued in
       * one step arrive over three steps, so with compactions close together the message
       * for one arrived after the next, and the hand-off request sent with the last never
       * arrived. Pi's other mode, `all`, would deliver them together, but Pi offers it only
       * as a setting it **writes into the operator's own `settings.json`**
       * (`set_steering_mode`, measured: the agent folder's file gains
       * `"steeringMode": "all"`), which is the operator's Pi and not bit's to change. So the
       * Pi driver takes the queue back (`clear_queue`) and gives it again without the
       * replaced message. Claude Code folds every `next` message in at one tool boundary and
       * has nothing to withdraw: there both arrive, the older first.
       *
       * **A Stop wins over a message with a slot** (PC fix 2, R2-3; the operator's ruling).
       * A slot marks the message as bit's own, and {@link AgentHarness.interruptSession}
       * withdraws every untaken one before it stops the turn: left queued, Claude Code ran
       * it at once as a turn of its own — the agent went on with the request the operator
       * had just stopped — and Pi gave it again at the head of the operator's next turn.
       * After a Stop no message with a slot is taken in (`prompt` answers `delivered:
       * false`, sending nothing) until one without a slot has been: bit's own message
       * never opens the first turn after a Stop. A message still queued when a turn simply
       * ends, with no Stop, may open a turn — that is the session carrying on.
       */
      readonly slot?: string | undefined;
    };

/** The default for every existing caller: one session, one prompt, never resubmitted. */
export const OPEN_PROMPT: PromptDelivery = { _tag: "open" };

/**
 * The files a message carried, already stored in the session's own working directory (A6
 * F9). See {@link AgentHarness}'s `prompt`.
 */
export interface MessageFiles {
  readonly attachments: readonly MessageAttachment[];
  /**
   * The session's uploads folder, absolute: where `storeUploads` (`upload/uploads.ts`) puts
   * this session's files. Every path in `attachments` is directly inside it, and a driver
   * refuses to list one that is not (`harness/attachments.ts`'s `withAttachmentLines`).
   */
  readonly uploadsFolder: string;
}

/** What a harness says about a prompt it took. */
export interface PromptAccepted {
  /**
   * Whether this call put a new message into the session.
   *
   * `false` for a `steer` whose `messageId` this session has already accepted: the
   * retry is answered successfully and **nothing is sent again**. A caller that treated
   * this as a failure would retry forever; a caller that ignored it entirely would be
   * correct about the session's state and would merely not know it had retried.
   *
   * `false` too, with nothing sent, for a message with a `slot` — one of bit's own — into
   * a session a Stop landed on and nothing else has been sent into since (PC fix 2, R2-3;
   * {@link PromptDelivery}'s `slot`). That one is not remembered as accepted: its caller
   * still owes the session what it carried, and sends it with whatever comes next.
   */
  readonly delivered: boolean;
}

/** Where our MCP endpoint is, and what authority reaches it. */
export interface McpRegistration {
  readonly url: string;
  /**
   * Headers the harness must send, with the bearer among them.
   *
   * `Redacted` so the token cannot reach a log line or an error rendering by accident.
   * Each implementation unwraps it exactly once, at the one call that delivers it
   * (DECISIONS.md §6, "credentials off argv").
   */
  readonly headers: Readonly<Record<string, Redacted.Redacted<string>>>;
  /** The session's directory, for harnesses that scope registrations by it. */
  readonly directory: string;
}

export class AgentHarness extends Context.Service<
  AgentHarness,
  {
    /**
     * Which configured harness this is.
     *
     * A value rather than an effect: it is settled while the layer is built, and a run
     * that could ask for it and be told "not yet" would be a run that could start against
     * an instance it cannot name.
     */
    readonly instance: HarnessInstance;
    /**
     * A session id this application mints, in the harness's own format.
     *
     * This closes a real window. Opening a worker session is `seedAttempt({
     * harnessSessionId: null })` → `createSession` → `bindSessionToAttempt`, and a process
     * that died between the second and third steps left a live harness session that no
     * attempt row pointed at: recovery sweeps attempts, so nothing would ever look at it
     * again. Minting the id first means the row names the session *before* the session
     * exists, and the worst case becomes a recorded id for a session that was never
     * created — which recovery already handles.
     *
     * It is on the harness because the format is the harness's and not ours to invent: the
     * Claude Agent SDK documents `sessionId` as "must be a valid UUID".
     */
    readonly newSessionId: () => string;
    /**
     * Which provider and model an attempt row should record for this model name.
     *
     * Pure, and asked *before* the session is created, because `seedAttempt` runs first.
     * Harness-specific because the split is: Pi names a provider per model
     * (`provider/model`), a Claude Code instance has exactly one.
     */
    readonly modelProvenance: (model: string) => ModelProvenance;
    /**
     * Opens a session, optionally inside an existing session's lineage.
     *
     * `parentSessionId` exists for provider prompt caching and nothing else, and a harness
     * with no such concept may ignore it. It is never passed for worker sessions.
     */
    readonly createSession: (input: {
      readonly title: string;
      /** A model name this instance's catalogue knows. */
      readonly model: string;
      readonly directory: string;
      readonly parentSessionId?: string | undefined;
      /** The id to create the session under, from {@link newSessionId}. */
      readonly sessionId?: string | undefined;
      /**
       * What was chosen *of* that model: reasoning depth, and whatever else it offers.
       *
       * Already resolved against the model's own descriptors by the caller, so an
       * implementation may take each `{ id, value }` at face value: every id here is one
       * this harness reported for this model, and every value is one of that descriptor's
       * choices. What an implementation still owns is the *translation* — which request
       * field the value belongs in, and what to do with
       * `MODEL_OPTION_DEFAULT_CHOICE` — because that is the part the two harnesses do not
       * share: Pi takes a thinking level, and the Claude Agent SDK takes an `effort` level
       * in the query's options.
       *
       * Absent means "nothing was chosen", which is **not** the same as the default: a
       * harness that is told nothing applies its own default and may change what that is,
       * and a harness told the default explicitly has been pinned to today's answer.
       */
      readonly options?: readonly ModelOptionSelection[] | undefined;
      /**
       * Whether this session stays open after a turn ends.
       *
       * `false` or absent — a worker attempt or a planner round: one prompt, one turn, and
       * the harness may close the session when it idles. `true` — a goal conversation: the
       * operator may say something else at any time, so the session must survive going
       * idle and be promptable again.
       *
       * **It exists because of what it costs on Claude Code.** A Claude Code session *is* an
       * open
       * `query()` held by this process, and the pump closes it when the last accepted
       * message has produced its `result` — which is right for a round and would make a
       * conversation unanswerable from its second message on.
       */
      readonly multiTurn?: boolean | undefined;
      /**
       * Whether the agent may stop and ask the operator through the harness's own question
       * tool (A7-Q), because a chat on screen draws the question and answers it.
       *
       * **Claude Code**: only a session that says yes is offered `AskUserQuestion` at all
       * (`claudeCodeClient.ts`, `answerHook`); one that does not would park its agent on a
       * question nothing shows for up to a day. **Pi**: bit's `ask_user_question` is offered
       * only to a session that says yes, likewise (`piBitTools.extension.ts`).
       */
      readonly operatorQuestions?: boolean | undefined;
      /**
       * Whether the session's role reads web pages with the harness's own fetch tool (the
       * importer). **Claude Code**: `WebFetch` is pre-approved for it, as bit's MCP tools
       * are for every session; everything else is the operator's settings
       * (`claudeCodeClient.ts`, `preapprovedTools`). **Pi**: nothing, since Pi has no
       * permission gate.
       */
      readonly fetchesPages?: boolean | undefined;
      /**
       * What the session may do beyond its bit tools: its role's entries in `@bit/prompts`'
       * `ROLE_PERMISSIONS` (goal-loop slice 6b), which is the one place that decides it — a
       * caller passes `sessionPermissions(role)` and decides nothing itself. Each driver
       * reads its own entry. Absent is `preapproved` on both.
       *
       * **Claude Code**: `full` runs the session under `bypassPermissions`; `preapproved`
       * under `dontAsk`, where only the operator's settings and bit's own tools allow a call
       * (`claudeCodeClient.ts`); `reads` the same with no shell or file-writing tool of
       * Claude Code's own (Follow-ups L). **Pi** (Follow-ups H): `preapproved` and `reads` start the session
       * with only its bit tools, its MCP servers' read-only tools and Pi's tool search —
       * and Pi's `read` inside {@link readsOwnFolder}'s folder and its skills' — which bit's
       * extension holds on every call (`piClient.ts`); `full` with every tool Pi has.
       */
      readonly permissions?: SessionPermissions | undefined;
      /**
       * Whether the session's role reads the files bit put in its folder (the report
       * reviewer, F6b). **Pi**: a `preapproved` session is given Pi's `read`, refused for
       * any file outside that folder (or its skills') or with a second name, and pinned to
       * the file that was checked (`piBitTools.extension.ts`, `checkedRead`). **Claude
       * Code**: a `reads` session keeps `Read` (Follow-ups L), which Claude Code's own rules
       * do not hold to the folder; otherwise nothing.
       */
      readonly readsOwnFolder?: boolean | undefined;
      /**
       * Text appended to the harness's own system prompt (goal port slice F): the agent's
       * persona from its file, bit's role protocol and the line pointing at `bit_read_task`.
       * **Claude Code**: `systemPrompt: { type: "preset", preset: "claude_code", append }`.
       * **Pi**: `--append-system-prompt`, on every process start of the session, a resume's
       * included. A caller resuming a session passes the text it was opened with.
       * Absent: nothing is appended.
       */
      readonly systemPrompt?: string | undefined;
      /**
       * The session's skills (thin briefing D6, findings loop F3; `skills/skillStore.ts`'s
       * `BitSkills.forRole`): bit's own for its role, and the operator's for its target and
       * intent — read-only folders under `<root>/skills/` and `<root>/target-skills/`,
       * offered to the agent by name and description, their bodies read only when it opens
       * one. On every start, a resume's included: neither harness keeps them in the session.
       *
       * **Claude Code**: one local plugin per skill (`plugins`, `skipMcpDiscovery: true`),
       * listed as `bit-<name>:<name>` beside the operator's own skills. **Pi**: one
       * `--skill <skillDir>` per skill, beside the operator's own. Absent or empty: nothing
       * is added, and the operator's skills are offered as before.
       */
      readonly skills?: readonly InstalledSkill[] | undefined;
      /**
       * Continue this existing session of this harness instead of creating one.
       *
       * **The conversation was never ours and was never in memory** (S2.5): Claude Code
       * keeps a JSONL transcript on disk and Pi a session file, so both can be talked to
       * again by a process that did not open them. What died with the old
       * process is the live handle and the credential — so a resume is: this call, then the
       * credential, then the MCP registration, then a prompt. The acquire order is unchanged
       * and `harness/liveAgentSessions.ts` is still the only thing that runs it.
       *
       * The answer's `id` is this same session id: a resume keeps the conversation's
       * identity, which is the point of it.
       *
       * **{@link sessionId} is ignored when this is set**, and that is not a convenience —
       * the Claude Agent SDK refuses `sessionId` for an id that already has turns ("already
       * in use") and documents the two as mutually exclusive unless forking. A caller passes
       * one or the other.
       *
       * {@link directory} must be the directory the harness itself resolves the session in
       * ({@link SessionContinuation.directory}), not a fresh one: see there.
       *
       * Nothing checks here that the session exists. Ask
       * {@link sessionContinuation} first; this call reports the harness's refusal if you
       * did not.
       */
      readonly resume?: string | undefined;
    }) => Effect.Effect<SessionRef, HarnessFailure>;
    /**
     * Moves one session onto another model of **this same harness**, or onto other options
     * of the model it already has.
     *
     * The harness is pinned to a conversation and the model is not: an operator may change
     * model or reasoning at any time, including while a turn is running, and the change is
     * applied at once — the harness takes it from its next model call. Nothing here changes
     * the harness, and nothing here can: a session id belongs to one harness.
     *
     * `model` is a name this instance's catalogue knows, as for {@link createSession}, and
     * `options` follows that operation's rules exactly. It is **already resolved against the
     * new model's descriptors by the caller** (`harness/modelOptions.ts`), so every id here
     * is one this harness reported for `model` and every value is one of that descriptor's
     * choices. What each implementation owns is the translation — Pi takes `set_model` and a
     * thinking level, the Claude Agent SDK takes an `effortLevel` flag setting — and what to do with `MODEL_OPTION_DEFAULT_CHOICE`. **Absent options mean
     * "nothing chosen" for the new model**: a reasoning level chosen for the old model is
     * not carried across, because it was resolved against the old model's descriptors and
     * the new one may not offer it.
     *
     * **Idempotent.** Switching a session to the model and options it already has succeeds
     * and leaves it as it was, so a caller that lost the answer may simply ask again.
     *
     * **Not the record of the model.** This changes what the harness uses; which model a
     * conversation is on is the session row's, and the caller updates the row only after
     * this has succeeded. A failure leaves the harness on whatever it had — or, for a
     * transport failure, on an *uncertain* model, which asking again settles.
     *
     * ## Per harness
     *
     * - **Claude Code** — `Query.setModel` and then `Query.applyFlagSettings({ effortLevel })`
     *   on the live query, each bounded by the control timeout. The session's record is
     *   updated after each answer, and it is what makes a repeat send nothing. It is not
     *   what a resume reads: a resume rebuilds the record from {@link createSession}'s
     *   input. The reasoning level is always sent, `null` when nothing (or the default) was chosen,
     *   because the SDK reads `null` as "the model's own default" and leaving it out would
     *   carry the old model's level across. A session that has been created and not yet
     *   prompted has no query: the record is changed and the first prompt starts on it.
     *   Two switches on one session are taken one after the other, never interleaved.
     *
     *   **A Claude Code session this process does not hold live is refused**, with
     *   {@link SESSION_NOT_FOUND_TAG} and status 404. That is a session whose query is gone or
     *   going: a single-turn session that has finished or is finishing, an interrupted one,
     *   or one from a process that has since exited. There is nothing to send a control
     *   request to. **The same answer comes back when the query closes while a switch is
     *   waiting on its control response** — `setModel` takes about a second, so a Stop,
     *   a stream failure or a single-turn session ending inside that second is ordinary —
     *   rather than an uncertain transport failure: the query is gone whatever it did with
     *   the request. A failed stream is the case that needs waiting for, because the SDK
     *   rejects the request before it errors the stream; the harness gives the stream a
     *   short bound to end before it decides. That is not a lost switch. A resume opens a *new* query through {@link createSession}, which takes its
     *   model and options from the caller — that is, from the session row — so a caller
     *   that sees this tag updates the row and the next resume runs on the new model.
     *   Writing it onto a dead record instead would be a change nothing ever reads.
     *
     * ## Measured
     *
     * On 2026-11-03, through this seam's own implementations against the real harnesses
     * (the probe was removed with the harness it also measured, goal port C1). **Claude
     * Code takes a switch at the next model call of the turn already running.** It does not
     * hold it until the turn ends, so the implementation defers nothing and refuses nothing
     * mid-turn.
     *
     * - **Claude Code** — CLI 2.1.310, `@anthropic-ai/claude-agent-sdk` 0.3.310,
     *   `claude-haiku-4-5` → `claude-sonnet-4-5` mid-turn, `claude-sonnet-5` and back to
     *   `claude-haiku-4-5` between turns. Three runs. `setModel` took 1.0–1.2 s to be
     *   acknowledged. The model call already in flight when it was sent finished on Haiku
     *   (`message.model`), and every later call of the same turn ran on Sonnet 4.5: five
     *   later calls in two runs. In the third run Haiku ended the turn on the in-flight
     *   call, so the switch first showed on the next turn. Between turns, the next turn's
     *   `system/init` names the new model and its calls run on it. Effort was read back
     *   through the `CLAUDE_EFFORT` the CLI exports to Bash. `low` read `low`. A following
     *   `effortLevel: null` on the same model read `high`, Sonnet 5's default, so `null`
     *   resets the level rather than keeping it. An effort-only change to `high` read
     *   `high`, acknowledged in about 10 ms. Haiku 4.5 after `null` read `high`. A repeat of
     *   the same switch sent nothing and returned in 0–1 ms.
     *
     * What the probe did not measure: an effort change mid-turn, and the context window
     * after a switch. Both run on the same control channels as the model switch above.
     */
    readonly switchModel: (
      sessionId: string,
      model: string,
      options?: readonly ModelOptionSelection[] | undefined,
    ) => Effect.Effect<void, HarnessFailure>;
    /**
     * Makes our MCP endpoint reachable from one session, under one credential.
     *
     * **`sessionId` is a parameter because the second harness needed it to be.** Claude Code
     * registers into a *session*, over that session's own control channel; Pi's bit tools
     * are an extension of that session's own process. Taking the session id explicitly makes
     * the narrow guarantee sayable: one attempt's credential reaches one attempt's session.
     *
     * `name` need not be unique across sessions: every worker registers under one
     * (`WORKER_MCP_SERVER`) and every planner stage of a kind under another, so an
     * implementation keeps a registration on its session, never in a list shared by name.
     */
    readonly registerMcpServer: (
      sessionId: string,
      name: string,
      config: McpRegistration,
    ) => Effect.Effect<void, HarnessFailure>;
    /**
     * Removes a registration this seam made, so a revoked credential leaves no entry
     * behind.
     *
     * **Why this exists.** DECISIONS.md §24.2 (Spike B, caveat 3) measured that a
     * registration nothing removes stays in a harness's registry, reported `connected`,
     * after its credential is revoked. That is **not an authority leak**: our endpoint
     * refuses the dead token with a 401, which `mcp/server.test.ts` tests directly ("an
     * unknown bearer token is rejected", and the auth middleware runs before any protocol
     * handling). It is misleading to anybody reading the registry, and it accumulates.
     *
     * Nothing but the session and the name, deliberately: the registration already
     * established where the entry is, and an implementation that needs more remembers it.
     *
     * **Idempotent, and never the reason a run fails.** Removing a name that was never
     * registered, or was already removed, succeeds. It is called from the release side of
     * the registration's scope, where a failure would turn tidy-up into an outcome.
     */
    readonly unregisterMcpServer: (
      sessionId: string,
      name: string,
    ) => Effect.Effect<void, HarnessFailure>;
    /**
     * The MCP servers the operator registered for this instance's sessions, as the file the
     * harness itself reads lists them (Follow-ups E, `operatorMcp.ts`): Claude Code's
     * user-scope `.claude.json`, Pi's `mcp.json`. bit's own registration is never among
     * them. Read now, each time: the operator may add one while the server runs.
     *
     * Asked before a triager is started: an instance that registers none would give it no
     * proxy read tool, so none is started. `unknown` when the file cannot be read — the
     * caller then starts the triager as before.
     */
    readonly operatorMcpServers: Effect.Effect<OperatorMcpServers>;
    /**
     * Gives a session something to do: its first prompt, or a message into a live turn.
     *
     * {@link PromptDelivery} is which, and it defaults to {@link OPEN_PROMPT} so that the
     * two callers who only ever send a first prompt — the run supervisor and the plan
     * supervisor — say nothing about steering at all.
     *
     * **A `steer` into a session that has already settled must fail rather than start
     * fresh work**, and that is the one requirement of this operation that is not obvious
     * from its shape. DECISIONS.md §24.1 measured a harness that never refuses a prompt for
     * being busy *or* for being finished: prompting an idle session starts a **new
     * execution**, with no supervisor, no round record and no disposition. So the race a
     * steer can lose — the round settling between the decision to steer and the prompt
     * landing — has to be lost *safely*, and an implementation that cannot tell a live
     * session from a settled one has to refuse rather than guess. `plan/planSupervisor.ts`
     * holds the claim that makes the window small; this is the backstop for the rest of it.
     */
    readonly prompt: (
      sessionId: string,
      text: string,
      delivery?: PromptDelivery,
      /**
       * The files the message carried, if any — an operator's chat message in the importer
       * or a goal conversation. Absent or empty, `text` is sent as it is.
       *
       * Every implementation appends one path line per file after `text`, T3 Code's format
       * (`harness/attachments.ts`'s `withAttachmentLines`), and gives inline what its
       * harness takes inline: Claude Code an image block per image, Pi an image per image. A replay takes the lines off again.
       */
      files?: MessageFiles,
    ) => Effect.Effect<PromptAccepted, HarnessFailure>;
    /**
     * Blocks until the session is no longer running.
     *
     * **"No longer running" means idle after the *last accepted message*, not after the
     * first turn**, and the distinction is the whole of DECISIONS.md §24.1's consequence 4.
     * Claude Code produces one `result` per turn, so a steered session produces two; a
     * `waitForIdle` that answered at the first one would answer about the turn the steer
     * took over from — the supervisor would settle the round, revoke its credential and
     * close the session while the directive's own turn was still to run. An implementation
     * therefore tracks how many messages it has accepted against how many have completed,
     * and answers when they agree.
     *
     * It is **not** per turn and there is no way to wait for one: a caller holding this
     * wants to know when the session has finished everything it has been given, which for
     * a round is the one thing settlement is allowed to be read from.
     *
     * A failure here means the outcome is **uncertain**, not that execution stopped: our
     * request losing its answer says nothing about the harness (DECISIONS.md §15).
     * Callers reconcile against {@link sessionStatus} and must never resubmit the prompt.
     */
    readonly waitForIdle: (
      sessionId: string,
    ) => Effect.Effect<void, HarnessFailure>;
    /**
     * Whether a turn is in flight on one session, and how the last completed one ended.
     *
     * **Two answers and not one**, which is {@link SessionActivity}'s whole reason for
     * existing: an implementation establishes "is a turn in flight" from the execution it
     * owns, and reports an outcome only when the answer is `idle`. Reporting an outcome
     * beside `activity: "running"` is reporting an earlier turn's answer about the current
     * one, and callers ignore it rather than trust it.
     *
     * An implementation that cannot answer at all fails, and `recovery/harnessStatus.ts`
     * maps the failure to `missing` or `unreachable` — both `uncertain`. It must not
     * invent `activity: "running"` to stand in for not knowing.
     */
    readonly sessionStatus: (
      sessionId: string,
    ) => Effect.Effect<SessionStatus, HarnessFailure>;
    /**
     * How full one session's context window is, and what fills it where the harness can
     * say (A6 U9). A read for a meter, asked when a screen asks — on opening a conversation,
     * after a turn, after a model switch — and never per model call.
     *
     * Claude Code answers a session this process holds from the CLI's own
     * `getContextUsage()`: the last call's exact usage, the model's window, and — when
     * `read.breakdown` — the CLI's category counts. One it does not hold is read from the
     * stored transcript, with no window and no categories. Pi answers from the session's
     * newest call and the catalogue's window for `read.model`, and has no categories to
     * give. See {@link HarnessContextUsage}.
     */
    readonly contextUsage: (
      sessionId: string,
      read: ContextRead,
    ) => Effect.Effect<HarnessContextUsage, HarnessFailure>;
    /**
     * Whether a session this process no longer holds can be continued (S6).
     *
     * **A different question from {@link sessionStatus}, deliberately asked separately.**
     * That one asks how a session's last turn *ended* and both drivers answer it badly for a
     * session from a dead process — which is a recorded defect in worker and round recovery,
     * and is S7's to fix. This asks only whether the conversation is still there to be
     * talked to, which both drivers answer precisely: Claude Code from the transcript's own
     * metadata, Pi from its session file. Nothing here reads an outcome, and a caller
     * of this learns nothing about whether a turn is running.
     *
     * Never used to decide that a session *is* live. A session this process holds is live
     * because this process holds it, and that is the registry's answer, not the harness's.
     */
    readonly sessionContinuation: (
      sessionId: string,
    ) => Effect.Effect<SessionContinuation, HarnessFailure>;
    /**
     * What the harness currently calls one session (S9). See {@link SessionTitle}.
     *
     * **One session per call, on both drivers, and that is the cost shape a caller plans
     * around.** Claude Code's
     * `getSessionInfo` is one file read per id, and its `listSessions` is per project
     * directory, which for the importer is one per import. So neither driver is cheaper in
     * bulk for the question callers ask, and the seam does not pretend otherwise: a caller
     * listing N sessions makes N calls, concurrently and under its own deadline.
     *
     * **Bounded**, like everything here but {@link sessionEvents}: an implementation holds
     * each call to its control timeout. A caller drawing a list should bound the whole
     * fan-out more tightly than that, because a title is decoration and the list is not.
     *
     * Read-through and never stored: both harnesses retitle a conversation as it develops,
     * so a copy kept by this application would be a second copy of the harness's data with
     * no way to know it had gone stale (DECISIONS.md §8).
     */
    readonly sessionTitle: (
      sessionId: string,
    ) => Effect.Effect<SessionTitle, HarnessFailure>;
    /**
     * One session's messages, as the harness retains them: **oldest first, and all of
     * them.**
     *
     * That order and that completeness are this interface's promise, and each
     * implementation has to make it true rather than inherit it:
     *
     * - Claude Code's `getSessionMessages` returns the conversation chain from its root
     *   to its leaf, which is chronological, and has no default limit; `claudeCodeHarness`
     *   passes none.
     *
     * "All of them" means all the harness *holds*: Claude Code answers from a transcript on
     * disk that outlives the process, Pi from its session file — and what a harness has
     * deleted or never kept is not here. It also means the harness's own notion of a
     * message: Claude Code's list is user and assistant messages only, and a harness that
     * stores entries of its own as well leaves a caller counting neither as "turns".
     *
     * Callers lean on the order: {@link lastAssistantText} scans from the end, and the
     * transcript and the round and goal narrations replay it as it stands. A new
     * implementation that cannot keep the promise must sort or refuse; it must not
     * return a truncated or reversed list under this type.
     *
     * `read.uploadsFolder` is where the caller stored the files this session's messages
     * carried (A6 F9): `<the session's working directory>/uploads`, from the caller's own
     * record of where the session runs. Only a path line naming a file stored there is read
     * back as {@link MessageEntry.attachments}; without it, every line stays in the words.
     */
    readonly messages: (
      sessionId: string,
      read?: MessageRead,
    ) => Effect.Effect<readonly MessageEntry[], HarnessFailure>;
    /**
     * Asks the harness to stop whatever the session is doing.
     *
     * Reports whether the harness says it interrupted something: `false` for a session
     * that was already idle, which is not a failure and is worth being able to tell apart.
     * `"background"` when no turn was running but background work was ({@link
     * SessionStatus.background}), and that is what was stopped: no turn ends for it, so
     * nothing is marked interrupted, and whether all of it stopped is `sessionStatus`'s to
     * say afterwards. Only Claude Code answers it.
     * A failure means the harness did not acknowledge the interrupt, so whether the turn
     * stopped is uncertain. For a worker attempt or a planner round, carrying work on after
     * an interruption means a new attempt identity (DECISIONS.md §15), and both supervisors
     * revoke the authority whatever this answers.
     *
     * **A `multiTurn` session stays open and promptable after an interrupt** (A6 F5): the
     * turn in flight ends `interrupted`, and the conversation's next message is an ordinary
     * steer into the same session. A single-turn session is over, as it always was.
     *
     * ## What an interrupt does, measured (2026-11-04, by a probe since removed)
     *
     * One long turn, a `queued` steer sent while it ran, an interrupt half a second later,
     * thirty seconds of quiet, then a third message.
     *
     * - **Claude Code 2.1.310 (Agent SDK 0.3.310), `claude-haiku-4-5`.** `Query.interrupt()`
     *   is acknowledged in ~15 ms; the CLI writes a `[Request interrupted by user]` user
     *   entry and the turn's `result` arrives ~10 ms later as `error_during_execution`
     *   (`outcomeOf` reads it as `interrupted`). **The queued message then runs at once, on
     *   its own**, as a turn of its own with its own `result` — the operator who queued it
     *   and pressed Stop sees the conversation answer it. The query stays open: the third
     *   message, thirty seconds later, was answered normally. Each `result` names the message
     *   it answered, so the driver's count of unanswered messages stays true across an
     *   interrupt, and the implementation only has to keep the query open
     *   rather than close it (it used to close it, which made Stop end the conversation).
     *
     * The two harnesses disagree about a queued follow-up, and the seam does not hide it:
     * there is no app-owned queue to hold such a message back (`V2(chat):` at
     * `LiveAgentSessions.deliver`).
     */
    readonly interruptSession: (
      sessionId: string,
    ) => Effect.Effect<boolean | "background", HarnessFailure>;
    /**
     * Stops one running sub-agent the session's agent started, and nothing else (A7-S).
     *
     * `callId` is the calling tool call's (`SubagentState.callId`). Answers `stopped` when
     * the harness took the stop, `not_running` when this process knows of no such sub-agent
     * still running in the session, and `not_stoppable` when it runs inside the agent's turn
     * and only the turn's Stop is offered for it (`SubagentView.stop` `with_turn`).
     * Measured (A7-S Step 0):
     *
     * - **Claude Code**: `stopTask(<its task id>)` on a background sub-agent: its
     *   `task_notification` (`stopped`) comes in ~5 ms, its tool call in flight is rejected,
     *   and the CLI then opens a turn of its own to tell the agent.
     */
    readonly stopSubagent: (
      sessionId: string,
      callId: string,
    ) => Effect.Effect<
      "stopped" | "not_running" | "not_stoppable",
      HarnessFailure
    >;
    /**
     * Stops every running sub-agent of the session that {@link stopSubagent} could stop on
     * its own, and answers their call ids (E7's Stop all, A7-S). The turn is not touched:
     * Stop all asks this, then the session's own Stop. A harness whose turn Stop already
     * stops them all answers `[]` with nothing done (Claude Code: `interrupt()` stops a
     * background agent, measured in A6 F5).
     */
    readonly stopSubagents: (
      sessionId: string,
    ) => Effect.Effect<readonly string[], HarnessFailure>;
    /**
     * What a `queued` steer still waiting behind a turn does when that turn is interrupted,
     * as measured above: `runs` — the harness runs it at once, as a turn of its own (Claude
     * Code); `held` — the harness keeps it and runs it with the session's next message
     * (Pi). A value, because it is a property of the harness rather than of a call,
     * and the Stop answer has to tell the operator which one happened to their message.
     */
    readonly queuedOnInterrupt: "runs" | "held";
    /**
     * Whether the harness is holding an operator message for this session that it will run
     * only with the session's next message — what a Stop has to tell the operator about.
     *
     * Asked after an interrupt, and only of a `held` harness: the spine cannot infer it,
     * because a queued message can start the moment the turn ahead of it finishes, with no
     * idle between, so "delivered while busy and not idle since" also describes the message
     * that *became* the stopped turn (A6 F5 review). Pi answers from the messages it was
     * sent and has not taken. A `runs` harness holds nothing after an interrupt by definition — what
     * was queued is already running — and answers `false`.
     */
    readonly holding: (
      sessionId: string,
    ) => Effect.Effect<boolean, HarnessFailure>;
    /**
     * The questions this session's agent is waiting on the operator for, oldest first (A7-Q).
     *
     * What a page that loaded after the `question` narration reads instead: the request is
     * re-read from where the harness keeps it. **Claude Code** answers from this process's
     * own map of `AskUserQuestion` calls it is holding (`[]` for a session it does not hold:
     * a request lives only as long as the CLI that made it); **Pi** from the question dialogs
     * this driver is holding for the session's process, likewise.
     */
    readonly pendingQuestions: (
      sessionId: string,
    ) => Effect.Effect<readonly HarnessQuestion[], HarnessFailure>;
    /**
     * Answers one pending question, so the agent carries on with the answers (A7-Q).
     *
     * `answers` are keyed by `QuestionField.key` and checked by the caller first
     * (`questionAnswersProblem`). Fails with {@link QuestionNotPending} when the harness is no
     * longer waiting on it. **Claude Code**: the held `AskUserQuestion` is allowed with the
     * answers as its input (multi-select answers comma-joined, as the CLI's own dialog does);
     * **Pi**: the held dialog's value is the answer.
     */
    readonly answerQuestion: (
      sessionId: string,
      questionId: string,
      answers: QuestionAnswers,
    ) => Effect.Effect<void, HarnessFailure | QuestionNotPending>;
    /**
     * Dismisses one pending question: the harness's request is cancelled and the agent is
     * told the operator declined to answer (`QUESTION_DISMISSED_MESSAGE`, `harness/questions.ts`), and goes on
     * from there. Fails with {@link QuestionNotPending} as {@link answerQuestion} does.
     */
    readonly dismissQuestion: (
      sessionId: string,
      questionId: string,
    ) => Effect.Effect<void, HarnessFailure | QuestionNotPending>;
    /**
     * Ends one session, so that **nothing of it runs after this returns**: the turn in
     * flight is stopped, and a message queued behind it is dropped rather than run.
     *
     * The one close a caller has to make, and only for a `multiTurn` session: a worker's or a
     * round's session ends itself when its single turn does, which is why this seam went
     * without one until the conversations (A6 F5). A conversation's session ends only when
     * it is told to, and revoking its credential is not telling it — the agent keeps running
     * on its own authority (its shell, whatever its settings allow) until the harness is.
     *
     * **Takes the {@link SessionRef} `createSession` returned, not an id**, and ends that
     * opening only: see {@link SessionRef}. A ref this harness did not hand out, or one whose
     * session has already ended, is answered successfully with nothing done, so this is
     * idempotent. A failure means the harness could not be reached, so whether the session
     * is still running is uncertain; the caller has nothing better to do than log it,
     * because its own authority is going either way.
     *
     * - **Claude Code** owns the CLI subprocess — it spawns it, in a process group of its
     *   own — and stops it here: the query is closed, the group is sent `SIGTERM` at once
     *   and `SIGKILL` after a short bound, and this returns once the group is gone. Closing
     *   the query alone is not enough: SDK 0.3.310's `close()` only ends the CLI's stdin and
     *   signals it 2 s later, and a review watched an ended import run a tool in that
     *   window. The tool processes the CLI started are in its group and go with it.
     */
    readonly endSession: (
      session: SessionRef,
    ) => Effect.Effect<void, HarnessFailure>;
    /**
     * Stops one session's process **by force**, asking it nothing (goal port slice F, P8
     * review F2): `SIGKILL` to the process and everything it started — Pi's scope, Claude
     * Code's CLI and its process group — and a bounded wait for them to be gone. For when
     * {@link endSession} failed or did not finish in time, so a caller can tell a process
     * it knows is gone from one that may still be running in the folder it was given.
     *
     * - `gone` — it was stopped, or had already exited.
     * - `none` — this harness holds no process for the session (never started, or ended).
     * - `survived` — still alive after `SIGKILL` and the wait.
     *
     * Optional: a harness without one (test stubs) is taken as `survived` by a
     * caller that needs certainty.
     */
    readonly forceEnd?: (
      session: SessionRef,
    ) => Effect.Effect<"gone" | "none" | "survived">;
    /**
     * The harness's narration for one session, from now on.
     *
     * **Live-only, and not the settlement signal.** Both implementations have a window
     * between the subscription being asked for and it being established, so an entry
     * published inside it is gone. Taking settlement from here would mean a run whose
     * terminal entry landed in that window had no terminal entry at all — and because
     * neither stream reliably *ends* when a session settles, the consumer would hang
     * rather than answer wrongly, which is worse. {@link waitForIdle} is what says it is
     * over; this is what says what happened along the way.
     *
     * **No transport bound.** Every other operation here is bounded; this one must not be,
     * because it is meant to stay open for as long as the session runs, which is unbounded
     * by design (DECISIONS.md §5). The consuming fiber owns its lifetime instead.
     *
     * **A stream that ends is not an outcome** (DECISIONS.md §15).
     */
    readonly sessionEvents: (
      sessionId: string,
    ) => Stream.Stream<HarnessNarration, HarnessFailure>;
  }
>()("bit/harness/AgentHarness") {}

/** The assistant's final text, or an empty string when it produced none. */
export const finalAssistantText = (entries: readonly MessageEntry[]): string =>
  entries.find((entry) => entry.type === "assistant")?.text ?? "";

/**
 * The **last** thing the assistant said, or an empty string.
 *
 * Not {@link finalAssistantText}, which takes the first assistant entry and is used by the
 * spikes on sessions that produce exactly one. {@link AgentHarness.messages} promises
 * oldest first and complete, so a session that spoke more than once — and the scope
 * importer works through up to eight pages in one turn — has its report at the *end* of
 * the list. That is a guarantee each driver makes, not a property of the harnesses. It
 * trusts the order it is given and does not re-sort.
 *
 * Empty entries are skipped: a harness can record an assistant message whose text is
 * entirely tool calls, and "the last thing it said" means the last thing it said in words.
 */
export const lastAssistantText = (entries: readonly MessageEntry[]): string => {
  for (let at = entries.length - 1; at >= 0; at -= 1) {
    const entry = entries[at];
    if (entry?.type === "assistant" && entry.text.trim() !== "")
      return entry.text;
  }
  return "";
};

/** The first error any entry reported, used to explain a `failed` outcome. */
export const firstError = (
  entries: readonly MessageEntry[],
): string | undefined =>
  entries.find((entry) => entry.error !== undefined)?.error;
